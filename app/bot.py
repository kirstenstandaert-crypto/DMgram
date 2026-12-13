import asyncio
import re
import secrets
import time
from typing import Dict, Optional, Union

import httpx
from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel

from app.auth import hash_password
from app.database import db_ctx
from app.ws import manager

bot_router = APIRouter()

# Kullanici bazli BotFather adim durumu: {user_id: {"step": "name"|"username", "display_name": str}}
_BF_STATE: Dict[int, dict] = {}
_BOT_USERNAME_RE = re.compile(r"^[a-z0-9_]{3,28}$")


def ensure_botfather() -> int:
    now = int(time.time())
    with db_ctx() as conn:
        row = conn.execute("SELECT id FROM users WHERE lower(username) = 'bot'").fetchone()
        if row:
            conn.execute("UPDATE users SET is_bot = 1, role = 'bot' WHERE id = ?", (row["id"],))
            return row["id"]
        cur = conn.execute(
            """
            INSERT INTO users (username, password_hash, display_name, bio, role, is_bot, last_seen, created_at)
            VALUES ('bot', ?, 'BotFather', 'DMGram resmi bot yoneticisi. Yeni bot olusturmak icin /newbot yaz.', 'bot', 1, ?, ?)
            """,
            (hash_password(secrets.token_hex(24)), now, now),
        )
        return cur.lastrowid


def _build_dm_msg(conn, row) -> dict:
    return {
        "id": row["id"],
        "sender_id": row["sender_id"],
        "receiver_id": row["receiver_id"],
        "text": row["text"] or "",
        "media": None,
        "song": None,
        "song_start": 0,
        "sticker": None,
        "view_once": False,
        "view_once_opened": False,
        "reply_to": None,
        "context_type": row["context_type"],
        "context_text": row["context_text"],
        "is_read": bool(row["is_read"]),
        "edited_at": row["edited_at"] or 0,
        "created_at": row["created_at"],
        "reactions": [],
    }


def _build_group_msg(conn, row) -> dict:
    sender = conn.execute(
        "SELECT display_name, avatar_url FROM users WHERE id = ?", (row["sender_id"],)
    ).fetchone()
    return {
        "id": row["id"],
        "group_id": row["group_id"],
        "sender_id": row["sender_id"],
        "sender_name": sender["display_name"] if sender else "Bot",
        "sender_avatar": (sender["avatar_url"] or "") if sender else "",
        "text": row["text"] or "",
        "media": None,
        "song": None,
        "song_start": 0,
        "sticker": None,
        "view_once": False,
        "view_once_opened": False,
        "reply_to": None,
        "edited_at": row["edited_at"] or 0,
        "created_at": row["created_at"],
        "reactions": [],
    }


async def _send_dm_from_bot(bot_uid: int, to_uid: int, text: str, reply_to_id: Optional[int] = None) -> dict:
    now = int(time.time())
    with db_ctx() as conn:
        cur = conn.execute(
            """
            INSERT INTO messages (sender_id, receiver_id, text, reply_to_id, is_read, created_at)
            VALUES (?, ?, ?, ?, 0, ?)
            """,
            (bot_uid, to_uid, text, reply_to_id, now),
        )
        row = conn.execute("SELECT * FROM messages WHERE id = ?", (cur.lastrowid,)).fetchone()
        msg = _build_dm_msg(conn, row)
    ev = {"type": "new_message", "message": msg}
    await manager.send_to_user(to_uid, ev)
    await manager.send_to_user(bot_uid, ev)
    return msg


def _create_user_bot(owner_id: int, display_name: str, username: str) -> dict:
    uname = username.strip().lstrip("@").lower()
    if not _BOT_USERNAME_RE.match(uname) or not uname.endswith("bot"):
        raise ValueError("Kullanici adi 3-28 karakter (kucuk harf, rakam, _) olmali ve 'bot' ile bitmeli. Ornek: yardim_bot")
    if uname == "bot":
        raise ValueError("Bu kullanici adi sistem tarafindan ayrilmis.")
    now = int(time.time())
    with db_ctx() as conn:
        if conn.execute("SELECT 1 FROM users WHERE lower(username) = ?", (uname,)).fetchone():
            raise ValueError(f"@{uname} kullanici adi zaten alinmis, baska bir ad dene.")
        cur = conn.execute(
            """
            INSERT INTO users (username, password_hash, display_name, bio, role, is_bot, last_seen, created_at)
            VALUES (?, ?, ?, 'DMGram Botu', 'bot', 1, ?, ?)
            """,
            (uname, hash_password(secrets.token_hex(24)), display_name.strip()[:40] or uname, now, now),
        )
        bot_uid = cur.lastrowid
        token = f"{bot_uid}:{secrets.token_urlsafe(28)}"
        conn.execute(
            "INSERT INTO bots (user_id, owner_id, token, webhook_url, created_at) VALUES (?, ?, ?, '', ?)",
            (bot_uid, owner_id, token, now),
        )
    return {"bot_id": bot_uid, "username": uname, "display_name": display_name.strip()[:40] or uname, "token": token}


def _format_bot_created(info: dict) -> str:
    return (
        f"Tebrikler! Yeni botun olusturuldu.\n\n"
        f"Ad: {info['display_name']}\n"
        f"Kullanici adi: @{info['username']}\n"
        f"Bot ID: {info['bot_id']}\n"
        f"Bot Token:\n{info['token']}\n\n"
        f"API Kullanimi:\n"
        f"• GET /api/bot{info['token']}/getMe\n"
        f"• GET /api/bot{info['token']}/getUpdates\n"
        f"• POST /api/bot{info['token']}/sendMessage\n"
        f'  JSON: {{"chat_id": KULLANICI_ID, "text": "Merhaba"}}'
    )


async def _handle_botfather_message(bf_uid: int, sender_id: int, text: str):
    txt = (text or "").strip()
    low = txt.lower()

    if low in ("/cancel", "iptal"):
        _BF_STATE.pop(sender_id, None)
        await _send_dm_from_bot(bf_uid, sender_id, "Mevcut islem iptal edildi.")
        return

    if low in ("/start", "/help", "merhaba", "selam"):
        _BF_STATE.pop(sender_id, None)
        help_txt = (
            "DMGram BotFather'a hos geldin!\n\n"
            "Komutlar:\n"
            "/newbot - Yeni bot olustur (Token & ID al)\n"
            "/mybots - Olusturdugun botlari listele\n"
            "/token <bot_id> - Bot tokenini yenile\n"
            "/deletebot <bot_id> - Botu sil\n"
            "/myid - Kendi Chat ID'ni ogren\n"
            "/cancel - Islemi iptal et\n\n"
            "Tek satirda hizli olusturma:\n"
            "/newbot Haber Botu haber_bot"
        )
        await _send_dm_from_bot(bf_uid, sender_id, help_txt)
        return

    if low == "/myid":
        await _send_dm_from_bot(bf_uid, sender_id, f"Senin Chat ID'n: {sender_id}")
        return

    if low == "/mybots":
        with db_ctx() as conn:
            rows = conn.execute(
                """
                SELECT b.user_id, b.token, u.username, u.display_name
                FROM bots b JOIN users u ON u.id = b.user_id
                WHERE b.owner_id = ?
                ORDER BY b.id DESC
                """,
                (sender_id,),
            ).fetchall()
        if not rows:
            await _send_dm_from_bot(bf_uid, sender_id, "Henuz olusturdugun bir bot yok. Baslamak icin /newbot yaz.")
            return
        lines = ["Botlarin:\n"]
        for r in rows:
            lines.append(
                f"• {r['display_name']} (@{r['username']})\n"
                f"  ID: {r['user_id']}\n"
                f"  Token: {r['token']}\n"
            )
        await _send_dm_from_bot(bf_uid, sender_id, "\n".join(lines).strip())
        return

    if low.startswith("/token"):
        parts = txt.split()
        if len(parts) < 2:
            await _send_dm_from_bot(bf_uid, sender_id, "Kullanim: /token <bot_id veya @kullaniciadi>")
            return
        target = parts[1].lstrip("@").lower()
        with db_ctx() as conn:
            if target.isdigit():
                row = conn.execute(
                    "SELECT b.user_id, u.username FROM bots b JOIN users u ON u.id = b.user_id WHERE b.owner_id = ? AND b.user_id = ?",
                    (sender_id, int(target)),
                ).fetchone()
            else:
                row = conn.execute(
                    "SELECT b.user_id, u.username FROM bots b JOIN users u ON u.id = b.user_id WHERE b.owner_id = ? AND lower(u.username) = ?",
                    (sender_id, target),
                ).fetchone()
            if not row:
                await _send_dm_from_bot(bf_uid, sender_id, "Bu ID veya kullanici adina ait botun bulunamadi.")
                return
            new_token = f"{row['user_id']}:{secrets.token_urlsafe(28)}"
            conn.execute("UPDATE bots SET token = ? WHERE user_id = ?", (new_token, row["user_id"]))
        await _send_dm_from_bot(
            bf_uid,
            sender_id,
            f"@{row['username']} (ID: {row['user_id']}) icin yeni token:\n{new_token}",
        )
        return

    if low.startswith("/deletebot"):
        parts = txt.split()
        if len(parts) < 2:
            await _send_dm_from_bot(bf_uid, sender_id, "Kullanim: /deletebot <bot_id veya @kullaniciadi>")
            return
        target = parts[1].lstrip("@").lower()
        with db_ctx() as conn:
            if target.isdigit():
                row = conn.execute(
                    "SELECT b.user_id, u.username FROM bots b JOIN users u ON u.id = b.user_id WHERE b.owner_id = ? AND b.user_id = ?",
                    (sender_id, int(target)),
                ).fetchone()
            else:
                row = conn.execute(
                    "SELECT b.user_id, u.username FROM bots b JOIN users u ON u.id = b.user_id WHERE b.owner_id = ? AND lower(u.username) = ?",
                    (sender_id, target),
                ).fetchone()
            if not row:
                await _send_dm_from_bot(bf_uid, sender_id, "Silinecek botun bulunamadi.")
                return
            conn.execute("DELETE FROM users WHERE id = ?", (row["user_id"],))
        await _send_dm_from_bot(bf_uid, sender_id, f"@{row['username']} (ID: {row['user_id']}) kalici olarak silindi.")
        return

    if low.startswith("/newbot"):
        parts = txt.split()
        if len(parts) >= 3:
            uname = parts[-1]
            dname = " ".join(parts[1:-1])
            try:
                info = _create_user_bot(sender_id, dname, uname)
                _BF_STATE.pop(sender_id, None)
                await _send_dm_from_bot(bf_uid, sender_id, _format_bot_created(info))
            except ValueError as err:
                await _send_dm_from_bot(bf_uid, sender_id, str(err))
            return
        _BF_STATE[sender_id] = {"step": "name"}
        await _send_dm_from_bot(bf_uid, sender_id, "Tamam! Yeni botunun gorunen adini yaz (ornek: Yardimci Bot):")
        return

    # Adim adim /newbot akisi
    st = _BF_STATE.get(sender_id)
    if st:
        if st["step"] == "name":
            if len(txt) < 2:
                await _send_dm_from_bot(bf_uid, sender_id, "Bot adi en az 2 karakter olmali, tekrar yaz:")
                return
            st["display_name"] = txt[:40]
            st["step"] = "username"
            await _send_dm_from_bot(
                bf_uid,
                sender_id,
                f"Harika ({st['display_name']}). Simdi botun kullanici adini yaz ('bot' ile bitmeli, ornek: yardim_bot):",
            )
            return
        if st["step"] == "username":
            try:
                info = _create_user_bot(sender_id, st["display_name"], txt)
                _BF_STATE.pop(sender_id, None)
                await _send_dm_from_bot(bf_uid, sender_id, _format_bot_created(info))
            except ValueError as err:
                await _send_dm_from_bot(bf_uid, sender_id, str(err))
            return

    await _send_dm_from_bot(bf_uid, sender_id, "Komutu anlayamadim. Kullanilabilir komutlar icin /help veya yeni bot icin /newbot yaz.")


async def _dispatch_webhook(url: str, payload: dict):
    try:
        async with httpx.AsyncClient(timeout=8.0) as client:
            await client.post(url, json=payload)
    except Exception:
        pass


async def handle_bot_incoming_dm(peer_id: int, sender_user, msg: dict):
    with db_ctx() as conn:
        peer = conn.execute("SELECT id, username, is_bot FROM users WHERE id = ?", (peer_id,)).fetchone()
        if not peer or not peer["is_bot"]:
            return
        if peer["username"].lower() == "bot":
            await _handle_botfather_message(peer["id"], sender_user["id"], msg.get("text", ""))
            return
        bot_row = conn.execute("SELECT webhook_url FROM bots WHERE user_id = ?", (peer_id,)).fetchone()
    if bot_row and bot_row["webhook_url"]:
        update = {
            "update_id": msg["id"],
            "message": {
                "message_id": msg["id"],
                "chat": {"id": sender_user["id"], "type": "private"},
                "from": {"id": sender_user["id"], "username": sender_user["username"], "display_name": sender_user["display_name"]},
                "text": msg.get("text", ""),
                "date": msg.get("created_at", int(time.time())),
            },
        }
        asyncio.create_task(_dispatch_webhook(bot_row["webhook_url"], update))


async def handle_bot_incoming_group(group_id: int, sender_user, msg: dict):
    with db_ctx() as conn:
        bots = conn.execute(
            """
            SELECT b.user_id, b.webhook_url
            FROM group_members gm
            JOIN bots b ON b.user_id = gm.user_id
            WHERE gm.group_id = ? AND b.webhook_url <> '' AND b.user_id <> ?
            """,
            (group_id, sender_user["id"]),
        ).fetchall()
    for b in bots:
        update = {
            "update_id": 1000000000 + msg["id"],
            "message": {
                "message_id": msg["id"],
                "chat": {"id": -group_id, "type": "group"},
                "from": {"id": sender_user["id"], "username": sender_user["username"], "display_name": sender_user["display_name"]},
                "text": msg.get("text", ""),
                "date": msg.get("created_at", int(time.time())),
            },
        }
        asyncio.create_task(_dispatch_webhook(b["webhook_url"], update))


# ---------- TELEGRAM UYUMLU BOT HTTP API ----------
def _auth_bot_token(token: str):
    with db_ctx() as conn:
        row = conn.execute(
            """
            SELECT b.*, u.username, u.display_name, u.avatar_url
            FROM bots b JOIN users u ON u.id = b.user_id
            WHERE b.token = ?
            """,
            (token,),
        ).fetchone()
    if not row:
        raise HTTPException(status_code=401, detail="Gecersiz bot tokeni")
    return row


class BotSendMessageIn(BaseModel):
    chat_id: Union[int, str]
    text: str
    reply_to_id: Optional[int] = None


class BotWebhookIn(BaseModel):
    url: str = ""


@bot_router.get("/api/bot{token}/getMe")
async def bot_get_me(token: str):
    b = _auth_bot_token(token)
    return {
        "ok": True,
        "result": {
            "id": b["user_id"],
            "is_bot": True,
            "username": b["username"],
            "display_name": b["display_name"],
            "owner_id": b["owner_id"],
        },
    }


@bot_router.get("/api/bot{token}/getUpdates")
async def bot_get_updates(token: str, offset: int = Query(default=0), limit: int = Query(default=50)):
    b = _auth_bot_token(token)
    bot_uid = b["user_id"]
    lim = min(max(1, limit), 100)
    updates = []
    with db_ctx() as conn:
        dm_rows = conn.execute(
            """
            SELECT m.*, u.username, u.display_name
            FROM messages m JOIN users u ON u.id = m.sender_id
            WHERE m.receiver_id = ? AND m.id >= ?
            ORDER BY m.id ASC LIMIT ?
            """,
            (bot_uid, offset, lim),
        ).fetchall()
        for r in dm_rows:
            updates.append(
                {
                    "update_id": r["id"],
                    "message": {
                        "message_id": r["id"],
                        "chat": {"id": r["sender_id"], "type": "private"},
                        "from": {"id": r["sender_id"], "username": r["username"], "display_name": r["display_name"]},
                        "text": r["text"] or "",
                        "date": r["created_at"],
                    },
                }
            )
        grp_offset = max(0, offset - 1000000000)
        grp_rows = conn.execute(
            """
            SELECT gm.*, u.username, u.display_name
            FROM group_messages gm
            JOIN group_members mem ON mem.group_id = gm.group_id AND mem.user_id = ?
            JOIN users u ON u.id = gm.sender_id
            WHERE gm.sender_id <> ? AND gm.id >= ?
            ORDER BY gm.id ASC LIMIT ?
            """,
            (bot_uid, bot_uid, grp_offset, lim),
        ).fetchall()
        for r in grp_rows:
            uid_val = 1000000000 + r["id"]
            if uid_val >= offset:
                updates.append(
                    {
                        "update_id": uid_val,
                        "message": {
                            "message_id": r["id"],
                            "chat": {"id": -r["group_id"], "type": "group"},
                            "from": {"id": r["sender_id"], "username": r["username"], "display_name": r["display_name"]},
                            "text": r["text"] or "",
                            "date": r["created_at"],
                        },
                    }
                )
    updates.sort(key=lambda x: x["update_id"])
    return {"ok": True, "result": updates[:lim]}


@bot_router.post("/api/bot{token}/sendMessage")
async def bot_send_message(token: str, body: BotSendMessageIn):
    b = _auth_bot_token(token)
    bot_uid = b["user_id"]
    txt = (body.text or "").strip()
    if not txt:
        raise HTTPException(status_code=400, detail="Bos mesaj gonderilemez")

    raw_cid = str(body.chat_id).strip()
    is_group = False
    target_id = 0
    if raw_cid.startswith("group:"):
        is_group = True
        target_id = int(raw_cid.split(":", 1)[1])
    else:
        val = int(raw_cid)
        if val < 0:
            is_group = True
            target_id = abs(val)
        else:
            target_id = val

    if is_group:
        now = int(time.time())
        with db_ctx() as conn:
            mids = [r["user_id"] for r in conn.execute("SELECT user_id FROM group_members WHERE group_id = ?", (target_id,)).fetchall()]
            if bot_uid not in mids:
                raise HTTPException(status_code=403, detail="Bot bu grubun uyesi degil")
            cur = conn.execute(
                "INSERT INTO group_messages (group_id, sender_id, text, reply_to_id, created_at) VALUES (?, ?, ?, ?, ?)",
                (target_id, bot_uid, txt, body.reply_to_id, now),
            )
            row = conn.execute("SELECT * FROM group_messages WHERE id = ?", (cur.lastrowid,)).fetchone()
            msg = _build_group_msg(conn, row)
        ev = {"type": "new_group_message", "message": msg}
        for uid in mids:
            await manager.send_to_user(uid, ev)
        return {"ok": True, "result": msg}

    with db_ctx() as conn:
        if not conn.execute("SELECT 1 FROM users WHERE id = ?", (target_id,)).fetchone():
            raise HTTPException(status_code=404, detail="Alici kullanici bulunamadi")
    msg = await _send_dm_from_bot(bot_uid, target_id, txt, body.reply_to_id)
    return {"ok": True, "result": msg}


@bot_router.post("/api/bot{token}/setWebhook")
async def bot_set_webhook(token: str, body: BotWebhookIn):
    b = _auth_bot_token(token)
    url = (body.url or "").strip()
    if url and not url.startswith(("http://", "https://")):
        raise HTTPException(status_code=400, detail="Webhook URL http/https ile baslamali")
    with db_ctx() as conn:
        conn.execute("UPDATE bots SET webhook_url = ? WHERE user_id = ?", (url, b["user_id"]))
    return {"ok": True, "webhook_url": url}
