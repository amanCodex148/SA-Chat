import asyncio
import base64
import binascii
import json
import logging
from datetime import datetime, timezone

import anyio
from fastapi import APIRouter, Depends, HTTPException, Request, WebSocket, WebSocketDisconnect
from pydantic import ValidationError
from redis.exceptions import RedisError
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.db import SessionLocal, get_db
from app.dependencies import authenticate_access_token, current_user
from app.models import ConversationMember, MessageEnvelope, User
from app.rate_limit import enforce_rate_limit, enforce_user_rate_limit, get_client_ip, hash_identifier
from app.schemas import EnvelopeRequest

router = APIRouter(tags=["messages"])
logger = logging.getLogger(__name__)


def _is_origin_allowed(websocket: WebSocket) -> bool:
    origin = websocket.headers.get("origin")
    if origin is None:
        return settings.environment != "production"
    normalized_origin = origin.strip().rstrip("/").lower()
    allowed = {candidate.strip().rstrip("/").lower() for candidate in settings.resolved_cors_origins}
    host = (websocket.headers.get("x-forwarded-host") or websocket.headers.get("host") or "").strip().lower()
    if host:
        proto = (websocket.headers.get("x-forwarded-proto") or "").strip().lower()
        scheme = "https" if proto == "https" or websocket.url.scheme == "wss" else "http"
        allowed.add(f"{scheme}://{host}")
        if settings.environment != "production":
            allowed.add(f"http://{host}")
            allowed.add(f"https://{host}")
    return normalized_origin in allowed


def _extract_ws_token(websocket: WebSocket) -> tuple[str | None, str | None]:
    auth_header = websocket.headers.get("authorization", "")
    if auth_header.lower().startswith("bearer "):
        token = auth_header[7:].strip()
        if token:
            return token, None
    raw_protocols = websocket.headers.get("sec-websocket-protocol", "")
    if raw_protocols:
        parts = [item.strip() for item in raw_protocols.split(",") if item.strip()]
        selected_subprotocol = "sa-chat" if "sa-chat" in parts else None
        for item in parts:
            if item.lower().startswith("bearer.") and len(item) > 7:
                return item[7:], selected_subprotocol
    return None, None


@router.get("/messages/inbox")
async def inbox(request: Request, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)):
    await enforce_user_rate_limit(
        request,
        scope="conversations",
        user_id=user.id,
        limit=settings.rate_limit_conversations_per_user,
    )
    rows = (
        await db.execute(
            select(MessageEnvelope)
            .where(MessageEnvelope.recipient_id == user.id)
            .order_by(MessageEnvelope.created_at.asc())
            .limit(100)
        )
    ).scalars().all()
    now = datetime.now(timezone.utc)
    for row in rows:
        if row.delivered_at is None:
            row.delivered_at = now
    await db.commit()
    return [
        {
            "message_id": row.id,
            "sender_id": row.sender_id,
            "client_message_id": row.client_message_id,
            "ciphertext": base64.b64encode(row.ciphertext).decode("ascii"),
            "created_at": row.created_at,
            "delivered_at": row.delivered_at,
        }
        for row in rows
    ]


@router.websocket("/ws")
async def message_socket(websocket: WebSocket):
    if not _is_origin_allowed(websocket):
        await websocket.close(code=1008)
        return

    redis_client = getattr(websocket.app.state, "redis", None)
    try:
        await enforce_rate_limit(
            redis_client,
            scope="ws_connect",
            identifier=hash_identifier(get_client_ip(websocket)),
            limit=settings.rate_limit_ws_connect_per_ip,
        )
    except HTTPException:
        await websocket.close(code=1008)
        return

    token, subprotocol = _extract_ws_token(websocket)
    if not token:
        await websocket.close(code=4401)
        return

    async with SessionLocal() as db:
        try:
            auth_ctx = await authenticate_access_token(token, db)
        except HTTPException as exc:
            logger.warning(
                "WebSocket authentication rejected: status=%s detail=%s",
                exc.status_code,
                exc.detail,
            )
            await websocket.close(code=4401)
            return
        user_id = auth_ctx.user.id

    if redis_client is None:
        await websocket.close(code=1013)
        return

    pubsub = redis_client.pubsub()
    try:
        await pubsub.subscribe(f"user:{user_id}")
    except (RedisError, OSError, TimeoutError):
        await pubsub.aclose()
        await websocket.close(code=1013)
        return

    await websocket.accept(subprotocol=subprotocol)
    await websocket.send_json({"type": "ready"})

    async def deliver():
        try:
            async for event in pubsub.listen():
                if event.get("type") == "message":
                    await websocket.send_text(event["data"])
        except (RedisError, OSError, TimeoutError) as exc:
            logger.warning("WebSocket Redis pubsub disconnected for user %s: %s", user_id, exc)
            try:
                await websocket.close(code=1013)
            except Exception:
                pass

    listener = asyncio.create_task(deliver())
    exiting_with_error = False
    try:
        while True:
            raw_text = await websocket.receive_text()
            if len(raw_text.encode("utf-8")) > settings.ws_max_frame_bytes:
                await websocket.send_json({"type": "error", "detail": "Payload exceeds maximum frame size"})
                continue
            try:
                raw = json.loads(raw_text)
            except ValueError:
                await websocket.send_json({"type": "error", "detail": "Malformed JSON frame"})
                continue
            if not isinstance(raw, dict) or raw.get("type") != "message":
                await websocket.send_json({"type": "error", "detail": "Unsupported event"})
                continue
            if not settings.messaging_enabled:
                await websocket.send_json({"type": "error", "detail": "Messaging is disabled until the audited client E2EE protocol is enabled"})
                continue

            try:
                await enforce_rate_limit(
                    redis_client,
                    scope="ws_msg",
                    identifier=hash_identifier(user_id),
                    limit=settings.rate_limit_ws_messages_per_user,
                )
            except HTTPException as exc:
                await websocket.send_json({"type": "error", "detail": exc.detail})
                continue

            try:
                envelope = EnvelopeRequest.model_validate(raw)
                ciphertext = base64.b64decode(envelope.ciphertext, validate=True)
                if len(ciphertext) < 16:
                    raise ValueError("Ciphertext is too short")
            except (ValidationError, ValueError, binascii.Error):
                await websocket.send_json({"type": "error", "detail": "Invalid ciphertext envelope"})
                continue

            async with SessionLocal() as db:
                sender_membership = await db.get(ConversationMember, (envelope.conversation_id, user_id))
                if not sender_membership:
                    await websocket.send_json({"type": "error", "detail": "Conversation not found"})
                    continue
                peer_membership = (
                    await db.execute(
                        select(ConversationMember).where(
                            ConversationMember.conversation_id == envelope.conversation_id,
                            ConversationMember.user_id != user_id,
                        )
                    )
                ).scalar_one_or_none()
                if not peer_membership:
                    await websocket.send_json({"type": "error", "detail": "Conversation not found"})
                    continue
                recipient = await db.get(User, peer_membership.user_id)
                if not recipient or not recipient.is_active:
                    await websocket.send_json({"type": "error", "detail": "Recipient unavailable"})
                    continue
                recipient_id = recipient.id

                row = MessageEnvelope(
                    sender_id=user_id,
                    recipient_id=recipient_id,
                    conversation_id=envelope.conversation_id,
                    client_message_id=envelope.client_message_id,
                    ciphertext=ciphertext,
                )
                db.add(row)
                try:
                    await db.commit()
                except IntegrityError:
                    await db.rollback()
                    existing = (
                        await db.execute(
                            select(MessageEnvelope).where(
                                MessageEnvelope.recipient_id == recipient_id,
                                MessageEnvelope.client_message_id == envelope.client_message_id,
                            )
                        )
                    ).scalar_one_or_none()
                    if (
                        existing
                        and existing.sender_id == user_id
                        and existing.conversation_id == envelope.conversation_id
                        and existing.ciphertext == ciphertext
                    ):
                        await websocket.send_json(
                            {
                                "type": "ack",
                                "client_message_id": envelope.client_message_id,
                                "message_id": existing.id,
                                "duplicate": True,
                            }
                        )
                        continue
                    await websocket.send_json({"type": "error", "detail": "Conflicting client_message_id"})
                    continue
                except Exception:
                    await db.rollback()
                    await websocket.send_json({"type": "error", "detail": "Message could not be queued"})
                    continue

                outgoing = json.dumps(
                    {
                        "type": "message",
                        "message_id": row.id,
                        "conversation_id": envelope.conversation_id,
                        "sender_id": user_id,
                        "client_message_id": row.client_message_id,
                        "ciphertext": envelope.ciphertext,
                        "created_at": datetime.now(timezone.utc).isoformat(),
                    }
                )
                try:
                    await redis_client.publish(f"user:{recipient_id}", outgoing)
                except (RedisError, OSError, TimeoutError):
                    pass
                await websocket.send_json(
                    {
                        "type": "ack",
                        "client_message_id": envelope.client_message_id,
                        "message_id": row.id,
                        "duplicate": False,
                    }
                )
    except WebSocketDisconnect:
        pass
    except BaseException:
        exiting_with_error = True
        raise
    finally:
        listener_error: Exception | None = None
        with anyio.CancelScope(shield=True):
            listener.cancel()
            try:
                await listener
            except asyncio.CancelledError:
                pass
            except WebSocketDisconnect:
                pass
            except Exception as exc:
                logger.exception("Unexpected error in WebSocket Redis pubsub listener")
                listener_error = exc
            finally:
                try:
                    await pubsub.unsubscribe(f"user:{user_id}")
                except (RedisError, OSError, TimeoutError):
                    pass
                finally:
                    await pubsub.aclose()
        if listener_error is not None and not exiting_with_error:
            raise listener_error
