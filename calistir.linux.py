#!/usr/bin/env python3
"""Linux / VPS baslatici."""
import argparse
import os
import socket
import uvicorn

from app.config import DEFAULT_ADMIN_PASS, DEFAULT_ADMIN_USER
from app.database import init_db


def get_lan_ip() -> str:
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"


def main():
    parser = argparse.ArgumentParser(description="DMGram Linux/VPS Baslatici")
    parser.add_argument("--host", default=os.getenv("HOST", "0.0.0.0"))
    parser.add_argument("--port", type=int, default=int(os.getenv("PORT", "8000")))
    parser.add_argument("--reload", action="store_true", help="Gelistirme modu (oto yeniden baslat)")
    args = parser.parse_args()

    created = init_db()
    if created:
        print(f"[*] Ilk admin olusturuldu -> kullanici: {DEFAULT_ADMIN_USER} | sifre: {DEFAULT_ADMIN_PASS}")
        print("[*] Sifreyi degistir: python3 admin.py sifre admin YENI_SIFRE")

    lan_ip = get_lan_ip()
    print(f"[*] Yerel erisim : http://127.0.0.1:{args.port}")
    print(f"[*] Ag erisimi   : http://{lan_ip}:{args.port}")
    print("[*] Not: WebSocket durumu tek bellekte tutuldugu icin 1 worker onerilir.")

    uvicorn.run(
        "app.main:app",
        host=args.host,
        port=args.port,
        reload=args.reload,
        workers=1,
        proxy_headers=True,
        forwarded_allow_ips="*",
        log_level="info",
    )


if __name__ == "__main__":
    main()
