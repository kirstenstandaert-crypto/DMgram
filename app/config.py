import os
import secrets
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = BASE_DIR / "data"
MEDIA_DIR = DATA_DIR / "media"

AUDIO_DIR = MEDIA_DIR / "audio"
LYRICS_DIR = MEDIA_DIR / "lyrics"
ORIGINALS_DIR = MEDIA_DIR / "originals"
THUMBS_DIR = MEDIA_DIR / "thumbs"
CHUNKS_DIR = MEDIA_DIR / "chunks"
AVATARS_DIR = MEDIA_DIR / "avatars"

for d in (DATA_DIR, MEDIA_DIR, AUDIO_DIR, LYRICS_DIR, ORIGINALS_DIR, THUMBS_DIR, CHUNKS_DIR, AVATARS_DIR):
    d.mkdir(parents=True, exist_ok=True)

DB_PATH = DATA_DIR / "dmgram.db"
DATABASE_URL = os.getenv("DATABASE_URL", "").strip()
IS_POSTGRES = DATABASE_URL.startswith(("postgres://", "postgresql://"))

SECRET_FILE = DATA_DIR / "secret.key"
_env_secret = os.getenv("DMGRAM_SECRET_KEY", "").strip()
if _env_secret:
    SECRET_KEY = _env_secret
elif SECRET_FILE.exists():
    SECRET_KEY = SECRET_FILE.read_text(encoding="utf-8").strip()
else:
    SECRET_KEY = secrets.token_hex(32)
    SECRET_FILE.write_text(SECRET_KEY, encoding="utf-8")

TOKEN_TTL_SECONDS = 60 * 60 * 24 * 30  # 30 gun
NOTE_TTL_SECONDS = 60 * 60 * 24        # 24 saat
STORY_TTL_SECONDS = 60 * 60 * 24       # 24 saat
DEFAULT_ADMIN_USER = os.getenv("DMGRAM_ADMIN_USER", "admin")
DEFAULT_ADMIN_PASS = os.getenv("DMGRAM_ADMIN_PASS", "admin1234")
