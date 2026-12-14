import logging
import time
from contextlib import asynccontextmanager
from pathlib import Path
from uuid import uuid4

import redis.asyncio as redis
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from sqlalchemy import text

from app import db as app_db
from app.core.config import settings
from app.routes import auth, contacts, conversations, devices, messages, uploads


class _PayloadTooLargeError(Exception):
    pass


class RequestHardeningMiddleware:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        path = scope.get("path", "")
        method = scope.get("method", "GET").upper()
        is_upload_route = path.rstrip("/") == "/api/v1/files" and method == "POST"
        wrapped_receive = receive

        if not is_upload_route and method in {"POST", "PUT", "PATCH"}:
            headers = dict(scope.get("headers") or ())
            raw_length = headers.get(b"content-length")
            limit = settings.max_json_body_bytes
            if raw_length is not None:
                try:
                    if int(raw_length) > limit:
                        await JSONResponse(status_code=413, content={"detail": "Request payload exceeds limit"})(scope, receive, send)
                        return
                except ValueError:
                    await JSONResponse(status_code=400, content={"detail": "Invalid Content-Length header"})(scope, receive, send)
                    return

            received_bytes = 0

            async def limited_receive():
                nonlocal received_bytes
                message = await receive()
                if message.get("type") == "http.request":
                    received_bytes += len(message.get("body", b""))
                    if received_bytes > limit:
                        raise _PayloadTooLargeError()
                return message

            wrapped_receive = limited_receive

        sensitive_prefix = path.startswith(("/api/v1/auth", "/api/v1/messages", "/api/v1/files", "/api/v1/devices"))
        headers_dict = dict(scope.get("headers") or ())
        raw_req_id = headers_dict.get(b"x-request-id")
        request_id = raw_req_id.decode("ascii", errors="ignore").strip()[:64] if raw_req_id else ""
        if not request_id or not all(c.isalnum() or c in "-_." for c in request_id):
            request_id = str(uuid4())
        started = time.monotonic()
        response_status = 500

        async def send_with_headers(message):
            nonlocal response_status
            if message["type"] == "http.response.start":
                response_status = int(message.get("status", 500))
                headers_list = list(message.get("headers") or ())
                existing = {name.lower() for name, _ in headers_list}
                defaults = [
                    (b"x-content-type-options", b"nosniff"),
                    (b"x-frame-options", b"DENY"),
                    (b"referrer-policy", b"no-referrer"),
                    (b"x-request-id", request_id.encode("ascii")),
                ]
                if sensitive_prefix:
                    defaults.append((b"cache-control", b"private, no-store"))
                for name, value in defaults:
                    if name not in existing:
                        headers_list.append((name, value))
                message = {**message, "headers": headers_list}
            await send(message)

        try:
            await self.app(scope, wrapped_receive, send_with_headers)
        except _PayloadTooLargeError:
            response_status = 413
            response = JSONResponse(
                status_code=413,
                content={"detail": "Request payload exceeds limit"},
                headers={"X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "X-Request-ID": request_id},
            )
            await response(scope, receive, send)
        finally:
            duration_ms = round((time.monotonic() - started) * 1000.0, 2)
            logging.getLogger("sa_chat.access").info(
                "http_request method=%s path=%s status=%s duration_ms=%s request_id=%s",
                method,
                path,
                response_status,
                duration_ms,
                request_id,
            )


@asynccontextmanager
async def lifespan(app: FastAPI):
    if getattr(app.state, "redis", None) is None:
        app.state.redis = redis.from_url(settings.redis_url, decode_responses=True)
    try:
        yield
    finally:
        if getattr(app.state, "redis", None) is not None:
            await app.state.redis.aclose()
        await app_db.engine.dispose()


is_production = settings.environment == "production"

app = FastAPI(
    title=settings.app_name,
    version="0.1.0",
    lifespan=lifespan,
    docs_url=None if is_production else "/docs",
    redoc_url=None if is_production else "/redoc",
    openapi_url=None if is_production else "/openapi.json",
)
app.add_middleware(RequestHardeningMiddleware)
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.resolved_cors_origins,
    allow_credentials=True,
    allow_methods=["GET", "POST", "DELETE"],
    allow_headers=["Authorization", "Content-Type", "X-Invite-Token"],
)
app.include_router(auth.router, prefix="/api/v1")
app.include_router(contacts.router, prefix="/api/v1")
app.include_router(conversations.router, prefix="/api/v1")
app.include_router(devices.router, prefix="/api/v1")
app.include_router(uploads.router, prefix="/api/v1")
app.include_router(messages.router, prefix="/api/v1")


@app.get("/health")
async def health():
    try:
        async with app_db.engine.connect() as connection:
            await connection.execute(text("SELECT 1"))
    except Exception:
        return JSONResponse(status_code=503, content={"status": "unavailable", "service": "sa-chat-api"})
    return {"status": "ok", "service": "sa-chat-api"}


@app.get("/health/ready")
async def health_ready():
    checks = {"postgres": "unavailable", "redis": "unavailable", "uploads": "unavailable"}
    try:
        async with app_db.engine.connect() as connection:
            await connection.execute(text("SELECT 1"))
        checks["postgres"] = "ok"
    except Exception:
        pass

    redis_client = getattr(app.state, "redis", None)
    if redis_client is not None:
        try:
            await redis_client.ping()
            checks["redis"] = "ok"
        except Exception:
            pass

    try:
        upload_root = Path(settings.upload_dir)
        upload_root.mkdir(parents=True, exist_ok=True)
        if upload_root.is_dir():
            checks["uploads"] = "ok"
    except OSError:
        pass

    if all(state == "ok" for state in checks.values()):
        return {"status": "ok", "service": "sa-chat-api", "checks": checks}
    return JSONResponse(status_code=503, content={"status": "unavailable", "service": "sa-chat-api", "checks": checks})
