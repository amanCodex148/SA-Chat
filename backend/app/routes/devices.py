import base64
import binascii
from datetime import datetime, timezone
import secrets

from fastapi import APIRouter, Depends, HTTPException, Request
from redis.exceptions import RedisError
from sqlalchemy import func, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.db import get_db
from app.dependencies import AuthContext, current_auth_context, current_user
from app.models import Device, RefreshSession, User
from app.rate_limit import enforce_user_rate_limit
from app.schemas import SAFE_ID_PATTERN, DeviceRequest
from app.security import verify_ed25519_signature

router = APIRouter(prefix="/devices", tags=["devices"])
CHALLENGE_TTL_SECONDS = 300


def decode_key(value: str, *, exact_len: int | None = None, min_len: int = 32, max_len: int = 256) -> bytes:
    try:
        raw = base64.b64decode(value, validate=True)
        if exact_len is not None and len(raw) != exact_len:
            raise ValueError("unexpected key length")
        if len(raw) < min_len or len(raw) > max_len:
            raise ValueError("key length out of bounds")
        return raw
    except (ValueError, binascii.Error) as exc:
        raise HTTPException(status_code=422, detail="Keys and signatures must be valid base64 bytes") from exc


def device_pop_message(challenge_id: str, user_id: str, identity_key: bytes, signed_prekey: bytes) -> bytes:
    return (
        f"sa-chat-device-pop-v1:{challenge_id}:{user_id}:".encode("ascii")
        + identity_key
        + b":"
        + signed_prekey
    )


@router.post("/challenge")
async def create_device_challenge(request: Request, user: User = Depends(current_user)):
    await enforce_user_rate_limit(
        request,
        scope="devices",
        user_id=user.id,
        limit=settings.rate_limit_conversations_per_user,
    )
    redis_client = getattr(request.app.state, "redis", None)
    if redis_client is None:
        raise HTTPException(status_code=503, detail="Device challenge service unavailable")
    challenge_id = secrets.token_urlsafe(24)
    key = f"sa:devpop:{user.id}:{challenge_id}"
    try:
        await redis_client.setex(key, CHALLENGE_TTL_SECONDS, "1")
    except (RedisError, OSError, TimeoutError) as exc:
        raise HTTPException(status_code=503, detail="Device challenge service unavailable") from exc
    return {"challenge_id": challenge_id, "expires_in": CHALLENGE_TTL_SECONDS}


@router.post("", status_code=201)
async def register_device(
    body: DeviceRequest,
    request: Request,
    auth: AuthContext = Depends(current_auth_context),
    db: AsyncSession = Depends(get_db),
):
    user = auth.user
    await enforce_user_rate_limit(
        request,
        scope="devices",
        user_id=user.id,
        limit=settings.rate_limit_conversations_per_user,
    )
    identity_raw = decode_key(body.identity_key, exact_len=32, min_len=32, max_len=32)
    signed_prekey_raw = decode_key(body.signed_prekey, min_len=32, max_len=256)
    signature_raw = decode_key(body.signature, exact_len=64, min_len=64, max_len=64)

    redis_client = getattr(request.app.state, "redis", None)
    if redis_client is None:
        raise HTTPException(status_code=503, detail="Device verification service unavailable")
    challenge_key = f"sa:devpop:{user.id}:{body.challenge_id}"
    try:
        consumed = await redis_client.getdel(challenge_key)
    except (RedisError, OSError, TimeoutError) as exc:
        raise HTTPException(status_code=503, detail="Device verification service unavailable") from exc
    if not consumed:
        raise HTTPException(status_code=400, detail="Invalid or expired device challenge")

    message = device_pop_message(body.challenge_id, user.id, identity_raw, signed_prekey_raw)
    if not verify_ed25519_signature(identity_raw, signature_raw, message):
        raise HTTPException(status_code=422, detail="Invalid device proof-of-possession signature")

    active_count = (
        await db.execute(select(func.count(Device.id)).where(Device.user_id == user.id, Device.revoked.is_(False)))
    ).scalar_one()
    if active_count >= settings.max_devices_per_user:
        raise HTTPException(status_code=400, detail="Active device limit reached")

    device = Device(
        user_id=user.id,
        label=body.label,
        identity_key=identity_raw,
        signed_prekey=signed_prekey_raw,
    )
    db.add(device)
    try:
        await db.flush()
    except IntegrityError as exc:
        await db.rollback()
        raise HTTPException(status_code=409, detail="This device identity key is already registered") from exc

    bound_to_session = False
    if auth.device_id is None:
        await db.execute(
            update(RefreshSession)
            .where(
                RefreshSession.user_id == user.id,
                RefreshSession.family_id == auth.session_family_id,
                RefreshSession.revoked.is_(False),
                RefreshSession.device_id.is_(None),
            )
            .values(device_id=device.id)
        )
        bound_to_session = True

    await db.commit()
    return {
        "id": device.id,
        "label": device.label,
        "created_at": device.created_at,
        "bound_to_session": bound_to_session,
    }


@router.get("")
async def list_devices(request: Request, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)):
    await enforce_user_rate_limit(
        request,
        scope="devices",
        user_id=user.id,
        limit=settings.rate_limit_conversations_per_user,
    )
    devices = (
        await db.execute(select(Device).where(Device.user_id == user.id, Device.revoked.is_(False)))
    ).scalars().all()
    return [
        {
            "id": row.id,
            "label": row.label,
            "identity_key": base64.b64encode(row.identity_key).decode(),
            "signed_prekey": base64.b64encode(row.signed_prekey).decode(),
            "created_at": row.created_at,
        }
        for row in devices
    ]


@router.delete("/{device_id}", status_code=204)
async def revoke_device(
    device_id: str,
    request: Request,
    user: User = Depends(current_user),
    db: AsyncSession = Depends(get_db),
):
    await enforce_user_rate_limit(
        request,
        scope="devices",
        user_id=user.id,
        limit=settings.rate_limit_conversations_per_user,
    )
    if not SAFE_ID_PATTERN.match(device_id):
        raise HTTPException(status_code=404, detail="Device not found")
    device = await db.get(Device, device_id)
    if not device or device.user_id != user.id:
        raise HTTPException(status_code=404, detail="Device not found")
    now = datetime.now(timezone.utc)
    device.revoked = True
    device.revoked_at = now
    await db.execute(
        update(RefreshSession)
        .where(
            RefreshSession.user_id == user.id,
            RefreshSession.device_id == device.id,
            RefreshSession.revoked.is_(False),
        )
        .values(revoked=True, revoked_at=now)
    )
    await db.commit()
