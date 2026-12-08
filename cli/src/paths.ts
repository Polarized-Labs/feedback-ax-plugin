import { appendFileSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const PLUGIN_VERSION = "0.1.1";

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

export function ensureDir(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

export function writeAtomic(path: string, data: string | Uint8Array) {
  const tmp = `${path}.tmp-${process.pid}`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    writeSync(fd, typeof data === "string" ? Buffer.from(data) : data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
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

  return {
    endpoint: (process.env.FEEDBACKAX_ENDPOINT || process.env.CLAUDE_PLUGIN_OPTION_ENDPOINT || c.endpoint || "https://feedback-ax.vercel.app").replace(/\/+$/, ""),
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
