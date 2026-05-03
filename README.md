# Rust Official Server Tracker

Rustゲームの公式サーバー情報（ワイプ日・現在人数・過疎時間帯・マップ情報）をリアルタイムで追跡するWebサービス。

## 技術スタック

| レイヤー | 技術 |
|---|---|
| フロントエンド | Next.js (App Router) + Tailwind CSS + Recharts |
| データベース/API | Supabase (PostgreSQL) |
| データ収集 | Python (python-a2s + supabase-py) |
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

### 3. ローカルでスクレイパーを実行

```bash
cd scraper
cp .env.example .env     # 内容を編集
pip install -r requirements.txt
python scraper.py
```

### 4. GitHub Secrets を設定

リポジトリの **Settings > Secrets and variables > Actions** に以下を登録：

| シークレット名 | 内容 |
|---|---|
| `SUPABASE_URL` | SupabaseプロジェクトURL |
| `SUPABASE_SERVICE_ROLE_KEY` | Service Role キー |
| `RUST_SERVERS` | `IP:PORT:UUID` 形式（スペース区切りで複数可） |

GitHub Actions が10分ごとに自動でデータを収集します。

## Rustサーバーのクエリポートについて

- デフォルト: ゲームポート `28015` → クエリポート `28016` (+ 1)
- 公式サーバーによっては `28017` を使用するケースあり
- サーバーの `+queryport` 起動オプションで確認
