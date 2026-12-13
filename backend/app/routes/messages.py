import asyncio
import base64
import binascii
import json
from datetime import datetime, timezone

import redis.asyncio as redis
from fastapi import APIRouter, Depends, HTTPException, WebSocket, WebSocketDisconnect
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.db import SessionLocal, get_db
from app.dependencies import current_user
from app.models import ConversationMember, MessageEnvelope, User
from app.schemas import EnvelopeRequest
from app.security import decode_token

router = APIRouter(tags=["messages"])


@router.get("/messages/inbox")
async def inbox(user: User = Depends(current_user), db: AsyncSession = Depends(get_db)):
    rows = (await db.execute(select(MessageEnvelope).where(MessageEnvelope.recipient_id == user.id).order_by(MessageEnvelope.created_at.asc()).limit(100))).scalars().all()
    now = datetime.now(timezone.utc)
    for row in rows:
        if row.delivered_at is None:
            row.delivered_at = now
    await db.commit()
    return [{"message_id": row.id, "sender_id": row.sender_id, "client_message_id": row.client_message_id, "ciphertext": base64.b64encode(row.ciphertext).decode("ascii"), "created_at": row.created_at, "delivered_at": row.delivered_at} for row in rows]


@router.websocket("/ws")
async def message_socket(websocket: WebSocket):
    await websocket.accept()
    try:
        auth = await asyncio.wait_for(websocket.receive_json(), timeout=10)
        if not isinstance(auth, dict) or auth.get("type") != "auth" or not isinstance(auth.get("access_token"), str):
            await websocket.close(code=4401, reason="Authentication required")
            return
        payload = decode_token(auth["access_token"], "access")
    except (asyncio.TimeoutError, ValueError, TypeError, HTTPException):
        await websocket.close(code=4401, reason="Invalid authentication")
        return
    async with SessionLocal() as db:
        user = await db.get(User, payload["sub"])
        if not user or not user.is_active:
            await websocket.close(code=4401, reason="Account unavailable")
            return
        user_id = user.id

    client = redis.from_url(settings.redis_url, decode_responses=True)
    pubsub = client.pubsub()
    await pubsub.subscribe(f"user:{user_id}")
    await websocket.send_json({"type": "ready"})

    async def deliver():
        async for event in pubsub.listen():
            if event.get("type") == "message":
                await websocket.send_text(event["data"])

    listener = asyncio.create_task(deliver())
    try:
        while True:
            raw = await websocket.receive_json()
            if not isinstance(raw, dict) or raw.get("type") != "message":
                await websocket.send_json({"type": "error", "detail": "Unsupported event"})
                continue
            if not settings.messaging_enabled:
                await websocket.send_json({"type": "error", "detail": "Messaging is disabled until the audited client E2EE protocol is enabled"})
                continue
            try:
                envelope = EnvelopeRequest.model_validate(raw)
                ciphertext = base64.b64decode(envelope.ciphertext, validate=True)
                if len(ciphertext) < 16:
                    raise ValueError("Ciphertext is too short")
            except (ValueError, binascii.Error):
                await websocket.send_json({"type": "error", "detail": "Invalid ciphertext envelope"})
                continue
            async with SessionLocal() as db:
                sender_membership = await db.get(ConversationMember, (envelope.conversation_id, user_id))
                peer_membership = (await db.execute(select(ConversationMember).where(ConversationMember.conversation_id == envelope.conversation_id, ConversationMember.user_id != user_id))).scalar_one_or_none()
                if not sender_membership or not peer_membership:
                    await websocket.send_json({"type": "error", "detail": "Conversation not found"})
                    continue
                recipient = await db.get(User, peer_membership.user_id)
                if not recipient or not recipient.is_active:
                    await websocket.send_json({"type": "error", "detail": "Recipient unavailable"})
                    continue
                row = MessageEnvelope(sender_id=user_id, recipient_id=recipient.id, conversation_id=envelope.conversation_id, client_message_id=envelope.client_message_id, ciphertext=ciphertext)
                db.add(row)
                try:
                    await db.commit()
                except Exception:
                    await db.rollback()
                    await websocket.send_json({"type": "error", "detail": "Message could not be queued"})
                    continue
                outgoing = json.dumps({"type": "message", "message_id": row.id, "conversation_id": envelope.conversation_id, "sender_id": user_id, "client_message_id": row.client_message_id, "ciphertext": envelope.ciphertext, "created_at": datetime.now(timezone.utc).isoformat()})
                await client.publish(f"user:{recipient.id}", outgoing)
                await websocket.send_json({"type": "ack", "client_message_id": envelope.client_message_id, "message_id": row.id})
    except WebSocketDisconnect:
        pass
    finally:
        listener.cancel()
        await pubsub.unsubscribe(f"user:{user_id}")
        await pubsub.aclose()
        await client.aclose()
