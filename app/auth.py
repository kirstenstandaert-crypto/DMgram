import base64
import hashlib
import hmac
import json
import secrets
import time
from typing import Optional
from app.config import SECRET_KEY, TOKEN_TTL_SECONDS


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, 120_000)
    return f"{salt.hex()}${dk.hex()}"


def verify_password(password: str, stored_hash: str) -> bool:
    try:
        salt_hex, dk_hex = stored_hash.split("$", 1)
        salt = bytes.fromhex(salt_hex)
        expected = bytes.fromhex(dk_hex)
    except Exception:
        return False
    actual = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, 120_000)
    return hmac.compare_digest(actual, expected)


def _b64e(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64d(text: str) -> bytes:
    pad = "=" * (-len(text) % 4)
    return base64.urlsafe_b64decode(text + pad)


def create_token(user_id: int, role: str) -> str:
    payload = {
        "uid": user_id,
        "role": role,
        "exp": int(time.time()) + TOKEN_TTL_SECONDS,
    }
    raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    p64 = _b64e(raw)
    sig = hmac.new(SECRET_KEY.encode("utf-8"), p64.encode("ascii"), hashlib.sha256).digest()
    return f"{p64}.{_b64e(sig)}"


def verify_token(token: str) -> Optional[dict]:
    if not token or "." not in token:
        return None
    try:
        p64, s64 = token.split(".", 1)
        expected_sig = hmac.new(SECRET_KEY.encode("utf-8"), p64.encode("ascii"), hashlib.sha256).digest()
        if not hmac.compare_digest(_b64e(expected_sig), s64):
            return None
        payload = json.loads(_b64d(p64).decode("utf-8"))
        if payload.get("exp", 0) < int(time.time()):
            return None
        return payload
    except Exception:
        return None
