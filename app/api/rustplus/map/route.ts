import { readFileSync } from "node:fs";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { NextRequest, NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

let scraperEnvCache: Record<string, string> | null = null;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 20;
const MAX_CONCURRENT_JOBS = 3;
const rateStore = new Map<string, { count: number; start: number }>();
let inFlightJobs = 0;

type RustPlusRequest = {
  serverIp: string;
  companionPort: number;
  playerId: string;
  playerToken: string;
  useFpProxy?: boolean;
};

type RustPlusWorkerResponse = {
  ok: boolean;
  error?: string;
  mapDataUrl?: string;
  width?: number;
  height?: number;
};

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

function secureEquals(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, "utf8");
  const bBuf = Buffer.from(b, "utf8");
  if (aBuf.length !== bBuf.length) return false;
  return timingSafeEqual(aBuf, bBuf);
}

function extractBearerToken(value: string | null): string | null {
  if (!value) return null;
  const m = value.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

function getClientIp(req: NextRequest): string {
  const runtimeIp = (req as NextRequest & { ip?: string }).ip;
  if (runtimeIp) return runtimeIp;

  const trustProxyHeaders = getRuntimeEnv("TRUST_PROXY_HEADERS") === "true";
  if (trustProxyHeaders) {
    const cf = req.headers.get("cf-connecting-ip");
    if (cf) return cf.trim();

    const forwarded = req.headers.get("x-forwarded-for");
    if (forwarded) return forwarded.split(",")[0].trim();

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

function isPrivateOrReservedIPv4(ip: string): boolean {
  const parts = ip.split(".").map((v) => Number.parseInt(v, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;

  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true;
  return false;
}

function loadAllowedServerIps(): Set<string> {
  const out = new Set<string>();

  const rustServers = getRuntimeEnv("RUST_SERVERS") ?? "";
  for (const entry of rustServers.split(/\s+/)) {
    if (!entry) continue;
    const m = entry.match(/^(\d{1,3}(?:\.\d{1,3}){3}):\d+:/);
    if (m) out.add(m[1]);
  }

  const explicit = getRuntimeEnv("RUSTPLUS_ALLOWED_IPS") ?? "";
  for (const ip of explicit.split(",")) {
    const trimmed = ip.trim();
    if (trimmed) out.add(trimmed);
  }

  return out;
}

function runRustPlusWorker(payload: RustPlusRequest): Promise<RustPlusWorkerResponse> {
  const workerPath = join(process.cwd(), "scraper", "rustplus_fetch_map.py");

  return new Promise((resolve, reject) => {
    const child = execFile(
      "python3",
      [workerPath],
      {
        cwd: process.cwd(),
        timeout: 45_000,
        maxBuffer: 15 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error) {
          console.error("rustplus worker failed", {
            message: error.message,
            stderr: stderr?.slice(0, 500),
          });
          reject(error);
          return;
        }
        try {
          const parsed = JSON.parse(stdout.trim()) as RustPlusWorkerResponse;
          resolve(parsed);
        } catch (parseError) {
          console.error("rustplus worker parse error", {
            stdout: stdout?.slice(0, 500),
            stderr: stderr?.slice(0, 500),
          });
          reject(parseError);
        }
      }
    );

    child.stdin?.write(JSON.stringify(payload));
    child.stdin?.end();
  });
}

function validatePayload(value: unknown): RustPlusRequest | null {
  if (!value || typeof value !== "object") return null;
  const obj = value as Record<string, unknown>;
  const serverIp = String(obj.serverIp ?? "").trim();
  const companionPort = Number(obj.companionPort ?? 0);
  const playerId = String(obj.playerId ?? "").trim();
  const playerToken = String(obj.playerToken ?? "").trim();
  const useFpProxy = obj.useFpProxy === undefined ? true : Boolean(obj.useFpProxy);

  if (!serverIp || !Number.isFinite(companionPort) || companionPort <= 0 || !playerId || !playerToken) {
    return null;
  }

  return {
    serverIp,
    companionPort,
    playerId,
    playerToken,
    useFpProxy,
  };
}

export async function POST(req: NextRequest) {
  try {
    const expectedApiKey = getRuntimeEnv("RUSTPLUS_MAP_API_KEY");
    if (!expectedApiKey) {
      return NextResponse.json({ error: "rustplus_map_api_key_not_configured" }, { status: 503 });
    }

    const providedApiKey =
      req.headers.get("x-rustplus-api-key") ??
      extractBearerToken(req.headers.get("authorization")) ??
      "";
    if (!providedApiKey || !secureEquals(providedApiKey, expectedApiKey)) {
      return NextResponse.json({ error: "unauthorized" }, { status: 401 });
    }

    const clientIp = getClientIp(req);
    if (!checkRateLimit(clientIp)) {
      return NextResponse.json({ error: "too_many_requests" }, { status: 429 });
    }
    if (inFlightJobs >= MAX_CONCURRENT_JOBS) {
      return NextResponse.json({ error: "server_busy" }, { status: 429 });
    }

    const json = await req.json();
    const payload = validatePayload(json);
    if (!payload) {
      return NextResponse.json({ error: "invalid_request" }, { status: 400 });
    }
    if (isIP(payload.serverIp) !== 4 || isPrivateOrReservedIPv4(payload.serverIp)) {
      return NextResponse.json({ error: "target_not_allowed" }, { status: 403 });
    }
    if (payload.companionPort < 1024 || payload.companionPort > 65535) {
      return NextResponse.json({ error: "invalid_companion_port" }, { status: 400 });
    }

    const allowedIps = loadAllowedServerIps();
    if (allowedIps.size === 0) {
      return NextResponse.json({ error: "allowed_targets_not_configured" }, { status: 503 });
    }
    if (!allowedIps.has(payload.serverIp)) {
      return NextResponse.json({ error: "target_not_allowed" }, { status: 403 });
    }

    const hasLocalSupabaseEnv = Boolean(getRuntimeEnv("SUPABASE_URL"));
    if (!hasLocalSupabaseEnv) {
      console.warn("scraper/.env not found while running rustplus map route");
    }

    inFlightJobs += 1;
    try {
      const workerResult = await runRustPlusWorker(payload);
      if (!workerResult.ok || !workerResult.mapDataUrl) {
        return NextResponse.json(
          { error: workerResult.error ?? "rustplus_map_fetch_failed" },
          { status: 502 }
        );
      }

      return NextResponse.json({
        mapDataUrl: workerResult.mapDataUrl,
        width: workerResult.width ?? 0,
        height: workerResult.height ?? 0,
        source: "rustplus",
      });
    } finally {
      inFlightJobs = Math.max(0, inFlightJobs - 1);
    }
  } catch (error) {
    console.error("rustplus map api internal error", error);
    return NextResponse.json({ error: "internal_error" }, { status: 500 });
  }
}
