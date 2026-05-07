-- ============================================================
-- Rust Official Server Tracker - Supabase Schema (DDL)
-- Created: 2026-05-03
-- ============================================================

-- -------------------------------------------------------
-- 拡張機能: uuid生成のために pgcrypto を有効化
-- -------------------------------------------------------
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- -------------------------------------------------------
-- ENUM: ワイプスケジュールの種別
-- -------------------------------------------------------
CREATE TYPE wipe_schedule_type AS ENUM (
    'monthly_forced',     -- 毎月第1木曜の強制ワイプのみ
    'biweekly',           -- 2週間ごと (第1・第3木曜)
    'weekly',             -- 毎週木曜
    'custom'              -- 独自スケジュール
);

-- -------------------------------------------------------
-- TABLE: servers
-- Rustサーバーのマスター情報
-- -------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.servers (
    id              UUID            PRIMARY KEY DEFAULT gen_random_uuid(),
    name            TEXT            NOT NULL,                       -- サーバー表示名 (例: "Rust Official #1")
    ip              INET            NOT NULL,                       -- クエリ対象IP
    server_port     INTEGER         CHECK (server_port BETWEEN 1 AND 65535), -- ゲーム接続ポート (通常 28015)
    query_port      INTEGER         NOT NULL CHECK (query_port BETWEEN 1 AND 65535),  -- A2Sクエリポート (通常 28016)
    max_players     INTEGER         NOT NULL DEFAULT 200,
    current_players INTEGER         NOT NULL DEFAULT 0,
    current_seed    BIGINT,                                         -- マップSeed値 (Rustのルールから取得)
    current_size    INTEGER,                                        -- マップサイズ (例: 3000, 4000)
    wipe_schedule   wipe_schedule_type NOT NULL DEFAULT 'monthly_forced',
    last_wiped_at   TIMESTAMPTZ,                                    -- 最後にワイプが確認された日時 (UTC)
    is_active       BOOLEAN         NOT NULL DEFAULT true,          -- 監視対象フラグ
    created_at      TIMESTAMPTZ     NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ     NOT NULL DEFAULT NOW(),

    -- 同じIPとポートの組み合わせは一意
    CONSTRAINT uq_servers_ip_port UNIQUE (ip, query_port)
);

COMMENT ON TABLE  public.servers              IS 'Rustサーバーのマスター情報';
COMMENT ON COLUMN public.servers.ip           IS 'A2Sクエリ対象のIPアドレス';
COMMENT ON COLUMN public.servers.server_port  IS 'ゲーム接続ポート (通常 query_port - 1)';
COMMENT ON COLUMN public.servers.query_port   IS 'A2Sクエリポート (通常ゲームポート+1)';
COMMENT ON COLUMN public.servers.current_seed IS 'マップSeed (server.infoルールから取得)';
COMMENT ON COLUMN public.servers.current_size IS 'マップSizde (server.worldsizeルールから取得)';

-- updated_at を自動更新するトリガー関数
CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_servers_updated_at
    BEFORE UPDATE ON public.servers
    FOR EACH ROW
    EXECUTE FUNCTION public.set_updated_at();

-- -------------------------------------------------------
-- TABLE: population_history
-- サーバー人数の時系列データ (バッチが定期INSERT)
-- -------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.population_history (
    id              BIGSERIAL       PRIMARY KEY,
    server_id       UUID            NOT NULL REFERENCES public.servers(id) ON DELETE CASCADE,
    players_count   INTEGER         NOT NULL CHECK (players_count >= 0),
    recorded_at     TIMESTAMPTZ     NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE  public.population_history              IS 'サーバー人数の時系列ログ';
COMMENT ON COLUMN public.population_history.recorded_at  IS 'バッチがデータを記録した時刻 (UTC)';

-- 時系列クエリを高速化するインデックス
CREATE INDEX IF NOT EXISTS idx_pop_history_server_recorded
    ON public.population_history (server_id, recorded_at DESC);

-- 直近7日以外の古いデータは不要なら以下のパーティションも検討可
-- (今は単純テーブルとして実装)

-- -------------------------------------------------------
-- Row Level Security (RLS)
-- -------------------------------------------------------

-- servers テーブル
ALTER TABLE public.servers          ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.population_history ENABLE ROW LEVEL SECURITY;

-- 読み取りは全員に開放 (フロントエンドから匿名で参照可能)
CREATE POLICY "servers_select_public"
    ON public.servers FOR SELECT USING (true);

CREATE POLICY "pop_history_select_public"
    ON public.population_history FOR SELECT USING (true);

-- 書き込みはサービスロールキーのみ (バッチスクリプト用)
-- Supabase ダッシュボードで "service_role" を使用するか、
-- auth.role() = 'service_role' の条件を追加する
CREATE POLICY "servers_insert_service"
    ON public.servers FOR INSERT
    WITH CHECK (auth.role() = 'service_role');

CREATE POLICY "servers_update_service"
    ON public.servers FOR UPDATE
    USING (auth.role() = 'service_role');

CREATE POLICY "pop_history_insert_service"
    ON public.population_history FOR INSERT
    WITH CHECK (auth.role() = 'service_role');

-- -------------------------------------------------------
-- サンプルデータ (動作確認用 - 必要なら削除してください)
-- -------------------------------------------------------
-- INSERT INTO public.servers (name, ip, query_port, max_players, wipe_schedule)
-- VALUES
--     ('Rust Official #1 (EU)',  '185.38.151.1',  28016, 200, 'monthly_forced'),
--     ('Rust Official #2 (EU)',  '185.38.151.2',  28016, 200, 'biweekly'),
--     ('Rust Official #1 (US)',  '192.223.26.201', 28016, 200, 'monthly_forced');
