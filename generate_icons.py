import struct
import zlib
from pathlib import Path

STATIC_DIR = Path(__file__).resolve().parent / "static"
STATIC_DIR.mkdir(parents=True, exist_ok=True)


def make_icon_pil(size: int, path: Path) -> bool:
    try:
        from PIL import Image, ImageDraw
        img = Image.new("RGBA", (size, size), (8, 9, 13, 255))
        draw = ImageDraw.Draw(img)
        pad = int(size * 0.14)
        # Mavi sohbet balonu / halka
        draw.ellipse((pad, pad, size - pad, size - pad), outline=(55, 151, 240, 255), width=max(10, size // 18))
        inner = int(size * 0.30)
        draw.rounded_rectangle(
            (inner, inner, size - inner, int(size * 0.68)),
            radius=max(14, size // 12),
            fill=(55, 151, 240, 255),
        )
        # Balon kuyrugu
        tail = [
            (int(size * 0.34), int(size * 0.64)),
            (int(size * 0.28), int(size * 0.76)),
            (int(size * 0.46), int(size * 0.66)),
        ]
        draw.polygon(tail, fill=(55, 151, 240, 255))
        # Uc beyaz nokta
        cy = int(size * 0.49)
        r = max(5, size // 34)
        for cx in (int(size * 0.41), int(size * 0.50), int(size * 0.59)):
            draw.ellipse((cx - r, cy - r, cx + r, cy + r), fill=(255, 255, 255, 255))
        img.save(path, "PNG")
        return True
    except Exception:
        return False


def make_icon_fallback(size: int, path: Path) -> None:
    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack("!I", len(data)) + tag + data + struct.pack("!I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    rows = []
    cx = cy = size / 2.0
    r_outer = size * 0.38
    r_inner = size * 0.25
    for y in range(size):
        row = bytearray([0])
        for x in range(size):
            d = ((x - cx) ** 2 + (y - cy) ** 2) ** 0.5
            if r_inner <= d <= r_outer:
                row.extend((55, 151, 240, 255))
            else:
                row.extend((8, 9, 13, 255))
        rows.append(bytes(row))
    raw = b"".join(rows)
    ihdr = struct.pack("!IIBBBBB", size, size, 8, 6, 0, 0, 0)
    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw, 6)) + chunk(b"IEND", b"")
    path.write_bytes(png)


for sz in (192, 512):
    out = STATIC_DIR / f"icon-{sz}.png"
    if not make_icon_pil(sz, out):
        make_icon_fallback(sz, out)
print("[+] WebAPK ikonlari olusturuldu: static/icon-192.png, static/icon-512.png")
