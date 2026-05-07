#!/usr/bin/env python3
"""
rustplus_fetch_map.py
---------------------
stdin からJSON入力を受け取り、Rust+ でマップ画像を取得してJSONで返す。

input:
{
  "serverIp": "1.2.3.4",
  "companionPort": 28082,
  "playerId": "12345678901234567",
  "playerToken": "1234567890123456789",
  "useFpProxy": true
}
"""

from __future__ import annotations

import asyncio
import base64
import inspect
import json
import logging
import os
import sys
import warnings
from typing import Any

warnings.filterwarnings("ignore")

from rustplus import RustSocket
from rustplus.identification.server_details import ServerDetails
from rustplus.structs.rust_error import RustError

logging.getLogger("rustplus.py").setLevel(logging.CRITICAL)
logging.getLogger("rustplus").setLevel(logging.CRITICAL)
sys.stderr = open(os.devnull, "w")


def fail(message: str) -> None:
  print(json.dumps({"ok": False, "error": message}, ensure_ascii=False))
  sys.exit(0)


async def resolve(value: Any) -> Any:
  if inspect.isawaitable(value):
    return await value
  return value


async def main_async() -> None:
  raw = sys.stdin.read().strip()
  if not raw:
    fail("empty_input")

  try:
    payload: dict[str, Any] = json.loads(raw)
  except json.JSONDecodeError:
    fail("invalid_json")

  server_ip = str(payload.get("serverIp", "")).strip()
  companion_port = int(payload.get("companionPort", 0))
  player_id = int(str(payload.get("playerId", "")).strip())
  player_token = int(str(payload.get("playerToken", "")).strip())
  use_fp_proxy = bool(payload.get("useFpProxy", True))

  if not server_ip:
    fail("server_ip_required")
  if companion_port <= 0:
    fail("invalid_companion_port")

  try:
    details = ServerDetails(server_ip, companion_port, player_id, player_token)
    rust_socket = RustSocket(details, use_fp_proxy=use_fp_proxy)

    connected = await resolve(rust_socket.connect())
    if not connected:
      fail("rustplus_connect_failed")

    try:
      map_info = await resolve(rust_socket.get_map_info())
      if isinstance(map_info, RustError):
        fail(f"rustplus_map_error:{map_info.reason}")

      jpg_image = getattr(map_info, "jpg_image", None)
      if not jpg_image:
        fail("map_image_not_available")

      img_bytes = bytes(jpg_image)
      map_data_url = "data:image/jpeg;base64," + base64.b64encode(img_bytes).decode("ascii")

      response = {
        "ok": True,
        "mapDataUrl": map_data_url,
        "width": int(getattr(map_info, "width", 0) or 0),
        "height": int(getattr(map_info, "height", 0) or 0),
      }
      print(json.dumps(response, ensure_ascii=False))
    finally:
      await resolve(rust_socket.disconnect())
  except ValueError:
    fail("invalid_player_credentials")
  except Exception as exc:
    fail(f"unexpected_error:{type(exc).__name__}")


if __name__ == "__main__":
  asyncio.run(main_async())
