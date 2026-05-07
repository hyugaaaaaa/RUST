#!/usr/bin/env python3
"""
scraper.py - Rust公式サーバー情報収集スクリプト
=========================================================
python-a2s を使用してサーバーにA2Sクエリを送り、
取得した情報を supabase-py 経由で Supabase に保存します。

動作概要:
  1. .env から接続情報を読み込む
  2. 各サーバーに a2s.info() + a2s.rules() でクエリ
  3. servers テーブルを UPSERT (current_players, seed, size 等を更新)
  4. population_history テーブルに人数スナップショットを INSERT

必要ライブラリ:
  pip install python-a2s supabase python-dotenv

使い方:
  cp .env.example .env  # 環境変数を編集
  python scraper.py
"""

import os
import sys
import logging
import time
from datetime import datetime, timezone
from typing import Optional

import a2s
from supabase import create_client, Client
from dotenv import load_dotenv

# -------------------------------------------------------
# ロギング設定
# -------------------------------------------------------
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%Y-%m-%dT%H:%M:%S",
)
logger = logging.getLogger(__name__)

# -------------------------------------------------------
# 定数
# -------------------------------------------------------
A2S_TIMEOUT: float = float(os.environ.get("A2S_TIMEOUT_SECONDS", "5.0"))  # 秒
A2S_RETRIES: int = int(os.environ.get("A2S_RETRIES", "2"))
A2S_RETRY_DELAY_SECONDS: float = float(os.environ.get("A2S_RETRY_DELAY_SECONDS", "1.0"))
RUST_SEED_RULE_KEY = "world.seed"  # server.rules() で使われるキー名
RUST_SIZE_RULE_KEY = "world.size"  # server.rules() で使われるキー名


# -------------------------------------------------------
# Supabase クライアント初期化
# -------------------------------------------------------
def get_supabase_client() -> Client:
    """環境変数から Supabase クライアントを生成する。"""
    url = os.environ.get("SUPABASE_URL")
    key = os.environ.get("SUPABASE_SERVICE_ROLE_KEY")

    if not url or not key:
        logger.error("SUPABASE_URL または SUPABASE_SERVICE_ROLE_KEY が設定されていません。")
        sys.exit(1)

    return create_client(url, key)


# -------------------------------------------------------
# A2S クエリ
# -------------------------------------------------------
def query_server_info(ip: str, port: int) -> Optional[a2s.SourceInfo]:
    """
    A2S_INFO クエリを送り、サーバー基本情報を返す。
    失敗時は None を返す。
    """
    address = (ip, port)
    for attempt in range(1, A2S_RETRIES + 1):
        try:
            info = a2s.info(address, timeout=A2S_TIMEOUT)
            logger.info(
                f"[{ip}:{port}] INFO取得成功: {info.server_name!r} "
                f"({info.player_count}/{info.max_players})"
            )
            return info
        except Exception as e:
            logger.warning(f"[{ip}:{port}] INFO取得失敗 (attempt {attempt}/{A2S_RETRIES}): {e}")
            if attempt < A2S_RETRIES:
                time.sleep(A2S_RETRY_DELAY_SECONDS)
    return None


def query_server_rules(ip: str, port: int) -> dict:
    """
    A2S_RULES クエリを送り、ルール辞書を返す。
    失敗時は空辞書を返す。
    Note: Rustサーバーは rulesクエリに数秒かかることがある。
    """
    address = (ip, port)
    for attempt in range(1, A2S_RETRIES + 1):
        try:
            rules = a2s.rules(address, timeout=A2S_TIMEOUT)
            return rules
        except Exception as e:
            logger.warning(f"[{ip}:{port}] RULES取得失敗 (attempt {attempt}/{A2S_RETRIES}): {e}")
            if attempt < A2S_RETRIES:
                time.sleep(A2S_RETRY_DELAY_SECONDS)
    logger.warning(f"[{ip}:{port}] RULES取得失敗 (seed/sizeは None になります)")
    return {}


# -------------------------------------------------------
# Supabase 書き込み
# -------------------------------------------------------
def upsert_server(
    supabase: Client,
    server_id: str,
    ip: str,
    port: int,
    server_port: int,
    info: a2s.SourceInfo,
    seed: Optional[int],
    size: Optional[int],
) -> None:
    """
    servers テーブルを UPSERT する。
    ip + query_port の UNIQUE 制約をキーに、
    current_players / seed / size / updated_at を更新する。
    """
    payload = {
        "id": server_id,
        "name": info.server_name,
        "ip": ip,
        "server_port": server_port,
        "query_port": port,
        "current_players": info.player_count,
        "max_players": info.max_players,
        "updated_at": datetime.now(timezone.utc).isoformat(),
    }
    if seed is not None:
        payload["current_seed"] = seed
    if size is not None:
        payload["current_size"] = size

    try:
        try:
            response = (
                supabase.table("servers")
                .upsert(payload, on_conflict="id")
                .execute()
            )
        except Exception:
            # Backward compatibility: migration may not be applied yet.
            payload.pop("server_port", None)
            response = (
                supabase.table("servers")
                .upsert(payload, on_conflict="id")
                .execute()
            )
        logger.info(f"[servers] UPSERT 完了: id={server_id}")
        return response
    except Exception as e:
        logger.error(f"[servers] UPSERT 失敗: {e}")
        raise


def insert_population_history(
    supabase: Client,
    server_id: str,
    players_count: int,
) -> None:
    """
    population_history テーブルに人数スナップショットを INSERT する。
    """
    payload = {
        "server_id": server_id,
        "players_count": players_count,
        "recorded_at": datetime.now(timezone.utc).isoformat(),
    }
    try:
        supabase.table("population_history").insert(payload).execute()
        logger.info(
            f"[population_history] INSERT 完了: server_id={server_id}, players={players_count}"
        )
    except Exception as e:
        logger.error(f"[population_history] INSERT 失敗: {e}")
        raise


# -------------------------------------------------------
# メイン処理
# -------------------------------------------------------
def parse_server_env(raw: str) -> list[tuple[str, int, str]]:
    """
    環境変数 RUST_SERVERS を解析する。
    フォーマット: "IP:QUERY_PORT:SERVER_UUID IP2:PORT2:UUID2 ..."
    戻り値: [(ip, port, server_id), ...]
    """
    servers = []
    for entry in raw.strip().split():
        parts = entry.split(":")
        if len(parts) != 3:
            logger.warning(f"不正なサーバーエントリをスキップ: {entry!r}")
            continue
        ip, port_str, server_id = parts
        try:
            port = int(port_str)
        except ValueError:
            logger.warning(f"ポート番号が不正: {port_str!r}")
            continue
        servers.append((ip, port, server_id))
    return servers


def process_server(supabase: Client, ip: str, port: int, server_id: str) -> None:
    """単一サーバーの収集・保存処理。"""
    logger.info(f"=== 処理開始: {ip}:{port} (id={server_id}) ===")

    # 1. A2S INFO クエリ
    info = query_server_info(ip, port)
    if info is None:
        logger.warning(f"サーバー {ip}:{port} はオフラインまたは応答なし。スキップします。")
        return

    # 2. A2S RULES クエリ (seed, size 取得)
    rules = query_server_rules(ip, port)
    seed: Optional[int] = None
    size: Optional[int] = None

    raw_seed = rules.get(RUST_SEED_RULE_KEY)
    raw_size = rules.get(RUST_SIZE_RULE_KEY)

    if raw_seed is not None:
        try:
            seed = int(raw_seed)
        except (ValueError, TypeError):
            logger.warning(f"Seed値の変換失敗: {raw_seed!r}")

    if raw_size is not None:
        try:
            size = int(raw_size)
        except (ValueError, TypeError):
            logger.warning(f"Size値の変換失敗: {raw_size!r}")

    logger.info(f"Seed={seed}, Size={size}")

    # 3. servers テーブル UPSERT
    upsert_server(supabase, server_id, ip, port, max(1, port - 1), info, seed, size)

    # 4. population_history テーブル INSERT
    insert_population_history(supabase, server_id, info.player_count)

    logger.info(f"=== 処理完了: {ip}:{port} ===")


def main() -> None:
    # 環境変数読み込み (.env ファイル優先、CI では環境変数を直接使用)
    load_dotenv()

    supabase = get_supabase_client()

    raw_servers = os.environ.get("RUST_SERVERS", "")
    if not raw_servers:
        logger.error("RUST_SERVERS が設定されていません。.env を確認してください。")
        sys.exit(1)

    server_list = parse_server_env(raw_servers)
    if not server_list:
        logger.error("有効なサーバーエントリが見つかりませんでした。")
        sys.exit(1)

    logger.info(f"監視対象サーバー数: {len(server_list)}")

    errors = 0
    for ip, port, server_id in server_list:
        try:
            process_server(supabase, ip, port, server_id)
        except Exception as e:
            logger.error(f"サーバー {ip}:{port} の処理中にエラーが発生: {e}")
            errors += 1

    if errors:
        logger.warning(f"{errors}件のエラーが発生しました。")
        sys.exit(1)

    logger.info("全サーバーの処理が完了しました。")


if __name__ == "__main__":
    main()
