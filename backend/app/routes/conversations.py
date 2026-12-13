import base64
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import and_, func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from app.db import get_db
from app.dependencies import current_user
from app.models import Conversation, ConversationMember, MessageEnvelope, User
from app.schemas import StartConversationRequest

router = APIRouter(prefix="/conversations", tags=["conversations"])


def direct_key(left: str, right: str) -> str:
    return "|".join(sorted((left, right)))


@router.get("")
async def list_conversations(user: User = Depends(current_user), db: AsyncSession = Depends(get_db)):
    own_member = aliased(ConversationMember)
    peer_member = aliased(ConversationMember)
    peer_user = aliased(User)
    last_message = select(MessageEnvelope.conversation_id.label("conversation_id"), func.max(MessageEnvelope.created_at).label("last_at")).group_by(MessageEnvelope.conversation_id).subquery()
    query = (select(Conversation.id, Conversation.created_at, peer_user.id.label("peer_id"), peer_user.display_name, peer_user.email, last_message.c.last_at)
        .join(own_member, own_member.conversation_id == Conversation.id)
        .join(peer_member, and_(peer_member.conversation_id == Conversation.id, peer_member.user_id != user.id))
        .join(peer_user, peer_user.id == peer_member.user_id)
        .outerjoin(last_message, last_message.c.conversation_id == Conversation.id)
        .where(own_member.user_id == user.id)
        .order_by(func.coalesce(last_message.c.last_at, Conversation.created_at).desc()))
    rows = (await db.execute(query)).all()
    return [{"id": row.id, "created_at": row.created_at, "contact": {"id": row.peer_id, "display_name": row.display_name, "email": row.email}, "last_message_at": row.last_at} for row in rows]


@router.post("", status_code=201)
async def start_conversation(body: StartConversationRequest, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)):
    email = str(body.email).lower()
    peer = (await db.execute(select(User).where(User.email == email, User.is_active.is_(True)))).scalar_one_or_none()
    if not peer:
        raise HTTPException(status_code=404, detail="No active SA Chat account found for that email")
    if peer.id == user.id:
        raise HTTPException(status_code=400, detail="You cannot start a chat with your own account")
    key = direct_key(user.id, peer.id)
    existing = (await db.execute(select(Conversation).where(Conversation.direct_key == key))).scalar_one_or_none()
    if existing:
        return {"id": existing.id, "created": False, "contact": {"id": peer.id, "display_name": peer.display_name, "email": peer.email}}
    conversation = Conversation(id=str(uuid4()), direct_key=key)
    db.add(conversation)
    db.add_all([ConversationMember(conversation_id=conversation.id, user_id=user.id), ConversationMember(conversation_id=conversation.id, user_id=peer.id)])
    try:
        await db.commit()
    except IntegrityError:
        await db.rollback()
        conversation = (await db.execute(select(Conversation).where(Conversation.direct_key == key))).scalar_one_or_none()
        if not conversation:
            raise HTTPException(status_code=409, detail="Could not start conversation")
        return {"id": conversation.id, "created": False, "contact": {"id": peer.id, "display_name": peer.display_name, "email": peer.email}}
    return {"id": conversation.id, "created": True, "contact": {"id": peer.id, "display_name": peer.display_name, "email": peer.email}}


@router.get("/{conversation_id}/messages")
async def conversation_messages(conversation_id: str, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)):
    member = await db.get(ConversationMember, (conversation_id, user.id))
    if not member:
        raise HTTPException(status_code=404, detail="Conversation not found")
    rows = (await db.execute(select(MessageEnvelope).where(MessageEnvelope.conversation_id == conversation_id).order_by(MessageEnvelope.created_at.desc()).limit(100))).scalars().all()
    rows.reverse()
    return [{"id": row.id, "conversation_id": row.conversation_id, "sender_id": row.sender_id, "client_message_id": row.client_message_id, "ciphertext": base64.b64encode(row.ciphertext).decode("ascii"), "created_at": row.created_at} for row in rows]
