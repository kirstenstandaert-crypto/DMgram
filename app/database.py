import re
import sqlite3
import time
from contextlib import contextmanager

from app.auth import hash_password
from app.config import DATABASE_URL, DB_PATH, DEFAULT_ADMIN_PASS, DEFAULT_ADMIN_USER, IS_POSTGRES

if IS_POSTGRES:
    import psycopg
    from psycopg.rows import dict_row

_RETURNING_ID_RE = re.compile(
    r"^\s*INSERT\s+INTO\s+(users|stories|messages|groups|group_messages|chat_playlist|stickers|posts|user_avatars|bots|sticker_packs|user_stickers)\b",
    re.I,
)


class _PGCursorWrapper:
    def __init__(self, raw_cur, lastrowid=None):
        self._cur = raw_cur
        self.lastrowid = lastrowid
        self.rowcount = raw_cur.rowcount

    def fetchone(self):
        return self._cur.fetchone()

    def fetchall(self):
        return self._cur.fetchall()


class _PGConnWrapper:
    def __init__(self, raw_conn):
        self._conn = raw_conn

    def _adapt_sql(self, sql: str) -> tuple[str, bool]:
        s = sql.strip()
        upper = s.upper()
        if upper.startswith("INSERT OR IGNORE INTO "):
            s = "INSERT INTO " + s[len("INSERT OR IGNORE INTO "):]
            if "ON CONFLICT" not in upper:
                s = s.rstrip("; ") + " ON CONFLICT DO NOTHING"
        s = s.replace("?", "%s")
        want_id = False
        u2 = s.upper()
        if _RETURNING_ID_RE.match(s) and "ON CONFLICT" not in u2 and "RETURNING" not in u2:
            s = s.rstrip("; ") + " RETURNING id"
            want_id = True
        return s, want_id

    def execute(self, sql: str, params=()):
        adapted, want_id = self._adapt_sql(sql)
        cur = self._conn.execute(adapted, params or None)
        lastrowid = None
        if want_id:
            row = cur.fetchone()
            if row and "id" in row:
                lastrowid = row["id"]
        return _PGCursorWrapper(cur, lastrowid=lastrowid)

    def commit(self):
        self._conn.commit()

    def rollback(self):
        self._conn.rollback()

    def close(self):
        self._conn.close()


def get_connection():
    if IS_POSTGRES:
        raw = psycopg.connect(DATABASE_URL, row_factory=dict_row, connect_timeout=15)
        return _PGConnWrapper(raw)
    conn = sqlite3.connect(str(DB_PATH), timeout=30, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA synchronous=NORMAL;")
    conn.execute("PRAGMA foreign_keys=ON;")
    return conn


@contextmanager
def db_ctx():
    conn = get_connection()
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def _ensure_column(conn, table: str, col: str, col_def: str) -> None:
    if IS_POSTGRES:
        conn.execute(f"ALTER TABLE {table} ADD COLUMN IF NOT EXISTS {col} {col_def}")
        return
    cols = {r["name"] for r in conn.execute(f"PRAGMA table_info({table})").fetchall()}
    if col not in cols:
        conn.execute(f"ALTER TABLE {table} ADD COLUMN {col} {col_def}")


_PG_DDL = [
    """CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        username TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        display_name TEXT NOT NULL,
        bio TEXT DEFAULT '',
        avatar_url TEXT DEFAULT '',
        role TEXT NOT NULL DEFAULT 'user',
        pinned_song_id TEXT DEFAULT NULL,
        pinned_song_start INTEGER DEFAULT 0,
        last_seen BIGINT DEFAULT 0,
        created_at BIGINT NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS tracks (
        video_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        artist TEXT DEFAULT '',
        duration INTEGER DEFAULT 0,
        thumbnail TEXT DEFAULT '',
        file_path TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        lrc_path TEXT DEFAULT '',
        lrc_text TEXT DEFAULT '',
        has_synced_lyrics INTEGER DEFAULT 0,
        created_at BIGINT NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS media_files (
        id TEXT PRIMARY KEY,
        uploader_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        filename TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        media_type TEXT NOT NULL,
        size BIGINT NOT NULL,
        original_path TEXT NOT NULL,
        thumb_path TEXT DEFAULT '',
        created_at BIGINT NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS notes (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        text TEXT DEFAULT '',
        song_id TEXT DEFAULT NULL,
        song_start INTEGER DEFAULT 0,
        created_at BIGINT NOT NULL,
        expires_at BIGINT NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS stories (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        media_id TEXT NOT NULL REFERENCES media_files(id) ON DELETE CASCADE,
        caption TEXT DEFAULT '',
        overlay_text TEXT DEFAULT '',
        song_id TEXT DEFAULT NULL,
        song_start INTEGER DEFAULT 0,
        lyrics_style TEXT DEFAULT 'classic',
        lyrics_pos TEXT DEFAULT 'bottom',
        is_close_friends INTEGER DEFAULT 0,
        created_at BIGINT NOT NULL,
        expires_at BIGINT NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS story_views (
        story_id INTEGER NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
        viewer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        viewed_at BIGINT NOT NULL,
        PRIMARY KEY (story_id, viewer_id)
    )""",
    """CREATE TABLE IF NOT EXISTS story_likes (
        story_id INTEGER NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at BIGINT NOT NULL,
        PRIMARY KEY (story_id, user_id)
    )""",
    """CREATE TABLE IF NOT EXISTS story_polls (
        story_id INTEGER PRIMARY KEY REFERENCES stories(id) ON DELETE CASCADE,
        question TEXT NOT NULL,
        opt_a TEXT NOT NULL,
        opt_b TEXT NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS story_poll_votes (
        story_id INTEGER NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        choice TEXT NOT NULL,
        PRIMARY KEY (story_id, user_id)
    )""",
    """CREATE TABLE IF NOT EXISTS close_friends (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        friend_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        PRIMARY KEY (user_id, friend_id)
    )""",
    """CREATE TABLE IF NOT EXISTS messages (
        id SERIAL PRIMARY KEY,
        sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        receiver_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        text TEXT DEFAULT '',
        media_id TEXT DEFAULT NULL,
        song_id TEXT DEFAULT NULL,
        song_start INTEGER DEFAULT 0,
        view_once INTEGER DEFAULT 0,
        view_once_opened INTEGER DEFAULT 0,
        reply_to_id INTEGER DEFAULT NULL,
        context_type TEXT DEFAULT NULL,
        context_text TEXT DEFAULT NULL,
        is_read INTEGER DEFAULT 0,
        edited_at BIGINT DEFAULT 0,
        created_at BIGINT NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS message_reactions (
        message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        emoji TEXT NOT NULL,
        PRIMARY KEY (message_id, user_id)
    )""",
    """CREATE TABLE IF NOT EXISTS groups (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        avatar_url TEXT DEFAULT '',
        creator_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at BIGINT NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS group_members (
        group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role TEXT NOT NULL DEFAULT 'member',
        joined_at BIGINT NOT NULL,
        PRIMARY KEY (group_id, user_id)
    )""",
    """CREATE TABLE IF NOT EXISTS group_messages (
        id SERIAL PRIMARY KEY,
        group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
        sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        text TEXT DEFAULT '',
        media_id TEXT DEFAULT NULL,
        song_id TEXT DEFAULT NULL,
        song_start INTEGER DEFAULT 0,
        view_once INTEGER DEFAULT 0,
        view_once_opened INTEGER DEFAULT 0,
        reply_to_id INTEGER DEFAULT NULL,
        edited_at BIGINT DEFAULT 0,
        created_at BIGINT NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS group_message_reactions (
        message_id INTEGER NOT NULL REFERENCES group_messages(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        emoji TEXT NOT NULL,
        PRIMARY KEY (message_id, user_id)
    )""",
    """CREATE TABLE IF NOT EXISTS chat_themes (
        chat_key TEXT PRIMARY KEY,
        color TEXT NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS chat_playlist (
        id SERIAL PRIMARY KEY,
        chat_key TEXT NOT NULL,
        video_id TEXT NOT NULL,
        added_by INTEGER NOT NULL,
        created_at BIGINT NOT NULL,
        UNIQUE(chat_key, video_id)
    )""",
    "CREATE INDEX IF NOT EXISTS idx_messages_pair ON messages(sender_id, receiver_id, id)",
    "CREATE INDEX IF NOT EXISTS idx_group_messages_gid ON group_messages(group_id, id)",
    "CREATE INDEX IF NOT EXISTS idx_playlist_key ON chat_playlist(chat_key, id)",
    "CREATE INDEX IF NOT EXISTS idx_stories_exp ON stories(expires_at)",
    "CREATE INDEX IF NOT EXISTS idx_notes_exp ON notes(expires_at)",
]

_SQLITE_DDL = """
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    display_name TEXT NOT NULL,
    bio TEXT DEFAULT '',
    avatar_url TEXT DEFAULT '',
    role TEXT NOT NULL DEFAULT 'user',
    pinned_song_id TEXT DEFAULT NULL,
    pinned_song_start INTEGER DEFAULT 0,
    last_seen INTEGER DEFAULT 0,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tracks (
    video_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    artist TEXT DEFAULT '',
    duration INTEGER DEFAULT 0,
    thumbnail TEXT DEFAULT '',
    file_path TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    lrc_path TEXT DEFAULT '',
    lrc_text TEXT DEFAULT '',
    has_synced_lyrics INTEGER DEFAULT 0,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS media_files (
    id TEXT PRIMARY KEY,
    uploader_id INTEGER NOT NULL,
    filename TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    media_type TEXT NOT NULL,
    size INTEGER NOT NULL,
    original_path TEXT NOT NULL,
    thumb_path TEXT DEFAULT '',
    created_at INTEGER NOT NULL,
    FOREIGN KEY(uploader_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS notes (
    user_id INTEGER PRIMARY KEY,
    text TEXT DEFAULT '',
    song_id TEXT DEFAULT NULL,
    song_start INTEGER DEFAULT 0,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS stories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    media_id TEXT NOT NULL,
    caption TEXT DEFAULT '',
    overlay_text TEXT DEFAULT '',
    song_id TEXT DEFAULT NULL,
    song_start INTEGER DEFAULT 0,
    lyrics_style TEXT DEFAULT 'classic',
    lyrics_pos TEXT DEFAULT 'bottom',
    is_close_friends INTEGER DEFAULT 0,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY(media_id) REFERENCES media_files(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS story_views (
    story_id INTEGER NOT NULL,
    viewer_id INTEGER NOT NULL,
    viewed_at INTEGER NOT NULL,
    PRIMARY KEY (story_id, viewer_id),
    FOREIGN KEY(story_id) REFERENCES stories(id) ON DELETE CASCADE,
    FOREIGN KEY(viewer_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS story_likes (
    story_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (story_id, user_id),
    FOREIGN KEY(story_id) REFERENCES stories(id) ON DELETE CASCADE,
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS story_polls (
    story_id INTEGER PRIMARY KEY,
    question TEXT NOT NULL,
    opt_a TEXT NOT NULL,
    opt_b TEXT NOT NULL,
    FOREIGN KEY(story_id) REFERENCES stories(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS story_poll_votes (
    story_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    choice TEXT NOT NULL,
    PRIMARY KEY (story_id, user_id),
    FOREIGN KEY(story_id) REFERENCES stories(id) ON DELETE CASCADE,
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS close_friends (
    user_id INTEGER NOT NULL,
    friend_id INTEGER NOT NULL,
    PRIMARY KEY (user_id, friend_id),
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY(friend_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sender_id INTEGER NOT NULL,
    receiver_id INTEGER NOT NULL,
    text TEXT DEFAULT '',
    media_id TEXT DEFAULT NULL,
    song_id TEXT DEFAULT NULL,
    song_start INTEGER DEFAULT 0,
    view_once INTEGER DEFAULT 0,
    view_once_opened INTEGER DEFAULT 0,
    reply_to_id INTEGER DEFAULT NULL,
    context_type TEXT DEFAULT NULL,
    context_text TEXT DEFAULT NULL,
    is_read INTEGER DEFAULT 0,
    edited_at INTEGER DEFAULT 0,
    created_at INTEGER NOT NULL,
    FOREIGN KEY(sender_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY(receiver_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS message_reactions (
    message_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    emoji TEXT NOT NULL,
    PRIMARY KEY (message_id, user_id),
    FOREIGN KEY(message_id) REFERENCES messages(id) ON DELETE CASCADE,
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS groups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    avatar_url TEXT DEFAULT '',
    creator_id INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    FOREIGN KEY(creator_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS group_members (
    group_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    role TEXT NOT NULL DEFAULT 'member',
    joined_at INTEGER NOT NULL,
    PRIMARY KEY (group_id, user_id),
    FOREIGN KEY(group_id) REFERENCES groups(id) ON DELETE CASCADE,
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS group_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    group_id INTEGER NOT NULL,
    sender_id INTEGER NOT NULL,
    text TEXT DEFAULT '',
    media_id TEXT DEFAULT NULL,
    song_id TEXT DEFAULT NULL,
    song_start INTEGER DEFAULT 0,
    view_once INTEGER DEFAULT 0,
    view_once_opened INTEGER DEFAULT 0,
    reply_to_id INTEGER DEFAULT NULL,
    edited_at INTEGER DEFAULT 0,
    created_at INTEGER NOT NULL,
    FOREIGN KEY(group_id) REFERENCES groups(id) ON DELETE CASCADE,
    FOREIGN KEY(sender_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS group_message_reactions (
    message_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    emoji TEXT NOT NULL,
    PRIMARY KEY (message_id, user_id),
    FOREIGN KEY(message_id) REFERENCES group_messages(id) ON DELETE CASCADE,
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS chat_themes (
    chat_key TEXT PRIMARY KEY,
    color TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS chat_playlist (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_key TEXT NOT NULL,
    video_id TEXT NOT NULL,
    added_by INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE(chat_key, video_id)
);
CREATE INDEX IF NOT EXISTS idx_messages_pair ON messages(sender_id, receiver_id, id);
CREATE INDEX IF NOT EXISTS idx_group_messages_gid ON group_messages(group_id, id);
CREATE INDEX IF NOT EXISTS idx_playlist_key ON chat_playlist(chat_key, id);
CREATE INDEX IF NOT EXISTS idx_stories_exp ON stories(expires_at);
CREATE INDEX IF NOT EXISTS idx_notes_exp ON notes(expires_at);
"""


def init_db() -> bool:
    created_default_admin = False
    with db_ctx() as conn:
        if IS_POSTGRES:
            for stmt in _PG_DDL:
                conn.execute(stmt)
        else:
            conn.executescript(_SQLITE_DDL)

        for tbl in ("messages", "group_messages"):
            _ensure_column(conn, tbl, "song_id", "TEXT DEFAULT NULL")
            _ensure_column(conn, tbl, "song_start", "INTEGER DEFAULT 0")
            _ensure_column(conn, tbl, "view_once", "INTEGER DEFAULT 0")
            _ensure_column(conn, tbl, "view_once_opened", "INTEGER DEFAULT 0")
            _ensure_column(conn, tbl, "edited_at", "BIGINT DEFAULT 0")

        _ensure_column(conn, "tracks", "lrc_text", "TEXT DEFAULT ''")
        _ensure_column(conn, "stories", "lyrics_style", "TEXT DEFAULT 'classic'")
        _ensure_column(conn, "stories", "lyrics_pos", "TEXT DEFAULT 'bottom'")
        _ensure_column(conn, "stories", "overlay_text", "TEXT DEFAULT ''")
        _ensure_column(conn, "stories", "is_close_friends", "INTEGER DEFAULT 0")

        if IS_POSTGRES:
            conn.execute(
                """CREATE TABLE IF NOT EXISTS stickers (
                    id SERIAL PRIMARY KEY,
                    creator_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    name TEXT DEFAULT '',
                    filename TEXT NOT NULL,
                    created_at BIGINT NOT NULL
                )"""
            )
        else:
            conn.execute(
                """CREATE TABLE IF NOT EXISTS stickers (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    creator_id INTEGER NOT NULL,
                    name TEXT DEFAULT '',
                    filename TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    FOREIGN KEY(creator_id) REFERENCES users(id) ON DELETE CASCADE
                )"""
            )
        for tbl in ("messages", "group_messages"):
            _ensure_column(conn, tbl, "sticker_id", "INTEGER DEFAULT NULL")

        if IS_POSTGRES:
            _ensure_column(conn, "chat_themes", "color", "TEXT DEFAULT '#3797F0'")
        else:
            t_cols = {r["name"] for r in conn.execute("PRAGMA table_info(chat_themes)").fetchall()}
            if "color" not in t_cols:
                conn.execute("DROP TABLE IF EXISTS chat_themes")
                conn.execute("CREATE TABLE chat_themes (chat_key TEXT PRIMARY KEY, color TEXT NOT NULL)")

        if IS_POSTGRES:
            conn.execute(
                """CREATE TABLE IF NOT EXISTS posts (
                    id SERIAL PRIMARY KEY,
                    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    media_id TEXT NOT NULL REFERENCES media_files(id) ON DELETE CASCADE,
                    caption TEXT DEFAULT '',
                    created_at BIGINT NOT NULL
                )"""
            )
            conn.execute(
                """CREATE TABLE IF NOT EXISTS post_likes (
                    post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
                    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    created_at BIGINT NOT NULL,
                    PRIMARY KEY (post_id, user_id)
                )"""
            )
        else:
            conn.execute(
                """CREATE TABLE IF NOT EXISTS posts (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    user_id INTEGER NOT NULL,
                    media_id TEXT NOT NULL,
                    caption TEXT DEFAULT '',
                    created_at INTEGER NOT NULL,
                    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE,
                    FOREIGN KEY(media_id) REFERENCES media_files(id) ON DELETE CASCADE
                )"""
            )
            conn.execute(
                """CREATE TABLE IF NOT EXISTS post_likes (
                    post_id INTEGER NOT NULL,
                    user_id INTEGER NOT NULL,
                    created_at INTEGER NOT NULL,
                    PRIMARY KEY (post_id, user_id),
                    FOREIGN KEY(post_id) REFERENCES posts(id) ON DELETE CASCADE,
                    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
                )"""
            )

        _ensure_column(conn, "posts", "song_id", "TEXT DEFAULT NULL")
        _ensure_column(conn, "posts", "song_start", "INTEGER DEFAULT 0")
        _ensure_column(conn, "posts", "show_lyrics", "INTEGER DEFAULT 0")

        _ensure_column(conn, "users", "is_bot", "INTEGER DEFAULT 0")
        if IS_POSTGRES:
            conn.execute(
                """CREATE TABLE IF NOT EXISTS user_avatars (
                    id SERIAL PRIMARY KEY,
                    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    filename TEXT NOT NULL,
                    media_type TEXT NOT NULL DEFAULT 'image',
                    mime_type TEXT NOT NULL DEFAULT 'image/jpeg',
                    created_at BIGINT NOT NULL
                )"""
            )
            conn.execute(
                """CREATE TABLE IF NOT EXISTS bots (
                    id SERIAL PRIMARY KEY,
                    user_id INTEGER UNIQUE NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    token TEXT UNIQUE NOT NULL,
                    webhook_url TEXT DEFAULT '',
                    created_at BIGINT NOT NULL
                )"""
            )
        else:
            conn.execute(
                """CREATE TABLE IF NOT EXISTS user_avatars (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    user_id INTEGER NOT NULL,
                    filename TEXT NOT NULL,
                    media_type TEXT NOT NULL DEFAULT 'image',
                    mime_type TEXT NOT NULL DEFAULT 'image/jpeg',
                    created_at INTEGER NOT NULL,
                    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
                )"""
            )
            conn.execute(
                """CREATE TABLE IF NOT EXISTS bots (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    user_id INTEGER UNIQUE NOT NULL,
                    owner_id INTEGER NOT NULL,
                    token TEXT UNIQUE NOT NULL,
                    webhook_url TEXT DEFAULT '',
                    created_at INTEGER NOT NULL,
                    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE,
                    FOREIGN KEY(owner_id) REFERENCES users(id) ON DELETE CASCADE
                )"""
            )

        if IS_POSTGRES:
            conn.execute(
                """CREATE TABLE IF NOT EXISTS sticker_packs (
                    id SERIAL PRIMARY KEY,
                    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    name TEXT NOT NULL,
                    created_at BIGINT NOT NULL
                )"""
            )
            conn.execute(
                """CREATE TABLE IF NOT EXISTS user_stickers (
                    id SERIAL PRIMARY KEY,
                    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    sticker_id INTEGER NOT NULL REFERENCES stickers(id) ON DELETE CASCADE,
                    pack_id INTEGER DEFAULT NULL REFERENCES sticker_packs(id) ON DELETE SET NULL,
                    created_at BIGINT NOT NULL,
                    UNIQUE(user_id, sticker_id)
                )"""
            )
        else:
            conn.execute(
                """CREATE TABLE IF NOT EXISTS sticker_packs (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    user_id INTEGER NOT NULL,
                    name TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
                )"""
            )
            conn.execute(
                """CREATE TABLE IF NOT EXISTS user_stickers (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    user_id INTEGER NOT NULL,
                    sticker_id INTEGER NOT NULL,
                    pack_id INTEGER DEFAULT NULL,
                    created_at INTEGER NOT NULL,
                    UNIQUE(user_id, sticker_id),
                    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE,
                    FOREIGN KEY(sticker_id) REFERENCES stickers(id) ON DELETE CASCADE,
                    FOREIGN KEY(pack_id) REFERENCES sticker_packs(id) ON DELETE SET NULL
                )"""
            )
        _ensure_column(conn, "stickers", "migrated_priv", "INTEGER DEFAULT 0")
        unmig = conn.execute(
            "SELECT id, creator_id, created_at FROM stickers WHERE migrated_priv = 0 OR migrated_priv IS NULL"
        ).fetchall()
        for sr in unmig:
            conn.execute(
                "INSERT OR IGNORE INTO user_stickers (user_id, sticker_id, pack_id, created_at) VALUES (?, ?, NULL, ?)",
                (sr["creator_id"], sr["id"], sr["created_at"]),
            )
            conn.execute("UPDATE stickers SET migrated_priv = 1 WHERE id = ?", (sr["id"],))

        row = conn.execute("SELECT COUNT(*) AS c FROM users").fetchone()
        if row["c"] == 0:
            now = int(time.time())
            conn.execute(
                "INSERT INTO users (username, password_hash, display_name, role, last_seen, created_at) VALUES (?, ?, ?, 'admin', ?, ?)",
                (DEFAULT_ADMIN_USER, hash_password(DEFAULT_ADMIN_PASS), "Yonetici", now, now),
            )
            created_default_admin = True
    return created_default_admin
