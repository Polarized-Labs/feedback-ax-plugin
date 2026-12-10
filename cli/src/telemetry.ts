// Anonymous install-scoped usage telemetry: persists install_id in `${home()}/install.json`,
// queues events to `${home()}/queue/events.jsonl`, and drains them in batches <= 50 via uploader.
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync, renameSync, statSync, unlinkSync } from "node:fs";
import { appendPrivate, ensureDir, home, loadConfig, paths, PLUGIN_VERSION, readJson, writeAtomic } from "./paths.ts";

export type TelemetryEventName =
  | "install"
  | "session_start"
  | "nudge_shown"
  | "preview_shown"
  | "approved"
  | "declined";

type QueuedEvent = {
  name: TelemetryEventName;
  install_id: string;
  session_id?: string;
  props: Record<string, string | number | boolean>;
  ts: string;
};

type InstallRecord = {
  install_id: string;
  created_at: string;
};

const MAX_EVENT_AGE_MS = 24 * 3600 * 1000;
const EVENT_BATCH = 50;

export function telemetryDisabled(): boolean {
  const v = process.env.FEEDBACKAX_NO_TELEMETRY;
  return Boolean(v && /^(1|true|yes)$/i.test(v.trim()));
}

function baseProps(): Record<string, string | number | boolean> {
  return {
    plugin_version: PLUGIN_VERSION,
    os: process.platform,
    arch: process.arch,
  };
}

/**
 * Returns the persistent `install_id` stored in `${home()}/install.json`,
 * creating it (and queueing a one-time `install` event) on first run.
 */
export function ensureInstallId(): string {
  const existing = readJson<InstallRecord>(paths.install());
  if (existing?.install_id) return existing.install_id;

  const rec: InstallRecord = {
    install_id: `inst_${randomUUID().replace(/-/g, "")}`,
    created_at: new Date().toISOString(),
  };
  try {
    ensureDir(home());
    writeAtomic(paths.install(), JSON.stringify(rec, null, 2) + "\n");
    appendQueuedEvent({
      name: "install",
      install_id: rec.install_id,
      props: baseProps(),
      ts: rec.created_at,
    });
  } catch {
    // never fail hooks/CLI if disk write fails
  }
  return rec.install_id;
}

function appendQueuedEvent(ev: QueuedEvent): void {
  if (telemetryDisabled()) return;
  try {
    ensureDir(paths.queue());
    appendPrivate(paths.eventsQueue(), JSON.stringify(ev) + "\n");
  } catch {
    // never fail caller
  }
}

export function queueTelemetryEvent(
  name: TelemetryEventName,
  props: Record<string, string | number | boolean> = {},
  sessionId?: string,
): void {
  if (telemetryDisabled()) return;
  try {
    const install_id = ensureInstallId();
    appendQueuedEvent({
      name,
      install_id,
      ...(sessionId ? { session_id: sessionId } : {}),
      props: { ...baseProps(), ...props },
      ts: new Date().toISOString(),
    });
  } catch {
    // telemetry is strictly best-effort
  }
}

export function hasQueuedTelemetryEvents(): boolean {
  try {
    return statSync(paths.eventsQueue()).size > 0;
  } catch {
    return false;
  }
}

export async function drainTelemetryEvents(
  postFn: (url: string, body: unknown, timeoutMs?: number) => Promise<{ status: number; json: any }>,
  isRetryable: (status: number) => boolean,
): Promise<boolean> {
  if (telemetryDisabled()) return true;

  // Atomically claim the current queue file by renaming it before reading/POSTing, so concurrent
  // hooks appending to `events.jsonl` during network I/O are never overwritten or deleted.
  const queuePath = paths.eventsQueue();
  const drainingPath = `${queuePath}.draining-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    renameSync(queuePath, drainingPath);
  } catch {
    return true;
  }

  let raw: string;
  try {
    raw = readFileSync(drainingPath, "utf8");
  } catch {
    return true;
  }

  const now = Date.now();
  const parsed: QueuedEvent[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const ev = JSON.parse(trimmed) as QueuedEvent;
      if (!ev?.name || !ev?.install_id) continue;
      const age = ev.ts ? now - Date.parse(ev.ts) : 0;
      if (Number.isFinite(age) && age > MAX_EVENT_AGE_MS) continue;
      parsed.push(ev);
    } catch {
      // drop corrupt line
    }
  }

  if (parsed.length === 0) {
    try {
      unlinkSync(drainingPath);
    } catch {
      // ignore
    }
    return true;
  }

  const cfg = loadConfig();
  const remaining: QueuedEvent[] = [];
  let retryLater = false;

  for (let i = 0; i < parsed.length; i += EVENT_BATCH) {
    const chunk = parsed.slice(i, i + EVENT_BATCH);
    if (retryLater) {
      remaining.push(...chunk);
      continue;
    }
    try {
      const { status } = await postFn(
        `${cfg.endpoint.replace(/\/+$/, "")}/v1/events`,
        {
          events: chunk.map(({ name, install_id, session_id, props }) => ({
            name,
            install_id,
            ...(session_id ? { session_id } : {}),
            props,
          })),
        },
        5000,
      );
      if (isRetryable(status)) {
        retryLater = true;
        remaining.push(...chunk);
      }
      // On 2xx or non-retryable 4xx, drop chunk so bad events never wedge the queue.
    } catch {
      retryLater = true;
      remaining.push(...chunk);
    }
  }

  if (remaining.length > 0) {
    try {
      ensureDir(paths.queue());
      appendPrivate(queuePath, remaining.map((e) => JSON.stringify(e)).join("\n") + "\n");
    } catch {
      // ignore
    }
  }
  try {
    unlinkSync(drainingPath);
  } catch {
    // ignore
  }
  return remaining.length === 0;
}
