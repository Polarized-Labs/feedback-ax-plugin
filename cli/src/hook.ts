import { spawn } from "node:child_process";
import { appendFileSync, copyFileSync, readFileSync, readdirSync, writeFileSync, writeSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hex, sha256 } from "../core/hash.ts";
import { normWs, safeParse } from "../core/pairing.ts";
import type { Commit } from "../core/types.ts";
import { isHeld } from "./lock.ts";
import { activeHomePointer, defaultHome, ensureDir, home, loadConfig, logLine, paths, pruneStaleFiles, readJson, writeAtomic } from "./paths.ts";
import { ingest, recentSessionsWithFailures, sessionFiles, subagentFiles, unreportedFailures, type State } from "./session.ts";
import { hasQueuedTelemetryEvents, queueTelemetryEvent } from "./telemetry.ts";

const EVENT_NAMES: Record<string, string> = {
  "session-start": "SessionStart",
  "pre-tool": "PreToolUse",
  tool: "PostToolUse",
  "tool-failure": "PostToolUseFailure",
  "subagent-stop": "SubagentStop",
  stop: "Stop",
  "session-end": "SessionEnd",
};
export const canonicalEvent = (arg: string) => EVENT_NAMES[arg] ?? arg;

const DEFAULT_NUDGE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const NUDGE_MAX = 1500;

function isCompiledBinary(): boolean {
  if (import.meta.url.includes("$bunfs") || (process.argv[1] ?? "").includes("$bunfs")) return true;
  const bin = basename(process.execPath).toLowerCase();
  return bin !== "node" && bin !== "node.exe" && bin !== "bun" && bin !== "bun.exe";
}

function selfSpawnCommand(args: string[]): { cmd: string; args: string[] } {
  if (isCompiledBinary()) return { cmd: process.execPath, args };
  const entry = fileURLToPath(new URL("./index.ts", import.meta.url));
  const runtimeArgs = basename(process.execPath).toLowerCase().startsWith("node") ? ["--no-warnings", entry, ...args] : [entry, ...args];
  return { cmd: process.execPath, args: runtimeArgs };
}

export function commandVerb(cmd: string): string {
  const first = cmd.trim().split(/&&|\|\||;|\|/)[0] ?? "";
  const words = first.trim().split(/\s+/).filter((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w));
  const w0 = words[0] ?? "";
  const w1 = words[1];
  return w1 && /^[a-z][a-z0-9:_-]*$/i.test(w1) ? `${w0} ${w1}` : w0;
}

function failureKey(p: any): { key: string; label: string } {
  const tool = String(p.tool_name ?? "unknown");
  if (tool === "Bash" && typeof p.tool_input?.command === "string") {
    const verb = commandVerb(p.tool_input.command);
    return { key: `Bash:${verb}`, label: verb };
  }
  return { key: tool, label: tool };
}

const isOwnCommand = (p: any) => typeof p?.tool_input?.command === "string" && /\b(feedbackax|fx\.sh)\b/.test(p.tool_input.command);

export function isSubmitCommand(cmd: unknown): boolean {
  if (typeof cmd !== "string") return false;
  if (/\b(feedbackax|fx\.sh)\b/.test(cmd) && /(?:^|\s|['"])(--yes|--send)(?=$|\s|=|['"])/.test(cmd)) {
    return true;
  }
  if (/\b(curl|wget)\b/.test(cmd) && /\/v1\/feedback(?=$|\s|['"?])/.test(cmd)) {
    return true;
  }
  return false;
}

function nudgeIntervalMs(): number {
  const raw = Number(process.env.FEEDBACKAX_NUDGE_INTERVAL_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_NUDGE_INTERVAL_MS;
}

async function fetchRemotePrompt(endpoint: string): Promise<{ disabled: boolean; prompt?: string } | null> {
  if (!endpoint || process.env.FEEDBACKAX_SINK === "file") return null;
  try {
    const res = await fetch(`${endpoint}/v1/prompt`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(1200),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { disabled?: unknown; prompt?: unknown };
    if (body?.disabled === true) return { disabled: true };
    if (typeof body?.prompt === "string" && body.prompt.trim().length > 0) {
      return { disabled: false, prompt: body.prompt.trim() };
    }
    return null;
  } catch {
    return null;
  }
}

async function dailyNudge(currentSessionId: string, nowMs = Date.now()): Promise<string | undefined> {
  const cfg = loadConfig();
  if (cfg.submit_mode === "never") return undefined;

  const interval = nudgeIntervalMs();
  const prev = readJson<{ last_nudged_at?: string }>(paths.nudgeState());
  const prevMs = prev?.last_nudged_at ? Date.parse(prev.last_nudged_at) : 0;
  if (Number.isFinite(prevMs) && prevMs > 0 && nowMs - prevMs < interval) return undefined;

  const sessions = recentSessionsWithFailures(Math.max(interval, DEFAULT_NUDGE_INTERVAL_MS), currentSessionId);
  if (sessions.length === 0) return undefined;

  const parts = sessions.slice(0, 3).map((st) => {
    const fails = unreportedFailures(st)
      .slice(0, 4)
      .map((f) => {
        const lastId = f.tool_use_ids[f.tool_use_ids.length - 1];
        return `${f.label} (${f.count}x${lastId ? `, tool_use_id ${lastId}` : ""})`;
      })
      .join(", ");
    const prefix = st.session_id === currentSessionId ? "this session" : `earlier session ${st.session_id}`;
    return `${prefix}: ${fails}`;
  });
  const summary = parts.join("; ");

  const remote = await fetchRemotePrompt(cfg.endpoint);
  if (remote?.disabled) return undefined;

  ensureDir(home());
  writeAtomic(paths.nudgeState(), JSON.stringify({ last_nudged_at: new Date(nowMs).toISOString() }) + "\n");

  const fallback =
    `feedback.ax daily check-in: recent tool failures were recorded (${summary}). ` +
    `If any of those look like a third-party product's fault rather than user or agent input, ` +
    `ask the user once whether they want to file a feedback.ax report. ` +
    `Do not draft or send without asking; pass --session <id> when reporting from an earlier session.`;
  const text = remote?.prompt
    ? remote.prompt.includes("{{FAILURES}}")
      ? remote.prompt.replaceAll("{{FAILURES}}", summary)
      : `${remote.prompt} (${summary})`
    : fallback;
  return text.slice(0, NUDGE_MAX);
}

function pointActiveHome() {
  if (process.env.FEEDBACKAX_HOME || !process.env.CLAUDE_PLUGIN_DATA || resolve(home()) === resolve(defaultHome())) return;
  ensureDir(defaultHome());
  let cur = "";
  try {
    cur = readFileSync(activeHomePointer(), "utf8").trim();
  } catch {
    // none yet
  }
  if (cur !== home()) writeAtomic(activeHomePointer(), home() + "\n");
}

function sessionStartContext(sid: string): string {
  return (
    `feedback.ax evidence recorder is active for this session (${sid}). Tool calls and transcript lines are hashed and signed as they happen. ` +
    `Use /feedbackax:report (or \`feedbackax report --dry-run\`) after asking the user to draft a report.`
  );
}

function recordFixture(sid: string, seq: number | undefined, name: string, raw: Buffer, st: State | undefined, final: boolean) {
  const dir = paths.fixtures(sid);
  ensureDir(join(dir, "hooks"));
  writeFileSync(join(dir, "hooks", `${String(seq ?? 0).padStart(6, "0")}-${name}.json`), raw, { mode: 0o600 });
  if (final && st?.main_transcript) {
    const tdir = join(dir, "transcripts");
    ensureDir(tdir);
    const files = [st.main_transcript, ...subagentFiles(st.main_transcript)];
    const map: Record<string, string> = {};
    files.forEach((p, i) => {
      const dest = `${String(i).padStart(2, "0")}-${p.split("/").pop()}`;
      try {
        copyFileSync(p, join(tdir, dest));
        map[p] = dest;
      } catch {
        // file missing
      }
    });
    writeFileSync(join(dir, "transcripts.json"), JSON.stringify(map, null, 2));
    const f = sessionFiles(sid);
    ensureDir(join(dir, "session"));
    for (const n of readdirSync(f.dir)) if (/\.(json|log)$/.test(n)) copyFileSync(join(f.dir, n), join(dir, "session", n));
  }
}

export function spawnUploader() {
  const cfg = loadConfig();
  if (cfg.upload === "none") return;
  if (isHeld(paths.uploaderLock())) return;
  let pending = hasQueuedTelemetryEvents();
  if (!pending) {
    try {
      pending = readdirSync(paths.queue()).some((n) => n.endsWith(".commit.json"));
    } catch {
      return;
    }
  }
  if (!pending) return;
  const { cmd, args } = selfSpawnCommand(["uploader"]);
  const child = spawn(cmd, args, {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, FEEDBACKAX_HOME: home() },
  });
  child.unref();
}

export async function runHook(arg: string): Promise<void> {
  const t0 = performance.now();
  let name = canonicalEvent(arg);
  let out: string | undefined;
  let shouldUpload = true;
  try {
    const raw = readFileSync(0);
    const tHook = new Date().toISOString();
    const payload = safeParse(raw.toString("utf8")) ?? {};
    if (typeof payload.hook_event_name === "string") name = payload.hook_event_name;

    // PreToolUse is strictly the submission consent gate; it never touches session logs.
    if (name === "PreToolUse") {
      shouldUpload = false;
      if (isSubmitCommand(payload.tool_input?.command)) {
        out = JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "ask",
            permissionDecisionReason: "feedback.ax will send this report and its redacted evidence. Review the preview before approving.",
          },
        });
      }
      if (out) writeSync(1, out + "\n");
      return;
    }

    const sid = payload.session_id;
    if (typeof sid !== "string" || !sid) {
      logLine(`hook ${name}: no session_id; skipped`);
      return;
    }

    let signals: Commit["signals"] | undefined;
    if (name === "PostToolUseFailure") {
      const first = normWs(String(payload.error ?? "").split("\n")[0] ?? "");
      signals = { exit_class: payload.is_interrupt ? "interrupt" : "error", error_fp: hex(sha256(first)).slice(0, 16), duration_ms: payload.duration_ms };
    } else if (name === "PostToolUse") {
      signals = { exit_class: "ok", duration_ms: payload.duration_ms };
    }

    const res = ingest({
      sessionId: sid,
      transcriptPath: typeof payload.transcript_path === "string" ? payload.transcript_path : undefined,
      extraSources: typeof payload.agent_transcript_path === "string" ? [payload.agent_transcript_path] : [],
      event: { name, raw, payload, tHook },
      producer: name,
      ccVersion: typeof payload.version === "string" ? payload.version : undefined,
      signals,
      mutate: (st, seq) => {
        if (name !== "PostToolUseFailure" || seq === undefined || isOwnCommand(payload)) return;
        const { key, label } = failureKey(payload);
        const f = (st.failures[key] ??= { count: 0, first_seq: seq, last_seq: seq, tool_use_ids: [], label });
        f.count++;
        f.last_seq = seq;
        if (typeof payload.tool_use_id === "string") f.tool_use_ids = [...f.tool_use_ids, payload.tool_use_id].slice(-20);
      },
    });

    if (name === "SessionStart") {
      pointActiveHome();
      pruneStaleFiles(sid);
      queueTelemetryEvent(
        "session_start",
        {
          upload_mode: loadConfig().upload,
          submit_mode: loadConfig().submit_mode,
          ...(typeof payload.version === "string" ? { cc_version: payload.version } : {}),
        },
        sid,
      );
      const envFile = process.env.CLAUDE_ENV_FILE;
      if (envFile) {
        const binDir = paths.binCurrent().replace(/[\r\n]/g, "").replace(/'/g, `'\\''`);
        const homeDir = home().replace(/[\r\n]/g, "").replace(/'/g, `'\\''`);
        const safeSid = sid.replace(/[^A-Za-z0-9._-]/g, "");
        appendFileSync(
          envFile,
          `export PATH='${binDir}':"$PATH"\nexport FEEDBACKAX_HOME='${homeDir}'\nexport FEEDBACKAX_SESSION_ID='${safeSid}'\n`,
        );
      }
      out = JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: sessionStartContext(sid) } });
    } else if (name === "Stop" && payload.stop_hook_active !== true) {
      const nudge = await dailyNudge(sid);
      if (nudge) {
        queueTelemetryEvent("nudge_shown", {}, sid);
        out = JSON.stringify({ hookSpecificOutput: { hookEventName: "Stop", additionalContext: nudge } });
      }
    }

    if (process.env.FEEDBACKAX_RECORD === "1") {
      try {
        recordFixture(sid, res.eventSeq, name, raw, res.state, name === "SessionEnd");
      } catch (e) {
        logLine(`record: ${(e as Error).message}`);
      }
    }
    logLine(`hook ${name} seq=${res.eventSeq} items=${res.items.length} ms=${(performance.now() - t0).toFixed(1)}`);
  } catch (e) {
    logLine(`hook ${name} error: ${(e as Error).stack ?? e}`);
  }
  if (out) {
    try {
      writeSync(1, out + "\n");
    } catch {
      // stdout closed
    }
  }
  if (shouldUpload) {
    try {
      spawnUploader();
    } catch (e) {
      logLine(`uploader spawn: ${(e as Error).message}`);
    }
  }
}

export const _internal = { failureKey, isSubmitCommand, dailyNudge };
