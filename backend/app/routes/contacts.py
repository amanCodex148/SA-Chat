from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import EmailStr
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db import get_db
from app.dependencies import current_user
from app.models import User

router = APIRouter(prefix="/contacts", tags=["contacts"])


@router.get("/search")
async def search_contact(email: EmailStr = Query(...), user: User = Depends(current_user), db: AsyncSession = Depends(get_db)):
    normalized = str(email).lower()
    contact = (await db.execute(select(User).where(User.email == normalized, User.id != user.id, User.is_active.is_(True)))).scalar_one_or_none()
    if not contact:
        raise HTTPException(status_code=404, detail="No active SA Chat account found for that email")
    return {"id": contact.id, "display_name": contact.display_name, "email": contact.email}
