import { readFileSync } from "node:fs";
import { join } from "node:path";
import { NextRequest, NextResponse } from "next/server";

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

type ServerCategory = "official" | "community";

type PopRow = {
  server_id: string;
  players_count: number;
  recorded_at: string;
};

export const dynamic = "force-dynamic";

let scraperEnvCache: Record<string, string> | null = null;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 120;
const rateStore = new Map<string, { count: number; start: number }>();

function parseDotEnv(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const idx = trimmed.indexOf("=");
    if (idx <= 0) continue;
    const key = trimmed.slice(0, idx).trim();
    let value = trimmed.slice(idx + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

function loadScraperEnv(): Record<string, string> {
  if (scraperEnvCache) return scraperEnvCache;

  try {
    const file = join(process.cwd(), "scraper", ".env");
    const text = readFileSync(file, "utf-8");
    scraperEnvCache = parseDotEnv(text);
    return scraperEnvCache;
  } catch {
    scraperEnvCache = {};
    return scraperEnvCache;
  }
}

function getRuntimeEnv(key: string): string | undefined {
  const fromProcess = process.env[key];
  if (fromProcess !== undefined) return fromProcess;

  const first = loadScraperEnv()[key];
  if (first !== undefined) return first;

  // Reload once to reflect runtime edits to scraper/.env without a server restart.
  scraperEnvCache = null;
  return loadScraperEnv()[key];
}

function getSupabaseReadKey(): string | undefined {
  const anonKey = getRuntimeEnv("SUPABASE_ANON_KEY");
  if (anonKey) return anonKey;

  // Explicit local-only fallback. Disabled by default.
  const allowServiceFallback = getRuntimeEnv("ALLOW_SERVICE_ROLE_READ_FALLBACK") === "true";
  const allowServiceFallbackInProd = getRuntimeEnv("ALLOW_SERVICE_ROLE_READ_FALLBACK_IN_PROD") === "true";
  const canUseFallback = allowServiceFallback && (process.env.NODE_ENV !== "production" || allowServiceFallbackInProd);
  if (canUseFallback) {
    const serviceKey = getRuntimeEnv("SUPABASE_SERVICE_ROLE_KEY");
    if (serviceKey) {
      console.warn(
        "SUPABASE_ANON_KEY is missing; service-role fallback enabled via ALLOW_SERVICE_ROLE_READ_FALLBACK."
      );
      return serviceKey;
    }
  }

  return undefined;
}

function getClientIp(req: NextRequest): string {
  const runtimeIp = (req as NextRequest & { ip?: string }).ip;
  if (runtimeIp) return runtimeIp;

  const trustProxyHeaders = getRuntimeEnv("TRUST_PROXY_HEADERS") === "true";
  if (trustProxyHeaders) {
    const cf = req.headers.get("cf-connecting-ip");
    if (cf) return cf.trim();

    const forwarded = req.headers.get("x-forwarded-for");
    if (forwarded) {
      return forwarded.split(",")[0].trim();
    }
    const realIp = req.headers.get("x-real-ip");
    if (realIp) return realIp.trim();
  }

  return "unknown";
}

function checkRateLimit(ip: string): boolean {
  const now = Date.now();
  const current = rateStore.get(ip);
  if (!current || now - current.start > RATE_LIMIT_WINDOW_MS) {
    rateStore.set(ip, { count: 1, start: now });
    return true;
  }
  current.count += 1;
  rateStore.set(ip, current);
  return current.count <= RATE_LIMIT_MAX;
}

function inferCategory(name: string): ServerCategory {
  const v = name.toLowerCase();
  const officialMarkers = ["facepunch", "official rust"];
  if (officialMarkers.some((marker) => v.includes(marker))) return "official";
  return "community";
}

function toSafeInt(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number.parseInt(value, 10);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

async function supabaseFetch<T>(url: string, key: string): Promise<T> {
  const res = await fetch(url, {
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`
    },
    cache: "no-store"
  });

  if (!res.ok) {
    const text = await res.text();
    console.error("Supabase request failed", { status: res.status, body: text.slice(0, 500) });
    throw new Error("supabase_request_failed");
  }

  return (await res.json()) as T;
}

const SERVER_SELECT_WITH_PORT =
  "id,name,ip,query_port,server_port,max_players,current_players,current_seed,current_size,wipe_schedule,updated_at,is_active";
const SERVER_SELECT_LEGACY =
  "id,name,ip,query_port,max_players,current_players,current_seed,current_size,wipe_schedule,updated_at,is_active";

async function fetchServerByIdWithPortFallback(
  baseUrl: string,
  key: string,
  id: string
): Promise<ServerRow[]> {
  const withPortParams = new URLSearchParams({
    select: SERVER_SELECT_WITH_PORT,
    id: `eq.${id}`,
    is_active: "eq.true",
    limit: "1",
  });

  try {
    return await supabaseFetch<ServerRow[]>(`${baseUrl}/rest/v1/servers?${withPortParams.toString()}`, key);
  } catch (error) {
    const legacyParams = new URLSearchParams({
      select: SERVER_SELECT_LEGACY,
      id: `eq.${id}`,
      is_active: "eq.true",
      limit: "1",
    });
    console.warn("server_port column unavailable; falling back to legacy server select", error);
    return await supabaseFetch<ServerRow[]>(`${baseUrl}/rest/v1/servers?${legacyParams.toString()}`, key);
  }
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const clientIp = getClientIp(req);
    if (!checkRateLimit(clientIp)) {
      return NextResponse.json({ error: "too_many_requests" }, { status: 429 });
    }

    const { id } = await params;

    const url = getRuntimeEnv("SUPABASE_URL");
    const key = getSupabaseReadKey();

    if (!url || !key) {
      return NextResponse.json(
        { error: "SUPABASE_URL / SUPABASE_ANON_KEY が設定されていません" },
        { status: 500 }
      );
    }

    const servers = await fetchServerByIdWithPortFallback(url, key, id);
    if (servers.length === 0) {
      return NextResponse.json({ error: "server not found" }, { status: 404 });
    }

    const historyParams = new URLSearchParams({
      select: "server_id,players_count,recorded_at",
      server_id: `eq.${id}`,
      order: "recorded_at.asc",
      limit: "2000"
    });

    const history = await supabaseFetch<PopRow[]>(`${url}/rest/v1/population_history?${historyParams.toString()}`, key);

    const queryPort = Math.max(1, toSafeInt(servers[0].query_port, 28016));
    const maxPlayers = Math.max(0, toSafeInt(servers[0].max_players, 0));
    const currentPlayers = Math.max(0, toSafeInt(servers[0].current_players, 0));

    return NextResponse.json({
      server: {
        ...servers[0],
        query_port: queryPort,
        max_players: maxPlayers,
        current_players: currentPlayers,
        server_port: Math.max(1, toSafeInt(servers[0].server_port, queryPort - 1)),
        category: inferCategory(servers[0].name)
      },
      history,
      fetchedAt: new Date().toISOString()
    });
  } catch (error) {
    console.error("server detail api internal error", error);
    return NextResponse.json({ error: "internal_error" }, { status: 500 });
  }
}
