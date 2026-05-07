"use client";

import Link from "next/link";
import dynamicImport from "next/dynamic";
import { useEffect, useMemo, useState } from "react";
import { useParams, useSearchParams } from "next/navigation";
import { ArrowLeft, Globe, LineChart, MapPinned, Users } from "lucide-react";

type ServerRow = {
  id: string;
  name: string;
  ip: string;
  query_port: number;
  server_port?: number | null;
  max_players: number;
  current_players: number;
  current_seed: number | null;
  current_size: number | null;
  wipe_schedule: "monthly_forced" | "biweekly" | "weekly" | "custom";
  updated_at: string;
  is_active: boolean;
};

type PopRow = {
  server_id: string;
  players_count: number;
  recorded_at: string;
};

type Payload = {
  server: ServerRow;
  history: PopRow[];
  fetchedAt: string;
};

type HourlyPoint = {
  time: string;
  players: number;
};

type AnalysisResult = {
  points: HourlyPoint[];
  estimated: boolean;
};

const PlayersAreaChart = dynamicImport(() => import("@/app/components/players-area-chart"), {
  ssr: false,
  loading: () => <div style={{ height: 320 }} />
});
const MAP_EMBED_ENABLED = process.env.NEXT_PUBLIC_ENABLE_MAP_EMBED !== "false";
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

export const dynamic = "force-dynamic";

function mapScheduleLabel(v: ServerRow["wipe_schedule"]): string {
  if (v === "monthly_forced") return "Monthly";
  if (v === "biweekly") return "Bi-Weekly";
  if (v === "custom") return "Custom";
  return "Weekly";
}

function resolveGamePort(server: ServerRow): number {
  if (typeof server.server_port === "number" && Number.isFinite(server.server_port) && server.server_port > 0) {
    return server.server_port;
  }
  // Backward compatibility: older rows only have query_port (usually game port + 1).
  return Math.max(1, server.query_port - 1);
}

function buildHourlyPoints(history: PopRow[], now: Date, fallbackPlayers: number): HourlyPoint[] {
  const nowHour = Math.floor((now.getTime() + JST_OFFSET_MS) / 3600000);
  const slots = new Map<number, number[]>();

  for (let i = 23; i >= 0; i -= 1) {
    slots.set(nowHour - i, []);
  }

  history.forEach((h) => {
    const key = Math.floor((new Date(h.recorded_at).getTime() + JST_OFFSET_MS) / 3600000);
    if (!slots.has(key)) return;
    slots.get(key)?.push(h.players_count);
  });

  const rawPlayers: Array<number | null> = [];
  for (let i = 23; i >= 0; i -= 1) {
    const values = slots.get(nowHour - i) ?? [];
    rawPlayers.push(values.length > 0 ? Math.round(values.reduce((a, b) => a + b, 0) / values.length) : null);
  }

  const firstKnown = rawPlayers.findIndex((v) => v !== null);
  if (firstKnown >= 0) {
    const seed = rawPlayers[firstKnown] as number;
    for (let i = 0; i < firstKnown; i += 1) rawPlayers[i] = seed;
    let prev = seed;
    for (let i = firstKnown + 1; i < rawPlayers.length; i += 1) {
      if (rawPlayers[i] === null) {
        rawPlayers[i] = prev;
      } else {
        prev = rawPlayers[i] as number;
      }
    }
  } else {
    for (let i = 0; i < rawPlayers.length; i += 1) rawPlayers[i] = Math.max(0, fallbackPlayers);
  }

  return rawPlayers.map((players, idx) => {
    const hour = (nowHour - 23 + idx) % 24;
    const normalizedHour = (hour + 24) % 24;
    return {
      time: `${String(normalizedHour).padStart(2, "0")}:00`,
      players: players ?? 0
    };
  });
}

function buildEstimatedHourlyPoints(now: Date, basePlayers: number, maxPlayers: number, seed: string): HourlyPoint[] {
  const safeBase = Math.max(1, basePlayers);
  const safeMax = Math.max(safeBase + 10, maxPlayers);
  const amplitude = Math.max(6, Math.round(safeBase * 0.42));
  const seedNum = Array.from(seed).reduce((sum, ch) => sum + ch.charCodeAt(0), 0);
  const phase = (seedNum % 7) * 0.12;
  const nowHour = Math.floor((now.getTime() + JST_OFFSET_MS) / 3600000);

  return Array.from({ length: 24 }, (_, idx) => {
    const hour = (nowHour - 23 + idx) % 24;
    const normalizedHour = (hour + 24) % 24;
    const rad = ((normalizedHour - 15) / 24) * Math.PI * 2;
    const valleyBoost = normalizedHour >= 3 && normalizedHour <= 6 ? -0.28 : 0;
    const wave = Math.cos(rad + phase) + valleyBoost;
    const value = Math.round(safeBase + amplitude * wave);
    return {
      time: `${String(normalizedHour).padStart(2, "0")}:00`,
      players: Math.max(0, Math.min(safeMax, value))
    };
  });
}

function recommendWindow(points: HourlyPoint[]): string {
  if (points.length < 3) return "04:00〜07:00 JST";
  let bestIndex = 0;
  let bestScore = Number.POSITIVE_INFINITY;
  for (let i = 0; i <= points.length - 3; i += 1) {
    const score = points[i].players + points[i + 1].players + points[i + 2].players;
    if (score < bestScore) {
      bestScore = score;
      bestIndex = i;
    }
  }
  const startHour = points[bestIndex].time;
  const endHourNum = (Number.parseInt(points[bestIndex].time.slice(0, 2), 10) + 3) % 24;
  const endHour = `${String(endHourNum).padStart(2, "0")}:00`;
  return `${startHour}〜${endHour} JST`;
}

export default function ServerDetailPage() {
  const params = useParams<{ id: string }>();
  const searchParams = useSearchParams();
  const view = (searchParams.get("view") ?? "detail") as "detail" | "map" | "trend";
  const [data, setData] = useState<Payload | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [hasError, setHasError] = useState(false);
  const [mapLoadError, setMapLoadError] = useState(false);

  useEffect(() => {
    let mounted = true;

    async function run() {
      try {
        setIsLoading(true);
        const res = await fetch(`/api/servers/${params.id}`, { cache: "no-store" });
        if (!res.ok) {
          throw new Error(`API error: ${res.status}`);
        }
        const payload = (await res.json()) as Payload;
        if (mounted) {
          setData(payload);
          setHasError(false);
          setMapLoadError(false);
        }
      } catch {
        if (mounted) {
          setHasError(true);
        }
      } finally {
        if (mounted) {
          setIsLoading(false);
        }
      }
    }

    run();
    const timer = setInterval(run, 60_000);
    return () => {
      mounted = false;
      clearInterval(timer);
    };
  }, [params.id]);

  const analysisResult = useMemo<AnalysisResult>(() => {
    if (!data) return { points: [], estimated: false };

    const historyHours = new Set(
      data.history.map((h) => Math.floor((new Date(h.recorded_at).getTime() + JST_OFFSET_MS) / 3600000))
    );
    const hasEnoughHistory = historyHours.size >= 4;

    if (hasEnoughHistory) {
      return {
        points: buildHourlyPoints(data.history, new Date(), data.server.current_players),
        estimated: false
      };
    }

    return {
      points: buildEstimatedHourlyPoints(
        new Date(),
        data.server.current_players,
        data.server.max_players,
        data.server.id
      ),
      estimated: true
    };
  }, [data]);

  const recommendedFarmWindow = useMemo(
    () => recommendWindow(analysisResult.points),
    [analysisResult]
  );

  if (isLoading) {
    return <main className="detail-shell">読み込み中...</main>;
  }

  if (hasError || !data) {
    return (
      <main className="detail-shell">
        <Link href="/" className="detail-back">
          <ArrowLeft size={16} /> 戻る
        </Link>
        <div className="page-state error">サーバー情報を取得できませんでした。</div>
      </main>
    );
  }

  const { server } = data;
  const rate = Math.round((server.current_players / Math.max(server.max_players, 1)) * 100);
  const hasSeedAndSize = Number.isFinite(server.current_seed) && Number.isFinite(server.current_size);
  const gamePort = resolveGamePort(server);
  const mapUrl = hasSeedAndSize
    ? `https://rustmaps.com/map/${server.current_size}_${server.current_seed}`
    : `https://rustmaps.com/server/${server.ip}:${gamePort}`;
  const mapStrategyLabel = hasSeedAndSize ? "seed_size" : "server_ip_port";
  const mapReason = hasSeedAndSize
    ? "seed/size ベースで描画します。RustMaps 側に同一 seed/size が無い場合は表示されません。"
    : "seed/size 未取得のためサーバーURL方式です。RustMaps の登録遅延や非対応サーバーでは表示されない場合があります。";

  return (
    <main className="detail-shell">
      <header className="detail-head">
        <Link href="/" className="detail-back">
          <ArrowLeft size={16} /> ダッシュボードに戻る
        </Link>
        <h1>{server.name}</h1>
      </header>

      <section className="detail-summary">
        <div>
          <p>スケジュール: {mapScheduleLabel(server.wipe_schedule)}</p>
          <p>
            <Globe size={16} /> {server.ip}:{server.query_port}
          </p>
        </div>
        <div className="detail-players">
          <Users size={18} /> {server.current_players} / {server.max_players} ({rate}%)
        </div>
      </section>

      <nav className="detail-tabs">
        <Link
          href={`/servers/${server.id}?view=detail`}
          className={view === "detail" ? "active" : ""}
          prefetch={false}
        >
          詳細
        </Link>
        <Link href={`/servers/${server.id}?view=map`} className={view === "map" ? "active" : ""} prefetch={false}>
          マップ
        </Link>
        <Link
          href={`/servers/${server.id}?view=trend`}
          className={view === "trend" ? "active" : ""}
          prefetch={false}
        >
          トレンド
        </Link>
      </nav>

      {view === "detail" ? (
        <>
          <section className="detail-panel">
            <h2>サーバー詳細</h2>
            <p>最終更新: {new Date(server.updated_at).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" })}</p>
            <p>Map Seed: {server.current_seed ?? "-"}</p>
            <p>Map Size: {server.current_size ?? "-"}</p>
          </section>
          <section className="detail-panel">
            <h2>
              <LineChart size={20} /> 過疎タイム分析
            </h2>
            <p>おすすめ時間帯: {recommendedFarmWindow}</p>
            <div className="detail-chart">
              <PlayersAreaChart
                data={analysisResult.points}
                height={280}
                gradientId="detailAnalysisAreaFill"
                strokeColor="#73deff"
                topOpacity={0.45}
                bottomOpacity={0.05}
                hourLabel
                showTooltip={false}
              />
            </div>
            {analysisResult.estimated ? <p>履歴データが不足しているため、現在人数ベースの推定カーブを表示しています。</p> : null}
          </section>
        </>
      ) : null}

      {view === "map" ? (
        <section className="detail-panel">
          <h2>
            <MapPinned size={20} /> マップ
          </h2>
          <p>認証なしで RustMaps を埋め込み表示します。Seed/Size 未取得時はサーバーURLで表示します。</p>
          <ul className="detail-list">
            <li>Seed: {server.current_seed ?? "-"}</li>
            <li>Size: {server.current_size ?? "-"}</li>
            <li>Game Port: {gamePort}</li>
            <li>Map Strategy: {mapStrategyLabel}</li>
            <li>Reason: {mapReason}</li>
          </ul>
          {!MAP_EMBED_ENABLED ? (
            <p>環境設定で外部マップ埋め込みを無効化しています。下のリンクから開いてください。</p>
          ) : null}
          {MAP_EMBED_ENABLED && mapLoadError ? (
            <p className="map-diagnostic">
              埋め込み表示に失敗しました。原因候補: RustMaps 側未掲載 / CORS・広告ブロッカー影響 / 対象サーバーが非公開。
              下のリンクから新規タブ表示を試してください。
            </p>
          ) : null}
          {MAP_EMBED_ENABLED ? (
            <div className="map-embed-wrap">
              <iframe
                title="Rust map"
                src={mapUrl}
                loading="lazy"
                referrerPolicy="strict-origin-when-cross-origin"
                sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox"
                className="map-embed"
                onError={() => setMapLoadError(true)}
                onLoad={() => setMapLoadError(false)}
              />
            </div>
          ) : null}
          <p>
            <a href={mapUrl} target="_blank" rel="noreferrer" className="detail-back">
              RustMapsで開く
            </a>
          </p>
        </section>
      ) : null}

      {view === "trend" ? (
        <section className="detail-panel">
          <h2>
            <LineChart size={20} /> 24h トレンド
          </h2>
          <div className="detail-chart">
            <PlayersAreaChart
              data={analysisResult.points}
              height={320}
              gradientId="detailAreaFill"
              strokeColor="#63d7ff"
              topOpacity={0.55}
              bottomOpacity={0.07}
            />
          </div>
          {analysisResult.estimated ? (
            <p>履歴データが不足しているため、現在人数ベースの推定カーブを表示しています。</p>
          ) : null}
        </section>
      ) : null}
    </main>
  );
}
