import mimetypes
import re
import shutil
import time
import uuid
from pathlib import Path
from typing import Optional

from fastapi import HTTPException, Request
from fastapi.responses import FileResponse, StreamingResponse

from app.config import CHUNKS_DIR, ORIGINALS_DIR, THUMBS_DIR
from app.database import db_ctx

try:
    from PIL import Image, ImageOps
    HAS_PIL = True
except Exception:
    HAS_PIL = False

_SAFE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")
_AUDIO_EXTS = {".ogg", ".opus", ".mp3", ".m4a", ".wav", ".aac", ".weba"}


def save_chunk(upload_id: str, chunk_index: int, data: bytes) -> None:
    if not _SAFE_ID_RE.match(upload_id) or chunk_index < 0:
        raise HTTPException(status_code=400, detail="Gecersiz upload_id veya chunk_index")
    folder = CHUNKS_DIR / upload_id
    folder.mkdir(parents=True, exist_ok=True)
    part_path = folder / f"{chunk_index:06d}.part"
    part_path.write_bytes(data)


def _generate_thumbnail(original_path: Path, media_id: str) -> str:
    if not HAS_PIL:
        return ""
    try:
        with Image.open(original_path) as img:
            img = ImageOps.exif_transpose(img)
            img.thumbnail((720, 720))
            if img.mode not in ("RGB", "RGBA"):
                img = img.convert("RGB")
            thumb_path = THUMBS_DIR / f"{media_id}.webp"
            img.save(thumb_path, format="WEBP", quality=82, method=4)
            return str(thumb_path)
    except Exception:
        return ""


def complete_chunked_upload(
    upload_id: str,
    total_chunks: int,
    filename: str,
    mime_type: str,
    uploader_id: int,
) -> dict:
    if not _SAFE_ID_RE.match(upload_id) or total_chunks <= 0:
        raise HTTPException(status_code=400, detail="Gecersiz yukleme bilgisi")

    folder = CHUNKS_DIR / upload_id
    if not folder.exists():
        raise HTTPException(status_code=404, detail="Yukleme parcalari bulunamadi")

    part_files = [folder / f"{i:06d}.part" for i in range(total_chunks)]
    if any(not p.exists() for p in part_files):
        raise HTTPException(status_code=400, detail="Eksik parca var, tekrar deneyin")

    clean_name = Path(filename or "dosya").name
    ext = Path(clean_name).suffix.lower()
    raw_mime = (mime_type or "").split(";")[0].strip().lower()
    if not ext or len(ext) > 10:
        ext = mimetypes.guess_extension(raw_mime) or ""
    detected_mime = raw_mime or mimetypes.guess_type(clean_name)[0] or "application/octet-stream"

    # Sesli mesajlari ve tum ses dosyalarini audio olarak isaretle
    if clean_name.lower().startswith("voice_") or detected_mime.startswith("audio/") or ext in _AUDIO_EXTS:
        media_type = "audio"
        if not detected_mime.startswith("audio/"):
            detected_mime = "audio/webm" if ext == ".webm" else "audio/mp4"
    elif detected_mime.startswith("image/"):
        media_type = "image"
    elif detected_mime.startswith("video/"):
        media_type = "video"
    else:
        media_type = "file"

    media_id = uuid.uuid4().hex
    final_path = ORIGINALS_DIR / f"{media_id}{ext}"

    total_size = 0
    with final_path.open("wb") as out:
        for p in part_files:
            with p.open("rb") as src:
                shutil.copyfileobj(src, out, length=1024 * 512)
            total_size += p.stat().st_size

    shutil.rmtree(folder, ignore_errors=True)

    thumb_path = ""
    if media_type == "image":
        thumb_path = _generate_thumbnail(final_path, media_id)

    now = int(time.time())
    with db_ctx() as conn:
        conn.execute(
            """
            INSERT INTO media_files (id, uploader_id, filename, mime_type, media_type, size, original_path, thumb_path, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (media_id, uploader_id, clean_name, detected_mime, media_type, total_size, str(final_path), thumb_path, now),
        )

    return {
        "media_id": media_id,
        "filename": clean_name,
        "mime_type": detected_mime,
        "media_type": media_type,
        "size": total_size,
        "original_url": f"/api/media/original/{media_id}",
        "thumb_url": f"/api/media/thumb/{media_id}",
    }


def range_file_response(
    file_path: Path,
    mime_type: str,
    request: Request,
    download_name: Optional[str] = None,
):
    if not file_path.exists():
        raise HTTPException(status_code=404, detail="Dosya bulunamadi")

    file_size = file_path.stat().st_size
    headers = {
        "Accept-Ranges": "bytes",
        "Cache-Control": "public, max-age=604800",
    }
    if download_name:
        safe_name = re.sub(r'["\\\r\n]', "_", download_name)
        headers["Content-Disposition"] = f'attachment; filename="{safe_name}"'

    range_header = request.headers.get("range")
    if not range_header:
        return FileResponse(path=file_path, media_type=mime_type, headers=headers)

    m = re.match(r"bytes=(\d*)-(\d*)", range_header.strip())
    if not m:
        return FileResponse(path=file_path, media_type=mime_type, headers=headers)

    start_str, end_str = m.group(1), m.group(2)
    if start_str == "" and end_str == "":
        return FileResponse(path=file_path, media_type=mime_type, headers=headers)

    if start_str == "":
        suffix = int(end_str)
        start = max(0, file_size - suffix)
        end = file_size - 1
    else:
        start = int(start_str)
        end = int(end_str) if end_str else file_size - 1

    if start >= file_size or start > end:
        raise HTTPException(
            status_code=416,
            detail="Gecersiz byte araligi",
            headers={"Content-Range": f"bytes */{file_size}"},
        )
    end = min(end, file_size - 1)
    content_length = end - start + 1

    def file_iterator(chunk_size: int = 262144):
        with file_path.open("rb") as f:
            f.seek(start)
            remaining = content_length
            while remaining > 0:
                chunk = f.read(min(chunk_size, remaining))
                if not chunk:
                    break
                remaining -= len(chunk)
                yield chunk

    headers["Content-Range"] = f"bytes {start}-{end}/{file_size}"
    headers["Content-Length"] = str(content_length)
    return StreamingResponse(
        file_iterator(),
        status_code=206,
        media_type=mime_type,
        headers=headers,
    )
