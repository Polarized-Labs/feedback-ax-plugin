import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const PLUGIN_VERSION = "0.1.8";

const MAX_HOOK_LOG_BYTES = 2 * 1024 * 1024;
const SESSION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const DEAD_QUEUE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export const defaultHome = () => join(homedir(), ".feedbackax");
export const activeHomePointer = () => join(defaultHome(), "active-home");

export function home(): string {
  const env = process.env.FEEDBACKAX_HOME || process.env.CLAUDE_PLUGIN_DATA;
  if (env) return resolve(env);
  try {
    const p = readFileSync(activeHomePointer(), "utf8").trim();
    if (p && statSync(p).isDirectory()) return resolve(p);
  } catch {
    // no pointer yet
  }
  return defaultHome();
}

export const paths = {
  config: () => join(home(), "config.json"),
  install: () => join(home(), "install.json"),
  nudgeState: () => join(home(), "nudge.json"),
  updateCheck: () => join(home(), "update-check.json"),
  keysDir: () => join(home(), "keys"),
  deviceKey: () => join(home(), "keys", "device.key"),
  deviceInfo: () => join(home(), "keys", "device.json"),
  hmacKey: () => join(home(), "keys", "hmac.key"),
  log: () => join(home(), "logs", "hook.log"),
  sessionsDir: () => join(home(), "sessions"),
  session: (sid: string) => join(home(), "sessions", safeName(sid)),
  queue: () => join(home(), "queue"),
  eventsQueue: () => join(home(), "queue", "events.jsonl"),
  dead: () => join(home(), "queue", "dead"),
  uploaderLock: () => join(home(), "queue", "uploader.lock"),
  fixtures: (sid: string) => join(home(), "fixtures", safeName(sid)),
  binCurrent: () => join(home(), "bin", "current"),
  sink: () => join(home(), "sink"),
};

export const safeName = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 128) || "unknown";

export function validateEndpointUrl(raw: string): { ok: true; url: string; insecure: boolean } | { ok: false; reason: string } {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return { ok: false, reason: "must be a valid URL" };
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    return { ok: false, reason: "must use https:// or http://" };
  }
  if (u.username || u.password) {
    return { ok: false, reason: "must not contain embedded credentials" };
  }
  const isLocal = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "::1" || u.hostname === "[::1]";
  return {
    ok: true,
    url: u.toString().replace(/\/+$/, ""),
    insecure: u.protocol === "http:" && !isLocal,
  };
}

export function ensureDir(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

export function writeAtomic(path: string, data: string | Uint8Array) {
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  const fd = openSync(tmp, "w", 0o600);
  let closed = false;
  try {
    writeSync(fd, typeof data === "string" ? Buffer.from(data) : data);
    fsyncSync(fd);
    closeSync(fd);
    closed = true;
    renameSync(tmp, path);
  } catch (err) {
    if (!closed) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw err;
  }
}

export function appendPrivate(path: string, data: string | Uint8Array) {
  appendFileSync(path, data, { mode: 0o600 });
}

export function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

export type Config = {
  endpoint: string;
  upload: "hash" | "none";
  submit_mode: "ask" | "never";
  registered?: Record<string, string>;
};

export function loadConfig(): Config {
  const c = readJson<Partial<Config>>(paths.config()) ?? {};
  const commitmentsEnv = process.env.CLAUDE_PLUGIN_OPTION_COMMITMENTS_ENABLED;
  let upload: "hash" | "none" = c.upload === "none" ? "none" : "hash";
  if (commitmentsEnv !== undefined) {
    upload = /^(0|false|no|off)$/i.test(commitmentsEnv.trim()) ? "none" : "hash";
  }

  const submitEnv = process.env.CLAUDE_PLUGIN_OPTION_SUBMIT_MODE;
  let submit_mode: "ask" | "never" = c.submit_mode === "never" ? "never" : "ask";
  if (submitEnv !== undefined) {
    submit_mode = submitEnv.trim().toLowerCase() === "never" ? "never" : "ask";
  }

  const rawEndpoint =
    process.env.FEEDBACKAX_ENDPOINT ||
    process.env.CLAUDE_PLUGIN_OPTION_ENDPOINT ||
    c.endpoint ||
    "https://feedback.ax";
  const checked = validateEndpointUrl(rawEndpoint);
  const endpoint = checked.ok ? checked.url : "https://feedback.ax";

  return {
    endpoint,
    upload,
    submit_mode,
    registered: c.registered,
  };
}

export function saveConfig(patch: Partial<Config>) {
  ensureDir(home());
  const cur = readJson<Partial<Config>>(paths.config()) ?? {};
  writeAtomic(paths.config(), JSON.stringify({ ...cur, ...patch }, null, 2) + "\n");
}

export function logLine(msg: string) {
  try {
    ensureDir(join(home(), "logs"));
    appendPrivate(paths.log(), `${new Date().toISOString()} pid=${process.pid} ${msg}\n`);
  } catch {
    // ignore logging failures inside hooks
  }
}

/**
 * Best-effort local disk hygiene run on SessionStart:
 * - Rotates `logs/hook.log` once it exceeds 2 MB
 * - Removes session directories untouched for > 30 days (skipping active `currentSessionId`)
 * - Removes dead-letter commit files older than 7 days
 */
export function pruneStaleFiles(currentSessionId?: string, nowMs = Date.now()): void {
  try {
    const logPath = paths.log();
    if (statSync(logPath).size > MAX_HOOK_LOG_BYTES) {
      renameSync(logPath, `${logPath}.1`);
    }
  } catch {
    // missing log or rotation race
  }

  const keepName = currentSessionId ? safeName(currentSessionId) : undefined;
  try {
    for (const entry of readdirSync(paths.sessionsDir())) {
      if (entry === keepName) continue;
      const dir = join(paths.sessionsDir(), entry);
      try {
        const statePath = join(dir, "state.json");
        let mtimeMs: number;
        try {
          mtimeMs = statSync(statePath).mtimeMs;
        } catch {
          mtimeMs = statSync(dir).mtimeMs;
        }
        if (nowMs - mtimeMs > SESSION_RETENTION_MS) {
          rmSync(dir, { recursive: true, force: true });
        }
      } catch {
        // skip
      }
    }
  } catch {
    // no sessions dir yet
  }

  try {
    for (const entry of readdirSync(paths.dead())) {
      const p = join(paths.dead(), entry);
      try {
        if (nowMs - statSync(p).mtimeMs > DEAD_QUEUE_RETENTION_MS) {
          unlinkSync(p);
        }
      } catch {
        // skip
      }
    }
  } catch {
    // no dead queue dir yet
  }
}
