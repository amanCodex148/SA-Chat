from datetime import datetime, timedelta, timezone
from uuid import uuid4

import jwt
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from fastapi import HTTPException, status
from pwdlib import PasswordHash

from app.core.config import settings

password_hash = PasswordHash.recommended()
DUMMY_PASSWORD_HASH = password_hash.hash("sa-chat-dummy-verification-password")


def ensure_utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def hash_password(password: str) -> str:
    return password_hash.hash(password)


def verify_password(password: str, hashed: str) -> bool:
    return password_hash.verify(password, hashed)


def create_token(
    user_id: str,
    token_type: str,
    lifetime: timedelta,
    *,
    session_family_id: str | None = None,
    token_version: int = 0,
    device_id: str | None = None,
) -> tuple[str, str, datetime]:
    jti = str(uuid4())
    now = datetime.now(timezone.utc)
    expires = now + lifetime
    claims: dict = {
        "sub": user_id,
        "type": token_type,
        "jti": jti,
        "ver": token_version,
        "iat": now,
        "exp": expires,
    }
    if session_family_id:
        claims["sid"] = session_family_id
    if device_id:
        claims["dev"] = device_id
    token = jwt.encode(claims, settings.jwt_secret, algorithm=settings.jwt_algorithm)
    return token, jti, expires


def decode_token(token: str, expected_type: str) -> dict:
    try:
        payload = jwt.decode(
            token,
            settings.jwt_secret,
            algorithms=[settings.jwt_algorithm],
            options={"require": ["sub", "type", "jti", "exp", "ver"]},
        )
        if (
            payload.get("type") != expected_type
            or not isinstance(payload.get("sub"), str)
            or not payload.get("sub")
            or not isinstance(payload.get("jti"), str)
            or not payload.get("jti")
            or not isinstance(payload.get("ver"), int)
            or isinstance(payload.get("ver"), bool)
        ):
            raise jwt.InvalidTokenError("malformed token claims")
        return payload
    except jwt.PyJWTError as exc:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid or expired token") from exc


def verify_ed25519_signature(public_key_bytes: bytes, signature_bytes: bytes, message: bytes) -> bool:
    try:
        key = Ed25519PublicKey.from_public_bytes(public_key_bytes)
        key.verify(signature_bytes, message)
        return True
    except (InvalidSignature, ValueError):
        return False
