"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import {
  CalendarDays,
  ChevronDown,
  ChevronRight,
  Clock3,
  Filter,
  Globe,
  House,
  LineChart,
  List,
  Map as MapIcon,
  Search,
  Settings,
  Star,
  Users,
  X
} from "lucide-react";

type WipeKind = "Weekly" | "Bi-Weekly" | "Monthly";
type Region = "JP" | "US" | "EU" | "ASIA";
type ServerCategory = "official" | "community";
type CategoryFilter = "all" | ServerCategory;
type RegionFilter = "all" | Region;
type WipeFilter = "all" | WipeKind;
type ViewMode = "dashboard" | "favorites" | "wipe_schedule" | "settings";

type ApiServer = {
  id: string;
  name: string;
  max_players: number;
  current_players: number;
  wipe_schedule: "monthly_forced" | "biweekly" | "weekly" | "custom";
  updated_at: string;
  category?: ServerCategory;
};

type DashboardPayload = {
  servers: ApiServer[];
  fetchedAt: string;
};

type ServerCard = {
  id: string;
  name: string;
  category: ServerCategory;
  region: Region;
  wipeKind: WipeKind;
  players: number;
  maxPlayers: number;
  wipeAt: string;
  wipeAtTs: number;
  wipeAtMobile: string;
  timeLeft: string;
};

const jstOffsetMs = 9 * 60 * 60 * 1000;
const FAVORITES_KEY = "rust_tracker_favorites";
const REFRESH_KEY = "rust_tracker_refresh_seconds";
const MAX_VISIBLE_SERVERS = 12;

function mapWipeKind(schedule: ApiServer["wipe_schedule"]): WipeKind {
  if (schedule === "biweekly") return "Bi-Weekly";
  if (schedule === "monthly_forced") return "Monthly";
  return "Weekly";
}

function inferRegion(name: string): Region {
  const v = name.toLowerCase();
  if (v.includes("jp") || v.includes("japan")) return "JP";
  if (v.includes("us") || v.includes("america")) return "US";
  if (v.includes("eu") || v.includes("europe")) return "EU";
  return "ASIA";
}

function inferCategory(name: string): ServerCategory {
  const v = name.toLowerCase();
  const officialMarkers = ["facepunch", "official rust"];
  if (officialMarkers.some((marker) => v.includes(marker))) return "official";
  return "community";
}

function toJstDate(d: Date): Date {
  return new Date(d.getTime() + jstOffsetMs);
}

function fromJstDate(d: Date): Date {
  return new Date(d.getTime() - jstOffsetMs);
}

function startOfJstDay(d: Date): Date {
  const j = toJstDate(d);
  j.setUTCHours(0, 0, 0, 0);
  return fromJstDate(j);
}

function firstThursdayOfMonth(year: number, month: number): Date {
  const first = new Date(Date.UTC(year, month, 1, 10, 0, 0));
  const j = toJstDate(first);
  const day = j.getUTCDay();
  const diff = (4 - day + 7) % 7;
  j.setUTCDate(j.getUTCDate() + diff);
  j.setUTCHours(19, 0, 0, 0);
  return fromJstDate(j);
}

function nextThursdayAt19Jst(now: Date): Date {
  const j = toJstDate(now);
  const day = j.getUTCDay();
  const add = (4 - day + 7) % 7;
  const candidate = new Date(j);
  candidate.setUTCDate(candidate.getUTCDate() + add);
  candidate.setUTCHours(19, 0, 0, 0);
  if (candidate.getTime() <= j.getTime()) {
    candidate.setUTCDate(candidate.getUTCDate() + 7);
  }
  return fromJstDate(candidate);
}

function nextWipeAt(schedule: ApiServer["wipe_schedule"], now: Date): Date {
  if (schedule === "monthly_forced") {
    const j = toJstDate(now);
    const y = j.getUTCFullYear();
    const m = j.getUTCMonth();
    const candidate = firstThursdayOfMonth(y, m);
    if (candidate.getTime() > now.getTime()) return candidate;
    return firstThursdayOfMonth(y, m + 1);
  }

  if (schedule === "biweekly") {
    const weekly = nextThursdayAt19Jst(now);
    const anchor = new Date("2026-01-01T10:00:00.000Z");
    const weeks = Math.floor(
      (startOfJstDay(weekly).getTime() - startOfJstDay(anchor).getTime()) / (7 * 86400000)
    );
    if (weeks % 2 === 0) return weekly;
    return new Date(weekly.getTime() + 7 * 86400000);
  }

  return nextThursdayAt19Jst(now);
}

function formatWipeAt(date: Date): string {
  const j = toJstDate(date);
  const y = j.getUTCFullYear();
  const m = String(j.getUTCMonth() + 1).padStart(2, "0");
  const d = String(j.getUTCDate()).padStart(2, "0");
  const hh = String(j.getUTCHours()).padStart(2, "0");
  const mm = String(j.getUTCMinutes()).padStart(2, "0");
  return `${y}/${m}/${d} ${hh}:${mm} JST`;
}

function formatMobileWipeAt(date: Date): string {
  const j = toJstDate(date);
  const m = j.getUTCMonth() + 1;
  const d = j.getUTCDate();
  const dayNames = ["日", "月", "火", "水", "木", "金", "土"];
  const weekday = dayNames[j.getUTCDay()];
  const hh = String(j.getUTCHours()).padStart(2, "0");
  const mm = String(j.getUTCMinutes()).padStart(2, "0");
  return `${m}/${d}(${weekday}) ${hh}:${mm}`;
}

function formatTimeLeft(toDate: Date, now: Date): string {
  const diffMs = Math.max(0, toDate.getTime() - now.getTime());
  const totalHours = Math.floor(diffMs / 3600000);
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return `あと${days}日${hours}時間`;
}

function badgeClass(kind: WipeKind): string {
  if (kind === "Monthly") return "badge badge-monthly";
  if (kind === "Bi-Weekly") return "badge badge-biweekly";
  return "badge badge-weekly";
}

function buildCards(servers: ApiServer[], now: Date): ServerCard[] {
  return servers.map((s) => {
    const wipeAt = nextWipeAt(s.wipe_schedule, now);
    const basePlayers = Number.isFinite(s.current_players) ? s.current_players : 0;
    const currentPlayers = basePlayers > 0 ? basePlayers : 0;
    const maxPlayers = Number.isFinite(s.max_players) ? s.max_players : 0;
    return {
      id: s.id,
      name: s.name,
      category: s.category ?? inferCategory(s.name),
      region: inferRegion(s.name),
      wipeKind: mapWipeKind(s.wipe_schedule),
      players: currentPlayers,
      maxPlayers,
      wipeAt: formatWipeAt(wipeAt),
      wipeAtTs: wipeAt.getTime(),
      wipeAtMobile: formatMobileWipeAt(wipeAt),
      timeLeft: formatTimeLeft(wipeAt, now)
    };
  });
}

function loadFavorites(): Set<string> {
  if (typeof window === "undefined") return new Set();
  const raw = window.localStorage.getItem(FAVORITES_KEY);
  if (!raw) return new Set();
  try {
    return new Set(JSON.parse(raw) as string[]);
  } catch {
    return new Set();
  }
}

function saveFavorites(nextSet: Set<string>): void {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(FAVORITES_KEY, JSON.stringify(Array.from(nextSet)));
}

function loadRefreshSeconds(): number {
  if (typeof window === "undefined") return 60;
  const raw = window.localStorage.getItem(REFRESH_KEY);
  const n = raw ? Number.parseInt(raw, 10) : 60;
  if (!Number.isFinite(n) || n < 15) return 60;
  return n;
}

function saveRefreshSeconds(value: number): void {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(REFRESH_KEY, String(value));
}

function FavoriteButton({ active, onToggle }: { active: boolean; onToggle: () => void }) {
  return (
    <button type="button" className={`fav-btn ${active ? "active" : ""}`} onClick={onToggle}>
      <Star size={16} />
    </button>
  );
}

function ServerPanel({
  card,
  isFavorite,
  onToggleFavorite
}: {
  card: ServerCard;
  isFavorite: boolean;
  onToggleFavorite: (id: string) => void;
}) {
  const rate = Math.round((card.players / Math.max(card.maxPlayers, 1)) * 100);
  return (
    <article className="panel-card">
      <div className="row-between">
        <h3 className="card-title">{card.name}</h3>
        <div className="card-tags">
          <FavoriteButton active={isFavorite} onToggle={() => onToggleFavorite(card.id)} />
          <span className="region-tag">{card.region}</span>
          <span className={badgeClass(card.wipeKind)}>{card.wipeKind}</span>
        </div>
      </div>

      <div className="row-between player-row">
        <span className="player-count">
          <Users size={19} /> {card.players} / {card.maxPlayers}
        </span>
        <span className="player-rate">{rate}%</span>
      </div>

      <div className="progress-track">
        <div className="progress-fill" style={{ width: `${Math.max(0, Math.min(rate, 100))}%` }} />
      </div>

      <div className="meta-line">
        <CalendarDays size={18} />
        <span>次回ワイプ: {card.wipeAt}</span>
      </div>

      <div className="meta-line time-left">
        <Clock3 size={18} />
        <span>{card.timeLeft}</span>
      </div>

      <div className="button-grid">
        <Link href={`/servers/${card.id}?view=map`} className="ghost-btn link-btn">
          <MapIcon size={18} />
          マップを確認
        </Link>
        <Link href={`/servers/${card.id}?view=detail`} className="accent-btn link-btn">
          <List size={18} />
          詳細を見る
        </Link>
      </div>
    </article>
  );
}

function MobileCard({
  card,
  isFavorite,
  onToggleFavorite
}: {
  card: ServerCard;
  isFavorite: boolean;
  onToggleFavorite: (id: string) => void;
}) {
  const rate = Math.round((card.players / Math.max(card.maxPlayers, 1)) * 100);
  return (
    <article className="mobile-card">
      <div className="mobile-top">
        <div className="mobile-title-wrap">
          <span className="dot" />
          <h3>{card.name}</h3>
        </div>
        <div className="mobile-right">
          <FavoriteButton active={isFavorite} onToggle={() => onToggleFavorite(card.id)} />
          <span className="region-tag">{card.region}</span>
          <ChevronRight size={20} />
        </div>
      </div>

      <div className="mobile-meta">
        <span>
          <CalendarDays size={18} /> Wipe: {card.wipeAtMobile}
        </span>
        <span>
          <Users size={18} /> {card.players}/{card.maxPlayers}
        </span>
      </div>

      <div className="progress-track">
        <div className="progress-fill" style={{ width: `${Math.max(0, Math.min(rate, 100))}%` }} />
      </div>

      <div className="mobile-rate">{rate}%</div>

      <div className="button-grid">
        <Link href={`/servers/${card.id}?view=map`} className="ghost-btn link-btn">
          <MapIcon size={18} />
          マップ
        </Link>
        <Link href={`/servers/${card.id}?view=trend`} className="accent-btn link-btn">
          <LineChart size={18} />
          トレンド
        </Link>
      </div>
    </article>
  );
}

export default function Home() {
  const [payload, setPayload] = useState<DashboardPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [wipeFilter, setWipeFilter] = useState<WipeFilter>("all");
  const [regionFilter, setRegionFilter] = useState<RegionFilter>("all");
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>("all");
  const [favorites, setFavorites] = useState<Set<string>>(new Set());
  const [viewMode, setViewMode] = useState<ViewMode>("dashboard");
  const [mobileFilterOpen, setMobileFilterOpen] = useState(false);
  const [refreshSeconds, setRefreshSeconds] = useState(60);
  const [pageIndex, setPageIndex] = useState(0);

  useEffect(() => {
    setFavorites(loadFavorites());
    setRefreshSeconds(loadRefreshSeconds());
  }, []);

  useEffect(() => {
    let mounted = true;

    async function run() {
      try {
        setLoading(true);
        const res = await fetch("/api/dashboard", { cache: "no-store" });
        if (!res.ok) {
          throw new Error(`API error: ${res.status}`);
        }
        const data: DashboardPayload = await res.json();
        if (mounted) {
          setPayload(data);
          setError(null);
        }
      } catch (e) {
        if (mounted) {
          setError(e instanceof Error ? e.message : "データ取得に失敗しました");
        }
      } finally {
        if (mounted) {
          setLoading(false);
        }
      }
    }

    run();
    const interval = setInterval(run, refreshSeconds * 1000);
    return () => {
      mounted = false;
      clearInterval(interval);
    };
  }, [refreshSeconds]);

  const cards = useMemo(() => {
    if (!payload) return [];
    return buildCards(payload.servers, new Date());
  }, [payload]);

  const filteredCards = useMemo(() => {
    return cards.filter((c) => {
      const q = query.trim().toLowerCase();
      const queryOk = q.length === 0 || c.name.toLowerCase().includes(q);
      const wipeOk = wipeFilter === "all" || c.wipeKind === wipeFilter;
      const regionOk = regionFilter === "all" || c.region === regionFilter;
      const categoryOk = categoryFilter === "all" || c.category === categoryFilter;
      const favoriteOk = viewMode === "favorites" ? favorites.has(c.id) : true;
      return queryOk && wipeOk && regionOk && categoryOk && favoriteOk;
    });
  }, [cards, query, wipeFilter, regionFilter, categoryFilter, viewMode, favorites]);

  const sortedCards = useMemo(() => [...filteredCards].sort((a, b) => b.players - a.players), [filteredCards]);
  const totalPages = useMemo(
    () => Math.max(1, Math.ceil(sortedCards.length / MAX_VISIBLE_SERVERS)),
    [sortedCards.length]
  );
  const currentPageCards = useMemo(
    () => sortedCards.slice(pageIndex * MAX_VISIBLE_SERVERS, (pageIndex + 1) * MAX_VISIBLE_SERVERS),
    [sortedCards, pageIndex]
  );
  const canGoPrev = pageIndex > 0;
  const canGoNext = pageIndex + 1 < totalPages;

  useEffect(() => {
    setPageIndex((prev) => Math.min(prev, totalPages - 1));
  }, [totalPages]);

  useEffect(() => {
    setPageIndex(0);
  }, [query, wipeFilter, regionFilter, categoryFilter, viewMode]);

  const officialCards = useMemo(
    () => currentPageCards.filter((card) => card.category === "official"),
    [currentPageCards]
  );
  const communityCards = useMemo(
    () => currentPageCards.filter((card) => card.category === "community"),
    [currentPageCards]
  );

  const wipeScheduleCards = useMemo(() => {
    return [...currentPageCards].sort((a, b) => a.wipeAtTs - b.wipeAtTs);
  }, [currentPageCards]);

  const wipeScheduleOfficialCards = useMemo(
    () => wipeScheduleCards.filter((card) => card.category === "official"),
    [wipeScheduleCards]
  );
  const wipeScheduleCommunityCards = useMemo(
    () => wipeScheduleCards.filter((card) => card.category === "community"),
    [wipeScheduleCards]
  );

  const updatedLabel = useMemo(() => {
    if (!payload) return "--";
    const diffMin = Math.max(0, Math.floor((Date.now() - new Date(payload.fetchedAt).getTime()) / 60000));
    return `${diffMin}分前`;
  }, [payload]);

  const showCardsView = viewMode === "dashboard" || viewMode === "favorites";
  const showWipeScheduleView = viewMode === "wipe_schedule";
  const showSettingsView = viewMode === "settings";
  const viewTitle =
    viewMode === "favorites"
      ? "お気に入り"
      : viewMode === "wipe_schedule"
        ? "ワイプ予定"
        : viewMode === "settings"
          ? "設定"
        : "ダッシュボード";

  function toggleFavorite(id: string): void {
    setFavorites((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      saveFavorites(next);
      return next;
    });
  }

  function applyRefresh(seconds: number): void {
    setRefreshSeconds(seconds);
    saveRefreshSeconds(seconds);
  }

  return (
    <main className="page-shell">
      <div className="grain" />
      <div className="desktop-layout">
        <aside className="sidebar">
          <div className="brand">
            <div className="brand-logo">R</div>
            <span>Rust Server Tracker</span>
          </div>

          <nav className="menu">
            <button
              className={`menu-item ${viewMode === "dashboard" ? "active" : ""}`}
              type="button"
              onClick={() => setViewMode("dashboard")}
            >
              <House size={20} />
              ダッシュボード
            </button>
            <button
              className={`menu-item ${viewMode === "favorites" ? "active" : ""}`}
              type="button"
              onClick={() => setViewMode("favorites")}
            >
              <Star size={20} />
              お気に入り
            </button>
            <button
              className={`menu-item ${viewMode === "wipe_schedule" ? "active" : ""}`}
              type="button"
              onClick={() => setViewMode("wipe_schedule")}
            >
              <CalendarDays size={20} />
              ワイプ予定
            </button>
            <button
              className={`menu-item ${viewMode === "settings" ? "active" : ""}`}
              type="button"
              onClick={() => setViewMode("settings")}
            >
              <Settings size={20} />
              設定
            </button>
          </nav>

          <div className="sidebar-footer">
            <span>データ更新: {updatedLabel}</span>
          </div>
        </aside>

        <section className="content">
          <header className="toolbar">
            <label className="toolbar-input">
              <Search size={20} />
              <input placeholder="サーバー名で検索" value={query} onChange={(e) => setQuery(e.target.value)} />
            </label>
            <label className="toolbar-pill toolbar-select-wrap">
              <CalendarDays size={18} />
              <select
                className="toolbar-select"
                value={wipeFilter}
                onChange={(e) => setWipeFilter(e.target.value as WipeFilter)}
              >
                <option value="all">すべてのスケジュール</option>
                <option value="Weekly">Weekly</option>
                <option value="Bi-Weekly">Bi-Weekly</option>
                <option value="Monthly">Monthly</option>
              </select>
              <ChevronDown size={16} />
            </label>
            <label className="toolbar-pill toolbar-select-wrap">
              <Globe size={18} />
              <select
                className="toolbar-select"
                value={regionFilter}
                onChange={(e) => setRegionFilter(e.target.value as RegionFilter)}
              >
                <option value="all">すべての地域</option>
                <option value="JP">JP</option>
                <option value="US">US</option>
                <option value="EU">EU</option>
                <option value="ASIA">ASIA</option>
              </select>
              <ChevronDown size={16} />
            </label>
            <label className="toolbar-pill toolbar-select-wrap">
              <List size={18} />
              <select
                className="toolbar-select"
                value={categoryFilter}
                onChange={(e) => setCategoryFilter(e.target.value as CategoryFilter)}
              >
                <option value="all">全サーバー</option>
                <option value="official">公式サーバー</option>
                <option value="community">コミュニティサーバー</option>
              </select>
              <ChevronDown size={16} />
            </label>
          </header>
          <div className="view-context">
            <span className="view-mode-badge">{viewTitle}</span>
            <span>
              対象サーバー: {currentPageCards.length} / {sortedCards.length}
              {` (ページ ${pageIndex + 1}/${totalPages})`}
              {` (公式 ${officialCards.length} / コミュニティ ${communityCards.length})`}
            </span>
          </div>

          {showSettingsView ? (
            <section className="settings-panel">
              <div className="settings-row">
                <strong>自動更新間隔</strong>
                <select
                  className="settings-select"
                  value={refreshSeconds}
                  onChange={(e) => applyRefresh(Number.parseInt(e.target.value, 10))}
                >
                  <option value={30}>30秒</option>
                  <option value={60}>60秒</option>
                  <option value={120}>120秒</option>
                  <option value={300}>300秒</option>
                </select>
              </div>
              <p>お気に入りはブラウザに保存されます。</p>
            </section>
          ) : null}

          {loading ? <div className="page-state">データを読み込み中...</div> : null}
          {error ? <div className="page-state error">{error}</div> : null}

          {showCardsView ? (
            <>
              <div className="pagination-row">
                <button
                  type="button"
                  className="ghost-btn pagination-btn"
                  onClick={() => setPageIndex((prev) => Math.max(0, prev - 1))}
                  disabled={!canGoPrev}
                >
                  前へ
                </button>
                <span className="pagination-label">
                  {pageIndex + 1} / {totalPages}
                </span>
                <button
                  type="button"
                  className="accent-btn pagination-btn"
                  onClick={() => setPageIndex((prev) => Math.min(totalPages - 1, prev + 1))}
                  disabled={!canGoNext}
                >
                  次へ
                </button>
              </div>

              {officialCards.length > 0 ? (
                <section className="split-section">
                  <h3 className="split-title">公式サーバー</h3>
                  <div className="card-grid">
                    {officialCards.map((card) => (
                      <ServerPanel
                        key={card.id}
                        card={card}
                        isFavorite={favorites.has(card.id)}
                        onToggleFavorite={toggleFavorite}
                      />
                    ))}
                  </div>
                </section>
              ) : null}

              {communityCards.length > 0 ? (
                <section className="split-section">
                  <h3 className="split-title">コミュニティサーバー</h3>
                  <div className="card-grid">
                    {communityCards.map((card) => (
                      <ServerPanel
                        key={card.id}
                        card={card}
                        isFavorite={favorites.has(card.id)}
                        onToggleFavorite={toggleFavorite}
                      />
                    ))}
                  </div>
                </section>
              ) : null}

              {!loading && filteredCards.length === 0 ? (
                <div className="page-state">
                  {viewMode === "favorites" ? "お気に入りに登録されたサーバーがありません" : "該当サーバーがありません"}
                </div>
              ) : null}

            </>
          ) : null}

          {showWipeScheduleView ? (
            <section className="view-panel">
              <div className="analysis-head">
                <div>
                  <h2>ワイプ予定</h2>
                  <p>絞り込み条件に一致するサーバーの次回ワイプ一覧</p>
                </div>
              </div>
              <div className="pagination-row">
                <button
                  type="button"
                  className="ghost-btn pagination-btn"
                  onClick={() => setPageIndex((prev) => Math.max(0, prev - 1))}
                  disabled={!canGoPrev}
                >
                  前へ
                </button>
                <span className="pagination-label">
                  {pageIndex + 1} / {totalPages}
                </span>
                <button
                  type="button"
                  className="accent-btn pagination-btn"
                  onClick={() => setPageIndex((prev) => Math.min(totalPages - 1, prev + 1))}
                  disabled={!canGoNext}
                >
                  次へ
                </button>
              </div>
              {wipeScheduleOfficialCards.length > 0 ? (
                <section className="split-section">
                  <h3 className="split-title">公式サーバー</h3>
                  <div className="schedule-list">
                    {wipeScheduleOfficialCards.map((card) => (
                      <article key={`${card.id}-schedule`} className="schedule-row">
                        <div>
                          <h3>{card.name}</h3>
                          <p>
                            {card.wipeAt} / {card.timeLeft}
                          </p>
                        </div>
                        <div className="schedule-actions">
                          <span className={`${badgeClass(card.wipeKind)} schedule-badge-btn`}>{card.wipeKind}</span>
                          <Link href={`/servers/${card.id}?view=detail`} className="accent-btn link-btn detail-action-btn">
                            詳細
                          </Link>
                        </div>
                      </article>
                    ))}
                  </div>
                </section>
              ) : null}

              {wipeScheduleCommunityCards.length > 0 ? (
                <section className="split-section">
                  <h3 className="split-title">コミュニティサーバー</h3>
                  <div className="schedule-list">
                    {wipeScheduleCommunityCards.map((card) => (
                      <article key={`${card.id}-schedule-community`} className="schedule-row">
                        <div>
                          <h3>{card.name}</h3>
                          <p>
                            {card.wipeAt} / {card.timeLeft}
                          </p>
                        </div>
                        <div className="schedule-actions">
                          <span className={`${badgeClass(card.wipeKind)} schedule-badge-btn`}>{card.wipeKind}</span>
                          <Link href={`/servers/${card.id}?view=detail`} className="accent-btn link-btn detail-action-btn">
                            詳細
                          </Link>
                        </div>
                      </article>
                    ))}
                  </div>
                </section>
              ) : null}
              {!loading && wipeScheduleCards.length === 0 ? <div className="page-state">該当サーバーがありません</div> : null}
            </section>
          ) : null}

        </section>
      </div>

      <div className="mobile-layout">
        <header className="mobile-header">
          <div className="brand">
            <div className="brand-logo">R</div>
            <span>Rust Tracker</span>
          </div>
          <div className="mobile-actions">
            <button className="icon-btn" type="button" onClick={() => setMobileFilterOpen(true)}>
              <Search size={28} />
            </button>
            <button className="icon-btn" type="button" onClick={() => setMobileFilterOpen(true)}>
              <Filter size={28} />
            </button>
          </div>
        </header>

        {mobileFilterOpen ? (
          <section className="mobile-filter-sheet">
            <div className="mobile-filter-head">
              <strong>検索とフィルタ</strong>
              <button type="button" onClick={() => setMobileFilterOpen(false)}>
                <X size={20} />
              </button>
            </div>
            <label className="toolbar-input mobile-filter-input">
              <Search size={18} />
              <input placeholder="サーバー名で検索" value={query} onChange={(e) => setQuery(e.target.value)} />
            </label>
            <div className="mobile-filter-grid">
              <select value={wipeFilter} onChange={(e) => setWipeFilter(e.target.value as WipeFilter)}>
                <option value="all">すべてのスケジュール</option>
                <option value="Weekly">Weekly</option>
                <option value="Bi-Weekly">Bi-Weekly</option>
                <option value="Monthly">Monthly</option>
              </select>
              <select value={regionFilter} onChange={(e) => setRegionFilter(e.target.value as RegionFilter)}>
                <option value="all">すべての地域</option>
                <option value="JP">JP</option>
                <option value="US">US</option>
                <option value="EU">EU</option>
                <option value="ASIA">ASIA</option>
              </select>
              <select value={categoryFilter} onChange={(e) => setCategoryFilter(e.target.value as CategoryFilter)}>
                <option value="all">全サーバー</option>
                <option value="official">公式サーバー</option>
                <option value="community">コミュニティ</option>
              </select>
            </div>
          </section>
        ) : null}

        {showSettingsView ? (
          <section className="settings-panel mobile-settings-panel">
            <div className="settings-row">
              <strong>自動更新間隔</strong>
              <select
                className="settings-select"
                value={refreshSeconds}
                onChange={(e) => applyRefresh(Number.parseInt(e.target.value, 10))}
              >
                <option value={30}>30秒</option>
                <option value={60}>60秒</option>
                <option value={120}>120秒</option>
                <option value={300}>300秒</option>
              </select>
            </div>
            <p>お気に入りはブラウザに保存されます。</p>
          </section>
        ) : null}

        {loading ? <div className="page-state">データを読み込み中...</div> : null}
        {error ? <div className="page-state error">{error}</div> : null}

        {showCardsView ? (
          <>
            <div className="pagination-row mobile-pagination-row">
              <button
                type="button"
                className="ghost-btn pagination-btn"
                onClick={() => setPageIndex((prev) => Math.max(0, prev - 1))}
                disabled={!canGoPrev}
              >
                前へ
              </button>
              <span className="pagination-label">
                {pageIndex + 1} / {totalPages}
              </span>
              <button
                type="button"
                className="accent-btn pagination-btn"
                onClick={() => setPageIndex((prev) => Math.min(totalPages - 1, prev + 1))}
                disabled={!canGoNext}
              >
                次へ
              </button>
            </div>

            {officialCards.length > 0 ? (
              <section className="mobile-cards">
                <h3 className="split-title">公式サーバー</h3>
                {officialCards.map((card) => (
                  <MobileCard
                    key={`${card.id}-mobile`}
                    card={card}
                    isFavorite={favorites.has(card.id)}
                    onToggleFavorite={toggleFavorite}
                  />
                ))}
              </section>
            ) : null}

            {communityCards.length > 0 ? (
              <section className="mobile-cards mobile-cards-tight">
                <h3 className="split-title">コミュニティサーバー</h3>
                {communityCards.map((card) => (
                  <MobileCard
                    key={`${card.id}-mobile-community`}
                    card={card}
                    isFavorite={favorites.has(card.id)}
                    onToggleFavorite={toggleFavorite}
                  />
                ))}
              </section>
            ) : null}

          </>
        ) : null}

        {showWipeScheduleView ? (
          <section className="view-panel mobile-view-panel">
            <div className="pagination-row mobile-pagination-row">
              <button
                type="button"
                className="ghost-btn pagination-btn"
                onClick={() => setPageIndex((prev) => Math.max(0, prev - 1))}
                disabled={!canGoPrev}
              >
                前へ
              </button>
              <span className="pagination-label">
                {pageIndex + 1} / {totalPages}
              </span>
              <button
                type="button"
                className="accent-btn pagination-btn"
                onClick={() => setPageIndex((prev) => Math.min(totalPages - 1, prev + 1))}
                disabled={!canGoNext}
              >
                次へ
              </button>
            </div>
            {wipeScheduleOfficialCards.length > 0 ? (
              <section className="split-section">
                <h3 className="split-title">公式サーバー</h3>
                <div className="schedule-list">
                  {wipeScheduleOfficialCards.map((card) => (
                    <article key={`${card.id}-schedule-mobile`} className="schedule-row">
                      <div>
                        <h3>{card.name}</h3>
                        <p>
                          {card.wipeAt} / {card.timeLeft}
                        </p>
                      </div>
                      <Link href={`/servers/${card.id}?view=detail`} className="accent-btn link-btn detail-action-btn">
                        詳細
                      </Link>
                    </article>
                  ))}
                </div>
              </section>
            ) : null}
            {wipeScheduleCommunityCards.length > 0 ? (
              <section className="split-section">
                <h3 className="split-title">コミュニティサーバー</h3>
                <div className="schedule-list">
                  {wipeScheduleCommunityCards.map((card) => (
                    <article key={`${card.id}-schedule-mobile-community`} className="schedule-row">
                      <div>
                        <h3>{card.name}</h3>
                        <p>
                          {card.wipeAt} / {card.timeLeft}
                        </p>
                      </div>
                      <Link href={`/servers/${card.id}?view=detail`} className="accent-btn link-btn detail-action-btn">
                        詳細
                      </Link>
                    </article>
                  ))}
                </div>
              </section>
            ) : null}
            {!loading && wipeScheduleCards.length === 0 ? <div className="page-state">該当サーバーがありません</div> : null}
          </section>
        ) : null}

        <nav className="mobile-nav">
          <button
            type="button"
            className={`mobile-nav-item ${viewMode === "dashboard" ? "active" : ""}`}
            onClick={() => setViewMode("dashboard")}
          >
            <House size={24} />
            ホーム
          </button>
          <button
            type="button"
            className={`mobile-nav-item ${viewMode === "favorites" ? "active" : ""}`}
            onClick={() => setViewMode("favorites")}
          >
            <Star size={24} />
            お気に入り
          </button>
          <button
            type="button"
            className={`mobile-nav-item ${viewMode === "wipe_schedule" ? "active" : ""}`}
            onClick={() => setViewMode("wipe_schedule")}
          >
            <CalendarDays size={24} />
            ワイプ
          </button>
          <button
            type="button"
            className={`mobile-nav-item ${viewMode === "settings" ? "active" : ""}`}
            onClick={() => setViewMode("settings")}
          >
            <Settings size={24} />
            設定
          </button>
        </nav>
      </div>
    </main>
  );
}
