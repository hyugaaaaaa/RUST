#!/usr/bin/env python3
"""
sync_official_servers.py
------------------------
BattleMetrics から Rust 公式サーバー(= Facepunch 検索 + rust_type=official)を再収集し、
Supabase public.servers を公式サーバーのみアクティブに同期する。
"""

from __future__ import annotations

import json
import os
import sys
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlencode
from urllib.request import urlopen

from dotenv import load_dotenv
from supabase import Client, create_client


PAGE_SIZE = 100
MAX_PAGES = 1000
REQUEST_DELAY_SECONDS = 0.05


@dataclass
class OfficialServer:
  name: str
  ip: str
  server_port: int
  query_port: int
  max_players: int
  current_players: int
  wipe_schedule: str


def get_supabase_client() -> Client:
  url = os.environ.get("SUPABASE_URL")
  key = os.environ.get("SUPABASE_SERVICE_ROLE_KEY")
  if not url or not key:
    print("ERROR: SUPABASE_URL または SUPABASE_SERVICE_ROLE_KEY が未設定です。", file=sys.stderr)
    sys.exit(1)
  return create_client(url, key)


def bm_request(url: str) -> dict[str, Any]:
  with urlopen(url, timeout=30) as res:
    return json.load(res)


def normalize_wipe_schedule(name: str) -> str:
  v = name.lower()
  # Facepunch の公式は多くが月次だが、ステージング系や一部モードは
  # 運用上の更新頻度が高いため画面上は週次/隔週として扱う。
  if "staging" in v or "release" in v or "primitive" in v:
    return "weekly"
  if "softcore" in v:
    return "biweekly"
  if "biweekly" in v or "2 week" in v or "2week" in v:
    return "biweekly"
  if "weekly" in v:
    return "weekly"
  return "monthly_forced"


def fetch_official_servers() -> list[OfficialServer]:
  params = {
    "filter[game]": "rust",
    "filter[search]": "Facepunch",
    "page[size]": str(PAGE_SIZE),
  }
  next_url = f"https://api.battlemetrics.com/servers?{urlencode(params)}"
  seen: set[tuple[str, int]] = set()
  collected: list[OfficialServer] = []
  page_count = 0

  while next_url and page_count < MAX_PAGES:
    payload = bm_request(next_url)
    page_count += 1
    data = payload.get("data", [])
    for item in data:
      attrs = item.get("attributes", {}) or {}
      details = attrs.get("details", {}) or {}
      rust_type = details.get("rust_type")
      if rust_type != "official":
        continue

      ip = attrs.get("ip")
      server_port = attrs.get("port")
      if not ip or not isinstance(server_port, int):
        continue

      query_port = int(details.get("portQuery") or (server_port + 1))

      key = (ip, query_port)
      if key in seen:
        continue
      seen.add(key)

      name = attrs.get("name") or f"[OFFICIAL] {ip}:{query_port}"
      max_players = int(attrs.get("maxPlayers") or 200)
      current_players = int(attrs.get("players") or 0)
      wipe_schedule = normalize_wipe_schedule(name)

      collected.append(
        OfficialServer(
          name=name,
          ip=ip,
          server_port=server_port,
          query_port=query_port,
          max_players=max_players,
          current_players=current_players,
          wipe_schedule=wipe_schedule,
        )
      )

    links = payload.get("links", {}) or {}
    next_url = links.get("next")
    time.sleep(REQUEST_DELAY_SECONDS)

  print(f"battlemetrics_pages={page_count}")
  print(f"official_servers_collected={len(collected)}")
  return collected


def sync_servers(supabase: Client, servers: list[OfficialServer]) -> None:
  now = datetime.now(timezone.utc).isoformat()

  # いったん全サーバーを非アクティブ化し、公式のみアクティブ化する。
  supabase.table("servers").update({"is_active": False}).neq("id", "00000000-0000-0000-0000-000000000000").execute()

  if not servers:
    print("WARNING: 同期対象の公式サーバーが0件です。全件非アクティブ化のみ実施しました。")
    return

  payload = [
    {
      "name": s.name,
      "ip": s.ip,
      "server_port": s.server_port,
      "query_port": s.query_port,
      "max_players": max(1, s.max_players),
      "current_players": max(0, s.current_players),
      "wipe_schedule": s.wipe_schedule,
      "is_active": True,
      "updated_at": now,
    }
    for s in servers
  ]

  # unique(ip, query_port) をキーにupsert
  try:
    supabase.table("servers").upsert(payload, on_conflict="ip,query_port").execute()
  except Exception:
    # Backward compatibility: migration may not be applied yet.
    legacy_payload = [{k: v for k, v in row.items() if k != "server_port"} for row in payload]
    supabase.table("servers").upsert(legacy_payload, on_conflict="ip,query_port").execute()

  # 念のため、登録後のアクティブ件数を出力
  active_rows = (
    supabase.table("servers")
    .select("id", count="exact")
    .eq("is_active", True)
    .execute()
  )
  active_count = active_rows.count if active_rows.count is not None else len(active_rows.data or [])
  print(f"active_servers_after_sync={active_count}")


def rewrite_rust_servers_env(env_path: Path, supabase: Client) -> None:
  rows = (
    supabase.table("servers")
    .select("id,ip,query_port")
    .eq("is_active", True)
    .order("ip")
    .order("query_port")
    .execute()
    .data
    or []
  )
  entries = [f"{row['ip']}:{row['query_port']}:{row['id']}" for row in rows]

  text = env_path.read_text(encoding="utf-8") if env_path.exists() else ""
  lines = text.splitlines() if text else []
  replaced = False
  out_lines: list[str] = []
  new_value = " ".join(entries)
  for line in lines:
    if line.startswith("RUST_SERVERS="):
      out_lines.append(f'RUST_SERVERS="{new_value}"')
      replaced = True
    else:
      out_lines.append(line)
  if not replaced:
    out_lines.append(f'RUST_SERVERS="{new_value}"')

  env_path.write_text("\n".join(out_lines).rstrip() + "\n", encoding="utf-8")
  print(f"rust_servers_env_entries={len(entries)}")


def main() -> None:
  env_file = Path(__file__).resolve().parent / ".env"
  load_dotenv(dotenv_path=env_file)
  supabase = get_supabase_client()

  servers = fetch_official_servers()
  sync_servers(supabase, servers)
  rewrite_rust_servers_env(env_file, supabase)


if __name__ == "__main__":
  main()
