#!/usr/bin/env python3
"""
enrich_server_map_meta.py
-------------------------
BattleMetrics を利用して active サーバーの map メタ情報を補完する。

- current_seed / current_size の補完
- server_port の補完（未設定時）
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import urlencode
from urllib.error import HTTPError
from urllib.request import urlopen

from dotenv import load_dotenv
from supabase import Client, create_client

REQUEST_DELAY_SECONDS = 0.08
PAGE_SIZE = 100
MAX_RETRIES = 6


@dataclass
class ServerRow:
  id: str
  ip: str
  query_port: int
  server_port: int | None
  current_seed: int | None
  current_size: int | None


def get_supabase_client() -> Client:
  url = os.environ.get("SUPABASE_URL")
  key = os.environ.get("SUPABASE_SERVICE_ROLE_KEY")
  if not url or not key:
    print("ERROR: SUPABASE_URL または SUPABASE_SERVICE_ROLE_KEY が未設定です。", file=sys.stderr)
    sys.exit(1)
  return create_client(url, key)


def bm_search_by_ip(ip: str) -> list[dict[str, Any]]:
  params = {
    "filter[game]": "rust",
    "filter[search]": ip,
    "page[size]": str(PAGE_SIZE),
  }
  url = f"https://api.battlemetrics.com/servers?{urlencode(params)}"
  retry = 0
  while True:
    try:
      with urlopen(url, timeout=30) as res:
        payload = json.load(res)
      break
    except HTTPError as exc:
      if exc.code != 429 or retry >= MAX_RETRIES:
        raise
      wait_seconds = float(exc.headers.get("Retry-After", "2") or "2")
      time.sleep(max(1.0, wait_seconds) + retry * 0.8)
      retry += 1
  return payload.get("data", []) or []


def to_int(value: Any) -> int | None:
  if value is None:
    return None
  try:
    return int(value)
  except (TypeError, ValueError):
    return None


def pick_best_candidate(server: ServerRow, data: list[dict[str, Any]]) -> dict[str, Any] | None:
  best_score = -1
  best: dict[str, Any] | None = None

  for item in data:
    attrs = item.get("attributes", {}) or {}
    if attrs.get("ip") != server.ip:
      continue

    details = attrs.get("details", {}) or {}
    bm_game_port = to_int(attrs.get("port"))
    bm_query_port = to_int(details.get("portQuery"))
    score = 0

    if server.server_port and bm_game_port == server.server_port:
      score += 100
    if bm_query_port and bm_query_port == server.query_port:
      score += 80
    if bm_game_port and bm_game_port == server.query_port - 1:
      score += 60
    if bm_game_port and bm_game_port == server.query_port:
      score += 40

    if score > best_score:
      best_score = score
      best = item

  return best if best_score >= 40 else None


def fetch_active_servers(supabase: Client) -> tuple[list[ServerRow], bool]:
  # New schema path (with server_port)
  has_server_port_column = True
  try:
    rows = (
      supabase.table("servers")
      .select("id,ip,query_port,server_port,current_seed,current_size")
      .eq("is_active", True)
      .limit(1000)
      .execute()
      .data
      or []
    )
  except Exception:
    has_server_port_column = False
    # Legacy schema fallback
    rows = (
      supabase.table("servers")
      .select("id,ip,query_port,current_seed,current_size")
      .eq("is_active", True)
      .limit(1000)
      .execute()
      .data
      or []
    )

  out: list[ServerRow] = []
  for row in rows:
    out.append(
      ServerRow(
        id=row["id"],
        ip=row["ip"],
        query_port=int(row["query_port"]),
        server_port=to_int(row.get("server_port")),
        current_seed=to_int(row.get("current_seed")),
        current_size=to_int(row.get("current_size")),
      )
    )
  return out, has_server_port_column


def update_server_meta(supabase: Client, server_id: str, payload: dict[str, Any]) -> None:
  try:
    supabase.table("servers").update(payload).eq("id", server_id).execute()
  except Exception:
    # Legacy schema fallback (without server_port)
    legacy_payload = {k: v for k, v in payload.items() if k != "server_port"}
    supabase.table("servers").update(legacy_payload).eq("id", server_id).execute()


def main() -> None:
  parser = argparse.ArgumentParser(description="BattleMetrics から map メタ情報を補完する")
  parser.add_argument("--limit", type=int, default=120, help="1回の実行で処理する最大サーバー数")
  parser.add_argument("--offset", type=int, default=0, help="処理開始オフセット")
  args = parser.parse_args()

  env_file = Path(__file__).resolve().parent / ".env"
  load_dotenv(dotenv_path=env_file)
  supabase = get_supabase_client()

  servers, has_server_port_column = fetch_active_servers(supabase)
  if args.offset > 0:
    servers = servers[args.offset :]
  if args.limit > 0:
    servers = servers[: args.limit]
  print(f"active_servers={len(servers)}")

  cache: dict[str, list[dict[str, Any]]] = {}
  scanned = 0
  updated = 0
  skipped = 0

  for server in servers:
    scanned += 1
    is_seed_size_ready = server.current_seed is not None and server.current_size is not None
    is_port_ready = server.server_port is not None if has_server_port_column else True
    if is_seed_size_ready and is_port_ready:
      skipped += 1
      continue

    if server.ip not in cache:
      cache[server.ip] = bm_search_by_ip(server.ip)
      time.sleep(REQUEST_DELAY_SECONDS)

    candidate = pick_best_candidate(server, cache[server.ip])
    if not candidate:
      continue

    attrs = candidate.get("attributes", {}) or {}
    details = attrs.get("details", {}) or {}
    seed = to_int(details.get("rust_world_seed")) or to_int(details.get("world.seed"))
    size = to_int(details.get("rust_world_size")) or to_int(details.get("world.size"))
    game_port = to_int(attrs.get("port"))

    payload: dict[str, Any] = {}
    if seed is not None:
      payload["current_seed"] = seed
    if size is not None:
      payload["current_size"] = size
    if game_port is not None and game_port > 0:
      payload["server_port"] = game_port

    if not has_server_port_column:
      payload.pop("server_port", None)

    if not payload:
      continue

    update_server_meta(supabase, server.id, payload)
    updated += 1

  print(f"scanned={scanned}")
  print(f"skipped_complete={skipped}")
  print(f"updated={updated}")


if __name__ == "__main__":
  main()
