import { closeSync, existsSync, fstatSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { anomalyItemHash, eventItemHash, fromHex, genesisHash, hex, lineItemHash, nextHead, sha256, sourceIdOf } from "../core/hash.ts";
import { signCommit } from "../core/sign.ts";
import type { ChainName, Commit, CommitItem, ItemKind } from "../core/types.ts";
import { loadSigner, hmacKey } from "./keys.ts";
import { acquire } from "./lock.ts";
import { readChain, readFrames } from "./logs.ts";
import { appendPrivate, ensureDir, paths, PLUGIN_VERSION, readJson, writeAtomic } from "./paths.ts";
import { Redactor } from "./redact.ts";

const PREFIX_BYTES = 4096;

let physical = (p: string) => p;
export function setPathResolver(fn: (p: string) => string) {
  physical = fn;
}

export type SourceState = {
  path: string;
  kind: "main" | "subagent";
  offset: number;
  prefix_len: number;
  prefix_sha256: string;
  lines: number;
  epoch: number;
};

export type FailureInfo = { count: number; first_seq: number; last_seq: number; tool_use_ids: string[]; label: string };

export type State = {
  v: 1;
  session_id: string;
  nonce: string;
  genesis: string;
  seq: number;
  heads: { event: string; transcript: string };
  commit_seq: number;
  last_commit: { seq_to: number; heads: { event: string; transcript: string } };
  transcript_lines: number;
  main_transcript?: string;
  sources: Record<string, SourceState>;
  cc_version?: string;
  key_id: string;
  failures: Record<string, FailureInfo>;
  external_tools?: string[];
  meaningful_tools?: number;
  nudged: Record<string, number>;
  reported_tool_use_ids?: string[];
  created_at: string;
  updated_at: string;
};

export type ChainRecord = CommitItem & { head: string; t: string; anomaly_body?: Record<string, unknown> };

export function newState(sessionId: string, keyId: string): State {
  const nonce = randomBytes(32);
  const genesis = hex(genesisHash(sessionId, nonce));
  const now = new Date().toISOString();
  return {
    v: 1,
    session_id: sessionId,
    nonce: nonce.toString("base64"),
    genesis,
    seq: 0,
    heads: { event: genesis, transcript: genesis },
    commit_seq: 0,
    last_commit: { seq_to: 0, heads: { event: genesis, transcript: genesis } },
    transcript_lines: 0,
    sources: {},
    key_id: keyId,
    failures: {},
    external_tools: [],
    meaningful_tools: 0,
    nudged: {},
    reported_tool_use_ids: [],
    created_at: now,
    updated_at: now,
  };
}

export const sessionFiles = (sid: string) => {
  const dir = paths.session(sid);
  return {
    dir,
    state: join(dir, "state.json"),
    events: join(dir, "events.log"),
    chain: join(dir, "chain.log"),
    commits: join(dir, "commits.log"),
    lock: join(dir, "lock"),
    reports: join(dir, "reports"),
  };
};

export const loadState = (sid: string) => readJson<State>(sessionFiles(sid).state);

export function mainTranscriptOf(p: string): string {
  const i = p.indexOf("/subagents/");
  return i >= 0 ? p.slice(0, i) + ".jsonl" : p;
}

export function subagentFiles(mainPath: string): string[] {
  const root = join(mainPath.replace(/\.jsonl$/, ""), "subagents");
  const out: string[] = [];
  const walk = (d: string) => {
    let ents;
    try {
      ents = readdirSync(physical(d), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".jsonl")) out.push(p);
    }
  };
  walk(root);
  return out.sort();
}

function readRange(fd: number, start: number, len: number): Buffer {
  const buf = Buffer.alloc(len);
  let got = 0;
  while (got < len) {
    const n = readSync(fd, buf, got, len - got, start + got);
    if (n === 0) break;
    got += n;
  }
  return got === len ? buf : buf.subarray(0, got);
}

export type IngestEvent = { name: string; raw: Buffer; payload: any; tHook: string };
export type IngestResult = { state: State; commit: Commit | null; items: ChainRecord[]; eventSeq?: number };

class Builder {
  items: ChainRecord[] = [];
  st: State;
  constructor(st: State) {
    this.st = st;
  }
  add(chain: ChainName, kind: ItemKind, itemHash: Buffer, extra: Partial<ChainRecord>) {
    const st = this.st;
    st.seq++;
    const prev = fromHex(chain === "event" ? st.heads.event : st.heads.transcript);
    const head = hex(nextHead(prev, itemHash));
    if (chain === "event") st.heads.event = head;
    else st.heads.transcript = head;
    const rec: ChainRecord = { seq: st.seq, chain, kind, item_hash: hex(itemHash), head, t: new Date().toISOString(), ...extra };
    this.items.push(rec);
    return rec;
  }
  anomaly(body: Record<string, unknown>) {
    this.add("transcript", "anomaly", anomalyItemHash(body), { anomaly: String(body.type), anomaly_body: body });
  }
}

function sweepSource(b: Builder, path: string, kind: SourceState["kind"], firstIngest: boolean) {
  const st = b.st;
  const sid = hex(sourceIdOf(path));
  let fd: number;
  try {
    fd = openSync(physical(path), "r");
  } catch {
    return;
  }
  try {
    const size = fstatSync(fd).size;
    let src = st.sources[sid];
    if (!src) {
      src = st.sources[sid] = { path, kind, offset: 0, prefix_len: 0, prefix_sha256: "", lines: 0, epoch: 0 };
      if (size > 0 && firstIngest) b.anomaly({ type: "coverage_begins", source_id: sid, preexisting_bytes: size, at_session_seq: st.seq });
    } else if (size < src.offset) {
      b.anomaly({ type: "transcript_shrunk", source_id: sid, offset: src.offset, size, epoch: src.epoch });
      Object.assign(src, { offset: 0, prefix_len: 0, prefix_sha256: "", epoch: src.epoch + 1 });
    } else if (src.prefix_len > 0 && hex(sha256(readRange(fd, 0, src.prefix_len))) !== src.prefix_sha256) {
      b.anomaly({ type: "prefix_changed", source_id: sid, prefix_len: src.prefix_len, epoch: src.epoch });
      Object.assign(src, { offset: 0, prefix_len: 0, prefix_sha256: "", epoch: src.epoch + 1 });
    }
    if (size <= src.offset) return;
    const chunk = readRange(fd, src.offset, size - src.offset);
    let start = 0;
    for (;;) {
      const nl = chunk.indexOf(10, start);
      if (nl < 0) break;
      const line = chunk.subarray(start, nl);
      const offset = src.offset + start;
      b.add("transcript", "line", lineItemHash(fromHex(sid), offset, line), { source_id: sid, offset, len: line.length });
      if (!st.cc_version && line.includes('"version"')) {
        try {
          const v = JSON.parse(line.toString("utf8")).version;
          if (typeof v === "string") st.cc_version = v;
        } catch {
          // skip malformed line
        }
      }
      src.lines++;
      st.transcript_lines++;
      start = nl + 1;
    }
    src.offset += start;
    if (src.prefix_len < PREFIX_BYTES && src.offset > src.prefix_len) {
      src.prefix_len = Math.min(PREFIX_BYTES, src.offset);
      src.prefix_sha256 = hex(sha256(readRange(fd, 0, src.prefix_len)));
    }
  } finally {
    closeSync(fd);
  }
}

export function frameBytes(seq: number, name: string, tHook: string, raw: Buffer): Buffer {
  const header = JSON.stringify({ seq, event: name, t_hook: tHook, len: raw.length, sha256: hex(sha256(raw)) });
  return Buffer.concat([Buffer.from(header + "\n"), raw, Buffer.from("\n")]);
}

export type IngestOptions = {
  sessionId: string;
  transcriptPath?: string;
  extraSources?: string[];
  event?: IngestEvent;
  producer: string;
  late?: boolean;
  ccVersion?: string;
  signals?: Commit["signals"];
  mutate?: (st: State, eventSeq: number | undefined) => void;
  lockTimeoutMs?: number;
};

export function ingest(o: IngestOptions): IngestResult {
  const f = sessionFiles(o.sessionId);
  ensureDir(f.dir);
  const release = acquire(f.lock, o.lockTimeoutMs ?? 4000);
  if (!release) throw new Error("session lock timeout");
  try {
    const signer = loadSigner();
    const existing = loadState(o.sessionId);
    const st = existing ?? newState(o.sessionId, signer.keyId);
    const firstIngest = !existing;
    if (o.ccVersion) st.cc_version = o.ccVersion;
    if (o.transcriptPath && !st.main_transcript) st.main_transcript = mainTranscriptOf(o.transcriptPath);

    const b = new Builder(st);
    const main = st.main_transcript;
    if (main) {
      sweepSource(b, main, "main", firstIngest);
      const subs = new Set(subagentFiles(main));
      for (const p of o.extraSources ?? []) if (p && p !== main && existsSync(physical(p))) subs.add(p);
      for (const p of [...subs].sort()) sweepSource(b, p, "subagent", firstIngest);
    }

    let eventSeq: number | undefined;
    if (o.event) {
      const e = o.event;
      const p = e.payload ?? {};
      const rec = b.add("event", "event", eventItemHash(e.name, e.raw), {
        event: e.name,
        tool_use_id: typeof p.tool_use_id === "string" ? p.tool_use_id : undefined,
        tool_name: typeof p.tool_name === "string" ? p.tool_name : undefined,
      });
      eventSeq = rec.seq;
      appendPrivate(f.events, frameBytes(rec.seq, e.name, e.tHook, e.raw));
    }

    o.mutate?.(st, eventSeq);

    let commit: Commit | null = null;
    if (b.items.length > 0) {
      appendPrivate(f.chain, b.items.map((r) => JSON.stringify(r)).join("\n") + "\n");
      st.commit_seq++;
      const items: CommitItem[] = b.items.map(({ head: _h, t: _t, anomaly_body: _a, ...it }) => it);
      commit = signCommit(
        {
          v: 1,
          kind: "commit",
          session_id: st.session_id,
          commit_seq: st.commit_seq,
          seq_from: items[0].seq,
          seq_to: items[items.length - 1].seq,
          genesis: st.genesis,
          prev_event_head: st.last_commit.heads.event,
          prev_transcript_head: st.last_commit.heads.transcript,
          event_head: st.heads.event,
          transcript_head: st.heads.transcript,
          transcript_lines: st.transcript_lines,
          items,
          meta: { agent: "claude-code", cc_version: st.cc_version, plugin_version: PLUGIN_VERSION, hook_event: o.producer, event_time: o.event?.tHook ?? new Date().toISOString() },
          signals: o.signals,
          late: o.late || undefined,
          alg: signer.alg,
          key_id: signer.keyId,
        },
        signer,
      );
      appendPrivate(f.commits, JSON.stringify(commit) + "\n");
      ensureDir(paths.queue());
      writeAtomic(join(paths.queue(), `${st.session_id.replace(/[^A-Za-z0-9._-]/g, "_")}.${String(commit.seq_to).padStart(10, "0")}.commit.json`), JSON.stringify(commit));
      st.last_commit = { seq_to: commit.seq_to, heads: { ...st.heads } };
    }
    st.updated_at = new Date().toISOString();
    writeAtomic(f.state, JSON.stringify(st));
    return { state: st, commit, items: b.items, eventSeq };
  } finally {
    release();
  }
}

function listSessionEntries(): { id: string; mtime: number }[] {
  let ents: string[] = [];
  try {
    ents = readdirSync(paths.sessionsDir());
  } catch {
    return [];
  }
  const out: { id: string; mtime: number }[] = [];
  for (const id of ents) {
    try {
      out.push({ id, mtime: statSync(join(paths.sessionsDir(), id, "state.json")).mtimeMs });
    } catch {
      // skip non-session dirs
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

export function latestSessionId(): string | undefined {
  const top = listSessionEntries()[0];
  return top && (loadState(top.id)?.session_id ?? top.id);
}

export function findSessionByToolUseId(toolUseId: string): string | undefined {
  for (const { id } of listSessionEntries()) {
    const st = loadState(id);
    if (!st) continue;
    for (const f of Object.values(st.failures)) {
      if (f.tool_use_ids.includes(toolUseId)) return st.session_id;
    }
    const chain = readChain(sessionFiles(id).chain);
    if (chain.some((r) => r.tool_use_id === toolUseId)) return st.session_id;
  }
  return undefined;
}

export function unreportedFailures(st: State): FailureInfo[] {
  const reported = new Set(st.reported_tool_use_ids ?? []);
  const out: FailureInfo[] = [];
  for (const f of Object.values(st.failures)) {
    const remaining = f.tool_use_ids.filter((id) => !reported.has(id));
    if (remaining.length > 0 || f.tool_use_ids.length === 0) {
      out.push({ ...f, tool_use_ids: remaining });
    }
  }
  return out;
}

export function markReported(sessionId: string, toolUseIds: string[]): void {
  const ids = toolUseIds.filter(Boolean);
  if (ids.length === 0) return;
  const f = sessionFiles(sessionId);
  if (!existsSync(f.state)) return;
  const release = acquire(f.lock, 4000);
  if (!release) return;
  try {
    const st = loadState(sessionId);
    if (!st) return;
    const merged = new Set([...(st.reported_tool_use_ids ?? []), ...ids]);
    st.reported_tool_use_ids = [...merged];
    st.updated_at = new Date().toISOString();
    writeAtomic(f.state, JSON.stringify(st));
  } finally {
    release();
  }
}

export function recentSessionsWithFailures(maxAgeMs: number, currentSessionId?: string): State[] {
  const cutoff = Date.now() - maxAgeMs;
  const states: State[] = [];
  for (const { id, mtime } of listSessionEntries()) {
    if (mtime < cutoff) continue;
    const st = loadState(id);
    if (!st || unreportedFailures(st).length === 0) continue;
    states.push(st);
  }
  if (!currentSessionId) return states;
  return states.sort((a, b) => (a.session_id === currentSessionId ? -1 : b.session_id === currentSessionId ? 1 : 0));
}

export function recentExternalTools(maxAgeMs: number, currentSessionId?: string): string[] {
  const cutoff = Date.now() - maxAgeMs;
  const states: State[] = [];
  for (const { id, mtime } of listSessionEntries()) {
    if (mtime < cutoff) continue;
    const st = loadState(id);
    if (!st || (st.reported_tool_use_ids?.length ?? 0) > 0) continue;
    if ((st.external_tools?.length ?? 0) === 0) continue;
    states.push(st);
  }
  if (currentSessionId) {
    states.sort((a, b) => (a.session_id === currentSessionId ? -1 : b.session_id === currentSessionId ? 1 : 0));
  }
  const out: string[] = [];
  for (const st of states) {
    for (const tool of st.external_tools ?? []) {
      if (!out.includes(tool)) out.push(tool);
      if (out.length >= 8) return out;
    }
  }
  return out;
}

export type FailureRecord = {
  session_id: string;
  tool_use_id: string;
  timestamp: string;
  tool_name: string;
  operation: string;
  error: string;
  reported: boolean;
};

export function listRecentFailures(opts: { hours?: number; sessionId?: string; includeReported?: boolean } = {}): FailureRecord[] {
  const hours = opts.hours ?? 24;
  const cutoff = Date.now() - hours * 3_600_000;
  const entries = opts.sessionId
    ? [{ id: opts.sessionId, mtime: Date.now() }]
    : listSessionEntries().filter((e) => e.mtime >= cutoff);

  const redactor = new Redactor(hmacKey());
  const out: FailureRecord[] = [];
  for (const { id } of entries) {
    const st = loadState(id);
    if (!st) continue;
    const reported = new Set(st.reported_tool_use_ids ?? []);
    const { frames } = readFrames(sessionFiles(id).events);
    for (const fr of frames) {
      if (fr.event !== "PostToolUseFailure") continue;
      let payload: any;
      try {
        payload = JSON.parse(fr.raw.toString("utf8"));
      } catch {
        continue;
      }
      const cmd = typeof payload.tool_input?.command === "string" ? payload.tool_input.command : "";
      if (/\b(feedbackax|fx\.sh)\b/.test(cmd)) continue;
      const tid = typeof payload.tool_use_id === "string" ? payload.tool_use_id : "";
      const isRep = tid ? reported.has(tid) : false;
      if (isRep && !opts.includeReported) continue;
      const tool = String(payload.tool_name ?? "unknown");
      const rawOp = tool === "Bash" ? cmd : JSON.stringify(payload.tool_input ?? {}).slice(0, 200);
      const rawErr = String(payload.error ?? "").slice(0, 400);
      out.push({
        session_id: st.session_id,
        tool_use_id: tid,
        timestamp: fr.t_hook,
        tool_name: tool,
        operation: redactor.scrub(rawOp, "operation", []).slice(0, 200),
        error: redactor.scrub(rawErr, "error", []).replace(/\s+/g, " ").trim().slice(0, 300),
        reported: isRep,
      });
    }
  }
  return out.sort((a, b) => (a.timestamp < b.timestamp ? 1 : a.timestamp > b.timestamp ? -1 : 0));
}
