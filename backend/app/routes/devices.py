import base64
import binascii

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db import get_db
from app.dependencies import current_user
from app.models import Device, User
from app.schemas import DeviceRequest

router = APIRouter(prefix="/devices", tags=["devices"])


def decode_key(value: str) -> bytes:
    try:
        raw = base64.b64decode(value, validate=True)
        if len(raw) < 16:
            raise ValueError("key too short")
        return raw
    except (ValueError, binascii.Error) as exc:
        raise HTTPException(status_code=422, detail="Keys must be base64 encoded bytes") from exc


@router.post("", status_code=201)
async def register_device(body: DeviceRequest, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)):
    device = Device(user_id=user.id, label=body.label.strip(), identity_key=decode_key(body.identity_key), signed_prekey=decode_key(body.signed_prekey))
    db.add(device)
    await db.commit()
    return {"id": device.id, "label": device.label, "created_at": device.created_at}


@router.get("")
async def list_devices(user: User = Depends(current_user), db: AsyncSession = Depends(get_db)):
    devices = (await db.execute(select(Device).where(Device.user_id == user.id, Device.revoked.is_(False)))).scalars().all()
    return [{"id": row.id, "label": row.label, "identity_key": base64.b64encode(row.identity_key).decode(), "signed_prekey": base64.b64encode(row.signed_prekey).decode(), "created_at": row.created_at} for row in devices]


@router.delete("/{device_id}", status_code=204)
async def revoke_device(device_id: str, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)):
    device = await db.get(Device, device_id)
    if not device or device.user_id != user.id:
        raise HTTPException(status_code=404, detail="Device not found")
    device.revoked = True
    await db.commit()
