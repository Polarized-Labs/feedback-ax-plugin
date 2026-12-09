import { canonicalEqual, jcs } from "./jcs.ts";
import type { Pair } from "./types.ts";

export type LineRef = { seq?: number; source_id?: string; offset?: number; timestamp?: string; uuid?: string };

export type ToolUse = { id: string; name: string; input: unknown; ref: LineRef };
export type ToolResult = {
  id: string;
  content: string;
  is_error: boolean;
  toolUseResult: unknown;
  ref: LineRef;
  replays: number;
};

export type HookEvent = {
  seq?: number;
  t_hook?: string;
  hook_event_name: string;
  session_id?: string;
  tool_name?: string;
  tool_input?: unknown;
  tool_response?: unknown;
  tool_use_id?: string;
  error?: string;
  is_interrupt?: boolean;
  duration_ms?: number;
  agent_id?: string;
};

export const normWs = (s: string) => s.replace(/\s+/g, " ").trim();

export function contentText(c: unknown): string {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c.map((b) => (b && typeof b === "object" && "text" in b ? String((b as { text: unknown }).text) : typeof b === "string" ? b : "")).join("\n");
  }
  return c == null ? "" : jcs(c);
}

export function safeParse(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function indexTranscript(lines: { text: string; ref: LineRef }[]) {
  const uses = new Map<string, ToolUse>();
  const results = new Map<string, ToolResult>();
  const seenUuid = new Set<string>();
  let latestTs: string | undefined;
  let replays = 0;
  for (const { text, ref } of lines) {
    const obj = safeParse(text);
    if (!obj || typeof obj !== "object") continue;
    // Claude Code 2.1.340+ writes raw API request cache blobs containing synthetic poll_* entries;
    // only index actual conversation turns.
    if (obj.type === "api-request-blob") continue;
    if (typeof obj.timestamp === "string" && (!latestTs || obj.timestamp > latestTs)) latestTs = obj.timestamp;
    const r: LineRef = { ...ref, timestamp: obj.timestamp, uuid: obj.uuid };
    if (typeof obj.uuid === "string") {
      if (seenUuid.has(obj.uuid)) {
        replays++;
        for (const b of blocks(obj)) if (b?.type === "tool_result" && results.has(b.tool_use_id)) results.get(b.tool_use_id)!.replays++;
        continue;
      }
      seenUuid.add(obj.uuid);
    }
    for (const b of blocks(obj)) {
      if (b?.type === "tool_use" && typeof b.id === "string" && !uses.has(b.id)) uses.set(b.id, { id: b.id, name: b.name, input: b.input, ref: r });
      if (b?.type === "tool_result" && typeof b.tool_use_id === "string" && !results.has(b.tool_use_id)) {
        results.set(b.tool_use_id, { id: b.tool_use_id, content: contentText(b.content), is_error: b.is_error === true, toolUseResult: obj.toolUseResult, ref: r, replays: 0 });
      }
    }
  }
  return { uses, results, latestTs, replays };
}

function blocks(obj: any): any[] {
  const c = obj?.message?.content;
  return Array.isArray(c) ? c : [];
}

const TOOL_EVENTS = new Set(["PostToolUse", "PostToolUseFailure"]);
export const isToolEvent = (h: HookEvent) => TOOL_EVENTS.has(h.hook_event_name) && typeof h.tool_use_id === "string";

function compareObjects(hook: unknown, tr: unknown): "equal" | "drift" | "differs" {
  if (canonicalEqual(hook, tr)) return "equal";
  if (hook && tr && typeof hook === "object" && typeof tr === "object" && !Array.isArray(hook) && !Array.isArray(tr)) {
    const h = hook as Record<string, unknown>;
    const t = tr as Record<string, unknown>;
    for (const k of Object.keys(h)) if (k in t && !canonicalEqual(h[k], t[k])) return "differs";
    return "drift";
  }
  return "differs";
}

const ORPHAN_AFTER_MS = 5_000;

export function pairOne(id: string, hook: HookEvent | undefined, use: ToolUse | undefined, result: ToolResult | undefined, latestLineTs?: string): Pair {
  const checks: Record<string, string> = {};
  const name = hook?.tool_name ?? use?.name;
  if (!hook) {
    if (use && result) {
      checks.hook = "absent";
      if (result.is_error) checks.note = "error result with no hook";
      return { tool_use_id: id, tool_name: name, verdict: "orphan_line", checks };
    }
    return { tool_use_id: id, tool_name: name, verdict: "pending", checks: { hook: "absent", transcript: use ? "tool_use only" : "result only" } };
  }
  if (!use && !result) {
    const late = latestLineTs && hook.t_hook && Date.parse(latestLineTs) - Date.parse(hook.t_hook) > ORPHAN_AFTER_MS;
    return { tool_use_id: id, tool_name: name, verdict: late ? "orphan_hook" : "pending", checks: { transcript: "absent" } };
  }
  if (use) {
    checks.name = use.name === hook.tool_name ? "equal" : "mismatch";
    const ic = compareObjects(hook.tool_input, use.input);
    checks.input = ic === "differs" ? "mismatch" : ic;
  } else checks.tool_use = "not yet on disk";
  if (!result) return { tool_use_id: id, tool_name: name, verdict: checks.name === "mismatch" || checks.input === "mismatch" ? "mismatch" : "pending", checks: { ...checks, tool_result: "not yet on disk" } };

  if (hook.hook_event_name === "PostToolUseFailure") {
    checks.is_error = result.is_error ? "equal" : "mismatch";
    const err = hook.error ?? "";
    const first = normWs(err.split("\n")[0] ?? "");
    const text = normWs(result.content);
    if (normWs(err) && text.includes(normWs(err))) checks.error = "contained";
    else if (first && text.includes(first)) checks.error = "first_line_contained";
    else checks.error = "mismatch";
  } else {
    const tur = result.toolUseResult;
    if (tur === undefined) checks.response = "transcript has no toolUseResult";
    else if (typeof tur === "string") checks.response = normWs(tur) && normWs(contentText(hook.tool_response)).includes(normWs(tur)) ? "drift" : "string_result";
    else if (
      name === "REPL" &&
      tur &&
      typeof tur === "object" &&
      !Array.isArray(tur) &&
      (tur as Record<string, unknown>).asyncDispatched === true &&
      hook.tool_response &&
      typeof hook.tool_response === "object" &&
      !Array.isArray(hook.tool_response) &&
      canonicalEqual((hook.tool_response as Record<string, unknown>).code, (tur as Record<string, unknown>).code)
    ) {
      checks.response = "drift";
    } else {
      const rc = compareObjects(hook.tool_response, tur);
      checks.response = rc === "differs" ? "mismatch" : rc;
    }
  }
  if (use?.ref.timestamp && result.ref.timestamp && typeof hook.duration_ms === "number") {
    const span = Date.parse(result.ref.timestamp) - Date.parse(use.ref.timestamp);
    checks.timing = span >= hook.duration_ms - 50 ? "ok" : `result ${hook.duration_ms - span} ms earlier than duration allows`;
  }
  const vals = Object.values(checks);
  const verdict = vals.includes("mismatch") ? "mismatch" : vals.some((v) => v === "drift" || v === "first_line_contained") ? "verified_drift" : "verified";
  return { tool_use_id: id, tool_name: name, verdict, checks };
}

export function pairAll(hooks: HookEvent[], index: ReturnType<typeof indexTranscript>): Pair[] {
  const byId = new Map<string, HookEvent>();
  for (const h of hooks) if (isToolEvent(h) && !byId.has(h.tool_use_id!)) byId.set(h.tool_use_id!, h);
  const ids = new Set<string>([...byId.keys(), ...index.uses.keys(), ...index.results.keys()]);
  return [...ids].map((id) => pairOne(id, byId.get(id), index.uses.get(id), index.results.get(id), index.latestTs));
}
