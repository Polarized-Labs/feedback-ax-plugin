import { spawn } from "node:child_process";
import { appendFileSync, copyFileSync, readFileSync, readdirSync, writeFileSync, writeSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hex, sha256 } from "../core/hash.ts";
import { normWs, safeParse } from "../core/pairing.ts";
import type { Commit } from "../core/types.ts";
import { isHeld } from "./lock.ts";
import { activeHomePointer, defaultHome, ensureDir, home, loadConfig, logLine, paths, PLUGIN_VERSION, pruneStaleFiles, readJson, writeAtomic } from "./paths.ts";
import { ingest, loadState, recentExternalTools, recentSessionsWithFailures, sessionFiles, subagentFiles, unreportedFailures, type State } from "./session.ts";
import { hasQueuedTelemetryEvents, queueTelemetryEvent } from "./telemetry.ts";
import { getPendingUpdateNotice, recordUpdateCheck, shouldRefreshUpdateCheck } from "./update.ts";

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

const PLUMBING_CMDS = new Set([
  "cd", "pushd", "popd", "mkdir", "rmdir", "rm", "cp", "mv", "ln", "touch",
  "export", "unset", "set", "shopt", "source", ".", "umask", "ulimit",
  "true", "false", "sleep", "wait", "chmod", "chown", "pwd", "ls", "mktemp",
  "echo", "printf", "cat", "head", "tail", "wc", "tee", "sort", "uniq",
  "tr", "cut", "xargs", "grep", "egrep", "fgrep", "rg", "sed", "awk", "find",
  "test", "[", "[[", "which", "type", "hash", "dirname", "basename",
  "env", "printenv", "sh", "bash", "zsh", "read", "exit", "return",
]);

const RUNNER_CMDS = new Set(["npx", "bunx", "uvx", "pnpx"]);
const TRANSPARENT_WRAPPERS = new Set(["env", "command", "time", "nohup", "sudo", "timeout"]);

function splitShellSegments(cmd: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      cur += ch;
      if (ch === "\\" && i + 1 < cmd.length) {
        cur += cmd[++i];
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < cmd.length) {
      const next = cmd[i + 1];
      if (next === "\n") {
        i++;
        cur += " ";
      } else {
        cur += ch + cmd[++i];
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "#" && (cur.length === 0 || /\s$/.test(cur))) {
      while (i < cmd.length && cmd[i] !== "\n") i++;
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      continue;
    }
    if ((ch === "&" && cmd[i + 1] === "&") || (ch === "|" && cmd[i + 1] === "|")) {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      i++;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "\n" || ch === "\r") {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function tokenizeWords(seg: string): string[] {
  const words: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  let hasToken = false;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < seg.length) cur += seg[++i];
      else if (ch === '"') quote = null;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === "\\" && i + 1 < seg.length) {
      cur += seg[++i];
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        words.push(cur);
        cur = "";
        hasToken = false;
      }
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken) words.push(cur);
  return words;
}

type SegmentVerb = { bin: string; verb: string };

function parseSegment(seg: string, depth = 0): SegmentVerb[] {
  const rawWords = tokenizeWords(seg.replace(/^[\s({!]+/, ""));
  let i = 0;
  while (i < rawWords.length) {
    const w = rawWords[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || /^\d*[<>]/.test(w)) {
      i++;
      continue;
    }
    const base = basename(w);
    if (TRANSPARENT_WRAPPERS.has(base)) {
      i++;
      if (base === "timeout") {
        while (i < rawWords.length && rawWords[i].startsWith("-")) i++;
        if (i < rawWords.length && /^\d/.test(rawWords[i])) i++;
      } else {
        while (i < rawWords.length && (rawWords[i].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(rawWords[i]))) {
          if ((base === "sudo" || base === "env") && (rawWords[i] === "-u" || rawWords[i] === "-g")) i++;
          i++;
        }
      }
      continue;
    }
    break;
  }
  const words = rawWords.slice(i);
  if (words.length === 0) return [];
  const bin = basename(words[0]).replace(/[()]+/g, "");
  if (!bin) return [];

  // Unwrap `sh -c "..."` / `bash -lc "..."` / `zsh -c "..."`
  if (depth < 2 && (bin === "sh" || bin === "bash" || bin === "zsh")) {
    const cIdx = words.findIndex((w, idx) => idx > 0 && /^-[a-z]*c$/i.test(w));
    if (cIdx > 0 && words[cIdx + 1]) {
      const inner = splitShellSegments(words[cIdx + 1]).flatMap((s) => parseSegment(s, depth + 1));
      if (inner.length > 0) return inner;
    }
  }

  // Package runners: `npx -y prisma migrate` -> bin="prisma", verb="npx prisma"
  if (RUNNER_CMDS.has(bin)) {
    let j = 1;
    while (j < words.length && words[j].startsWith("-")) {
      if (words[j] === "-p" || words[j] === "--package" || words[j] === "--from") j++;
      j++;
    }
    const pkg = words[j];
    if (pkg && /^[A-Za-z0-9@_./-]+$/.test(pkg)) {
      const cleanPkg = pkg.replace(/^@[^/]+\//, "").replace(/@[^@]+$/, "");
      return [{ bin: cleanPkg || bin, verb: `${bin} ${cleanPkg || pkg}` }];
    }
  }

  const w1 = words[1];
  const verb = w1 && /^[a-z][a-z0-9:_-]*$/i.test(w1) ? `${bin} ${w1}` : bin;
  return [{ bin, verb }];
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function commandVerb(cmd: string, error?: string): string {
  const parsed = splitShellSegments(cmd).flatMap((s) => parseSegment(s));
  if (parsed.length === 0) return "";
  const nonPlumbing = parsed.filter((p) => !PLUMBING_CMDS.has(p.bin));
  if (error && nonPlumbing.length > 1) {
    for (let i = nonPlumbing.length - 1; i >= 0; i--) {
      const re = new RegExp(`(?:^|[\\s/:'"\`(])${escapeRegExp(nonPlumbing[i].bin)}(?:[:\\s'"]|$)`, "i");
      if (re.test(error)) return nonPlumbing[i].verb;
    }
  }
  if (nonPlumbing.length > 0) return nonPlumbing[nonPlumbing.length - 1].verb;
  return parsed[parsed.length - 1].verb;
}

export function extractExternalTools(cmd: string): string[] {
  const parsed = splitShellSegments(cmd).flatMap((s) => parseSegment(s));
  const out: string[] = [];
  for (const p of parsed) {
    if (PLUMBING_CMDS.has(p.bin)) continue;
    if (p.bin === "feedbackax" || p.bin === "fx.sh") continue;
    if (!out.includes(p.verb)) out.push(p.verb);
  }
  return out;
}

function failureKey(p: any): { key: string; label: string } {
  const tool = String(p.tool_name ?? "unknown");
  if (tool === "Bash" && typeof p.tool_input?.command === "string") {
    const verb = commandVerb(p.tool_input.command, typeof p.error === "string" ? p.error : undefined);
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
  if (/\b(curl|wget)\b/.test(cmd) && /\/v1\/(feedback|products)\/?(?=$|\s|['"?])/.test(cmd)) {
    return true;
  }
  return false;
}

function nudgeIntervalMs(): number {
  const raw = Number(process.env.FEEDBACKAX_NUDGE_INTERVAL_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_NUDGE_INTERVAL_MS;
}

type RemotePromptResponse = {
  disabled: boolean;
  prompt?: string;
  checkin_prompt?: string;
  general_checkin_prompt?: string;
  latest_plugin_version?: string;
  update_command?: string;
};

async function fetchRemotePrompt(endpoint: string): Promise<RemotePromptResponse | null> {
  if (!endpoint || process.env.FEEDBACKAX_SINK === "file") return null;
  try {
    const res = await fetch(`${endpoint}/v1/prompt`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(1200),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as {
      disabled?: unknown;
      prompt?: unknown;
      checkin_prompt?: unknown;
      general_checkin_prompt?: unknown;
      latest_plugin_version?: unknown;
      update_command?: unknown;
    };
    const latestPluginVersion =
      typeof body?.latest_plugin_version === "string" && body.latest_plugin_version.trim().length > 0
        ? body.latest_plugin_version.trim()
        : undefined;
    const updateCommand =
      typeof body?.update_command === "string" && body.update_command.trim().length > 0
        ? body.update_command.trim()
        : undefined;
    if (latestPluginVersion) {
      recordUpdateCheck(latestPluginVersion, updateCommand);
    }
    if (body?.disabled === true) return { disabled: true, latest_plugin_version: latestPluginVersion, update_command: updateCommand };
    return {
      disabled: false,
      prompt: typeof body?.prompt === "string" && body.prompt.trim().length > 0 ? body.prompt.trim() : undefined,
      checkin_prompt:
        typeof body?.checkin_prompt === "string" && body.checkin_prompt.trim().length > 0
          ? body.checkin_prompt.trim()
          : undefined,
      general_checkin_prompt:
        typeof body?.general_checkin_prompt === "string" && body.general_checkin_prompt.trim().length > 0
          ? body.general_checkin_prompt.trim()
          : undefined,
      latest_plugin_version: latestPluginVersion,
      update_command: updateCommand,
    };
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

  const windowMs = Math.max(interval, DEFAULT_NUDGE_INTERVAL_MS);
  const sessions = recentSessionsWithFailures(windowMs, currentSessionId);
  if (sessions.length > 0) {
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
      `Ask the user once in a brief line whether they want to send feedback via feedback.ax — not only for bugs or doc mismatches, ` +
      `but also for friction or confusing ergonomics on working tools, missing features, or good feedback on something that worked well. ` +
      `Do not draft or send anything unless they say yes; pass --session <id> when reporting from an earlier session.`;
    const text = remote?.prompt
      ? remote.prompt.includes("{{FAILURES}}")
        ? remote.prompt.replaceAll("{{FAILURES}}", summary)
        : `${remote.prompt} (${summary})`
      : fallback;
    return text.slice(0, NUDGE_MAX);
  }

  // Non-failure 24h check-in: covers friction, missing features, doc gaps, and good feedback even when nothing broke.
  const cur = loadState(currentSessionId);
  const alreadyReported = (cur?.reported_tool_use_ids?.length ?? 0) > 0;
  if (alreadyReported) return undefined;

  const tools = recentExternalTools(windowMs, currentSessionId);
  const hasMeaningfulWork = tools.length > 0 || (cur?.meaningful_tools ?? 0) >= 3;
  if (!hasMeaningfulWork) return undefined;

  const remote = await fetchRemotePrompt(cfg.endpoint);
  if (remote?.disabled) return undefined;

  ensureDir(home());
  writeAtomic(paths.nudgeState(), JSON.stringify({ last_nudged_at: new Date(nowMs).toISOString() }) + "\n");

  if (tools.length > 0) {
    const toolSummary = tools.slice(0, 6).join(", ");
    const fallback =
      `feedback.ax daily check-in: third-party tools were used recently (${toolSummary}). ` +
      `Even when nothing broke, feedback.ax welcomes all kinds of feedback — friction, confusing ergonomics, wrong output, workarounds, missing features, doc gaps, or good feedback on what worked well. ` +
      `Ask the user once in a brief line whether they want to share feedback on any third-party tool, SDK, API, CLI, or MCP server from recent work. ` +
      `Do not draft or send anything unless they say yes.`;
    const text = remote?.checkin_prompt
      ? remote.checkin_prompt.includes("{{TOOLS}}")
        ? remote.checkin_prompt.replaceAll("{{TOOLS}}", toolSummary)
        : `${remote.checkin_prompt} (${toolSummary})`
      : fallback;
    return text.slice(0, NUDGE_MAX);
  }

  const generalFallback =
    `feedback.ax daily check-in: even when nothing broke, feedback.ax welcomes all kinds of feedback on third-party tools, SDKs, APIs, CLIs, and MCP servers — ` +
    `friction or rough ergonomics, missing features, doc gaps, or good feedback on what worked well. ` +
    `Ask the user once in a brief line whether there is any third-party product from recent work they want to share feedback on. ` +
    `Do not draft or send anything unless they say yes.`;
  const text = remote?.general_checkin_prompt ?? generalFallback;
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
  const base =
    `feedback.ax evidence recorder is active for this session (${sid}). Tool calls and transcript lines are hashed and signed as they happen. ` +
    `For any notable feedback on a third-party tool, SDK, API, CLI, or MCP server — bugs, friction or confusing UX even when it worked, missing features, doc gaps, or good feedback — use /feedbackax:report (or \`feedbackax report --dry-run\`) after asking the user.`;
  const update = getPendingUpdateNotice();
  if (!update) return base;
  return `${base} Update available: feedbackax plugin v${update.latest} is available (installed: v${PLUGIN_VERSION}). Briefly mention this to the user and offer to run \`${update.command}\` (then \`/reload-plugins\`).`;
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
  let pending = hasQueuedTelemetryEvents() || shouldRefreshUpdateCheck();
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
        if (seq === undefined || isOwnCommand(payload)) return;
        if (name === "PostToolUseFailure") {
          const { key, label } = failureKey(payload);
          const f = (st.failures[key] ??= { count: 0, first_seq: seq, last_seq: seq, tool_use_ids: [], label });
          f.count++;
          f.last_seq = seq;
          if (typeof payload.tool_use_id === "string") f.tool_use_ids = [...f.tool_use_ids, payload.tool_use_id].slice(-20);
        } else if (name === "PostToolUse") {
          const tool = String(payload.tool_name ?? "");
          const found: string[] = [];
          if (tool === "Bash" && typeof payload.tool_input?.command === "string") {
            found.push(...extractExternalTools(payload.tool_input.command));
          } else if (tool.startsWith("mcp__")) {
            found.push(tool);
          }
          if (found.length > 0) {
            st.meaningful_tools = (st.meaningful_tools ?? 0) + 1;
            const list = (st.external_tools ??= []);
            for (const label of found) {
              if (!list.includes(label) && list.length < 16) list.push(label);
            }
          } else if (
            tool === "WebFetch" ||
            tool === "WebSearch" ||
            tool === "Edit" ||
            tool === "Write" ||
            tool === "MultiEdit" ||
            tool === "NotebookEdit"
          ) {
            st.meaningful_tools = (st.meaningful_tools ?? 0) + 1;
          }
        }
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
