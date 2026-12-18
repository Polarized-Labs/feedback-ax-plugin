import { readFileSync, readdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { Commit } from "../core/types.ts";
import { ensureDeviceKey } from "./keys.ts";
import { acquire } from "./lock.ts";
import { ensureDir, loadConfig, logLine, paths, saveConfig, writeAtomic } from "./paths.ts";
import { drainTelemetryEvents, hasQueuedTelemetryEvents } from "./telemetry.ts";
import { refreshUpdateCheck, shouldRefreshUpdateCheck } from "./update.ts";

const MAX_AGE_MS = 24 * 3600 * 1000;
const BATCH = 100;
const RETRYABLE_STATUS = new Set([408, 425, 429]);

export const isRetryableStatus = (status: number) => status >= 500 || RETRYABLE_STATUS.has(status);

export async function postJson(url: string, body: unknown, timeoutMs = 5000): Promise<{ status: number; json: any }> {
  if (process.env.FEEDBACKAX_SINK === "file") {
    ensureDir(paths.sink());
    const pathname = new URL(url).pathname.replace(/^\/+/, "").replace(/\//g, "_");
    const name = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${pathname}.json`;
    writeAtomic(join(paths.sink(), name), JSON.stringify({ url, body }, null, 2) + "\n");
    if (url.endsWith("/v1/devices")) {
      const dev = ensureDeviceKey();
      return { status: 201, json: { device_id: dev.key_id, key_type: dev.key_type, weight: 0.1, created: true } };
    }
    if (url.endsWith("/v1/commits")) {
      const commits = ((body as { commits?: Commit[] })?.commits ?? []);
      return { status: 200, json: { results: commits.map((c) => ({ seq_to: c.seq_to, status: "stored" })) } };
    }
    if (url.endsWith("/v1/events")) {
      const events = ((body as { events?: unknown[] })?.events ?? []);
      return { status: 202, json: { ok: true, accepted: events.length } };
    }
    if (url.endsWith("/v1/products")) {
      const p = body as { name?: string };
      return {
        status: 201,
        json: { product_id: `prd_sink_${Date.now()}`, name: p?.name ?? "product", created: true },
      };
    }
    const id = `rpt_sink_${Date.now()}`;
    return {
      status: 201,
      json: {
        report_id: id,
        verification: { tier: (body as { evidence?: unknown })?.evidence ? "verified" : "unverified", reasons: [] },
      },
    };
  }

  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

export async function fetchKnownSeqs(endpoint: string, sessionId: string, timeoutMs = 3000): Promise<number[]> {
  if (process.env.FEEDBACKAX_SINK === "file") return [];
  try {
    const res = await fetch(`${endpoint.replace(/\/+$/, "")}/v1/sessions/${encodeURIComponent(sessionId)}/evidence/seqs`, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { seqs?: unknown };
    return Array.isArray(data.seqs) ? data.seqs.filter((n): n is number => typeof n === "number" && Number.isInteger(n)) : [];
  } catch {
    return [];
  }
}

export async function resolveProducts(query: string, timeoutMs = 5000): Promise<{ status: number; json: any }> {
  const q = query.trim();
  if (process.env.FEEDBACKAX_SINK === "file") {
    return { status: 200, json: { query: q, candidates: [] } };
  }
  const cfg = loadConfig();
  const url = `${cfg.endpoint.replace(/\/+$/, "")}/v1/products/resolve?q=${encodeURIComponent(q)}`;
  const res = await fetch(url, {
    method: "GET",
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

export async function ensureRegistered(force = false): Promise<string> {
  const cfg = loadConfig();
  const dev = ensureDeviceKey();
  const reg = cfg.registered ?? {};
  if (!force && reg[cfg.endpoint] === dev.key_id) return dev.key_id;
  const { status, json } = await postJson(`${cfg.endpoint}/v1/devices`, { alg: dev.alg, public_key: dev.public_key, key_type: dev.key_type });
  if (status !== 200 && status !== 201) throw new Error(`device registration failed: ${status} ${JSON.stringify(json)}`);
  saveConfig({ registered: { ...reg, [cfg.endpoint]: json.device_id } });
  return json.device_id;
}

function queued(): string[] {
  try {
    return readdirSync(paths.queue()).filter((n) => n.endsWith(".commit.json")).sort();
  } catch {
    return [];
  }
}

function toDead(name: string, why: string) {
  ensureDir(paths.dead());
  try {
    renameSync(join(paths.queue(), name), join(paths.dead(), name));
  } catch {
    // already moved or deleted
  }
  logLine(`uploader: ${name} -> dead (${why})`);
}

export async function drainOnce(onlySession?: string): Promise<boolean> {
  const cfg = loadConfig();
  if (cfg.upload === "none") return true;
  await ensureRegistered();
  const bySession = new Map<string, string[]>();
  for (const n of queued()) {
    const sid = n.slice(0, n.lastIndexOf(".", n.length - ".commit.json".length - 1));
    if (onlySession && sid !== onlySession.replace(/[^A-Za-z0-9._-]/g, "_")) continue;
    try {
      if (Date.now() - statSync(join(paths.queue(), n)).mtimeMs > MAX_AGE_MS) {
        toDead(n, "older than 24h");
        continue;
      }
    } catch {
      continue;
    }
    (bySession.get(sid) ?? bySession.set(sid, []).get(sid)!).push(n);
  }
  for (const names of bySession.values()) {
    for (let i = 0; i < names.length; i += BATCH) {
      const chunk = names.slice(i, i + BATCH);
      const validEntries: Array<{ name: string; commit: Commit }> = [];
      for (const n of chunk) {
        try {
          const commit = JSON.parse(readFileSync(join(paths.queue(), n), "utf8")) as Commit;
          validEntries.push({ name: n, commit });
        } catch {
          toDead(n, "unreadable");
        }
      }
      if (!validEntries.length) continue;
      const commits = validEntries.map((e) => e.commit);
      let { status, json } = await postJson(`${cfg.endpoint}/v1/commits`, { commits });
      if (isRetryableStatus(status)) return false;
      if ((json.results ?? []).some((r: { reason?: string }) => r.reason?.startsWith("unknown device"))) {
        await ensureRegistered(true);
        ({ status, json } = await postJson(`${cfg.endpoint}/v1/commits`, { commits }));
        if (isRetryableStatus(status)) return false;
      }
      const results: { seq_to: number; status: string; reason?: string }[] = json.results ?? [];
      for (const { name: n, commit } of validEntries) {
        const r = results.find((x) => x.seq_to === commit.seq_to);
        if (status >= 400 && !r) toDead(n, `${status} ${JSON.stringify(json).slice(0, 200)}`);
        else if (!r) continue;
        else if (r.status === "stored" || r.status === "duplicate") {
          try {
            unlinkSync(join(paths.queue(), n));
          } catch {
            // already removed
          }
        } else toDead(n, `${r.status}: ${r.reason ?? ""}`);
      }
    }
  }
  const eventsOk = await drainTelemetryEvents(postJson, isRetryableStatus);
  if (shouldRefreshUpdateCheck()) {
    await refreshUpdateCheck(cfg.endpoint);
  }
  return eventsOk;
}

export async function runUploader() {
  const release = acquire(paths.uploaderLock(), 0);
  if (!release) return;
  try {
    let delay = 1000;
    for (let attempt = 0; attempt < 4; attempt++) {
      let ok = false;
      try {
        ok = await drainOnce();
      } catch (e) {
        logLine(`uploader: ${(e as Error).message}`);
      }
      if (ok && queued().length === 0 && !hasQueuedTelemetryEvents()) {
        await new Promise((r) => setTimeout(r, 300));
        if (queued().length === 0 && !hasQueuedTelemetryEvents()) return;
        continue;
      }
      await new Promise((r) => setTimeout(r, delay + Math.random() * delay * 0.3));
      delay = Math.min(delay * 2, 300_000);
    }
  } finally {
    release();
  }
}
