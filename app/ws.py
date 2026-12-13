import time
from typing import Dict, Optional, Set
from fastapi import WebSocket
from app.database import db_ctx


class ConnectionManager:
    def __init__(self):
        self.active: Dict[int, Set[WebSocket]] = {}
        self.listening: Dict[int, Optional[dict]] = {}
        self.jam_rooms: Dict[str, dict] = {}
        self.active_calls: Dict[tuple, dict] = {}

    async def connect(self, user_id: int, ws: WebSocket):
        await ws.accept()
        first = user_id not in self.active or len(self.active[user_id]) == 0
        self.active.setdefault(user_id, set()).add(ws)
        self._touch_last_seen(user_id)
        if first:
            await self.broadcast({"type": "presence", "user_id": user_id, "online": True})

    async def disconnect(self, user_id: int, ws: WebSocket):
        conns = self.active.get(user_id)
        if conns:
            conns.discard(ws)
            if not conns:
                self.active.pop(user_id, None)
                self.listening.pop(user_id, None)
                self._touch_last_seen(user_id)
                await self.broadcast({"type": "presence", "user_id": user_id, "online": False})
                await self.broadcast({"type": "listening_update", "user_id": user_id, "song": None})

    def is_online(self, user_id: int) -> bool:
        return bool(self.active.get(user_id))

    def get_listening(self, user_id: int) -> Optional[dict]:
        return self.listening.get(user_id)

    async def set_listening(self, user_id: int, song: Optional[dict]):
        self.listening[user_id] = song
        await self.broadcast({"type": "listening_update", "user_id": user_id, "song": song})

    def _touch_last_seen(self, user_id: int):
        with db_ctx() as conn:
            conn.execute("UPDATE users SET last_seen = ? WHERE id = ?", (int(time.time()), user_id))

    async def send_to_user(self, user_id: int, payload: dict):
        conns = list(self.active.get(user_id, ()))
        for ws in conns:
            try:
                await ws.send_json(payload)
            except Exception:
                await self.disconnect(user_id, ws)

    async def broadcast(self, payload: dict):
        for uid in list(self.active.keys()):
            await self.send_to_user(uid, payload)


manager = ConnectionManager()
