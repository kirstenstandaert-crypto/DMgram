import shutil
import asyncio
import json
import re
import subprocess
import sys
import time
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import httpx

from app.config import AUDIO_DIR, BASE_DIR, DATA_DIR, LYRICS_DIR
from app.database import db_ctx

try:
    from yt_dlp import YoutubeDL
except Exception:
    YoutubeDL = None

try:
    from ytmusicapi import YTMusic
    _ytm = YTMusic()
except Exception:
    _ytm = None

COOKIES_FILE = DATA_DIR / "cookies.txt"

def _sync_cookies_from_secrets() -> None:
    for src_path in (Path("/etc/secrets/cookies.txt"), BASE_DIR / "cookies.txt"):
        if src_path.exists() and src_path.stat().st_size > 20:
            try:
                shutil.copyfile(src_path, COOKIES_FILE)
                return
            except Exception:
                pass

_sync_cookies_from_secrets()

_download_locks: Dict[str, asyncio.Lock] = {}
_track_mem_cache: Dict[str, dict] = {}
_search_mem_cache: Dict[str, Tuple[float, List[dict]]] = {}

_VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{6,20}$")
_LRC_TIME_RE = re.compile(r"\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]")


def _get_lock(video_id: str) -> asyncio.Lock:
    if video_id not in _download_locks:
        _download_locks[video_id] = asyncio.Lock()
    return _download_locks[video_id]


def parse_lrc(lrc_text: str) -> List[dict]:
    if not lrc_text:
        return []
    entries = []
    for raw_line in lrc_text.splitlines():
        matches = list(_LRC_TIME_RE.finditer(raw_line))
        if not matches:
            continue
        lyric_text = _LRC_TIME_RE.sub("", raw_line).strip()
        if not lyric_text:
            continue
        for m in matches:
            mins = int(m.group(1))
            secs = int(m.group(2))
            frac = m.group(3) or "0"
            ms = int(frac.ljust(3, "0")[:3]) / 1000.0
            entries.append({"time": round(mins * 60 + secs + ms, 3), "text": lyric_text})
    entries.sort(key=lambda x: x["time"])
    return entries


def _clean_song_title(title: str) -> str:
    cleaned = re.sub(
        r"\s*[\(\[](?:official|audio|video|lyrics|hd|4k|prod\.|ft\.|feat\.).*?[\)\]]",
        "",
        title,
        flags=re.I,
    )
    return re.sub(r"\s+", " ", cleaned).strip()


def _parse_duration_str(text: str) -> int:
    if not text:
        return 0
    parts = [int(p) for p in text.split(":") if p.isdigit()]
    if len(parts) == 2:
        return parts[0] * 60 + parts[1]
    if len(parts) == 3:
        return parts[0] * 3600 + parts[1] * 60 + parts[2]
    return 0


def _search_sync(query: str) -> List[dict]:
    results = []
    if _ytm is not None:
        try:
            items = _ytm.search(query, filter="songs", limit=8)
            for it in items:
                vid = it.get("videoId")
                if not vid:
                    continue
                artists = ", ".join(a.get("name", "") for a in it.get("artists", []) if a.get("name"))
                thumbs = it.get("thumbnails") or []
                thumb = thumbs[-1]["url"] if thumbs else ""
                dur = it.get("duration_seconds") or _parse_duration_str(it.get("duration", ""))
                results.append(
                    {
                        "video_id": vid,
                        "title": it.get("title", "Bilinmeyen Sarki"),
                        "artist": artists or "Bilinmeyen Sanatci",
                        "duration": int(dur or 0),
                        "thumbnail": thumb,
                    }
                )
            if results:
                return results
        except Exception:
            pass

    if YoutubeDL is not None:
        try:
            ydl_opts = {
                "quiet": True,
                "no_warnings": True,
                "extract_flat": True,
                "skip_download": True,
                "socket_timeout": 12,
            }
            if COOKIES_FILE.exists():
                ydl_opts["cookiefile"] = str(COOKIES_FILE)
            with YoutubeDL(ydl_opts) as ydl:
                info = ydl.extract_info(f"ytsearch8:{query}", download=False)
                for data in (info or {}).get("entries") or []:
                    vid = data.get("id")
                    if not vid:
                        continue
                    results.append(
                        {
                            "video_id": vid,
                            "title": data.get("title") or "Bilinmeyen Sarki",
                            "artist": data.get("uploader") or data.get("channel") or "",
                            "duration": int(data.get("duration") or 0),
                            "thumbnail": data.get("thumbnail") or f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg",
                        }
                    )
            return results
        except Exception:
            pass

    cmd = [
        sys.executable, "-m", "yt_dlp",
        "--flat-playlist", "--dump-json", "--no-warnings",
        f"ytsearch8:{query}",
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=25)
    for line in proc.stdout.splitlines():
        if not line.strip():
            continue
        try:
            data = json.loads(line)
            vid = data.get("id")
            if not vid:
                continue
            results.append(
                {
                    "video_id": vid,
                    "title": data.get("title") or "Bilinmeyen Sarki",
                    "artist": data.get("uploader") or data.get("channel") or "",
                    "duration": int(data.get("duration") or 0),
                    "thumbnail": data.get("thumbnail") or f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg",
                }
            )
        except Exception:
            continue
    return results


async def search_songs(query: str) -> List[dict]:
    q = query.strip()
    if not q:
        return []
    key = q.lower()
    now = time.time()
    cached = _search_mem_cache.get(key)
    if cached and now - cached[0] < 300:
        return cached[1]
    res = await asyncio.to_thread(_search_sync, q)
    if len(_search_mem_cache) > 100:
        _search_mem_cache.clear()
    _search_mem_cache[key] = (now, res)
    return res


async def fetch_lrclib_synced(title: str, artist: str, duration: int) -> str:
    clean_title = _clean_song_title(title)
    if not clean_title:
        return ""
    primary_artist = artist.split(",")[0].strip() if artist else ""
    headers = {"User-Agent": "DMGram/1.0 (https://github.com/local/dmgram)"}

    async with httpx.AsyncClient(timeout=8.0, headers=headers) as client:
        if primary_artist:
            try:
                params = {"track_name": clean_title, "artist_name": primary_artist}
                if duration > 0:
                    params["duration"] = str(duration)
                r = await client.get("https://lrclib.net/api/get", params=params)
                if r.status_code == 200:
                    synced = (r.json().get("syncedLyrics") or "").strip()
                    if synced:
                        return synced
            except Exception:
                pass

        sq = f"{primary_artist} {clean_title}".strip()
        try:
            r = await client.get("https://lrclib.net/api/search", params={"q": sq})
            if r.status_code == 200:
                candidates = [c for c in r.json() if (c.get("syncedLyrics") or "").strip()]
                if candidates:
                    if duration > 0:
                        candidates.sort(key=lambda c: abs((c.get("duration") or 0) - duration))
                    return candidates[0]["syncedLyrics"].strip()
        except Exception:
            pass
    return ""


def _download_audio_sync(video_id: str) -> tuple[Path, str, dict]:
    out_tpl = str(AUDIO_DIR / f"{video_id}.%(ext)s")
    # 128 kbps civari m4a: hizli iner, iPhone/Android tarayicida sorunsuz akar
    fmt = "bestaudio[abr<=128][ext=m4a]/bestaudio[abr<=160][ext=m4a]/bestaudio[ext=m4a]/bestaudio[abr<=128]/bestaudio"
    url = f"https://www.youtube.com/watch?v={video_id}"
    info = {}

    if YoutubeDL is not None:
        ydl_opts = {
            "format": fmt,
            "outtmpl": out_tpl,
            "noplaylist": True,
            "quiet": True,
            "no_warnings": True,
            "concurrent_fragment_downloads": 4,
            "socket_timeout": 15,
            "retries": 2,
            "geo_bypass": True,
        }
        if COOKIES_FILE.exists():
            ydl_opts["cookiefile"] = str(COOKIES_FILE)
        with YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(url, download=True) or {}
    else:
        cmd = [
            sys.executable, "-m", "yt_dlp",
            "-f", fmt,
            "--no-playlist", "--no-warnings", "-N", "4",
            "--print-json", "-o", out_tpl, url,
        ]
        if COOKIES_FILE.exists():
            cmd.extend(["--cookies", str(COOKIES_FILE)])
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
        if proc.returncode != 0:
            raise RuntimeError(f"yt-dlp hatasi: {proc.stderr.strip()[:250]}")
        for line in reversed(proc.stdout.splitlines()):
            if line.strip().startswith("{"):
                try:
                    info = json.loads(line)
                    break
                except Exception:
                    pass

    matches = sorted(AUDIO_DIR.glob(f"{video_id}.*"))
    audio_file = next((p for p in matches if not p.name.endswith(".part")), None)
    if not audio_file or not audio_file.exists():
        raise RuntimeError("Ses dosyasi indirilemedi.")

    ext = audio_file.suffix.lower()
    mime_map = {
        ".m4a": "audio/mp4",
        ".mp4": "audio/mp4",
        ".webm": "audio/webm",
        ".opus": "audio/ogg",
        ".ogg": "audio/ogg",
        ".mp3": "audio/mpeg",
    }
    return audio_file, mime_map.get(ext, "audio/mp4"), info


def format_track_row(row) -> Optional[dict]:
    if not row:
        return None
    lrc_text = ""
    try:
        lrc_text = row["lrc_text"] or ""
    except Exception:
        lrc_text = ""
    if not lrc_text:
        lrc_path = Path(row["lrc_path"]) if row["lrc_path"] else None
        if lrc_path and lrc_path.exists():
            lrc_text = lrc_path.read_text(encoding="utf-8", errors="ignore")
    lyrics = parse_lrc(lrc_text)
    return {
        "video_id": row["video_id"],
        "title": row["title"],
        "artist": row["artist"],
        "duration": row["duration"],
        "thumbnail": row["thumbnail"],
        "audio_url": f"/api/music/stream/{row['video_id']}",
        "has_synced_lyrics": bool(lyrics),
        "lyrics": lyrics,
    }


def get_cached_track(video_id: str) -> Optional[dict]:
    if not video_id:
        return None
    if video_id in _track_mem_cache:
        return _track_mem_cache[video_id]
    with db_ctx() as conn:
        row = conn.execute("SELECT * FROM tracks WHERE video_id = ?", (video_id,)).fetchone()
    if not row:
        return None
    formatted = format_track_row(row)
    if len(_track_mem_cache) > 300:
        _track_mem_cache.clear()
    _track_mem_cache[video_id] = formatted
    return formatted


async def prepare_track(
    video_id: str,
    title: str = "",
    artist: str = "",
    duration: int = 0,
    thumbnail: str = "",
) -> dict:
    if not _VIDEO_ID_RE.match(video_id):
        raise ValueError("Gecersiz video_id")

    def _has_audio_file(vid: str) -> bool:
        with db_ctx() as c:
            r = c.execute("SELECT file_path FROM tracks WHERE video_id = ?", (vid,)).fetchone()
        return bool(r and Path(r["file_path"]).exists())

    cached = get_cached_track(video_id)
    if cached and _has_audio_file(video_id):
        return cached

    lock = _get_lock(video_id)
    async with lock:
        cached = get_cached_track(video_id)
        if cached and _has_audio_file(video_id):
            return cached

        lrc_file = LYRICS_DIR / f"{video_id}.lrc"

        # Ses indirme ile LRCLIB soz cekimini PARALEL baslat
        audio_task = asyncio.to_thread(_download_audio_sync, video_id)
        if lrc_file.exists():
            lyrics_task = asyncio.sleep(0, result=lrc_file.read_text(encoding="utf-8", errors="ignore"))
        elif title.strip():
            lyrics_task = fetch_lrclib_synced(title, artist, duration)
        else:
            lyrics_task = asyncio.sleep(0, result="")

        (audio_path, mime_type, info), synced_lrc = await asyncio.gather(audio_task, lyrics_task)

        final_title = title.strip() or info.get("track") or info.get("title") or "Bilinmeyen Sarki"
        final_artist = artist.strip() or info.get("artist") or info.get("uploader") or ""
        final_duration = int(duration or info.get("duration") or 0)
        final_thumb = thumbnail.strip() or info.get("thumbnail") or f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg"

        if not synced_lrc and not lrc_file.exists() and not title.strip():
            synced_lrc = await fetch_lrclib_synced(final_title, final_artist, final_duration)
        if not lrc_file.exists():
            lrc_file.write_text(synced_lrc or "", encoding="utf-8")

        has_synced = 1 if parse_lrc(synced_lrc or "") else 0
        now = int(time.time())
        with db_ctx() as conn:
            conn.execute(
                """
                INSERT INTO tracks (video_id, title, artist, duration, thumbnail, file_path, mime_type, lrc_path, lrc_text, has_synced_lyrics, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(video_id) DO UPDATE SET
                    title=excluded.title,
                    artist=excluded.artist,
                    duration=excluded.duration,
                    thumbnail=excluded.thumbnail,
                    file_path=excluded.file_path,
                    mime_type=excluded.mime_type,
                    lrc_path=excluded.lrc_path,
                    lrc_text=excluded.lrc_text,
                    has_synced_lyrics=excluded.has_synced_lyrics
                """,
                (
                    video_id,
                    final_title,
                    final_artist,
                    final_duration,
                    final_thumb,
                    str(audio_path),
                    mime_type,
                    str(lrc_file),
                    synced_lrc or "",
                    has_synced,
                    now,
                ),
            )
            row = conn.execute("SELECT * FROM tracks WHERE video_id = ?", (video_id,)).fetchone()
        formatted = format_track_row(row)
        _track_mem_cache[video_id] = formatted
        return formatted
