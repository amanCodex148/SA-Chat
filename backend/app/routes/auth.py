import hmac
from datetime import datetime, timedelta, timezone
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import JSONResponse
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.db import get_db
from app.dependencies import AuthContext, current_auth_context, current_user
from app.models import Device, RefreshSession, User
from app.rate_limit import enforce_auth_rate_limits, enforce_user_rate_limit
from app.schemas import SAFE_ID_PATTERN, LoginRequest, RegisterRequest, TokenResponse
from app.security import DUMMY_PASSWORD_HASH, create_token, decode_token, ensure_utc, hash_password, verify_password

router = APIRouter(prefix="/auth", tags=["authentication"])


def attach_refresh_cookie(response: Response, token: str, *, remember_me: bool = False) -> None:
    response.set_cookie(
        "sa_refresh",
        token,
        max_age=settings.refresh_token_days * 86400 if remember_me else None,
        httponly=True,
        secure=settings.environment == "production",
        samesite="strict",
        path="/api/v1/auth",
    )


def clear_refresh_cookie(response: Response) -> None:
    response.delete_cookie(
        "sa_refresh",
        path="/api/v1/auth",
        httponly=True,
        secure=settings.environment == "production",
        samesite="strict",
    )


async def _revoke_user_sessions(db: AsyncSession, user_id: str, now: datetime) -> None:
    await db.execute(
        update(RefreshSession)
        .where(RefreshSession.user_id == user_id, RefreshSession.revoked.is_(False))
        .values(revoked=True, revoked_at=now)
    )
    await db.execute(
        update(User)
        .where(User.id == user_id)
        .values(token_version=User.token_version + 1)
    )


async def _revoke_session_family(db: AsyncSession, family_id: str, now: datetime) -> None:
    await db.execute(
        update(RefreshSession)
        .where(RefreshSession.family_id == family_id, RefreshSession.revoked.is_(False))
        .values(revoked=True, revoked_at=now)
    )


async def _validated_device_id(db: AsyncSession, user_id: str, device_id: str | None) -> str | None:
    if not device_id:
        return None
    device = await db.get(Device, device_id)
    if not device or device.user_id != user_id or device.revoked:
        raise HTTPException(status_code=401, detail="Device is unavailable or revoked")
    return device.id


async def issue_tokens(
    db: AsyncSession,
    user: User,
    *,
    family_id: str | None = None,
    device_id: str | None = None,
    remember_me: bool = False,
    device_name: str | None = None,
    platform: str | None = None,
    family_created_at: datetime | None = None,
) -> tuple[TokenResponse, str, str]:
    now = datetime.now(timezone.utc)
    session_family = family_id or str(uuid4())
    refresh_lifetime = (
        timedelta(days=settings.refresh_token_days)
        if remember_me
        else timedelta(hours=settings.session_only_refresh_hours)
    )
    if family_created_at is not None:
        max_family_end = ensure_utc(family_created_at) + refresh_lifetime
        remaining_lifetime = max_family_end - now
        if remaining_lifetime.total_seconds() <= 0:
            raise HTTPException(status_code=401, detail="Refresh session lifetime exceeded")
        refresh_lifetime = min(refresh_lifetime, remaining_lifetime)

    access, _, _ = create_token(
        user.id,
        "access",
        timedelta(minutes=settings.access_token_minutes),
        session_family_id=session_family,
        token_version=user.token_version,
        device_id=device_id,
    )
    refresh, jti, expires = create_token(
        user.id,
        "refresh",
        refresh_lifetime,
        session_family_id=session_family,
        token_version=user.token_version,
        device_id=device_id,
    )
    db.add(
        RefreshSession(
            jti=jti,
            family_id=session_family,
            user_id=user.id,
            device_id=device_id,
            remember_me=remember_me,
            device_name=device_name,
            platform=platform,
            created_at=ensure_utc(family_created_at) if family_created_at is not None else now,
            last_active_at=now,
            expires_at=expires,
        )
    )
    return TokenResponse(access_token=access, expires_in=settings.access_token_minutes * 60), refresh, jti


@router.post("/register", response_model=TokenResponse, status_code=201)
async def register(body: RegisterRequest, request: Request, response: Response, db: AsyncSession = Depends(get_db)):
    email = str(body.email).strip().lower()
    await enforce_auth_rate_limits(request, email)
    if not settings.legacy_registration_enabled:
        raise HTTPException(
            status_code=403,
            detail="Account registration is handled through SA Chat Matrix with an invitation token",
        )
    expected_invite = settings.legacy_registration_invite_token.strip()
    if expected_invite:
        provided_invite = (body.invite_token or request.headers.get("x-invite-token") or "").strip()
        if not provided_invite or not hmac.compare_digest(provided_invite, expected_invite):
            raise HTTPException(status_code=403, detail="Valid invitation token required")
    if (await db.execute(select(User).where(User.email == email))).scalar_one_or_none():
        raise HTTPException(status_code=409, detail="An account with this email already exists")
    user = User(email=email, password_hash=hash_password(body.password), display_name=body.display_name)
    db.add(user)
    await db.flush()
    result, refresh, _ = await issue_tokens(db, user)
    await db.commit()
    attach_refresh_cookie(response, refresh)
    return result


@router.post("/login", response_model=TokenResponse)
async def login(body: LoginRequest, request: Request, response: Response, db: AsyncSession = Depends(get_db)):
    email = str(body.email).strip().lower()
    await enforce_auth_rate_limits(request, email)
    user = (await db.execute(select(User).where(User.email == email))).scalar_one_or_none()
    if not user:
        verify_password(body.password, DUMMY_PASSWORD_HASH)
        raise HTTPException(status_code=401, detail="Incorrect email or password")
    if not verify_password(body.password, user.password_hash):
        raise HTTPException(status_code=401, detail="Incorrect email or password")
    if not user.is_active:
        raise HTTPException(status_code=401, detail="Account is unavailable")
    device_id = await _validated_device_id(db, user.id, body.device_id)
    result, refresh, _ = await issue_tokens(
        db,
        user,
        device_id=device_id,
        remember_me=body.remember_me,
        device_name=body.device_name,
        platform=body.platform,
    )
    await db.commit()
    attach_refresh_cookie(response, refresh, remember_me=body.remember_me)
    return result


@router.post("/refresh", response_model=TokenResponse)
async def refresh(request: Request, response: Response, db: AsyncSession = Depends(get_db)):
    await enforce_auth_rate_limits(request)
    token = request.cookies.get("sa_refresh")
    if not token:
        raise HTTPException(status_code=401, detail="Refresh session missing")
    payload = decode_token(token, "refresh")
    now = datetime.now(timezone.utc)
    session = (
        await db.execute(select(RefreshSession).where(RefreshSession.jti == payload["jti"]).with_for_update())
    ).scalar_one_or_none()
    if not session:
        error_response = JSONResponse(status_code=401, content={"detail": "Refresh token has been revoked or expired"})
        clear_refresh_cookie(error_response)
        return error_response
    if session.user_id != payload["sub"]:
        await _revoke_user_sessions(db, session.user_id, now)
        await db.commit()
        error_response = JSONResponse(
            status_code=401,
            content={"detail": "Refresh token reuse detected; all active sessions have been revoked"},
        )
        clear_refresh_cookie(error_response)
        return error_response
    if session.revoked:
        if session.replaced_by_jti is not None:
            # Confirmed replay of an already-rotated refresh token revokes the user's entire session tree.
            await _revoke_user_sessions(db, session.user_id, now)
            await db.commit()
            detail = "Refresh token reuse detected; all active sessions have been revoked"
        else:
            detail = "Refresh token has been revoked or expired"
        error_response = JSONResponse(status_code=401, content={"detail": detail})
        clear_refresh_cookie(error_response)
        return error_response
    if ensure_utc(session.expires_at) <= now:
        await _revoke_session_family(db, session.family_id, now)
        await db.commit()
        error_response = JSONResponse(status_code=401, content={"detail": "Refresh token has been revoked or expired"})
        clear_refresh_cookie(error_response)
        return error_response

    user = await db.get(User, payload["sub"])
    if not user or not user.is_active or payload.get("ver") != user.token_version:
        await _revoke_session_family(db, session.family_id, now)
        await db.commit()
        error_response = JSONResponse(status_code=401, content={"detail": "Account or session is unavailable"})
        clear_refresh_cookie(error_response)
        return error_response

    if session.device_id:
        device = await db.get(Device, session.device_id)
        if not device or device.user_id != user.id or device.revoked:
            await _revoke_session_family(db, session.family_id, now)
            await db.commit()
            error_response = JSONResponse(status_code=401, content={"detail": "Device has been revoked"})
            clear_refresh_cookie(error_response)
            return error_response

    try:
        result, new_refresh, new_jti = await issue_tokens(
            db,
            user,
            family_id=session.family_id,
            device_id=session.device_id,
            remember_me=bool(session.remember_me),
            device_name=session.device_name,
            platform=session.platform,
            family_created_at=session.created_at,
        )
    except HTTPException:
        await _revoke_session_family(db, session.family_id, now)
        await db.commit()
        error_response = JSONResponse(status_code=401, content={"detail": "Refresh token has been revoked or expired"})
        clear_refresh_cookie(error_response)
        return error_response
    session.revoked = True
    session.revoked_at = now
    session.replaced_by_jti = new_jti
    await db.commit()
    attach_refresh_cookie(response, new_refresh, remember_me=bool(session.remember_me))
    return result


@router.post("/logout", status_code=204)
async def logout(request: Request, response: Response, db: AsyncSession = Depends(get_db)):
    now = datetime.now(timezone.utc)
    revoked_any = False
    token = request.cookies.get("sa_refresh")
    if token:
        try:
            payload = decode_token(token, "refresh")
            session = await db.get(RefreshSession, payload["jti"])
            if session:
                await _revoke_session_family(db, session.family_id, now)
                revoked_any = True
        except HTTPException:
            pass
    auth_header = request.headers.get("authorization", "")
    if auth_header.lower().startswith("bearer "):
        try:
            access_payload = decode_token(auth_header[7:].strip(), "access")
            sid = access_payload.get("sid")
            if isinstance(sid, str) and sid:
                await _revoke_session_family(db, sid, now)
                revoked_any = True
        except HTTPException:
            pass
    if revoked_any:
        await db.commit()
    clear_refresh_cookie(response)


@router.get("/sessions")
async def list_sessions(
    request: Request,
    auth: AuthContext = Depends(current_auth_context),
    db: AsyncSession = Depends(get_db),
):
    await enforce_user_rate_limit(
        request,
        scope="devices",
        user_id=auth.user.id,
        limit=settings.rate_limit_conversations_per_user,
    )
    now = datetime.now(timezone.utc)
    rows = (
        await db.execute(
            select(RefreshSession)
            .where(RefreshSession.user_id == auth.user.id)
            .order_by(RefreshSession.last_active_at.desc())
        )
    ).scalars().all()
    devices = (
        await db.execute(select(Device).where(Device.user_id == auth.user.id))
    ).scalars().all()
    device_map = {row.id: row for row in devices}

    latest_by_family: dict[str, RefreshSession] = {}
    for row in rows:
        existing = latest_by_family.get(row.family_id)
        if existing is None or (existing.replaced_by_jti is not None and row.replaced_by_jti is None):
            latest_by_family[row.family_id] = row

    result = []
    for family_id, row in latest_by_family.items():
        bound_device = device_map.get(row.device_id) if row.device_id else None
        is_expired = ensure_utc(row.expires_at) <= now
        status_label = "revoked" if row.revoked or (bound_device and bound_device.revoked) else "expired" if is_expired else "active"
        result.append(
            {
                "session_id": family_id,
                "device_id": row.device_id,
                "device_name": row.device_name or (bound_device.label if bound_device else None),
                "platform": row.platform,
                "remember_me": bool(row.remember_me),
                "created_at": row.created_at,
                "last_active_at": row.last_active_at,
                "expires_at": row.expires_at,
                "status": status_label,
                "is_current": family_id == auth.session_family_id,
            }
        )
    return result


@router.post("/sessions/revoke-others")
async def revoke_other_sessions(
    request: Request,
    auth: AuthContext = Depends(current_auth_context),
    db: AsyncSession = Depends(get_db),
):
    await enforce_user_rate_limit(
        request,
        scope="devices",
        user_id=auth.user.id,
        limit=settings.rate_limit_conversations_per_user,
    )
    now = datetime.now(timezone.utc)
    result = await db.execute(
        update(RefreshSession)
        .where(
            RefreshSession.user_id == auth.user.id,
            RefreshSession.family_id != auth.session_family_id,
            RefreshSession.revoked.is_(False),
        )
        .values(revoked=True, revoked_at=now)
    )
    await db.commit()
    return {"revoked_count": int(result.rowcount or 0)}


@router.delete("/sessions/{session_id}", status_code=204)
async def revoke_session(
    session_id: str,
    request: Request,
    auth: AuthContext = Depends(current_auth_context),
    db: AsyncSession = Depends(get_db),
):
    await enforce_user_rate_limit(
        request,
        scope="devices",
        user_id=auth.user.id,
        limit=settings.rate_limit_conversations_per_user,
    )
    if not SAFE_ID_PATTERN.match(session_id):
        raise HTTPException(status_code=404, detail="Session not found")
    existing = (
        await db.execute(
            select(RefreshSession.family_id).where(
                RefreshSession.user_id == auth.user.id,
                RefreshSession.family_id == session_id,
            )
        )
    ).first()
    if not existing:
        raise HTTPException(status_code=404, detail="Session not found")
    now = datetime.now(timezone.utc)
    await db.execute(
        update(RefreshSession)
        .where(
            RefreshSession.user_id == auth.user.id,
            RefreshSession.family_id == session_id,
            RefreshSession.revoked.is_(False),
        )
        .values(revoked=True, revoked_at=now)
    )
    await db.commit()


@router.post("/logout-all", status_code=204)
async def logout_all(response: Response, auth: AuthContext = Depends(current_auth_context), db: AsyncSession = Depends(get_db)):
    now = datetime.now(timezone.utc)
    await _revoke_user_sessions(db, auth.user.id, now)
    await db.commit()
    clear_refresh_cookie(response)


@router.get("/me")
async def me(user: User = Depends(current_user)):
    return {"id": user.id, "email": user.email, "display_name": user.display_name, "is_discoverable": user.is_discoverable}


@router.post("/privacy")
async def update_privacy(
    discoverable: bool,
    user: User = Depends(current_user),
    db: AsyncSession = Depends(get_db),
):
    user.is_discoverable = bool(discoverable)
    await db.commit()
    return {"is_discoverable": user.is_discoverable}
