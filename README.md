# Rust Official Server Tracker

Rustゲームの公式サーバー情報（ワイプ日・現在人数・過疎時間帯・マップ情報）をリアルタイムで追跡するWebサービス。

## 技術スタック

| レイヤー | 技術 |
|---|---|
| フロントエンド | Next.js (App Router) + Tailwind CSS + Recharts |
| データベース/API | Supabase (PostgreSQL) |
| データ収集 | Python (python-a2s + supabase-py + rustplus) |
| 定期実行 | GitHub Actions |
| ホスティング | Vercel |

## プロジェクト構成

```
RUST/
├── database/
│   └── schema.sql              # Supabase テーブル定義 (DDL)
├── scraper/
│   ├── scraper.py              # A2Sクエリ → Supabase 書き込みスクリプト
│   ├── requirements.txt        # Python依存ライブラリ
│   └── .env.example            # 環境変数テンプレート
└── .github/
    └── workflows/
        └── scraper.yml         # GitHub Actions (10分間隔で自動実行)
```

## セットアップ手順

### 1. Supabase にテーブルを作成

Supabase ダッシュボード > **SQL Editor** で `database/schema.sql` を実行します。

### 2. `servers` テーブルにサーバーを登録

```sql
INSERT INTO public.servers (name, ip, query_port, wipe_schedule)
VALUES ('Rust Official #1 (EU)', '185.38.151.1', 28016, 'monthly_forced');
```

発行された UUID をメモしておきます。

または、補助スクリプトで登録と `.env` 更新を同時に実行できます。

```bash
cd scraper
cp .env.example .env     # 初回のみ
python register_server.py \
  --name "Rust Official #1 (EU)" \
  --ip 185.38.151.1 \
  --query-port 28016
```

実行後に `server_id=...` と `rust_servers_entry=IP:PORT:UUID` が表示され、
`.env` の `RUST_SERVERS` に自動反映されます（既存エントリは重複登録しません）。

### 3. ローカルでスクレイパーを実行

```bash
cd scraper
cp .env.example .env     # 内容を編集
pip install -r requirements.txt
python scraper.py
```

`INFO取得失敗: timed out` が続く場合は `.env` の以下を調整してください。

```bash
A2S_TIMEOUT_SECONDS=8
A2S_RETRIES=3
A2S_RETRY_DELAY_SECONDS=1
```

### 4. GitHub Secrets を設定

リポジトリの **Settings > Secrets and variables > Actions** に以下を登録：

| シークレット名 | 内容 |
|---|---|
| `SUPABASE_URL` | SupabaseプロジェクトURL |
| `SUPABASE_ANON_KEY` | 読み取り用匿名キー（Web/API参照で必須） |
| `SUPABASE_SERVICE_ROLE_KEY` | Service Role キー |
| `RUST_SERVERS` | `IP:PORT:UUID` 形式（スペース区切りで複数可） |

GitHub Actions が10分ごとに自動でデータを収集します。

`app/api/*` の読み取りAPIは `SUPABASE_ANON_KEY` を優先使用します。`SUPABASE_SERVICE_ROLE_KEY` へのフォールバックは非本番環境のみです。

### 5. フロントエンド開発オプション

外部マップ (`rustmaps.com`) の iframe 埋め込みを無効化したい場合は、`.env.local` に以下を設定します。

```bash
NEXT_PUBLIC_ENABLE_MAP_EMBED=false
```

`false` のときは埋め込みを行わず、外部リンクのみ表示します。

### 6. Rust+ 認証ベースのマップ取得

サーバー詳細 (`/servers/:id?view=map`) で Rust+ の `Player ID / Player Token / Companion Port` を入力すると、
`app/api/rustplus/map` 経由で `scraper/rustplus_fetch_map.py` を実行し、Rust+ マップ画像を取得できます。

- Python依存を先にインストール:

```bash
cd scraper
pip install -r requirements.txt
```

- 認証情報はブラウザの `localStorage` に保存されます（サーバーDBには保存しません）。
- セキュリティ設定:
  - `RUSTPLUS_MAP_API_KEY` を設定し、`x-rustplus-api-key` ヘッダで一致するキーを送る必要があります。
  - 接続先は `RUST_SERVERS`（および任意の `RUSTPLUS_ALLOWED_IPS`）に含まれるIPのみに制限されます。
  - `TRUST_PROXY_HEADERS=true` を明示しない限り、`x-forwarded-for` 等はレート制限の判定に使いません。

### 7. マップ表示率改善（server_port分離 + seed/size補完）

`query_port` と `server_port` を分離して保持し、マップ表示の精度を上げます。

1. Supabase SQL Editor でマイグレーションを実行  
`database/migrations/2026-05-05_add_server_port.sql`

2. BattleMetrics から seed/size を補完

```bash
cd scraper
python enrich_server_map_meta.py
```

補完後、詳細ページのマップ表示は次の順で解決されます。
- `seed/size` がある場合: `rustmaps.com/map/{size}_{seed}`
- ない場合: `rustmaps.com/server/{ip}:{server_port}`

## Rustサーバーのクエリポートについて

- デフォルト: ゲームポート `28015` → クエリポート `28016` (+ 1)
- 公式サーバーによっては `28017` を使用するケースあり
- サーバーの `+queryport` 起動オプションで確認
