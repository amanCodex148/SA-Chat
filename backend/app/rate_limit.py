import hashlib
import ipaddress

from fastapi import HTTPException, Request
from redis.exceptions import RedisError
from starlette.requests import HTTPConnection

from app.core.config import settings


def _normalize_ip(value: str | None) -> str | None:
    if not value:
        return None
    candidate = value.strip()
    if not candidate:
        return None
    try:
        return str(ipaddress.ip_address(candidate))
    except ValueError:
        return None


def _is_trusted_proxy_ip(host: str | None) -> bool:
    normalized = _normalize_ip(host)
    if not normalized:
        return False
    addr = ipaddress.ip_address(normalized)
    return addr.is_loopback or addr.is_private


def get_client_ip(connection: HTTPConnection) -> str:
    peer = connection.client.host if connection.client else "127.0.0.1"
    if _is_trusted_proxy_ip(peer):
        forwarded_for = connection.headers.get("x-forwarded-for")
        if forwarded_for:
            first_hop = _normalize_ip(forwarded_for.split(",")[0])
            if first_hop:
                return first_hop
        real_ip = _normalize_ip(connection.headers.get("x-real-ip"))
        if real_ip:
            return real_ip
    return _normalize_ip(peer) or "unknown"


def hash_identifier(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()[:24]


async def check_rate_limit(
    redis_client,
    *,
    scope: str,
    identifier: str,
    limit: int,
    window_seconds: int | None = None,
) -> tuple[bool, int]:
    """Increment a time-windowed counter in Redis. Raises 503 if Redis fails."""
    if not settings.rate_limit_enabled:
        return True, 0
    window = window_seconds if window_seconds is not None else settings.rate_limit_window_seconds
    if redis_client is None:
        raise HTTPException(
            status_code=503,
            detail="Rate limiting service is unavailable; please retry shortly",
            headers={"Retry-After": "5"},
        )
    redis_key = f"sa:rl:{scope}:{identifier}"
    try:
        async with redis_client.pipeline(transaction=True) as pipe:
            pipe.incr(redis_key)
            pipe.expire(redis_key, window, nx=True)
            pipe.ttl(redis_key)
            count, _, ttl = await pipe.execute()
        count = int(count)
        ttl_int = int(ttl) if ttl is not None else -1
        if ttl_int == -1:
            await redis_client.expire(redis_key, window)
            ttl_int = window
    except (RedisError, OSError, TimeoutError, ValueError) as exc:
        raise HTTPException(
            status_code=503,
            detail="Rate limiting service is unavailable; please retry shortly",
            headers={"Retry-After": "5"},
        ) from exc

    retry_after = max(1, ttl_int if ttl_int > 0 else window)
    return count <= limit, retry_after


async def enforce_rate_limit(
    redis_client,
    *,
    scope: str,
    identifier: str,
    limit: int,
    window_seconds: int | None = None,
) -> None:
    allowed, retry_after = await check_rate_limit(
        redis_client,
        scope=scope,
        identifier=identifier,
        limit=limit,
        window_seconds=window_seconds,
    )
    if not allowed:
        raise HTTPException(
            status_code=429,
            detail="Too many requests; please try again shortly",
            headers={"Retry-After": str(retry_after)},
        )


async def enforce_auth_rate_limits(request: Request, email: str | None = None) -> None:
    redis_client = getattr(request.app.state, "redis", None)
    ip = get_client_ip(request)
    await enforce_rate_limit(
        redis_client,
        scope="auth_ip",
        identifier=hash_identifier(ip),
        limit=settings.rate_limit_auth_per_ip,
    )
    if email:
        account_key = f"{ip}:{email.strip().lower()}"
        await enforce_rate_limit(
            redis_client,
            scope="auth_acct",
            identifier=hash_identifier(account_key),
            limit=settings.rate_limit_auth_per_account,
        )


async def enforce_user_rate_limit(request: Request, *, scope: str, user_id: str, limit: int) -> None:
    redis_client = getattr(request.app.state, "redis", None)
    await enforce_rate_limit(
        redis_client,
        scope=scope,
        identifier=hash_identifier(user_id),
        limit=limit,
    )
