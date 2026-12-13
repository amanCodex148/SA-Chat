from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.db import get_db
from app.dependencies import current_user
from app.models import RefreshSession, User
from app.schemas import LoginRequest, RegisterRequest, TokenResponse
from app.security import create_token, decode_token, hash_password, verify_password

router = APIRouter(prefix="/auth", tags=["authentication"])


def attach_refresh_cookie(response: Response, token: str) -> None:
    response.set_cookie("sa_refresh", token, max_age=settings.refresh_token_days * 86400, httponly=True, secure=settings.environment == "production", samesite="strict", path="/api/v1/auth")


async def issue_tokens(db: AsyncSession, user: User) -> tuple[TokenResponse, str]:
    access, _, _ = create_token(user.id, "access", timedelta(minutes=settings.access_token_minutes))
    refresh, jti, expires = create_token(user.id, "refresh", timedelta(days=settings.refresh_token_days))
    db.add(RefreshSession(jti=jti, user_id=user.id, expires_at=expires))
    await db.commit()
    return TokenResponse(access_token=access, expires_in=settings.access_token_minutes * 60), refresh


@router.post("/register", response_model=TokenResponse, status_code=201)
async def register(body: RegisterRequest, response: Response, db: AsyncSession = Depends(get_db)):
    email = str(body.email).lower()
    if (await db.execute(select(User).where(User.email == email))).scalar_one_or_none():
        raise HTTPException(status_code=409, detail="An account with this email already exists")
    user = User(email=email, password_hash=hash_password(body.password), display_name=body.display_name.strip())
    db.add(user)
    await db.flush()
    result, refresh = await issue_tokens(db, user)
    attach_refresh_cookie(response, refresh)
    return result


@router.post("/login", response_model=TokenResponse)
async def login(body: LoginRequest, response: Response, db: AsyncSession = Depends(get_db)):
    user = (await db.execute(select(User).where(User.email == str(body.email).lower()))).scalar_one_or_none()
    if not user or not verify_password(body.password, user.password_hash):
        raise HTTPException(status_code=401, detail="Incorrect email or password")
    result, refresh = await issue_tokens(db, user)
    attach_refresh_cookie(response, refresh)
    return result


@router.post("/refresh", response_model=TokenResponse)
async def refresh(request: Request, response: Response, db: AsyncSession = Depends(get_db)):
    token = request.cookies.get("sa_refresh")
    if not token:
        raise HTTPException(status_code=401, detail="Refresh session missing")
    payload = decode_token(token, "refresh")
    session = (await db.execute(select(RefreshSession).where(RefreshSession.jti == payload["jti"]).with_for_update())).scalar_one_or_none()
    if not session or session.revoked or session.expires_at <= datetime.now(timezone.utc):
        raise HTTPException(status_code=401, detail="Refresh token has been revoked or expired")
    session.revoked = True
    user = await db.get(User, payload["sub"])
    if not user or not user.is_active:
        raise HTTPException(status_code=401, detail="Account is unavailable")
    result, refresh = await issue_tokens(db, user)
    attach_refresh_cookie(response, refresh)
    return result


@router.post("/logout", status_code=204)
async def logout(request: Request, response: Response, db: AsyncSession = Depends(get_db)):
    token = request.cookies.get("sa_refresh")
    if token:
        try:
            payload = decode_token(token, "refresh")
            session = await db.get(RefreshSession, payload["jti"])
            if session:
                session.revoked = True
                await db.commit()
        except HTTPException:
            pass
    response.delete_cookie("sa_refresh", path="/api/v1/auth", httponly=True, secure=settings.environment == "production", samesite="strict")


@router.get("/me")
async def me(user: User = Depends(current_user)):
    return {"id": user.id, "email": user.email, "display_name": user.display_name}
