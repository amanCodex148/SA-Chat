import hashlib
from pathlib import Path
from uuid import UUID, uuid4

import aiofiles
from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import FileResponse
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.db import get_db
from app.dependencies import current_user
from app.models import ConversationMember, StoredFile, User
from app.rate_limit import enforce_user_rate_limit
from app.schemas import SAFE_ID_PATTERN

router = APIRouter(prefix="/files", tags=["encrypted files"])


def _safe_file_path(owner_id: str, file_id: str) -> Path:
    base_dir = Path(settings.upload_dir).resolve()
    target = (base_dir / owner_id / file_id).resolve()
    if not target.is_relative_to(base_dir):
        raise HTTPException(status_code=404, detail="File not found")
    return target


async def _user_used_bytes(db: AsyncSession, user_id: str) -> int:
    used = (
        await db.execute(select(func.coalesce(func.sum(StoredFile.size_bytes), 0)).where(StoredFile.owner_id == user_id))
    ).scalar_one()
    return int(used or 0)


@router.post("", status_code=201)
async def upload_ciphertext(
    request: Request,
    conversation_id: str | None = Query(default=None, max_length=36),
    user: User = Depends(current_user),
    db: AsyncSession = Depends(get_db),
):
    await enforce_user_rate_limit(
        request,
        scope="uploads",
        user_id=user.id,
        limit=settings.rate_limit_uploads_per_user,
    )
    if request.headers.get("content-type", "").split(";")[0].strip() != "application/octet-stream":
        raise HTTPException(status_code=415, detail="Upload ciphertext as application/octet-stream")

    scoped_conversation_id: str | None = None
    if conversation_id is not None:
        cleaned_conversation = conversation_id.strip()
        if not SAFE_ID_PATTERN.match(cleaned_conversation):
            raise HTTPException(status_code=404, detail="Conversation not found")
        member = await db.get(ConversationMember, (cleaned_conversation, user.id))
        if not member:
            raise HTTPException(status_code=404, detail="Conversation not found")
        scoped_conversation_id = cleaned_conversation

    used_before = await _user_used_bytes(db, user.id)
    if used_before >= settings.user_storage_quota_bytes:
        raise HTTPException(status_code=413, detail="Per-user storage quota exceeded")

    raw_length = request.headers.get("content-length")
    if raw_length is not None:
        try:
            declared_size = int(raw_length)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail="Invalid Content-Length header") from exc
        if declared_size < 0:
            raise HTTPException(status_code=400, detail="Invalid Content-Length header")
        if declared_size > settings.max_upload_bytes:
            raise HTTPException(status_code=413, detail="File exceeds the upload size limit")
        if used_before + declared_size > settings.user_storage_quota_bytes:
            raise HTTPException(status_code=413, detail="Per-user storage quota exceeded")

    file_id = str(uuid4())
    target = _safe_file_path(user.id, file_id)
    target.parent.mkdir(parents=True, exist_ok=True)
    total = 0
    digest = hashlib.sha256()

    try:
        async with aiofiles.open(target, "wb") as output:
            async for chunk in request.stream():
                if not chunk:
                    continue
                total += len(chunk)
                if total > settings.max_upload_bytes:
                    await output.close()
                    target.unlink(missing_ok=True)
                    raise HTTPException(status_code=413, detail="File exceeds the upload size limit")
                if used_before + total > settings.user_storage_quota_bytes:
                    await output.close()
                    target.unlink(missing_ok=True)
                    raise HTTPException(status_code=413, detail="Per-user storage quota exceeded")
                digest.update(chunk)
                await output.write(chunk)
        if total == 0:
            target.unlink(missing_ok=True)
            raise HTTPException(status_code=400, detail="Empty upload")

        # Re-check storage quota under a per-user row lock before committing metadata.
        await db.execute(select(User.id).where(User.id == user.id).with_for_update())
        used_now = await _user_used_bytes(db, user.id)
        if used_now + total > settings.user_storage_quota_bytes:
            target.unlink(missing_ok=True)
            raise HTTPException(status_code=413, detail="Per-user storage quota exceeded")

        db.add(
            StoredFile(
                id=file_id,
                owner_id=user.id,
                conversation_id=scoped_conversation_id,
                size_bytes=total,
                sha256_hex=digest.hexdigest(),
            )
        )
        await db.commit()
    except HTTPException:
        raise
    except Exception:
        target.unlink(missing_ok=True)
        await db.rollback()
        raise

    return {
        "file_id": file_id,
        "size": total,
        "sha256": digest.hexdigest(),
        "conversation_id": scoped_conversation_id,
    }


@router.get("/{file_id}")
async def download_ciphertext(
    file_id: str,
    request: Request,
    user: User = Depends(current_user),
    db: AsyncSession = Depends(get_db),
):
    await enforce_user_rate_limit(
        request,
        scope="uploads",
        user_id=user.id,
        limit=settings.rate_limit_uploads_per_user,
    )
    try:
        canonical = str(UUID(file_id))
    except ValueError as exc:
        raise HTTPException(status_code=404, detail="File not found") from exc
    if canonical != file_id.lower():
        raise HTTPException(status_code=404, detail="File not found")
    if canonical != file_id.lower():
        raise HTTPException(status_code=404, detail="File not found")

    record = await db.get(StoredFile, canonical)
    if not record:
        raise HTTPException(status_code=404, detail="File not found")
    if record.owner_id != user.id:
        if not record.conversation_id:
            raise HTTPException(status_code=404, detail="File not found")
        member = await db.get(ConversationMember, (record.conversation_id, user.id))
        if not member:
            raise HTTPException(status_code=404, detail="File not found")

    path = _safe_file_path(record.owner_id, record.id)
    if not path.is_file():
        raise HTTPException(status_code=404, detail="File not found")

    return FileResponse(
        path,
        media_type="application/octet-stream",
        filename=f"{record.id}.bin",
        content_disposition_type="attachment",
        headers={
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "default-src 'none'; sandbox",
            "Cache-Control": "private, no-store",
        },
    )


@router.delete("/{file_id}", status_code=204)
async def delete_ciphertext(
    file_id: str,
    request: Request,
    user: User = Depends(current_user),
    db: AsyncSession = Depends(get_db),
):
    await enforce_user_rate_limit(
        request,
        scope="uploads",
        user_id=user.id,
        limit=settings.rate_limit_uploads_per_user,
    )
    try:
        canonical = str(UUID(file_id))
    except ValueError as exc:
        raise HTTPException(status_code=404, detail="File not found") from exc
    if canonical != file_id.lower():
        raise HTTPException(status_code=404, detail="File not found")
    record = await db.get(StoredFile, canonical)
    if not record or record.owner_id != user.id:
        raise HTTPException(status_code=404, detail="File not found")
    path = _safe_file_path(record.owner_id, record.id)
    await db.delete(record)
    await db.commit()
    path.unlink(missing_ok=True)
