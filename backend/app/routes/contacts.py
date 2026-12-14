from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import EmailStr
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.db import get_db
from app.dependencies import current_user
from app.models import User
from app.rate_limit import enforce_user_rate_limit

router = APIRouter(prefix="/contacts", tags=["contacts"])


@router.get("/search")
async def search_contact(
    request: Request,
    email: EmailStr = Query(..., max_length=320),
    user: User = Depends(current_user),
    db: AsyncSession = Depends(get_db),
):
    await enforce_user_rate_limit(
        request,
        scope="contacts_search",
        user_id=user.id,
        limit=settings.rate_limit_contacts_per_user,
    )
    normalized = str(email).strip().lower()
    contact = (
        await db.execute(
            select(User).where(
                User.email == normalized,
                User.id != user.id,
                User.is_active.is_(True),
                User.is_discoverable.is_(True),
            )
        )
    ).scalar_one_or_none()
    if not contact:
        raise HTTPException(status_code=404, detail="Contact not found or unavailable")
    return {"id": contact.id, "display_name": contact.display_name}
