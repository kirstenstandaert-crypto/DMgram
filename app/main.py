import mimetypes
import os
import io
import asyncio
import time
import uuid
from contextlib import asynccontextmanager
from pathlib import Path
from typing import List, Optional

from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, Query, Request, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, HTMLResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from app.auth import create_token, hash_password, verify_password, verify_token
from app.config import AUDIO_DIR, AVATARS_DIR, BASE_DIR, DB_PATH, LYRICS_DIR, NOTE_TTL_SECONDS, ORIGINALS_DIR, STORY_TTL_SECONDS, STICKERS_DIR, THUMBS_DIR
from app.database import db_ctx, init_db
from app.media import complete_chunked_upload, range_file_response, save_chunk
from app.music import format_track_row, get_cached_track, prepare_track, search_songs
from app.ws import manager
from app.bot import bot_router, ensure_botfather, handle_bot_incoming_dm, handle_bot_incoming_group


def _dm_chat_key(u1: int, u2: int) -> str:
    a, b = sorted((int(u1), int(u2)))
    return f"dm:{a}:{b}"


def _group_chat_key(gid: int) -> str:
    return f"group:{int(gid)}"


def _dir_size(path: Path) -> int:
    if not path.exists():
        return 0
    return sum(p.stat().st_size for p in path.rglob("*") if p.is_file())


async def _delayed_delete_media(media_id: str, delay_sec: int = 35):
    await asyncio.sleep(delay_sec)
    try:
        with db_ctx() as conn:
            m = conn.execute("SELECT original_path, thumb_path FROM media_files WHERE id = ?", (media_id,)).fetchone()
            if m:
                for fp in (m["original_path"], m["thumb_path"]):
                    if fp and Path(fp).exists():
                        Path(fp).unlink(missing_ok=True)
                conn.execute("DELETE FROM media_files WHERE id = ?", (media_id,))
    except Exception:
        pass


async def _cleanup_loop():
    while True:
        try:
            now = int(time.time())
            with db_ctx() as conn:
                conn.execute("DELETE FROM notes WHERE expires_at <= ?", (now,))
                expired = conn.execute("SELECT id, media_id FROM stories WHERE expires_at <= ?", (now,)).fetchall()
                if expired:
                    conn.execute("DELETE FROM stories WHERE expires_at <= ?", (now,))
                    for row in expired:
                        mid = row["media_id"]
                        used_dm = conn.execute("SELECT 1 FROM messages WHERE media_id = ? LIMIT 1", (mid,)).fetchone()
                        used_grp = conn.execute("SELECT 1 FROM group_messages WHERE media_id = ? LIMIT 1", (mid,)).fetchone()
                        used_st = conn.execute("SELECT 1 FROM stories WHERE media_id = ? LIMIT 1", (mid,)).fetchone()
                        if not used_dm and not used_grp and not used_st:
                            m = conn.execute("SELECT original_path, thumb_path FROM media_files WHERE id = ?", (mid,)).fetchone()
                            if m:
                                for fp in (m["original_path"], m["thumb_path"]):
                                    if fp and Path(fp).exists():
                                        Path(fp).unlink(missing_ok=True)
                                conn.execute("DELETE FROM media_files WHERE id = ?", (mid,))
        except Exception:
            pass
        await asyncio.sleep(21600)


@asynccontextmanager
async def lifespan(app: FastAPI):
    init_db()
    ensure_botfather()
    task = asyncio.create_task(_cleanup_loop())
    try:
        yield
    finally:
        task.cancel()


app = FastAPI(title="DMGram", lifespan=lifespan)
app.mount("/static", StaticFiles(directory=str(BASE_DIR / "static")), name="static")
app.include_router(bot_router)


# ---------- Yardimcilar ----------
def _serialize_user(row, include_song: bool = True) -> dict:
    u = {
        "id": row["id"],
        "username": row["username"],
        "display_name": row["display_name"],
        "bio": row["bio"] or "",
        "avatar_url": row["avatar_url"] or "",
        "role": row["role"],
        "is_bot": bool(row["is_bot"]) if ("is_bot" in row.keys() and row["is_bot"]) else False,
        "online": manager.is_online(row["id"]),
        "listening": manager.get_listening(row["id"]),
        "last_seen": row["last_seen"] or 0,
        "pinned_song_id": row["pinned_song_id"],
        "pinned_song_start": row["pinned_song_start"] or 0,
        "pinned_song": None,
    }
    if include_song and row["pinned_song_id"]:
        u["pinned_song"] = get_cached_track(row["pinned_song_id"])
    return u


def _get_token_user(authorization: Optional[str] = Header(default=None), token: Optional[str] = Query(default=None)):
    raw = token
    if not raw and authorization and authorization.lower().startswith("bearer "):
        raw = authorization.split(" ", 1)[1].strip()
    payload = verify_token(raw or "")
    if not payload:
        raise HTTPException(status_code=401, detail="Oturum gecersiz veya suresi dolmus")
    with db_ctx() as conn:
        user = conn.execute("SELECT * FROM users WHERE id = ?", (payload["uid"],)).fetchone()
    if not user:
        raise HTTPException(status_code=401, detail="Kullanici bulunamadi")
    return user


def _require_admin(user=Depends(_get_token_user)):
    if user["role"] != "admin":
        raise HTTPException(status_code=403, detail="Bu islem icin admin yetkisi gerekir")
    return user


def _serialize_sticker(conn, sticker_id) -> Optional[dict]:
    if not sticker_id:
        return None
    r = conn.execute("SELECT * FROM stickers WHERE id = ?", (sticker_id,)).fetchone()
    if not r:
        return None
    return {
        "id": r["id"],
        "name": r["name"] or "",
        "creator_id": r["creator_id"],
        "image_url": f"/api/media/sticker/{r['filename']}",
    }


def _serialize_media_row(m) -> Optional[dict]:
    if not m:
        return None
    return {
        "media_id": m["id"],
        "filename": m["filename"],
        "mime_type": m["mime_type"],
        "media_type": m["media_type"],
        "size": m["size"],
        "original_url": f"/api/media/original/{m['id']}",
        "thumb_url": f"/api/media/thumb/{m['id']}",
    }


def _serialize_message(conn, row) -> dict:
    media = None
    if row["media_id"] and not (row["view_once"] and row["view_once_opened"]):
        m = conn.execute("SELECT * FROM media_files WHERE id = ?", (row["media_id"],)).fetchone()
        media = _serialize_media_row(m)
    song = get_cached_track(row["song_id"]) if row["song_id"] else None
    reply_preview = None
    if row["reply_to_id"]:
        r = conn.execute(
            """
            SELECT m.id, m.text, m.media_id, m.song_id, u.display_name
            FROM messages m JOIN users u ON u.id = m.sender_id
            WHERE m.id = ?
            """,
            (row["reply_to_id"],),
        ).fetchone()
        if r:
            reply_preview = {
                "id": r["id"],
                "sender_name": r["display_name"],
                "text": r["text"] or ("Sarki" if r["song_id"] else ("Medya" if r["media_id"] else "Cikartma")),
            }
    reacts = conn.execute("SELECT user_id, emoji FROM message_reactions WHERE message_id = ?", (row["id"],)).fetchall()
    return {
        "id": row["id"],
        "sender_id": row["sender_id"],
        "receiver_id": row["receiver_id"],
        "text": row["text"] or "",
        "media": media,
        "song": song,
        "song_start": row["song_start"] or 0,
        "sticker": _serialize_sticker(conn, row["sticker_id"]) if ("sticker_id" in row.keys() and row["sticker_id"]) else None,
        "view_once": bool(row["view_once"]),
        "view_once_opened": bool(row["view_once_opened"]),
        "reply_to": reply_preview,
        "context_type": row["context_type"],
        "context_text": row["context_text"],
        "is_read": bool(row["is_read"]),
        "edited_at": row["edited_at"] or 0,
        "created_at": row["created_at"],
        "reactions": [{"user_id": x["user_id"], "emoji": x["emoji"]} for x in reacts],
    }


def _serialize_group_message(conn, row) -> dict:
    media = None
    if row["media_id"] and not (row["view_once"] and row["view_once_opened"]):
        m = conn.execute("SELECT * FROM media_files WHERE id = ?", (row["media_id"],)).fetchone()
        media = _serialize_media_row(m)
    song = get_cached_track(row["song_id"]) if row["song_id"] else None
    sender = conn.execute("SELECT display_name, username, avatar_url FROM users WHERE id = ?", (row["sender_id"],)).fetchone()
    reply_preview = None
    if row["reply_to_id"]:
        r = conn.execute(
            """
            SELECT gm.id, gm.text, gm.media_id, gm.song_id, u.display_name
            FROM group_messages gm JOIN users u ON u.id = gm.sender_id
            WHERE gm.id = ?
            """,
            (row["reply_to_id"],),
        ).fetchone()
        if r:
            reply_preview = {
                "id": r["id"],
                "sender_name": r["display_name"],
                "text": r["text"] or ("Sarki" if r["song_id"] else ("Medya" if r["media_id"] else "Cikartma")),
            }
    reacts = conn.execute("SELECT user_id, emoji FROM group_message_reactions WHERE message_id = ?", (row["id"],)).fetchall()
    return {
        "id": row["id"],
        "group_id": row["group_id"],
        "sender_id": row["sender_id"],
        "sender_name": sender["display_name"] if sender else "Kullanici",
        "sender_avatar": (sender["avatar_url"] or "") if sender else "",
        "text": row["text"] or "",
        "media": media,
        "song": song,
        "song_start": row["song_start"] or 0,
        "sticker": _serialize_sticker(conn, row["sticker_id"]) if ("sticker_id" in row.keys() and row["sticker_id"]) else None,
        "view_once": bool(row["view_once"]),
        "view_once_opened": bool(row["view_once_opened"]),
        "reply_to": reply_preview,
        "edited_at": row["edited_at"] or 0,
        "created_at": row["created_at"],
        "reactions": [{"user_id": x["user_id"], "emoji": x["emoji"]} for x in reacts],
    }


def _group_member_ids(conn, group_id: int) -> List[int]:
    return [r["user_id"] for r in conn.execute("SELECT user_id FROM group_members WHERE group_id = ?", (group_id,)).fetchall()]


def _chat_participants(conn, chat_key: str, current_uid: int) -> List[int]:
    if chat_key.startswith("dm:"):
        parts = chat_key.split(":")
        if len(parts) == 3 and parts[1].isdigit() and parts[2].isdigit():
            u1, u2 = int(parts[1]), int(parts[2])
            if current_uid in (u1, u2):
                return [u1, u2]
    elif chat_key.startswith("group:"):
        gid_str = chat_key.split(":", 1)[1]
        if gid_str.isdigit():
            mids = _group_member_ids(conn, int(gid_str))
            if current_uid in mids:
                return mids
    return []


# ---------- Ana Sayfa, Service Worker & Saglik ----------
@app.get("/", response_class=HTMLResponse)
async def index():
    return FileResponse(BASE_DIR / "templates" / "index.html")


@app.get("/sw.js")
async def service_worker():
    return FileResponse(
        BASE_DIR / "static" / "sw.js",
        media_type="application/javascript",
        headers={"Service-Worker-Allowed": "/", "Cache-Control": "no-cache"},
    )


@app.get("/health")
async def health():
    return {"ok": True}


# ---------- Giris ----------
class LoginIn(BaseModel):
    username: str
    password: str


@app.post("/api/auth/login")
async def login(body: LoginIn):
    uname = body.username.strip().lower()
    with db_ctx() as conn:
        user = conn.execute("SELECT * FROM users WHERE lower(username) = ?", (uname,)).fetchone()
    if not user or not verify_password(body.password, user["password_hash"]):
        raise HTTPException(status_code=401, detail="Kullanici adi veya sifre hatali")
    tok = create_token(user["id"], user["role"])
    return {"token": tok, "user": _serialize_user(user)}


@app.get("/api/auth/me")
async def me(user=Depends(_get_token_user)):
    return {"user": _serialize_user(user)}


# ---------- Admin Paneli + Depolama & Yedekleme ----------
class AdminCreateUserIn(BaseModel):
    username: str
    password: str
    display_name: str
    role: str = "user"


class AdminResetPassIn(BaseModel):
    password: str


@app.get("/api/admin/users")
async def admin_list_users(admin=Depends(_require_admin)):
    with db_ctx() as conn:
        rows = conn.execute("SELECT * FROM users ORDER BY id ASC").fetchall()
    return {"users": [_serialize_user(r, include_song=False) for r in rows]}


@app.post("/api/admin/users")
async def admin_create_user(body: AdminCreateUserIn, admin=Depends(_require_admin)):
    uname = body.username.strip().lower()
    if len(uname) < 2 or " " in uname:
        raise HTTPException(status_code=400, detail="Gecersiz kullanici adi")
    if len(body.password) < 4:
        raise HTTPException(status_code=400, detail="Sifre en az 4 karakter olmali")
    role = "admin" if body.role == "admin" else "user"
    now = int(time.time())
    try:
        with db_ctx() as conn:
            cur = conn.execute(
                "INSERT INTO users (username, password_hash, display_name, role, last_seen, created_at) VALUES (?, ?, ?, ?, ?, ?)",
                (uname, hash_password(body.password), body.display_name.strip() or uname, role, now, now),
            )
            row = conn.execute("SELECT * FROM users WHERE id = ?", (cur.lastrowid,)).fetchone()
    except Exception:
        raise HTTPException(status_code=409, detail="Bu kullanici adi zaten kayitli")
    return {"user": _serialize_user(row, include_song=False)}


@app.post("/api/admin/users/{user_id}/password")
async def admin_reset_password(user_id: int, body: AdminResetPassIn, admin=Depends(_require_admin)):
    if len(body.password) < 4:
        raise HTTPException(status_code=400, detail="Sifre en az 4 karakter olmali")
    with db_ctx() as conn:
        cur = conn.execute("UPDATE users SET password_hash = ? WHERE id = ?", (hash_password(body.password), user_id))
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Kullanici bulunamadi")
    return {"ok": True}


@app.delete("/api/admin/users/{user_id}")
async def admin_delete_user(user_id: int, admin=Depends(_require_admin)):
    if user_id == admin["id"]:
        raise HTTPException(status_code=400, detail="Kendi admin hesabini silemezsin")
    with db_ctx() as conn:
        cur = conn.execute("DELETE FROM users WHERE id = ?", (user_id,))
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Kullanici bulunamadi")
    return {"ok": True}


@app.get("/api/admin/storage")
async def admin_storage(admin=Depends(_require_admin)):
    audio_b = _dir_size(AUDIO_DIR) + _dir_size(LYRICS_DIR)
    media_b = _dir_size(ORIGINALS_DIR) + _dir_size(THUMBS_DIR) + _dir_size(AVATARS_DIR)
    db_b = DB_PATH.stat().st_size if DB_PATH.exists() else 0
    with db_ctx() as conn:
        track_cnt = conn.execute("SELECT COUNT(*) AS c FROM tracks").fetchone()["c"]
        user_cnt = conn.execute("SELECT COUNT(*) AS c FROM users").fetchone()["c"]
    return {
        "audio_bytes": audio_b,
        "media_bytes": media_b,
        "db_bytes": db_b,
        "total_bytes": audio_b + media_b + db_b,
        "track_count": track_cnt,
        "user_count": user_cnt,
    }


@app.post("/api/admin/cleanup-audio")
async def admin_cleanup_audio(admin=Depends(_require_admin)):
    cutoff = int(time.time()) - 30 * 86400
    removed = 0
    with db_ctx() as conn:
        old_rows = conn.execute("SELECT video_id, file_path, lrc_path FROM tracks WHERE created_at < ?", (cutoff,)).fetchall()
        for r in old_rows:
            for fp in (r["file_path"], r["lrc_path"]):
                if fp and Path(fp).exists():
                    Path(fp).unlink(missing_ok=True)
            conn.execute("DELETE FROM tracks WHERE video_id = ?", (r["video_id"],))
            removed += 1
    return {"removed": removed}


@app.get("/api/admin/backup-db")
async def admin_backup_db(admin=Depends(_require_admin)):
    if not DB_PATH.exists():
        raise HTTPException(status_code=404, detail="Veritabani bulunamadi")
    return FileResponse(DB_PATH, media_type="application/octet-stream", filename="dmgram_backup.db")


# ---------- Kullanicilar, Tam Profil & Yakin Arkadaslar ----------
class ProfileUpdateIn(BaseModel):
    display_name: str
    bio: str = ""
    pinned_song_id: Optional[str] = None
    pinned_song_start: int = 0


class CloseFriendToggleIn(BaseModel):
    friend_id: int


@app.get("/api/users")
async def list_users(user=Depends(_get_token_user)):
    with db_ctx() as conn:
        rows = conn.execute("SELECT * FROM users ORDER BY display_name ASC").fetchall()
    return {"users": [_serialize_user(r, include_song=False) for r in rows]}


@app.get("/api/users/{user_id}")
async def get_user_profile(user_id: int, user=Depends(_get_token_user)):
    now = int(time.time())
    with db_ctx() as conn:
        row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Kullanici bulunamadi")
        has_story = bool(
            conn.execute(
                """
                SELECT 1 FROM stories s
                WHERE s.user_id = ? AND s.expires_at > ?
                  AND (s.is_close_friends = 0 OR s.user_id = ?
                       OR EXISTS(SELECT 1 FROM close_friends cf WHERE cf.user_id = s.user_id AND cf.friend_id = ?))
                LIMIT 1
                """,
                (user_id, now, user["id"], user["id"]),
            ).fetchone()
        )
        group_count = conn.execute("SELECT COUNT(*) AS c FROM group_members WHERE user_id = ?", (user_id,)).fetchone()["c"]
        is_cf = bool(
            conn.execute("SELECT 1 FROM close_friends WHERE user_id = ? AND friend_id = ?", (user["id"], user_id)).fetchone()
        )
    data = _serialize_user(row, include_song=True)
    data["has_active_story"] = has_story
    data["group_count"] = group_count
    data["is_close_friend"] = is_cf
    return {"user": data}


@app.get("/api/users/{user_id}/shared-media")
async def get_shared_media(user_id: int, user=Depends(_get_token_user)):
    with db_ctx() as conn:
        if user_id == user["id"]:
            rows = conn.execute(
                "SELECT mf.* FROM media_files mf WHERE mf.uploader_id = ? AND mf.media_type IN ('image', 'video') ORDER BY mf.created_at DESC LIMIT 60",
                (user["id"],),
            ).fetchall()
        else:
            rows = conn.execute(
                """
                SELECT mf.* FROM messages m
                JOIN media_files mf ON mf.id = m.media_id
                WHERE ((m.sender_id = ? AND m.receiver_id = ?) OR (m.sender_id = ? AND m.receiver_id = ?))
                  AND m.view_once = 0 AND mf.media_type IN ('image', 'video')
                ORDER BY m.id DESC LIMIT 60
                """,
                (user["id"], user_id, user_id, user["id"]),
            ).fetchall()
    return {"media": [_serialize_media_row(r) for r in rows]}


@app.get("/api/close-friends")
async def get_close_friends(user=Depends(_get_token_user)):
    with db_ctx() as conn:
        ids = [r["friend_id"] for r in conn.execute("SELECT friend_id FROM close_friends WHERE user_id = ?", (user["id"],)).fetchall()]
    return {"friend_ids": ids}


@app.post("/api/close-friends/toggle")
async def toggle_close_friend(body: CloseFriendToggleIn, user=Depends(_get_token_user)):
    if body.friend_id == user["id"]:
        raise HTTPException(status_code=400, detail="Kendini ekleyemezsin")
    with db_ctx() as conn:
        exists = conn.execute("SELECT 1 FROM close_friends WHERE user_id = ? AND friend_id = ?", (user["id"], body.friend_id)).fetchone()
        if exists:
            conn.execute("DELETE FROM close_friends WHERE user_id = ? AND friend_id = ?", (user["id"], body.friend_id))
            added = False
        else:
            conn.execute("INSERT OR IGNORE INTO close_friends (user_id, friend_id) VALUES (?, ?)", (user["id"], body.friend_id))
            added = True
    return {"added": added}


@app.put("/api/profile")
async def update_profile(body: ProfileUpdateIn, user=Depends(_get_token_user)):
    name = body.display_name.strip() or user["username"]
    bio = (body.bio or "")[:160]
    with db_ctx() as conn:
        conn.execute(
            "UPDATE users SET display_name = ?, bio = ?, pinned_song_id = ?, pinned_song_start = ? WHERE id = ?",
            (name, bio, body.pinned_song_id or None, max(0, int(body.pinned_song_start or 0)), user["id"]),
        )
        row = conn.execute("SELECT * FROM users WHERE id = ?", (user["id"],)).fetchone()
    return {"user": _serialize_user(row)}


def _list_user_avatars(conn, user_id: int) -> list:
    rows = conn.execute(
        "SELECT * FROM user_avatars WHERE user_id = ? ORDER BY id DESC LIMIT 30",
        (user_id,),
    ).fetchall()
    u = conn.execute("SELECT avatar_url FROM users WHERE id = ?", (user_id,)).fetchone()
    curr_url = (u["avatar_url"] or "") if u else ""
    items = []
    for r in rows:
        url = f"/api/media/avatar/{r['filename']}"
        items.append(
            {
                "id": r["id"],
                "url": url,
                "media_type": r["media_type"],
                "mime_type": r["mime_type"],
                "is_primary": url == curr_url,
                "created_at": r["created_at"],
            }
        )
    if curr_url and not any(x["url"] == curr_url for x in items):
        is_vid = curr_url.lower().endswith((".mp4", ".webm", ".mov", ".m4v"))
        items.insert(0, {"id": 0, "url": curr_url, "media_type": "video" if is_vid else "image", "mime_type": "", "is_primary": True, "created_at": 0})
    return items


@app.get("/api/users/{user_id}/avatars")
async def get_user_avatars(user_id: int, user=Depends(_get_token_user)):
    with db_ctx() as conn:
        return {"avatars": _list_user_avatars(conn, user_id)}


@app.post("/api/profile/avatar")
async def upload_avatar(file: UploadFile = File(...), user=Depends(_get_token_user)):
    ctype = (file.content_type or "").split(";")[0].strip().lower()
    raw_ext = Path(file.filename or "").suffix.lower()
    is_vid = ctype.startswith("video/") or raw_ext in (".mp4", ".webm", ".mov", ".m4v")
    is_img = ctype.startswith("image/") or raw_ext in (".jpg", ".jpeg", ".png", ".webp", ".gif")
    if not is_vid and not is_img:
        raise HTTPException(status_code=400, detail="Sadece fotograf veya video yuklenebilir")

    raw = await file.read()
    max_mb = 25 if is_vid else 10
    if not raw or len(raw) > max_mb * 1024 * 1024:
        raise HTTPException(status_code=400, detail=f"Dosya boyutu {max_mb} MB altinda olmali")

    ext = raw_ext or (".mp4" if is_vid else ".jpg")
    mime = ctype or ("video/mp4" if is_vid else "image/jpeg")
    mtype = "video" if is_vid else "image"
    fname = f"u{user['id']}_{uuid.uuid4().hex[:8]}{ext}"
    dest = AVATARS_DIR / fname
    dest.write_bytes(raw)

    url = f"/api/media/avatar/{fname}"
    now = int(time.time())
    with db_ctx() as conn:
        conn.execute(
            "INSERT INTO user_avatars (user_id, filename, media_type, mime_type, created_at) VALUES (?, ?, ?, ?, ?)",
            (user["id"], fname, mtype, mime, now),
        )
        conn.execute("UPDATE users SET avatar_url = ? WHERE id = ?", (url, user["id"]))
        row = conn.execute("SELECT * FROM users WHERE id = ?", (user["id"],)).fetchone()
        avatars = _list_user_avatars(conn, user["id"])
    return {"user": _serialize_user(row), "avatars": avatars}


@app.post("/api/profile/avatars/{avatar_id}/primary")
async def set_primary_avatar(avatar_id: int, user=Depends(_get_token_user)):
    with db_ctx() as conn:
        r = conn.execute("SELECT * FROM user_avatars WHERE id = ? AND user_id = ?", (avatar_id, user["id"])).fetchone()
        if not r:
            raise HTTPException(status_code=404, detail="Profil medyasi bulunamadi")
        url = f"/api/media/avatar/{r['filename']}"
        conn.execute("UPDATE users SET avatar_url = ? WHERE id = ?", (url, user["id"]))
        row = conn.execute("SELECT * FROM users WHERE id = ?", (user["id"],)).fetchone()
        avatars = _list_user_avatars(conn, user["id"])
    return {"user": _serialize_user(row), "avatars": avatars}


@app.delete("/api/profile/avatars/{avatar_id}")
async def delete_profile_avatar(avatar_id: int, user=Depends(_get_token_user)):
    with db_ctx() as conn:
        r = conn.execute("SELECT * FROM user_avatars WHERE id = ? AND user_id = ?", (avatar_id, user["id"])).fetchone()
        if not r:
            raise HTTPException(status_code=404, detail="Profil medyasi bulunamadi")
        del_url = f"/api/media/avatar/{r['filename']}"
        conn.execute("DELETE FROM user_avatars WHERE id = ?", (avatar_id,))
        u = conn.execute("SELECT avatar_url FROM users WHERE id = ?", (user["id"],)).fetchone()
        if u and u["avatar_url"] == del_url:
            nxt = conn.execute(
                "SELECT filename FROM user_avatars WHERE user_id = ? ORDER BY id DESC LIMIT 1",
                (user["id"],),
            ).fetchone()
            new_url = f"/api/media/avatar/{nxt['filename']}" if nxt else ""
            conn.execute("UPDATE users SET avatar_url = ? WHERE id = ?", (new_url, user["id"]))
        row = conn.execute("SELECT * FROM users WHERE id = ?", (user["id"],)).fetchone()
        avatars = _list_user_avatars(conn, user["id"])
    p = AVATARS_DIR / r["filename"]
    if p.exists():
        p.unlink(missing_ok=True)
    return {"user": _serialize_user(row), "avatars": avatars}


@app.get("/api/media/avatar/{filename}")
async def get_avatar(filename: str, request: Request):
    p = AVATARS_DIR / Path(filename).name
    if not p.exists():
        raise HTTPException(status_code=404, detail="Avatar bulunamadi")
    mime = mimetypes.guess_type(str(p))[0] or ("video/mp4" if p.suffix.lower() in (".mp4", ".mov", ".m4v") else "application/octet-stream")
    return range_file_response(p, mime, request)


# ---------- Muzik ----------
class PrepareTrackIn(BaseModel):
    video_id: str
    title: str = ""
    artist: str = ""
    duration: int = 0
    thumbnail: str = ""


@app.get("/api/music/cached")
async def music_cached(user=Depends(_get_token_user)):
    with db_ctx() as conn:
        rows = conn.execute("SELECT * FROM tracks ORDER BY created_at DESC LIMIT 50").fetchall()
    return {"tracks": [format_track_row(r) for r in rows]}


@app.get("/api/music/search")
async def music_search(q: str = Query(..., min_length=1), user=Depends(_get_token_user)):
    return {"results": await search_songs(q)}


@app.post("/api/music/prepare")
async def music_prepare(body: PrepareTrackIn, user=Depends(_get_token_user)):
    try:
        track = await prepare_track(body.video_id, body.title, body.artist, body.duration, body.thumbnail)
        return {"track": track}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Sarki hazirlanamadi: {e}")


@app.get("/api/music/track/{video_id}")
async def music_track(video_id: str, user=Depends(_get_token_user)):
    t = get_cached_track(video_id)
    if not t:
        raise HTTPException(status_code=404, detail="Sarki onbellekte yok")
    return {"track": t}


@app.get("/api/music/stream/{video_id}")
async def music_stream(video_id: str, request: Request):
    with db_ctx() as conn:
        row = conn.execute("SELECT * FROM tracks WHERE video_id = ?", (video_id,)).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Sarki bulunamadi")
    fp = Path(row["file_path"])
    if not fp.exists():
        await prepare_track(video_id, row["title"], row["artist"], row["duration"], row["thumbnail"])
        with db_ctx() as conn:
            row = conn.execute("SELECT file_path, mime_type FROM tracks WHERE video_id = ?", (video_id,)).fetchone()
        fp = Path(row["file_path"])
    return range_file_response(fp, row["mime_type"], request)


# ---------- Kayipsiz Medya ----------
class CompleteUploadIn(BaseModel):
    upload_id: str
    total_chunks: int
    filename: str
    mime_type: str = "application/octet-stream"


@app.post("/api/media/chunk")
async def upload_media_chunk(
    upload_id: str = Form(...),
    chunk_index: int = Form(...),
    chunk: UploadFile = File(...),
    user=Depends(_get_token_user),
):
    save_chunk(upload_id, chunk_index, await chunk.read())
    return {"ok": True, "chunk_index": chunk_index}


@app.post("/api/media/complete")
async def complete_media_upload(body: CompleteUploadIn, user=Depends(_get_token_user)):
    return complete_chunked_upload(body.upload_id, body.total_chunks, body.filename, body.mime_type, user["id"])


@app.get("/api/media/original/{media_id}")
async def get_media_original(media_id: str, request: Request, download: int = 0):
    with db_ctx() as conn:
        row = conn.execute("SELECT * FROM media_files WHERE id = ?", (media_id,)).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Medya bulunamadi")
    return range_file_response(Path(row["original_path"]), row["mime_type"], request, download_name=(row["filename"] if download else None))


@app.get("/api/media/thumb/{media_id}")
async def get_media_thumb(media_id: str, request: Request):
    with db_ctx() as conn:
        row = conn.execute("SELECT * FROM media_files WHERE id = ?", (media_id,)).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Medya bulunamadi")
    if row["thumb_path"] and Path(row["thumb_path"]).exists():
        return FileResponse(Path(row["thumb_path"]), media_type="image/webp", headers={"Cache-Control": "public, max-age=604800"})
    return range_file_response(Path(row["original_path"]), row["mime_type"], request)


# ---------- Notlar ----------
class NoteIn(BaseModel):
    text: str = ""
    song_id: Optional[str] = None
    song_start: int = 0
    sticker_id: Optional[int] = None


@app.get("/api/notes")
async def get_notes(user=Depends(_get_token_user)):
    now = int(time.time())
    with db_ctx() as conn:
        rows = conn.execute(
            """
            SELECT n.*, u.username, u.display_name, u.avatar_url
            FROM notes n JOIN users u ON u.id = n.user_id
            WHERE n.expires_at > ?
            ORDER BY CASE WHEN n.user_id = ? THEN 0 ELSE 1 END, n.created_at DESC
            """,
            (now, user["id"]),
        ).fetchall()
    return {
        "notes": [
            {
                "user_id": r["user_id"],
                "username": r["username"],
                "display_name": r["display_name"],
                "avatar_url": r["avatar_url"] or "",
                "text": r["text"] or "",
                "song_start": r["song_start"] or 0,
                "song": get_cached_track(r["song_id"]) if r["song_id"] else None,
                "created_at": r["created_at"],
                "expires_at": r["expires_at"],
            }
            for r in rows
        ]
    }


@app.post("/api/notes")
async def set_note(body: NoteIn, user=Depends(_get_token_user)):
    txt = (body.text or "").strip()[:80]
    if not txt and not body.song_id:
        raise HTTPException(status_code=400, detail="Not yazisi veya sarki eklemelisin")
    now = int(time.time())
    with db_ctx() as conn:
        conn.execute(
            """
            INSERT INTO notes (user_id, text, song_id, song_start, created_at, expires_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(user_id) DO UPDATE SET
                text=excluded.text, song_id=excluded.song_id, song_start=excluded.song_start,
                created_at=excluded.created_at, expires_at=excluded.expires_at
            """,
            (user["id"], txt, body.song_id or None, max(0, int(body.song_start or 0)), now, now + NOTE_TTL_SECONDS),
        )
    await manager.broadcast({"type": "note_updated", "user_id": user["id"]})
    return {"ok": True}


@app.delete("/api/notes")
async def delete_note(user=Depends(_get_token_user)):
    with db_ctx() as conn:
        conn.execute("DELETE FROM notes WHERE user_id = ?", (user["id"],))
    await manager.broadcast({"type": "note_updated", "user_id": user["id"]})
    return {"ok": True}


# ---------- Hikayeler ----------
class StoryIn(BaseModel):
    media_id: str
    caption: str = ""
    overlay_text: str = ""
    song_id: Optional[str] = None
    song_start: int = 0
    lyrics_style: str = "classic"
    lyrics_pos: str = "bottom"
    is_close_friends: bool = False
    poll_question: str = ""
    poll_a: str = ""
    poll_b: str = ""


class PollVoteIn(BaseModel):
    choice: str


@app.get("/api/stories")
async def get_stories(user=Depends(_get_token_user)):
    now = int(time.time())
    with db_ctx() as conn:
        rows = conn.execute(
            """
            SELECT s.*, u.username, u.display_name, u.avatar_url,
                   m.media_type, m.filename, m.mime_type,
                   (SELECT COUNT(*) FROM story_views sv WHERE sv.story_id = s.id) AS views_count,
                   (SELECT COUNT(*) FROM story_likes sl WHERE sl.story_id = s.id) AS likes_count,
                   EXISTS(SELECT 1 FROM story_likes sl WHERE sl.story_id = s.id AND sl.user_id = ?) AS liked,
                   EXISTS(SELECT 1 FROM story_views sv WHERE sv.story_id = s.id AND sv.viewer_id = ?) AS viewed
            FROM stories s
            JOIN users u ON u.id = s.user_id
            JOIN media_files m ON m.id = s.media_id
            WHERE s.expires_at > ?
              AND (s.is_close_friends = 0 OR s.user_id = ?
                   OR EXISTS(SELECT 1 FROM close_friends cf WHERE cf.user_id = s.user_id AND cf.friend_id = ?))
            ORDER BY s.created_at ASC
            """,
            (user["id"], user["id"], now, user["id"], user["id"]),
        ).fetchall()

        grouped = {}
        for r in rows:
            uid = r["user_id"]
            if uid not in grouped:
                grouped[uid] = {
                    "user_id": uid,
                    "username": r["username"],
                    "display_name": r["display_name"],
                    "avatar_url": r["avatar_url"] or "",
                    "has_unseen": False,
                    "has_close_friends": False,
                    "stories": [],
                }
            viewed = bool(r["viewed"]) or uid == user["id"]
            if not viewed:
                grouped[uid]["has_unseen"] = True
            if r["is_close_friends"]:
                grouped[uid]["has_close_friends"] = True

            poll_obj = None
            p = conn.execute("SELECT * FROM story_polls WHERE story_id = ?", (r["id"],)).fetchone()
            if p:
                va = conn.execute("SELECT COUNT(*) AS c FROM story_poll_votes WHERE story_id = ? AND choice = 'A'", (r["id"],)).fetchone()["c"]
                vb = conn.execute("SELECT COUNT(*) AS c FROM story_poll_votes WHERE story_id = ? AND choice = 'B'", (r["id"],)).fetchone()["c"]
                my_v = conn.execute("SELECT choice FROM story_poll_votes WHERE story_id = ? AND user_id = ?", (r["id"], user["id"])).fetchone()
                poll_obj = {"question": p["question"], "opt_a": p["opt_a"], "opt_b": p["opt_b"], "votes_a": va, "votes_b": vb, "my_choice": my_v["choice"] if my_v else None}

            grouped[uid]["stories"].append(
                {
                    "id": r["id"],
                    "user_id": uid,
                    "media_id": r["media_id"],
                    "media_type": r["media_type"],
                    "original_url": f"/api/media/original/{r['media_id']}",
                    "thumb_url": f"/api/media/thumb/{r['media_id']}",
                    "caption": r["caption"] or "",
                    "overlay_text": r["overlay_text"] or "",
                    "song_start": r["song_start"] or 0,
                    "lyrics_style": r["lyrics_style"] or "classic",
                    "lyrics_pos": r["lyrics_pos"] or "bottom",
                    "is_close_friends": bool(r["is_close_friends"]),
                    "song": get_cached_track(r["song_id"]) if r["song_id"] else None,
                    "poll": poll_obj,
                    "views_count": r["views_count"],
                    "likes_count": r["likes_count"],
                    "liked": bool(r["liked"]),
                    "viewed": viewed,
                    "created_at": r["created_at"],
                }
            )

    result = list(grouped.values())
    result.sort(key=lambda g: (0 if g["user_id"] == user["id"] else 1, 0 if g["has_unseen"] else 1))
    return {"groups": result}


@app.post("/api/stories")
async def create_story(body: StoryIn, user=Depends(_get_token_user)):
    now = int(time.time())
    style = body.lyrics_style if body.lyrics_style in ("classic", "typewriter", "poster", "card", "hidden") else "classic"
    pos = body.lyrics_pos if body.lyrics_pos in ("top", "center", "bottom") else "bottom"
    with db_ctx() as conn:
        if not conn.execute("SELECT 1 FROM media_files WHERE id = ?", (body.media_id,)).fetchone():
            raise HTTPException(status_code=404, detail="Medya bulunamadi")
        cur = conn.execute(
            """
            INSERT INTO stories (user_id, media_id, caption, overlay_text, song_id, song_start, lyrics_style, lyrics_pos, is_close_friends, created_at, expires_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (user["id"], body.media_id, (body.caption or "")[:200], (body.overlay_text or "")[:120], body.song_id or None, max(0, int(body.song_start or 0)), style, pos, 1 if body.is_close_friends else 0, now, now + STORY_TTL_SECONDS),
        )
        pq = (body.poll_question or "").strip()[:100]
        if pq:
            conn.execute(
                "INSERT INTO story_polls (story_id, question, opt_a, opt_b) VALUES (?, ?, ?, ?)",
                (cur.lastrowid, pq, (body.poll_a or "Evet").strip()[:40] or "Evet", (body.poll_b or "Hayir").strip()[:40] or "Hayir"),
            )
    await manager.broadcast({"type": "story_updated", "user_id": user["id"]})
    return {"ok": True}


@app.post("/api/stories/{story_id}/view")
async def mark_story_viewed(story_id: int, user=Depends(_get_token_user)):
    with db_ctx() as conn:
        s = conn.execute("SELECT user_id FROM stories WHERE id = ?", (story_id,)).fetchone()
        if not s:
            raise HTTPException(status_code=404, detail="Hikaye bulunamadi")
        if s["user_id"] != user["id"]:
            conn.execute("INSERT OR IGNORE INTO story_views (story_id, viewer_id, viewed_at) VALUES (?, ?, ?)", (story_id, user["id"], int(time.time())))
    return {"ok": True}


@app.post("/api/stories/{story_id}/like")
async def toggle_story_like(story_id: int, user=Depends(_get_token_user)):
    with db_ctx() as conn:
        if not conn.execute("SELECT 1 FROM stories WHERE id = ?", (story_id,)).fetchone():
            raise HTTPException(status_code=404, detail="Hikaye bulunamadi")
        exists = conn.execute("SELECT 1 FROM story_likes WHERE story_id = ? AND user_id = ?", (story_id, user["id"])).fetchone()
        if exists:
            conn.execute("DELETE FROM story_likes WHERE story_id = ? AND user_id = ?", (story_id, user["id"]))
            liked = False
        else:
            conn.execute("INSERT INTO story_likes (story_id, user_id, created_at) VALUES (?, ?, ?)", (story_id, user["id"], int(time.time())))
            liked = True
        cnt = conn.execute("SELECT COUNT(*) AS c FROM story_likes WHERE story_id = ?", (story_id,)).fetchone()["c"]
    return {"liked": liked, "likes_count": cnt}


@app.post("/api/stories/{story_id}/vote")
async def vote_story_poll(story_id: int, body: PollVoteIn, user=Depends(_get_token_user)):
    choice = body.choice.upper()
    if choice not in ("A", "B"):
        raise HTTPException(status_code=400, detail="Gecersiz secenek")
    with db_ctx() as conn:
        if not conn.execute("SELECT 1 FROM story_polls WHERE story_id = ?", (story_id,)).fetchone():
            raise HTTPException(status_code=404, detail="Anket bulunamadi")
        conn.execute(
            "INSERT INTO story_poll_votes (story_id, user_id, choice) VALUES (?, ?, ?) ON CONFLICT(story_id, user_id) DO UPDATE SET choice=excluded.choice",
            (story_id, user["id"], choice),
        )
        va = conn.execute("SELECT COUNT(*) AS c FROM story_poll_votes WHERE story_id = ? AND choice = 'A'", (story_id,)).fetchone()["c"]
        vb = conn.execute("SELECT COUNT(*) AS c FROM story_poll_votes WHERE story_id = ? AND choice = 'B'", (story_id,)).fetchone()["c"]
    return {"votes_a": va, "votes_b": vb, "my_choice": choice}


@app.get("/api/stories/{story_id}/viewers")
async def story_viewers(story_id: int, user=Depends(_get_token_user)):
    with db_ctx() as conn:
        s = conn.execute("SELECT user_id FROM stories WHERE id = ?", (story_id,)).fetchone()
        if not s:
            raise HTTPException(status_code=404, detail="Hikaye bulunamadi")
        if s["user_id"] != user["id"] and user["role"] != "admin":
            raise HTTPException(status_code=403, detail="Sadece hikaye sahibi gorebilir")
        rows = conn.execute(
            """
            SELECT u.id, u.username, u.display_name, u.avatar_url, sv.viewed_at,
                   EXISTS(SELECT 1 FROM story_likes sl WHERE sl.story_id = sv.story_id AND sl.user_id = u.id) AS liked
            FROM story_views sv JOIN users u ON u.id = sv.viewer_id
            WHERE sv.story_id = ?
            ORDER BY sv.viewed_at DESC
            """,
            (story_id,),
        ).fetchall()
    return {"viewers": [dict(r) for r in rows]}


@app.delete("/api/stories/{story_id}")
async def delete_story(story_id: int, user=Depends(_get_token_user)):
    with db_ctx() as conn:
        s = conn.execute("SELECT user_id FROM stories WHERE id = ?", (story_id,)).fetchone()
        if not s:
            raise HTTPException(status_code=404, detail="Hikaye bulunamadi")
        if s["user_id"] != user["id"] and user["role"] != "admin":
            raise HTTPException(status_code=403, detail="Yetkin yok")
        conn.execute("DELETE FROM stories WHERE id = ?", (story_id,))
    await manager.broadcast({"type": "story_updated", "user_id": user["id"]})
    return {"ok": True}


# ---------- Sohbet Listesi (Sadece Konustuklarim + Gruplarim) ----------
@app.get("/api/conversations")
async def get_conversations(user=Depends(_get_token_user)):
    me_id = user["id"]
    items = []
    with db_ctx() as conn:
        dm_rows = conn.execute(
            """
            SELECT u.*,
                   lm.text AS last_text,
                   lm.media_id AS last_media_id,
                   lm.song_id AS last_song_id,
                   lm.sticker_id AS last_sticker_id,
                   lm.view_once AS last_view_once,
                   lm.sender_id AS last_sender_id,
                   lm.created_at AS last_time,
                   (SELECT COUNT(*) FROM messages m2 WHERE m2.sender_id = u.id AND m2.receiver_id = ? AND m2.is_read = 0) AS unread
            FROM users u
            JOIN (
                SELECT CASE WHEN sender_id = ? THEN receiver_id ELSE sender_id END AS peer_id, MAX(id) AS max_msg_id
                FROM messages WHERE sender_id = ? OR receiver_id = ?
                GROUP BY peer_id
            ) conv ON conv.peer_id = u.id
            JOIN messages lm ON lm.id = conv.max_msg_id
            """,
            (me_id, me_id, me_id, me_id),
        ).fetchall()

        for r in dm_rows:
            prefix = "Sen: " if r["last_sender_id"] == me_id else ""
            if r["last_text"]:
                preview = prefix + r["last_text"]
            elif r["last_song_id"]:
                preview = prefix + "♪ Sarki paylasti"
            elif r["last_sticker_id"]:
                preview = prefix + "Cikartma gonderdi"
            elif r["last_view_once"]:
                preview = prefix + "Tek seferlik fotograf"
            elif r["last_media_id"]:
                m = conn.execute("SELECT media_type FROM media_files WHERE id = ?", (r["last_media_id"],)).fetchone()
                mtype = m["media_type"] if m else "file"
                preview = prefix + ("Sesli mesaj" if mtype == "audio" else "Medya gonderdi")
            else:
                preview = ""
            items.append(
                {
                    "kind": "dm",
                    "id": r["id"],
                    "peer": _serialize_user(r, include_song=False),
                    "last_message": preview,
                    "last_time": r["last_time"] or 0,
                    "unread": r["unread"] or 0,
                }
            )

        grp_rows = conn.execute(
            """
            SELECT g.*, (SELECT COUNT(*) FROM group_members gm2 WHERE gm2.group_id = g.id) AS member_count
            FROM groups g JOIN group_members gm ON gm.group_id = g.id
            WHERE gm.user_id = ?
            """,
            (me_id,),
        ).fetchall()

        for g in grp_rows:
            lm = conn.execute(
                "SELECT m.*, u.display_name AS sender_name FROM group_messages m JOIN users u ON u.id = m.sender_id WHERE m.group_id = ? ORDER BY m.id DESC LIMIT 1",
                (g["id"],),
            ).fetchone()
            if lm:
                who = "Sen" if lm["sender_id"] == me_id else lm["sender_name"]
                if lm["text"]:
                    body = lm["text"]
                elif lm["song_id"]:
                    body = "♪ Sarki paylasti"
                elif lm["sticker_id"]:
                    body = "Cikartma gonderdi"
                elif lm["view_once"]:
                    body = "Tek seferlik fotograf"
                elif lm["media_id"]:
                    m = conn.execute("SELECT media_type FROM media_files WHERE id = ?", (lm["media_id"],)).fetchone()
                    body = "Sesli mesaj" if (m and m["media_type"] == "audio") else "Medya gonderdi"
                else:
                    body = ""
                preview = f"{who}: {body}"
                last_ts = lm["created_at"]
            else:
                preview = f"Grup olusturuldu • {g['member_count']} uye"
                last_ts = g["created_at"]
            items.append(
                {
                    "kind": "group",
                    "id": g["id"],
                    "group": {"id": g["id"], "name": g["name"], "avatar_url": g["avatar_url"] or "", "creator_id": g["creator_id"], "member_count": g["member_count"]},
                    "last_message": preview,
                    "last_time": last_ts,
                    "unread": 0,
                }
            )

    items.sort(key=lambda x: x["last_time"], reverse=True)
    return {"conversations": items}


# ---------- Ortak Sohbet Ozellikleri: Tema, Calma Listesi & Jam ----------
class ThemeIn(BaseModel):
    color: str


class PlaylistAddIn(BaseModel):
    video_id: str


@app.get("/api/chats/{chat_key}/theme")
async def get_chat_theme(chat_key: str, user=Depends(_get_token_user)):
    with db_ctx() as conn:
        if not _chat_participants(conn, chat_key, user["id"]):
            raise HTTPException(status_code=403, detail="Yetkin yok")
        row = conn.execute("SELECT color FROM chat_themes WHERE chat_key = ?", (chat_key,)).fetchone()
    return {"color": row["color"] if row else "#3797F0"}


@app.put("/api/chats/{chat_key}/theme")
async def set_chat_theme(chat_key: str, body: ThemeIn, user=Depends(_get_token_user)):
    color = body.color.strip()
    if not color.startswith("#") or len(color) != 7:
        raise HTTPException(status_code=400, detail="Gecersiz renk")
    with db_ctx() as conn:
        participants = _chat_participants(conn, chat_key, user["id"])
        if not participants:
            raise HTTPException(status_code=403, detail="Yetkin yok")
        conn.execute(
            "INSERT INTO chat_themes (chat_key, color) VALUES (?, ?) ON CONFLICT(chat_key) DO UPDATE SET color=excluded.color",
            (chat_key, color),
        )
    for uid in participants:
        await manager.send_to_user(uid, {"type": "theme_updated", "chat_key": chat_key, "color": color})
    return {"color": color}


@app.get("/api/chats/{chat_key}/playlist")
async def get_chat_playlist(chat_key: str, user=Depends(_get_token_user)):
    with db_ctx() as conn:
        if not _chat_participants(conn, chat_key, user["id"]):
            raise HTTPException(status_code=403, detail="Yetkin yok")
        rows = conn.execute(
            """
            SELECT cp.video_id, cp.created_at, u.display_name AS added_by_name
            FROM chat_playlist cp JOIN users u ON u.id = cp.added_by
            WHERE cp.chat_key = ?
            ORDER BY cp.id DESC LIMIT 60
            """,
            (chat_key,),
        ).fetchall()
    tracks = []
    for r in rows:
        t = get_cached_track(r["video_id"])
        if t:
            item = dict(t)
            item["added_by_name"] = r["added_by_name"]
            tracks.append(item)
    return {"tracks": tracks}


@app.post("/api/chats/{chat_key}/playlist")
async def add_chat_playlist(chat_key: str, body: PlaylistAddIn, user=Depends(_get_token_user)):
    with db_ctx() as conn:
        participants = _chat_participants(conn, chat_key, user["id"])
        if not participants:
            raise HTTPException(status_code=403, detail="Yetkin yok")
        conn.execute(
            "INSERT OR IGNORE INTO chat_playlist (chat_key, video_id, added_by, created_at) VALUES (?, ?, ?, ?)",
            (chat_key, body.video_id, user["id"], int(time.time())),
        )
    for uid in participants:
        await manager.send_to_user(uid, {"type": "playlist_updated", "chat_key": chat_key})
    return {"ok": True}


@app.delete("/api/chats/{chat_key}/playlist/{video_id}")
async def remove_chat_playlist(chat_key: str, video_id: str, user=Depends(_get_token_user)):
    with db_ctx() as conn:
        participants = _chat_participants(conn, chat_key, user["id"])
        if not participants:
            raise HTTPException(status_code=403, detail="Yetkin yok")
        conn.execute("DELETE FROM chat_playlist WHERE chat_key = ? AND video_id = ?", (chat_key, video_id))
    for uid in participants:
        await manager.send_to_user(uid, {"type": "playlist_updated", "chat_key": chat_key})
    return {"ok": True}


@app.get("/api/chats/{chat_key}/jam")
async def get_chat_jam(chat_key: str, user=Depends(_get_token_user)):
    with db_ctx() as conn:
        if not _chat_participants(conn, chat_key, user["id"]):
            raise HTTPException(status_code=403, detail="Yetkin yok")
    room = manager.jam_rooms.get(chat_key)
    if not room:
        return {"jam": None}
    pos = room["position"]
    if room["is_playing"]:
        pos += max(0.0, time.time() - room["updated_at"])
    return {"jam": {**room, "position": round(pos, 2)}}


# ---------- Birebir DM Mesajlar ----------
class SendMessageIn(BaseModel):
    sticker_id: Optional[int] = None
    text: str = ""
    media_id: Optional[str] = None
    song_id: Optional[str] = None
    song_start: int = 0
    view_once: bool = False
    reply_to_id: Optional[int] = None
    context_type: Optional[str] = None
    context_text: Optional[str] = None


class EditMessageIn(BaseModel):
    text: str


class ReactIn(BaseModel):
    emoji: str


@app.get("/api/messages/{peer_id}")
async def get_messages(peer_id: int, limit: int = 80, user=Depends(_get_token_user)):
    me_id = user["id"]
    with db_ctx() as conn:
        rows = conn.execute(
            "SELECT * FROM messages WHERE (sender_id = ? AND receiver_id = ?) OR (sender_id = ? AND receiver_id = ?) ORDER BY id DESC LIMIT ?",
            (me_id, peer_id, peer_id, me_id, min(limit, 200)),
        ).fetchall()
        msgs = [_serialize_message(conn, r) for r in reversed(rows)]
    return {"messages": msgs}


@app.post("/api/messages/{peer_id}")
async def send_message(peer_id: int, body: SendMessageIn, user=Depends(_get_token_user)):
    txt = (body.text or "").strip()
    if not txt and not body.media_id and not body.song_id and not body.sticker_id:
        raise HTTPException(status_code=400, detail="Bos mesaj gonderilemez")
    now = int(time.time())
    with db_ctx() as conn:
        if not conn.execute("SELECT 1 FROM users WHERE id = ?", (peer_id,)).fetchone():
            raise HTTPException(status_code=404, detail="Alici bulunamadi")
        cur = conn.execute(
            """
            INSERT INTO messages (sender_id, receiver_id, text, media_id, song_id, song_start, sticker_id, view_once, reply_to_id, context_type, context_text, is_read, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
            """,
            (user["id"], peer_id, txt, body.media_id or None, body.song_id or None, max(0, int(body.song_start or 0)), body.sticker_id or None, 1 if body.view_once else 0, body.reply_to_id, body.context_type, body.context_text, now),
        )
        if body.song_id:
            ck = _dm_chat_key(user["id"], peer_id)
            conn.execute("INSERT OR IGNORE INTO chat_playlist (chat_key, video_id, added_by, created_at) VALUES (?, ?, ?, ?)", (ck, body.song_id, user["id"], now))
        row = conn.execute("SELECT * FROM messages WHERE id = ?", (cur.lastrowid,)).fetchone()
        msg = _serialize_message(conn, row)

    event = {"type": "new_message", "message": msg}
    await manager.send_to_user(peer_id, event)
    await manager.send_to_user(user["id"], event)
    asyncio.create_task(handle_bot_incoming_dm(peer_id, user, msg))
    return {"message": msg}


@app.put("/api/messages/{msg_id}")
async def edit_message(msg_id: int, body: EditMessageIn, user=Depends(_get_token_user)):
    txt = body.text.strip()
    if not txt:
        raise HTTPException(status_code=400, detail="Bos mesaj olamaz")
    now = int(time.time())
    with db_ctx() as conn:
        m = conn.execute("SELECT * FROM messages WHERE id = ?", (msg_id,)).fetchone()
        if not m:
            raise HTTPException(status_code=404, detail="Mesaj bulunamadi")
        if m["sender_id"] != user["id"]:
            raise HTTPException(status_code=403, detail="Sadece kendi mesajini duzenleyebilirsin")
        conn.execute("UPDATE messages SET text = ?, edited_at = ? WHERE id = ?", (txt, now, msg_id))
        updated = _serialize_message(conn, conn.execute("SELECT * FROM messages WHERE id = ?", (msg_id,)).fetchone())
    ev = {"type": "message_updated", "message": updated}
    await manager.send_to_user(m["sender_id"], ev)
    await manager.send_to_user(m["receiver_id"], ev)
    return {"message": updated}


@app.delete("/api/messages/{msg_id}")
async def delete_message(msg_id: int, user=Depends(_get_token_user)):
    with db_ctx() as conn:
        m = conn.execute("SELECT sender_id, receiver_id FROM messages WHERE id = ?", (msg_id,)).fetchone()
        if not m:
            raise HTTPException(status_code=404, detail="Mesaj bulunamadi")
        if user["id"] not in (m["sender_id"], m["receiver_id"]) and user["role"] != "admin":
            raise HTTPException(status_code=403, detail="Yetkin yok")
        conn.execute("DELETE FROM messages WHERE id = ?", (msg_id,))
    ev = {"type": "message_deleted", "message_id": msg_id}
    await manager.send_to_user(m["sender_id"], ev)
    await manager.send_to_user(m["receiver_id"], ev)
    return {"ok": True}


@app.post("/api/messages/{msg_id}/open-once")
async def open_once_dm(msg_id: int, user=Depends(_get_token_user)):
    with db_ctx() as conn:
        m = conn.execute("SELECT * FROM messages WHERE id = ?", (msg_id,)).fetchone()
        if not m or not m["view_once"] or not m["media_id"]:
            raise HTTPException(status_code=404, detail="Tek seferlik fotograf bulunamadi")
        if user["id"] not in (m["sender_id"], m["receiver_id"]):
            raise HTTPException(status_code=403, detail="Yetkin yok")
        if m["view_once_opened"]:
            raise HTTPException(status_code=410, detail="Bu fotograf zaten acildi")
        mf = conn.execute("SELECT * FROM media_files WHERE id = ?", (m["media_id"],)).fetchone()
        if not mf:
            raise HTTPException(status_code=410, detail="Dosya silinmis")
        media = _serialize_media_row(mf)
        conn.execute("UPDATE messages SET view_once_opened = 1 WHERE id = ?", (msg_id,))
        updated = _serialize_message(conn, conn.execute("SELECT * FROM messages WHERE id = ?", (msg_id,)).fetchone())
    asyncio.create_task(_delayed_delete_media(m["media_id"], 35))
    ev = {"type": "message_updated", "message": updated}
    await manager.send_to_user(m["sender_id"], ev)
    await manager.send_to_user(m["receiver_id"], ev)
    return {"media": media}


@app.post("/api/messages/{peer_id}/read")
async def mark_read(peer_id: int, user=Depends(_get_token_user)):
    with db_ctx() as conn:
        cur = conn.execute("UPDATE messages SET is_read = 1 WHERE sender_id = ? AND receiver_id = ? AND is_read = 0", (peer_id, user["id"]))
        updated = cur.rowcount
    if updated > 0:
        await manager.send_to_user(peer_id, {"type": "read_receipt", "by_user_id": user["id"]})
    return {"ok": True, "updated": updated}


@app.post("/api/messages/{msg_id}/react")
async def react_message(msg_id: int, body: ReactIn, user=Depends(_get_token_user)):
    emoji = (body.emoji or "").strip()[:8]
    with db_ctx() as conn:
        m = conn.execute("SELECT sender_id, receiver_id FROM messages WHERE id = ?", (msg_id,)).fetchone()
        if not m:
            raise HTTPException(status_code=404, detail="Mesaj bulunamadi")
        if user["id"] not in (m["sender_id"], m["receiver_id"]):
            raise HTTPException(status_code=403, detail="Yetkin yok")
        existing = conn.execute("SELECT emoji FROM message_reactions WHERE message_id = ? AND user_id = ?", (msg_id, user["id"])).fetchone()
        if existing and existing["emoji"] == emoji:
            conn.execute("DELETE FROM message_reactions WHERE message_id = ? AND user_id = ?", (msg_id, user["id"]))
        elif emoji:
            conn.execute(
                "INSERT INTO message_reactions (message_id, user_id, emoji) VALUES (?, ?, ?) ON CONFLICT(message_id, user_id) DO UPDATE SET emoji=excluded.emoji",
                (msg_id, user["id"], emoji),
            )
        reacts = [{"user_id": r["user_id"], "emoji": r["emoji"]} for r in conn.execute("SELECT user_id, emoji FROM message_reactions WHERE message_id = ?", (msg_id,)).fetchall()]
    ev = {"type": "message_reaction", "message_id": msg_id, "reactions": reacts}
    await manager.send_to_user(m["sender_id"], ev)
    await manager.send_to_user(m["receiver_id"], ev)
    return {"reactions": reacts}


# ---------- Grup Sohbetleri ----------
class GroupCreateIn(BaseModel):
    name: str
    member_ids: List[int] = []


class GroupUpdateIn(BaseModel):
    name: str


class GroupMemberAddIn(BaseModel):
    user_id: int


@app.post("/api/groups")
async def create_group(body: GroupCreateIn, user=Depends(_get_token_user)):
    gname = body.name.strip()[:50]
    if len(gname) < 2:
        raise HTTPException(status_code=400, detail="Grup adi en az 2 karakter olmali")
    now = int(time.time())
    unique_members = set(body.member_ids) | {user["id"]}
    with db_ctx() as conn:
        cur = conn.execute("INSERT INTO groups (name, creator_id, created_at) VALUES (?, ?, ?)", (gname, user["id"], now))
        gid = cur.lastrowid
        for uid in unique_members:
            if conn.execute("SELECT 1 FROM users WHERE id = ?", (uid,)).fetchone():
                role = "admin" if uid == user["id"] else "member"
                conn.execute("INSERT OR IGNORE INTO group_members (group_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)", (gid, uid, role, now))
        member_ids = _group_member_ids(conn, gid)
    for uid in member_ids:
        await manager.send_to_user(uid, {"type": "group_updated", "group_id": gid})
    return {"group": {"id": gid, "name": gname, "avatar_url": "", "creator_id": user["id"], "member_count": len(member_ids)}}


@app.get("/api/groups/{group_id}")
async def get_group_detail(group_id: int, user=Depends(_get_token_user)):
    with db_ctx() as conn:
        mem = conn.execute("SELECT role FROM group_members WHERE group_id = ? AND user_id = ?", (group_id, user["id"])).fetchone()
        if not mem:
            raise HTTPException(status_code=403, detail="Bu grubun uyesi degilsin")
        g = conn.execute("SELECT * FROM groups WHERE id = ?", (group_id,)).fetchone()
        if not g:
            raise HTTPException(status_code=404, detail="Grup bulunamadi")
        m_rows = conn.execute(
            """
            SELECT u.*, gm.role AS group_role
            FROM group_members gm JOIN users u ON u.id = gm.user_id
            WHERE gm.group_id = ?
            ORDER BY CASE WHEN gm.role = 'admin' THEN 0 ELSE 1 END, u.display_name ASC
            """,
            (group_id,),
        ).fetchall()
    members = []
    for r in m_rows:
        u = _serialize_user(r, include_song=False)
        u["group_role"] = r["group_role"]
        members.append(u)
    return {"group": {"id": g["id"], "name": g["name"], "avatar_url": g["avatar_url"] or "", "creator_id": g["creator_id"], "my_group_role": mem["role"], "member_count": len(members), "members": members}}


@app.put("/api/groups/{group_id}")
async def update_group(group_id: int, body: GroupUpdateIn, user=Depends(_get_token_user)):
    gname = body.name.strip()[:50]
    if len(gname) < 2:
        raise HTTPException(status_code=400, detail="Grup adi en az 2 karakter olmali")
    with db_ctx() as conn:
        mem = conn.execute("SELECT role FROM group_members WHERE group_id = ? AND user_id = ?", (group_id, user["id"])).fetchone()
        if not mem or (mem["role"] != "admin" and user["role"] != "admin"):
            raise HTTPException(status_code=403, detail="Yetkin yok")
        conn.execute("UPDATE groups SET name = ? WHERE id = ?", (gname, group_id))
        mids = _group_member_ids(conn, group_id)
    for uid in mids:
        await manager.send_to_user(uid, {"type": "group_updated", "group_id": group_id})
    return {"ok": True}


@app.post("/api/groups/{group_id}/members")
async def add_group_member(group_id: int, body: GroupMemberAddIn, user=Depends(_get_token_user)):
    with db_ctx() as conn:
        mem = conn.execute("SELECT role FROM group_members WHERE group_id = ? AND user_id = ?", (group_id, user["id"])).fetchone()
        if not mem or (mem["role"] != "admin" and user["role"] != "admin"):
            raise HTTPException(status_code=403, detail="Yetkin yok")
        conn.execute("INSERT OR IGNORE INTO group_members (group_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)", (group_id, body.user_id, int(time.time())))
        mids = _group_member_ids(conn, group_id)
    for uid in mids:
        await manager.send_to_user(uid, {"type": "group_updated", "group_id": group_id})
    return {"ok": True}


@app.delete("/api/groups/{group_id}/members/{target_uid}")
async def remove_group_member(group_id: int, target_uid: int, user=Depends(_get_token_user)):
    with db_ctx() as conn:
        mem = conn.execute("SELECT role FROM group_members WHERE group_id = ? AND user_id = ?", (group_id, user["id"])).fetchone()
        if not mem:
            raise HTTPException(status_code=403, detail="Yetkin yok")
        if target_uid != user["id"] and mem["role"] != "admin" and user["role"] != "admin":
            raise HTTPException(status_code=403, detail="Yetkin yok")
        mids_before = _group_member_ids(conn, group_id)
        conn.execute("DELETE FROM group_members WHERE group_id = ? AND user_id = ?", (group_id, target_uid))
        if not _group_member_ids(conn, group_id):
            conn.execute("DELETE FROM groups WHERE id = ?", (group_id,))
    for uid in set(mids_before):
        await manager.send_to_user(uid, {"type": "group_updated", "group_id": group_id})
    return {"ok": True}


@app.get("/api/groups/{group_id}/messages")
async def get_group_messages(group_id: int, limit: int = 80, user=Depends(_get_token_user)):
    with db_ctx() as conn:
        if not conn.execute("SELECT 1 FROM group_members WHERE group_id = ? AND user_id = ?", (group_id, user["id"])).fetchone():
            raise HTTPException(status_code=403, detail="Bu grubun uyesi degilsin")
        rows = conn.execute("SELECT * FROM group_messages WHERE group_id = ? ORDER BY id DESC LIMIT ?", (group_id, min(limit, 200))).fetchall()
        msgs = [_serialize_group_message(conn, r) for r in reversed(rows)]
    return {"messages": msgs}


@app.post("/api/groups/{group_id}/messages")
async def send_group_message(group_id: int, body: SendMessageIn, user=Depends(_get_token_user)):
    txt = (body.text or "").strip()
    if not txt and not body.media_id and not body.song_id and not body.sticker_id:
        raise HTTPException(status_code=400, detail="Bos mesaj gonderilemez")
    now = int(time.time())
    with db_ctx() as conn:
        if not conn.execute("SELECT 1 FROM group_members WHERE group_id = ? AND user_id = ?", (group_id, user["id"])).fetchone():
            raise HTTPException(status_code=403, detail="Bu grubun uyesi degilsin")
        cur = conn.execute(
            """
            INSERT INTO group_messages (group_id, sender_id, text, media_id, song_id, song_start, sticker_id, view_once, reply_to_id, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (group_id, user["id"], txt, body.media_id or None, body.song_id or None, max(0, int(body.song_start or 0)), body.sticker_id or None, 1 if body.view_once else 0, body.reply_to_id, now),
        )
        if body.song_id:
            ck = _group_chat_key(group_id)
            conn.execute("INSERT OR IGNORE INTO chat_playlist (chat_key, video_id, added_by, created_at) VALUES (?, ?, ?, ?)", (ck, body.song_id, user["id"], now))
        row = conn.execute("SELECT * FROM group_messages WHERE id = ?", (cur.lastrowid,)).fetchone()
        msg = _serialize_group_message(conn, row)
        mids = _group_member_ids(conn, group_id)

    ev = {"type": "new_group_message", "message": msg}
    for uid in mids:
        await manager.send_to_user(uid, ev)
    asyncio.create_task(handle_bot_incoming_group(group_id, user, msg))
    return {"message": msg}


@app.put("/api/group-messages/{msg_id}")
async def edit_group_message(msg_id: int, body: EditMessageIn, user=Depends(_get_token_user)):
    txt = body.text.strip()
    if not txt:
        raise HTTPException(status_code=400, detail="Bos mesaj olamaz")
    now = int(time.time())
    with db_ctx() as conn:
        m = conn.execute("SELECT * FROM group_messages WHERE id = ?", (msg_id,)).fetchone()
        if not m:
            raise HTTPException(status_code=404, detail="Mesaj bulunamadi")
        if m["sender_id"] != user["id"]:
            raise HTTPException(status_code=403, detail="Sadece kendi mesajini duzenleyebilirsin")
        conn.execute("UPDATE group_messages SET text = ?, edited_at = ? WHERE id = ?", (txt, now, msg_id))
        updated = _serialize_group_message(conn, conn.execute("SELECT * FROM group_messages WHERE id = ?", (msg_id,)).fetchone())
        mids = _group_member_ids(conn, m["group_id"])
    ev = {"type": "group_message_updated", "group_id": m["group_id"], "message": updated}
    for uid in mids:
        await manager.send_to_user(uid, ev)
    return {"message": updated}


@app.delete("/api/group-messages/{msg_id}")
async def delete_group_message(msg_id: int, user=Depends(_get_token_user)):
    with db_ctx() as conn:
        m = conn.execute("SELECT group_id, sender_id FROM group_messages WHERE id = ?", (msg_id,)).fetchone()
        if not m:
            raise HTTPException(status_code=404, detail="Mesaj bulunamadi")
        if m["sender_id"] != user["id"] and user["role"] != "admin":
            raise HTTPException(status_code=403, detail="Yetkin yok")
        mids = _group_member_ids(conn, m["group_id"])
        conn.execute("DELETE FROM group_messages WHERE id = ?", (msg_id,))
    ev = {"type": "group_message_deleted", "group_id": m["group_id"], "message_id": msg_id}
    for uid in mids:
        await manager.send_to_user(uid, ev)
    return {"ok": True}


@app.post("/api/group-messages/{msg_id}/open-once")
async def open_once_group(msg_id: int, user=Depends(_get_token_user)):
    with db_ctx() as conn:
        m = conn.execute("SELECT * FROM group_messages WHERE id = ?", (msg_id,)).fetchone()
        if not m or not m["view_once"] or not m["media_id"]:
            raise HTTPException(status_code=404, detail="Tek seferlik fotograf bulunamadi")
        mids = _group_member_ids(conn, m["group_id"])
        if user["id"] not in mids:
            raise HTTPException(status_code=403, detail="Yetkin yok")
        if m["view_once_opened"]:
            raise HTTPException(status_code=410, detail="Bu fotograf zaten acildi")
        mf = conn.execute("SELECT * FROM media_files WHERE id = ?", (m["media_id"],)).fetchone()
        if not mf:
            raise HTTPException(status_code=410, detail="Dosya silinmis")
        media = _serialize_media_row(mf)
        conn.execute("UPDATE group_messages SET view_once_opened = 1 WHERE id = ?", (msg_id,))
        updated = _serialize_group_message(conn, conn.execute("SELECT * FROM group_messages WHERE id = ?", (msg_id,)).fetchone())
    asyncio.create_task(_delayed_delete_media(m["media_id"], 35))
    ev = {"type": "group_message_updated", "group_id": m["group_id"], "message": updated}
    for uid in mids:
        await manager.send_to_user(uid, ev)
    return {"media": media}


@app.post("/api/group-messages/{msg_id}/react")
async def react_group_message(msg_id: int, body: ReactIn, user=Depends(_get_token_user)):
    emoji = (body.emoji or "").strip()[:8]
    with db_ctx() as conn:
        m = conn.execute("SELECT group_id FROM group_messages WHERE id = ?", (msg_id,)).fetchone()
        if not m:
            raise HTTPException(status_code=404, detail="Mesaj bulunamadi")
        mids = _group_member_ids(conn, m["group_id"])
        if user["id"] not in mids:
            raise HTTPException(status_code=403, detail="Yetkin yok")
        existing = conn.execute("SELECT emoji FROM group_message_reactions WHERE message_id = ? AND user_id = ?", (msg_id, user["id"])).fetchone()
        if existing and existing["emoji"] == emoji:
            conn.execute("DELETE FROM group_message_reactions WHERE message_id = ? AND user_id = ?", (msg_id, user["id"]))
        elif emoji:
            conn.execute(
                "INSERT INTO group_message_reactions (message_id, user_id, emoji) VALUES (?, ?, ?) ON CONFLICT(message_id, user_id) DO UPDATE SET emoji=excluded.emoji",
                (msg_id, user["id"], emoji),
            )
        reacts = [{"user_id": r["user_id"], "emoji": r["emoji"]} for r in conn.execute("SELECT user_id, emoji FROM group_message_reactions WHERE message_id = ?", (msg_id,)).fetchall()]
    ev = {"type": "group_message_reaction", "group_id": m["group_id"], "message_id": msg_id, "reactions": reacts}
    for uid in mids:
        await manager.send_to_user(uid, ev)
    return {"reactions": reacts}




# ---------- Cikartmalar & Paketler (Kullaniciya Ozel) ----------
class StickerPackIn(BaseModel):
    name: str


class SaveStickerIn(BaseModel):
    sticker_id: int
    pack_id: Optional[int] = None


def _get_user_sticker_packs(conn, user_id: int) -> list:
    rows = conn.execute(
        """
        SELECT sp.id, sp.name, sp.created_at,
               (SELECT COUNT(*) FROM user_stickers us WHERE us.pack_id = sp.id AND us.user_id = ?) AS cnt,
               (SELECT s.filename FROM user_stickers us JOIN stickers s ON s.id = us.sticker_id
                WHERE us.pack_id = sp.id AND us.user_id = ? ORDER BY us.id DESC LIMIT 1) AS cover_file
        FROM sticker_packs sp
        WHERE sp.user_id = ?
        ORDER BY sp.id DESC
        """,
        (user_id, user_id, user_id),
    ).fetchall()
    return [
        {
            "id": r["id"],
            "name": r["name"],
            "count": r["cnt"] or 0,
            "cover_url": f"/api/media/sticker/{r['cover_file']}" if r["cover_file"] else "",
            "created_at": r["created_at"],
        }
        for r in rows
    ]


@app.get("/api/stickers")
async def list_stickers(user=Depends(_get_token_user)):
    with db_ctx() as conn:
        rows = conn.execute(
            """
            SELECT s.id, s.name, s.creator_id, s.filename, us.pack_id, us.created_at
            FROM user_stickers us
            JOIN stickers s ON s.id = us.sticker_id
            WHERE us.user_id = ?
            ORDER BY us.id DESC LIMIT 200
            """,
            (user["id"],),
        ).fetchall()
        packs = _get_user_sticker_packs(conn, user["id"])
    return {
        "stickers": [
            {
                "id": r["id"],
                "name": r["name"] or "",
                "creator_id": r["creator_id"],
                "pack_id": r["pack_id"],
                "image_url": f"/api/media/sticker/{r['filename']}",
                "created_at": r["created_at"],
            }
            for r in rows
        ],
        "packs": packs,
    }


@app.get("/api/sticker-packs")
async def list_sticker_packs(user=Depends(_get_token_user)):
    with db_ctx() as conn:
        return {"packs": _get_user_sticker_packs(conn, user["id"])}


@app.post("/api/sticker-packs")
async def create_sticker_pack(body: StickerPackIn, user=Depends(_get_token_user)):
    pname = (body.name or "").strip()[:32]
    if len(pname) < 1:
        raise HTTPException(status_code=400, detail="Paket adi bos olamaz")
    now = int(time.time())
    with db_ctx() as conn:
        cur = conn.execute(
            "INSERT INTO sticker_packs (user_id, name, created_at) VALUES (?, ?, ?)",
            (user["id"], pname, now),
        )
        pid = cur.lastrowid
    await manager.send_to_user(user["id"], {"type": "sticker_updated"})
    return {"pack": {"id": pid, "name": pname, "count": 0, "cover_url": "", "created_at": now}}


@app.delete("/api/sticker-packs/{pack_id}")
async def delete_sticker_pack(pack_id: int, user=Depends(_get_token_user)):
    with db_ctx() as conn:
        p = conn.execute("SELECT id FROM sticker_packs WHERE id = ? AND user_id = ?", (pack_id, user["id"])).fetchone()
        if not p:
            raise HTTPException(status_code=404, detail="Paket bulunamadi")
        conn.execute("UPDATE user_stickers SET pack_id = NULL WHERE pack_id = ? AND user_id = ?", (pack_id, user["id"]))
        conn.execute("DELETE FROM sticker_packs WHERE id = ? AND user_id = ?", (pack_id, user["id"]))
    await manager.send_to_user(user["id"], {"type": "sticker_updated"})
    return {"ok": True}


@app.post("/api/stickers")
async def create_sticker(
    file: UploadFile = File(...),
    name: str = Form(default=""),
    pack_id: str = Form(default=""),
    user=Depends(_get_token_user),
):
    raw = await file.read()
    if not raw or len(raw) > 8 * 1024 * 1024:
        raise HTTPException(status_code=400, detail="Gorsel 8 MB altinda olmali")

    pid: Optional[int] = None
    if pack_id and str(pack_id).strip().isdigit():
        pid = int(str(pack_id).strip())

    fname = f"stk_{uuid.uuid4().hex[:12]}.webp"
    dest = STICKERS_DIR / fname
    try:
        from PIL import Image, ImageOps
        with Image.open(io.BytesIO(raw)) as img:
            img = ImageOps.exif_transpose(img)
            if img.mode != "RGBA":
                img = img.convert("RGBA")
            img.thumbnail((512, 512))
            img.save(dest, format="WEBP", quality=88, method=4)
    except Exception:
        ext = Path(file.filename or "sticker.png").suffix.lower() or ".png"
        fname = f"stk_{uuid.uuid4().hex[:12]}{ext}"
        dest = STICKERS_DIR / fname
        dest.write_bytes(raw)

    now = int(time.time())
    clean_name = (name or "").strip()[:30]
    with db_ctx() as conn:
        if pid is not None:
            ok_pack = conn.execute(
                "SELECT 1 FROM sticker_packs WHERE id = ? AND user_id = ?", (pid, user["id"])
            ).fetchone()
            if not ok_pack:
                pid = None
        cur = conn.execute(
            "INSERT INTO stickers (creator_id, name, filename, migrated_priv, created_at) VALUES (?, ?, ?, 1, ?)",
            (user["id"], clean_name, fname, now),
        )
        sid = cur.lastrowid
        conn.execute(
            "INSERT OR IGNORE INTO user_stickers (user_id, sticker_id, pack_id, created_at) VALUES (?, ?, ?, ?)",
            (user["id"], sid, pid, now),
        )
    await manager.send_to_user(user["id"], {"type": "sticker_updated"})
    return {
        "sticker": {
            "id": sid,
            "name": clean_name,
            "creator_id": user["id"],
            "pack_id": pid,
            "image_url": f"/api/media/sticker/{fname}",
            "created_at": now,
        }
    }


@app.post("/api/stickers/save")
async def save_sticker_to_account(body: SaveStickerIn, user=Depends(_get_token_user)):
    now = int(time.time())
    with db_ctx() as conn:
        s = conn.execute("SELECT * FROM stickers WHERE id = ?", (body.sticker_id,)).fetchone()
        if not s:
            raise HTTPException(status_code=404, detail="Cikartma bulunamadi")
        pid = body.pack_id
        if pid is not None:
            ok_pack = conn.execute(
                "SELECT 1 FROM sticker_packs WHERE id = ? AND user_id = ?", (pid, user["id"])
            ).fetchone()
            if not ok_pack:
                raise HTTPException(status_code=404, detail="Secilen paket bulunamadi")
        conn.execute(
            """
            INSERT INTO user_stickers (user_id, sticker_id, pack_id, created_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(user_id, sticker_id) DO UPDATE SET pack_id = excluded.pack_id
            """,
            (user["id"], body.sticker_id, pid, now),
        )
    await manager.send_to_user(user["id"], {"type": "sticker_updated"})
    return {"ok": True, "sticker_id": body.sticker_id, "pack_id": pid}


@app.delete("/api/stickers/{sticker_id}")
async def delete_sticker(sticker_id: int, user=Depends(_get_token_user)):
    with db_ctx() as conn:
        owned = conn.execute(
            "SELECT 1 FROM user_stickers WHERE user_id = ? AND sticker_id = ?",
            (user["id"], sticker_id),
        ).fetchone()
        if not owned:
            raise HTTPException(status_code=404, detail="Bu cikartma hesabinda kayitli degil")
        conn.execute(
            "DELETE FROM user_stickers WHERE user_id = ? AND sticker_id = ?",
            (user["id"], sticker_id),
        )
        # Baska kimse veya sohbet mesaji kullanmiyorsa dosyayi da temizle
        still_used = (
            conn.execute("SELECT 1 FROM user_stickers WHERE sticker_id = ? LIMIT 1", (sticker_id,)).fetchone()
            or conn.execute("SELECT 1 FROM messages WHERE sticker_id = ? LIMIT 1", (sticker_id,)).fetchone()
            or conn.execute("SELECT 1 FROM group_messages WHERE sticker_id = ? LIMIT 1", (sticker_id,)).fetchone()
        )
        if not still_used:
            r = conn.execute("SELECT filename FROM stickers WHERE id = ?", (sticker_id,)).fetchone()
            conn.execute("DELETE FROM stickers WHERE id = ?", (sticker_id,))
            if r:
                p = STICKERS_DIR / r["filename"]
                if p.exists():
                    p.unlink(missing_ok=True)
    await manager.send_to_user(user["id"], {"type": "sticker_updated"})
    return {"ok": True}


@app.get("/api/media/sticker/{filename}")
async def get_sticker_file(filename: str):
    p = STICKERS_DIR / Path(filename).name
    if not p.exists():
        raise HTTPException(status_code=404, detail="Cikartma dosyasi bulunamadi")
    return FileResponse(p, headers={"Cache-Control": "public, max-age=2592000"})


# ---------- WebRTC Arama Yapilandirmasi ----------
@app.get("/api/rtc/config")
async def get_rtc_config(user=Depends(_get_token_user)):
    servers = [
        {"urls": ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302", "stun:stun.cloudflare.com:3478"]},
    ]
    turn_url = os.getenv("TURN_URL", "").strip()
    turn_user = os.getenv("TURN_USER", "").strip()
    turn_pass = os.getenv("TURN_PASS", "").strip()
    if turn_url:
        entry = {"urls": [u.strip() for u in turn_url.split(",") if u.strip()]}
        if turn_user:
            entry["username"] = turn_user
        if turn_pass:
            entry["credential"] = turn_pass
        servers.append(entry)
    return {"iceServers": servers}




# ---------- Profil Gonderileri (Instagram Tarzi) ----------
class PostIn(BaseModel):
    media_id: str
    caption: str = ""
    song_id: Optional[str] = None
    song_start: int = 0
    show_lyrics: bool = False


@app.get("/api/users/{user_id}/posts")
async def get_user_posts(user_id: int, user=Depends(_get_token_user)):
    with db_ctx() as conn:
        rows = conn.execute(
            """
            SELECT p.*, u.username, u.display_name, u.avatar_url,
                   mf.filename, mf.mime_type, mf.media_type, mf.size,
                   (SELECT COUNT(*) FROM post_likes pl WHERE pl.post_id = p.id) AS likes_count,
                   EXISTS(SELECT 1 FROM post_likes pl WHERE pl.post_id = p.id AND pl.user_id = ?) AS liked
            FROM posts p
            JOIN users u ON u.id = p.user_id
            JOIN media_files mf ON mf.id = p.media_id
            WHERE p.user_id = ?
            ORDER BY p.id DESC LIMIT 90
            """,
            (user["id"], user_id),
        ).fetchall()
    result = []
    for r in rows:
        keys = set(r.keys())
        sid = r["song_id"] if "song_id" in keys else None
        result.append(
            {
                "id": r["id"],
                "user_id": r["user_id"],
                "username": r["username"],
                "display_name": r["display_name"],
                "avatar_url": r["avatar_url"] or "",
                "caption": r["caption"] or "",
                "song_start": (r["song_start"] or 0) if "song_start" in keys else 0,
                "show_lyrics": bool(r["show_lyrics"]) if "show_lyrics" in keys else False,
                "song": get_cached_track(sid) if sid else None,
                "created_at": r["created_at"],
                "likes_count": r["likes_count"],
                "liked": bool(r["liked"]),
                "media": {
                    "media_id": r["media_id"],
                    "filename": r["filename"],
                    "mime_type": r["mime_type"],
                    "media_type": r["media_type"],
                    "size": r["size"],
                    "original_url": f"/api/media/original/{r['media_id']}",
                    "thumb_url": f"/api/media/thumb/{r['media_id']}",
                },
            }
        )
    return {"posts": result}


@app.post("/api/posts")
async def create_post(body: PostIn, user=Depends(_get_token_user)):
    now = int(time.time())
    with db_ctx() as conn:
        mf = conn.execute("SELECT * FROM media_files WHERE id = ?", (body.media_id,)).fetchone()
        if not mf:
            raise HTTPException(status_code=404, detail="Medya bulunamadi")
        cur = conn.execute(
            """
            INSERT INTO posts (user_id, media_id, caption, song_id, song_start, show_lyrics, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (
                user["id"],
                body.media_id,
                (body.caption or "").strip()[:400],
                body.song_id or None,
                max(0, int(body.song_start or 0)),
                1 if (body.song_id and body.show_lyrics) else 0,
                now,
            ),
        )
        pid = cur.lastrowid
    return {"ok": True, "id": pid}


@app.post("/api/posts/{post_id}/like")
async def toggle_post_like(post_id: int, user=Depends(_get_token_user)):
    with db_ctx() as conn:
        if not conn.execute("SELECT 1 FROM posts WHERE id = ?", (post_id,)).fetchone():
            raise HTTPException(status_code=404, detail="Gonderi bulunamadi")
        exists = conn.execute(
            "SELECT 1 FROM post_likes WHERE post_id = ? AND user_id = ?", (post_id, user["id"])
        ).fetchone()
        if exists:
            conn.execute("DELETE FROM post_likes WHERE post_id = ? AND user_id = ?", (post_id, user["id"]))
            liked = False
        else:
            conn.execute(
                "INSERT INTO post_likes (post_id, user_id, created_at) VALUES (?, ?, ?)",
                (post_id, user["id"], int(time.time())),
            )
            liked = True
        cnt = conn.execute("SELECT COUNT(*) AS c FROM post_likes WHERE post_id = ?", (post_id,)).fetchone()["c"]
    return {"liked": liked, "likes_count": cnt}


@app.delete("/api/posts/{post_id}")
async def delete_post(post_id: int, user=Depends(_get_token_user)):
    with db_ctx() as conn:
        p = conn.execute("SELECT user_id, media_id FROM posts WHERE id = ?", (post_id,)).fetchone()
        if not p:
            raise HTTPException(status_code=404, detail="Gonderi bulunamadi")
        if p["user_id"] != user["id"] and user["role"] != "admin":
            raise HTTPException(status_code=403, detail="Sadece gonderi sahibi silebilir")
        conn.execute("DELETE FROM posts WHERE id = ?", (post_id,))
        mid = p["media_id"]
        used = (
            conn.execute("SELECT 1 FROM messages WHERE media_id = ? LIMIT 1", (mid,)).fetchone()
            or conn.execute("SELECT 1 FROM group_messages WHERE media_id = ? LIMIT 1", (mid,)).fetchone()
            or conn.execute("SELECT 1 FROM stories WHERE media_id = ? LIMIT 1", (mid,)).fetchone()
            or conn.execute("SELECT 1 FROM posts WHERE media_id = ? LIMIT 1", (mid,)).fetchone()
        )
        if not used:
            m = conn.execute("SELECT original_path, thumb_path FROM media_files WHERE id = ?", (mid,)).fetchone()
            if m:
                for fp in (m["original_path"], m["thumb_path"]):
                    if fp and Path(fp).exists():
                        Path(fp).unlink(missing_ok=True)
                conn.execute("DELETE FROM media_files WHERE id = ?", (mid,))
    return {"ok": True}


# ---------- WebSocket (P2P yok; sadece anlik sohbet, yaziyor, dinliyor, Jam) ----------
@app.websocket("/ws")
async def websocket_endpoint(ws: WebSocket, token: str = Query(...)):
    payload = verify_token(token)
    if not payload:
        await ws.close(code=4001)
        return
    user_id = payload["uid"]
    await manager.connect(user_id, ws)
    try:
        while True:
            data = await ws.receive_json()
            ev_type = data.get("type")

            if ev_type == "typing":
                to_uid = int(data.get("to_user_id") or 0)
                gid = int(data.get("group_id") or 0)
                is_t = bool(data.get("is_typing"))
                if to_uid:
                    await manager.send_to_user(to_uid, {"type": "typing", "from_user_id": user_id, "is_typing": is_t})
                elif gid:
                    with db_ctx() as conn:
                        u = conn.execute("SELECT display_name FROM users WHERE id = ?", (user_id,)).fetchone()
                        mids = _group_member_ids(conn, gid)
                    if user_id in mids:
                        ev = {"type": "group_typing", "group_id": gid, "from_user_id": user_id, "from_name": u["display_name"] if u else "", "is_typing": is_t}
                        for uid in mids:
                            if uid != user_id:
                                await manager.send_to_user(uid, ev)

            elif ev_type == "listening":
                song = data.get("song")
                clean_song = {"title": str(song.get("title", ""))[:60], "artist": str(song.get("artist", ""))[:40]} if isinstance(song, dict) and song.get("title") else None
                await manager.set_listening(user_id, clean_song)

            elif ev_type == "jam_update":
                chat_key = str(data.get("chat_key") or "")
                vid = str(data.get("video_id") or "")
                with db_ctx() as conn:
                    participants = _chat_participants(conn, chat_key, user_id)
                if not participants:
                    continue
                track = get_cached_track(vid)
                if not track:
                    continue
                room = {
                    "chat_key": chat_key,
                    "video_id": vid,
                    "track": track,
                    "is_playing": bool(data.get("is_playing", True)),
                    "position": max(0.0, float(data.get("position") or 0.0)),
                    "updated_at": time.time(),
                    "by_user_id": user_id,
                }
                manager.jam_rooms[chat_key] = room
                ev = {"type": "jam_state", "chat_key": chat_key, "jam": room}
                for uid in participants:
                    await manager.send_to_user(uid, ev)

            elif ev_type == "jam_stop":
                chat_key = str(data.get("chat_key") or "")
                with db_ctx() as conn:
                    participants = _chat_participants(conn, chat_key, user_id)
                if participants:
                    manager.jam_rooms.pop(chat_key, None)
                    ev = {"type": "jam_state", "chat_key": chat_key, "jam": None}
                    for uid in participants:
                        await manager.send_to_user(uid, ev)

            elif ev_type in ("call_offer", "call_answer", "call_ice", "call_reject", "call_hangup", "call_busy", "call_ringing", "call_media_state"):
                to_uid = int(data.get("to_user_id") or 0)
                if not to_uid or to_uid == user_id:
                    continue
                pair = tuple(sorted((user_id, to_uid)))
                mode = "video" if data.get("mode") == "video" else "audio"

                if ev_type == "call_offer":
                    if not manager.is_online(to_uid):
                        await manager.send_to_user(user_id, {"type": "call_offline", "to_user_id": to_uid})
                        await _log_call_message(user_id, to_uid, mode, "missed", 0)
                        continue
                    manager.active_calls[pair] = {
                        "caller_id": user_id,
                        "callee_id": to_uid,
                        "mode": mode,
                        "answered_at": None,
                        "created_at": time.time(),
                    }
                elif ev_type == "call_answer":
                    info = manager.active_calls.get(pair)
                    if info and not info.get("answered_at"):
                        info["answered_at"] = time.time()
                elif ev_type == "call_reject":
                    info = manager.active_calls.pop(pair, None)
                    if info:
                        await _log_call_message(info["caller_id"], info["callee_id"], info["mode"], "rejected", 0)
                elif ev_type == "call_busy":
                    info = manager.active_calls.pop(pair, None)
                    if info:
                        await _log_call_message(info["caller_id"], info["callee_id"], info["mode"], "missed", 0)
                elif ev_type == "call_hangup":
                    info = manager.active_calls.pop(pair, None)
                    if info:
                        if info.get("answered_at"):
                            dur = max(1, int(time.time() - info["answered_at"]))
                            await _log_call_message(info["caller_id"], info["callee_id"], info["mode"], "completed", dur)
                        else:
                            await _log_call_message(info["caller_id"], info["callee_id"], info["mode"], "missed", 0)

                fwd = dict(data)
                fwd["from_user_id"] = user_id
                if ev_type == "call_offer":
                    with db_ctx() as conn:
                        u = conn.execute("SELECT id, username, display_name, avatar_url FROM users WHERE id = ?", (user_id,)).fetchone()
                    if u:
                        fwd["caller"] = {
                            "id": u["id"],
                            "username": u["username"],
                            "display_name": u["display_name"],
                            "avatar_url": u["avatar_url"] or "",
                        }
                await manager.send_to_user(to_uid, fwd)

            elif ev_type == "ping":
                await ws.send_json({"type": "pong"})
    except WebSocketDisconnect:
        await manager.disconnect(user_id, ws)
        await _finalize_user_calls_on_disconnect(user_id)
    except Exception:
        await manager.disconnect(user_id, ws)
        await _finalize_user_calls_on_disconnect(user_id)
