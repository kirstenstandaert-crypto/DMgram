#!/usr/bin/env python3
import argparse
import time
from app.auth import hash_password
from app.database import db_ctx, init_db


def main():
    init_db()
    parser = argparse.ArgumentParser(description="DMGram CLI Kullanici Yonetimi")
    sub = parser.add_subparsers(dest="cmd", required=True)

    sub.add_parser("liste", help="Tum kullanicilari listele")

    p_add = sub.add_parser("ekle", help="Yeni kullanici ekle")
    p_add.add_argument("username")
    p_add.add_argument("password")
    p_add.add_argument("--ad", default="", help="Gorunen ad")
    p_add.add_argument("--admin", action="store_true", help="Admin yetkisi ver")

    p_del = sub.add_parser("sil", help="Kullanici sil")
    p_del.add_argument("username")

    p_pw = sub.add_parser("sifre", help="Sifre degistir")
    p_pw.add_argument("username")
    p_pw.add_argument("new_password")

    p_role = sub.add_parser("rol", help="Rol degistir (admin/user)")
    p_role.add_argument("username")
    p_role.add_argument("role", choices=["admin", "user"])

    args = parser.parse_args()

    if args.cmd == "liste":
        with db_ctx() as conn:
            rows = conn.execute("SELECT id, username, display_name, role FROM users ORDER BY id ASC").fetchall()
        print(f"{'ID':<4} {'KULLANICI':<18} {'AD':<22} {'ROL'}")
        print("-" * 55)
        for r in rows:
            print(f"{r['id']:<4} {r['username']:<18} {r['display_name']:<22} {r['role']}")

    elif args.cmd == "ekle":
        uname = args.username.strip().lower()
        role = "admin" if args.admin else "user"
        now = int(time.time())
        with db_ctx() as conn:
            conn.execute(
                "INSERT INTO users (username, password_hash, display_name, role, last_seen, created_at) VALUES (?, ?, ?, ?, ?, ?)",
                (uname, hash_password(args.password), args.ad.strip() or uname, role, now, now),
            )
        print(f"[+] Kullanici eklendi: {uname} ({role})")

    elif args.cmd == "sil":
        with db_ctx() as conn:
            cur = conn.execute("DELETE FROM users WHERE lower(username) = ?", (args.username.strip().lower(),))
        print("[+] Silindi." if cur.rowcount else "[!] Kullanici bulunamadi.")

    elif args.cmd == "sifre":
        with db_ctx() as conn:
            cur = conn.execute(
                "UPDATE users SET password_hash = ? WHERE lower(username) = ?",
                (hash_password(args.new_password), args.username.strip().lower()),
            )
        print("[+] Sifre guncellendi." if cur.rowcount else "[!] Kullanici bulunamadi.")

    elif args.cmd == "rol":
        with db_ctx() as conn:
            cur = conn.execute(
                "UPDATE users SET role = ? WHERE lower(username) = ?",
                (args.role, args.username.strip().lower()),
            )
        print(f"[+] Rol guncellendi: {args.role}" if cur.rowcount else "[!] Kullanici bulunamadi.")


if __name__ == "__main__":
    main()
