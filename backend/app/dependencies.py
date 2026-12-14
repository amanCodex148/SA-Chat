from dataclasses import dataclass
from datetime import datetime, timezone

from fastapi import Depends, HTTPException
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db import get_db
from app.models import Device, RefreshSession, User
from app.security import decode_token, ensure_utc

bearer = HTTPBearer(auto_error=False)


@dataclass(slots=True)
class AuthContext:
    user: User
    session_family_id: str
    device_id: str | None
    payload: dict


async def authenticate_access_token(token: str, db: AsyncSession) -> AuthContext:
    payload = decode_token(token, "access")
    session_family_id = payload.get("sid")
    if not isinstance(session_family_id, str) or not session_family_id:
        raise HTTPException(status_code=401, detail="Invalid or expired token")
    user = await db.get(User, payload["sub"])
    if not user or not user.is_active:
        raise HTTPException(status_code=401, detail="Account is unavailable")
    if payload.get("ver") != user.token_version:
        raise HTTPException(status_code=401, detail="Session has been revoked")

    now = datetime.now(timezone.utc)
    active_sessions = (
        await db.execute(
            select(RefreshSession).where(
                RefreshSession.user_id == user.id,
                RefreshSession.family_id == session_family_id,
                RefreshSession.revoked.is_(False),
            )
        )
    ).scalars().all()
    valid_session = next((item for item in active_sessions if ensure_utc(item.expires_at) > now), None)
    if not valid_session:
        raise HTTPException(status_code=401, detail="Session has been revoked or expired")

    token_device_id = payload.get("dev")
    bound_device_id = valid_session.device_id or (token_device_id if isinstance(token_device_id, str) else None)
    if token_device_id and valid_session.device_id and token_device_id != valid_session.device_id:
        raise HTTPException(status_code=401, detail="Session device mismatch")
    if bound_device_id:
        device = await db.get(Device, bound_device_id)
        if not device or device.user_id != user.id or device.revoked:
            raise HTTPException(status_code=401, detail="Device has been revoked")

    return AuthContext(
        user=user,
        session_family_id=session_family_id,
        device_id=bound_device_id,
        payload=payload,
    )


async def current_auth_context(
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer),
    db: AsyncSession = Depends(get_db),
) -> AuthContext:
    if credentials is None:
        raise HTTPException(status_code=401, detail="Authentication required")
    return await authenticate_access_token(credentials.credentials, db)


async def current_user(auth: AuthContext = Depends(current_auth_context)) -> User:
    return auth.user
