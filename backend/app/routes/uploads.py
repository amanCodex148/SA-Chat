from pathlib import Path
from uuid import uuid4

import aiofiles
from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import FileResponse
from app.core.config import settings
from app.dependencies import current_user
from app.models import User

router = APIRouter(prefix="/files", tags=["encrypted files"])


@router.post("", status_code=201)
async def upload_ciphertext(request: Request, user: User = Depends(current_user)):
    if request.headers.get("content-type", "").split(";")[0].strip() != "application/octet-stream":
        raise HTTPException(status_code=415, detail="Upload ciphertext as application/octet-stream")
    target_dir = Path(settings.upload_dir) / user.id
    target_dir.mkdir(parents=True, exist_ok=True)
    file_id = str(uuid4())
    target = target_dir / file_id
    total = 0
    async with aiofiles.open(target, "wb") as output:
        async for chunk in request.stream():
            total += len(chunk)
            if total > settings.max_upload_bytes:
                await output.close()
                target.unlink(missing_ok=True)
                raise HTTPException(status_code=413, detail="File exceeds the upload size limit")
            await output.write(chunk)
    if total == 0:
        target.unlink(missing_ok=True)
        raise HTTPException(status_code=400, detail="Empty upload")
    return {"file_id": file_id, "size": total}


@router.get("/{file_id}")
async def download_ciphertext(file_id: str, user: User = Depends(current_user)):
    if not file_id.replace('-', '').isalnum() or len(file_id) != 36:
        raise HTTPException(status_code=404, detail="File not found")
    path = Path(settings.upload_dir) / user.id / file_id
    if not path.is_file():
        raise HTTPException(status_code=404, detail="File not found")
    return FileResponse(path, media_type="application/octet-stream", filename=file_id)
