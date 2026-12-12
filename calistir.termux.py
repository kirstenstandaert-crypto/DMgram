#!/usr/bin/env python3
"""Termux ozel baslatici: wake-lock + dusuk kaynakli uvicorn + opsiyonel cloudflared tunel."""
import argparse
import re
import shutil
import subprocess
import threading
import uvicorn

from app.config import DEFAULT_ADMIN_PASS, DEFAULT_ADMIN_USER
from app.database import init_db


def start_cloudflare_tunnel(port: int):
    cf = shutil.which("cloudflared")
    if not cf:
        print("[!] cloudflared kurulu degil. Kurmak icin: pkg install cloudflared")
        return None
    proc = subprocess.Popen(
        [cf, "tunnel", "--url", f"http://127.0.0.1:{port}", "--no-autoupdate"],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )

    def _watch():
        url_re = re.compile(r"https://[a-zA-Z0-9-]+\.trycloudflare\.com")
        for line in proc.stdout:
            m = url_re.search(line)
            if m:
                print("\n" + "=" * 54)
                print(f"  TUNEL HAZIR: {m.group(0)}")
                print("=" * 54 + "\n", flush=True)

    threading.Thread(target=_watch, daemon=True).start()
    return proc


def main():
    parser = argparse.ArgumentParser(description="DMGram Termux Baslatici")
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--tunnel", action="store_true", help="Otomatik cloudflared tunel ac")
    args = parser.parse_args()

    created = init_db()
    if created:
        print(f"[*] Ilk admin olusturuldu -> kullanici: {DEFAULT_ADMIN_USER} | sifre: {DEFAULT_ADMIN_PASS}")
        print("[*] Sifreyi hemen degistir: python admin.py sifre admin YENI_SIFRE")

    wake_locked = False
    if shutil.which("termux-wake-lock"):
        subprocess.run(["termux-wake-lock"], check=False)
        wake_locked = True
        print("[*] termux-wake-lock aktif.")

    tunnel_proc = start_cloudflare_tunnel(args.port) if args.tunnel else None
    print(f"[*] Termux sunucusu aciliyor -> http://127.0.0.1:{args.port}")

    try:
        uvicorn.run(
            "app.main:app",
            host=args.host,
            port=args.port,
            workers=1,
            log_level="info",
            ws_ping_interval=25,
            ws_ping_timeout=25,
        )
    finally:
        if tunnel_proc:
            tunnel_proc.terminate()
        if wake_locked and shutil.which("termux-wake-unlock"):
            subprocess.run(["termux-wake-unlock"], check=False)


if __name__ == "__main__":
    main()
