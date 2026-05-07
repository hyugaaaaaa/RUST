#!/usr/bin/env python3
"""
register_server.py - servers テーブルへの監視サーバー登録補助
==============================================================
用途:
  1. Supabase の public.servers に監視サーバーを登録する
  2. 既に登録済みなら既存 UUID を再利用する
  3. 必要なら .env の RUST_SERVERS に "IP:PORT:UUID" を追記する
"""

import argparse
import os
import sys
from pathlib import Path

from dotenv import load_dotenv
from supabase import Client, create_client


def get_supabase_client() -> Client:
    url = os.environ.get("SUPABASE_URL")
    key = os.environ.get("SUPABASE_SERVICE_ROLE_KEY")
    if not url or not key:
        print("ERROR: SUPABASE_URL または SUPABASE_SERVICE_ROLE_KEY が未設定です。", file=sys.stderr)
        sys.exit(1)
    return create_client(url, key)


def get_or_create_server(
    supabase: Client,
    name: str,
    ip: str,
    server_port: int,
    query_port: int,
    wipe_schedule: str,
    max_players: int,
) -> tuple[str, bool]:
    existing = (
        supabase.table("servers")
        .select("id")
        .eq("ip", ip)
        .eq("query_port", query_port)
        .limit(1)
        .execute()
    )
    if existing.data:
        return existing.data[0]["id"], False

    payload = {
        "name": name,
        "ip": ip,
        "server_port": server_port,
        "query_port": query_port,
        "wipe_schedule": wipe_schedule,
        "max_players": max_players,
    }
    try:
        inserted = (
            supabase.table("servers")
            .insert(payload)
            .execute()
        )
    except Exception:
        # Backward compatibility: migration may not be applied yet.
        payload.pop("server_port", None)
        inserted = (
            supabase.table("servers")
            .insert(payload)
            .execute()
        )
    if not inserted.data:
        print("ERROR: servers への INSERT 結果が空です。", file=sys.stderr)
        sys.exit(1)
    return inserted.data[0]["id"], True


def update_rust_servers_env(env_path: Path, entry: str) -> bool:
    if env_path.exists():
        text = env_path.read_text(encoding="utf-8")
        lines = text.splitlines()
    else:
        lines = []

    updated = False
    found = False
    new_lines: list[str] = []
    host_port = ":".join(entry.split(":")[:2])

    for line in lines:
        if line.startswith("RUST_SERVERS="):
            found = True
            raw_value = line.split("=", 1)[1].strip()
            if raw_value.startswith('"') and raw_value.endswith('"'):
                raw_value = raw_value[1:-1]

            entries = raw_value.split() if raw_value else []
            next_entries: list[str] = []
            host_port_replaced = False

            for existing in entries:
                parts = existing.split(":")
                if len(parts) < 3:
                    next_entries.append(existing)
                    continue
                existing_host_port = ":".join(parts[:2])
                if existing_host_port == host_port:
                    if not host_port_replaced:
                        next_entries.append(entry)
                        host_port_replaced = True
                    continue
                next_entries.append(existing)

            if not host_port_replaced:
                next_entries.append(entry)

            if next_entries != entries:
                updated = True

            new_value = " ".join(next_entries)
            new_lines.append(f'RUST_SERVERS="{new_value}"')
        else:
            new_lines.append(line)

    if not found:
        new_lines.append(f'RUST_SERVERS="{entry}"')
        updated = True

    if updated:
        env_path.write_text("\n".join(new_lines).rstrip() + "\n", encoding="utf-8")

    return updated


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="監視サーバーを servers テーブルへ登録する")
    parser.add_argument("--name", required=True, help="サーバー表示名")
    parser.add_argument("--ip", required=True, help="サーバーIP (例: 185.38.151.1)")
    parser.add_argument("--query-port", type=int, required=True, help="A2Sクエリポート (例: 28016)")
    parser.add_argument("--server-port", type=int, default=0, help="ゲーム接続ポート (例: 28015)")
    parser.add_argument(
        "--wipe-schedule",
        default="monthly_forced",
        choices=["monthly_forced", "biweekly", "weekly", "custom"],
        help="ワイプスケジュール",
    )
    parser.add_argument("--max-players", type=int, default=200, help="最大プレイヤー数")
    parser.add_argument(
        "--env-file",
        default=".env",
        help="読み込み・更新対象の .env ファイルパス (デフォルト: .env)",
    )
    parser.add_argument(
        "--no-update-env",
        action="store_true",
        help=".env の RUST_SERVERS を更新しない",
    )
    return parser.parse_args()


def main() -> None:
    args = parse_args()
    env_file = Path(args.env_file)

    load_dotenv(dotenv_path=env_file)
    supabase = get_supabase_client()

    server_id, created = get_or_create_server(
        supabase=supabase,
        name=args.name,
        ip=args.ip,
        server_port=args.server_port if args.server_port > 0 else max(1, args.query_port - 1),
        query_port=args.query_port,
        wipe_schedule=args.wipe_schedule,
        max_players=args.max_players,
    )

    status = "created" if created else "exists"
    rust_servers_entry = f"{args.ip}:{args.query_port}:{server_id}"

    print(f"server_id={server_id}")
    print(f"status={status}")
    print(f"rust_servers_entry={rust_servers_entry}")

    if not args.no_update_env:
        changed = update_rust_servers_env(env_file, rust_servers_entry)
        env_status = "updated" if changed else "unchanged"
        print(f"env_file={env_file}")
        print(f"env_status={env_status}")


if __name__ == "__main__":
    main()
