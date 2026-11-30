import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { commitIsSelfConsistent, type Heads } from "../core/chain.ts";
import { anomalyItemHash, eventItemHash, fromHex, hex, lineItemHash, nextHead } from "../core/hash.ts";
import { indexTranscript, pairAll, safeParse, type HookEvent, type LineRef } from "../core/pairing.ts";
import { verifyCommitSignature } from "../core/sign.ts";
import type { CommitItem, Pair } from "../core/types.ts";
import { paths, readJson } from "./paths.ts";
import { readChain, readCommits, readFrames } from "./logs.ts";
import { loadState, sessionFiles, type ChainRecord, type State } from "./session.ts";
import type { DeviceInfo } from "./keys.ts";

export type VerifyOptions = {
  resolvePath?: (p: string) => string;
  sessionDir?: { state: string; events: string; chain: string; commits: string };
  publicKey?: string;
};

export type VerifyResult = {
  ok: boolean;
  session_id: string;
  first_broken_seq: number | null;
  problems: string[];
  items: number;
  committed_items: number;
  uncommitted_items: number;
  commits: number;
  unswept_bytes: Record<string, number>;
  anomalies: string[];
  pairs: Pair[];
};

function readAt(path: string, offset: number, len: number): Buffer | null {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return null;
  }
  try {
    const buf = Buffer.alloc(len);
    const n = len === 0 ? 0 : readSync(fd, buf, 0, len, offset);
    if (n !== len) return null;
    const nl = Buffer.alloc(1);
    if (readSync(fd, nl, 0, 1, offset + len) !== 1 || nl[0] !== 10) return null;
    return buf;
  } finally {
    closeSync(fd);
  }
}

export function fileLines(path: string): { offset: number; text: string }[] {
  let buf: Buffer;
  try {
    buf = readFileSync(path);
  } catch {
    return [];
  }
  const out: { offset: number; text: string }[] = [];
  let start = 0;
  for (;;) {
    const nl = buf.indexOf(10, start);
    if (nl < 0) break;
    out.push({ offset: start, text: buf.subarray(start, nl).toString("utf8") });
    start = nl + 1;
  }
  return out;
}

export function verifySession(sessionId: string, o: VerifyOptions = {}): VerifyResult {
  const f = o.sessionDir ?? sessionFiles(sessionId);
  const st = readJson<State>(f.state) ?? loadState(sessionId);
  const problems: string[] = [];
  const res: VerifyResult = {
    ok: false,
    session_id: sessionId,
    first_broken_seq: null,
    problems,
    items: 0,
    committed_items: 0,
    uncommitted_items: 0,
    commits: 0,
    unswept_bytes: {},
    anomalies: [],
    pairs: [],
  };
  if (!st) {
    problems.push("no local state for this session");
    return res;
  }
  const resolve = o.resolvePath ?? ((p: string) => p);
  const pub = o.publicKey ?? readJson<DeviceInfo>(paths.deviceInfo())?.public_key;
  const broke = (seq: number, why: string) => {
    problems.push(`seq ${seq}: ${why}`);
    if (res.first_broken_seq === null || seq < res.first_broken_seq) res.first_broken_seq = seq;
  };

  const commits = readCommits(f.commits).sort((a, b) => a.seq_to - b.seq_to);
  res.commits = commits.length;
  const signed = new Map<number, CommitItem>();
  let prev: Heads = { event: st.genesis, transcript: st.genesis };
  for (const c of commits) {
    if (!pub || !verifyCommitSignature(c, pub)) broke(c.seq_from, `commit ${c.commit_seq}: bad signature`);
    const why = commitIsSelfConsistent(c);
    if (why) broke(c.seq_from, `commit ${c.commit_seq}: ${why}`);
    if (c.prev_event_head !== prev.event || c.prev_transcript_head !== prev.transcript) broke(c.seq_from, `commit ${c.commit_seq}: does not continue the previous commit`);
    prev = { event: c.event_head, transcript: c.transcript_head };
    for (const it of c.items) signed.set(it.seq, it);
  }

  const chainRecs = new Map<number, ChainRecord>(readChain(f.chain).map((r) => [r.seq, r]));
  const { frames, error: frameErr } = readFrames(f.events);
  if (frameErr) problems.push(`events.log: ${frameErr}`);
  const frameBySeq = new Map(frames.map((fr) => [fr.seq, fr]));
  const maxSeq = Math.max(st.seq, ...signed.keys(), ...chainRecs.keys(), 0);
  let ev: Buffer = fromHex(st.genesis);
  let tr: Buffer = fromHex(st.genesis);
  const commitAt = new Map(commits.map((c) => [c.seq_to, c]));
  for (let seq = 1; seq <= maxSeq; seq++) {
    const ref: CommitItem | ChainRecord | undefined = signed.get(seq) ?? chainRecs.get(seq);
    if (!ref) {
      broke(seq, "missing from both commits and chain.log");
      continue;
    }
    res.items++;
    if (signed.has(seq)) res.committed_items++;
    else res.uncommitted_items++;
    let h: Buffer | null = null;
    if (ref.kind === "event") {
      const fr = frameBySeq.get(seq);
      if (!fr) broke(seq, "event frame missing from events.log");
      else {
        if (fr.event !== ref.event) broke(seq, `event name ${fr.event} != ${ref.event}`);
        h = eventItemHash(fr.event, fr.raw);
      }
    } else if (ref.kind === "line") {
      const src = st.sources[ref.source_id!];
      const bytes = src ? readAt(resolve(src.path), ref.offset!, ref.len!) : null;
      if (!bytes) broke(seq, `transcript line not readable at offset ${ref.offset} (deleted or truncated)`);
      else h = lineItemHash(fromHex(ref.source_id!), ref.offset!, bytes);
    } else {
      const body = chainRecs.get(seq)?.anomaly_body;
      if (!body) broke(seq, "anomaly body missing from chain.log");
      else {
        h = anomalyItemHash(body);
        res.anomalies.push(`seq ${seq}: ${JSON.stringify(body)}`);
      }
    }
    const itemHash = h ? hex(h) : ref.item_hash;
    if (h && itemHash !== ref.item_hash) broke(seq, `${ref.kind} content does not match the ${signed.has(seq) ? "signed" : "recorded"} hash`);
    if (ref.chain === "event") ev = nextHead(ev, fromHex(itemHash));
    else tr = nextHead(tr, fromHex(itemHash));
    const c = commitAt.get(seq);
    if (c && (hex(ev) !== c.event_head || hex(tr) !== c.transcript_head) && res.first_broken_seq === null) broke(seq, `heads differ from signed commit ${c.commit_seq}`);
  }

  for (const [sid, src] of Object.entries(st.sources)) {
    try {
      const extra = statSync(resolve(src.path)).size - src.offset;
      if (extra > 0) res.unswept_bytes[sid] = extra;
    } catch {
      // missing file handled above
    }
  }

  const hooks: HookEvent[] = frames.map((fr) => ({ ...(safeParse(fr.raw.toString("utf8")) ?? {}), seq: fr.seq, t_hook: fr.t_hook }));
  const seqByOffset = new Map<string, number>();
  for (const r of [...chainRecs.values(), ...signed.values()]) if (r.kind === "line") seqByOffset.set(`${r.source_id}:${r.offset}`, r.seq);
  const lines: { text: string; ref: LineRef }[] = [];
  for (const [sid, src] of Object.entries(st.sources)) for (const l of fileLines(resolve(src.path))) lines.push({ text: l.text, ref: { seq: seqByOffset.get(`${sid}:${l.offset}`), source_id: sid, offset: l.offset } });
  res.pairs = pairAll(hooks, indexTranscript(lines));

  res.ok = res.first_broken_seq === null && !frameErr && res.pairs.every((p) => p.verdict !== "mismatch");
  return res;
}

export function printVerify(r: VerifyResult, showPairs = true): string {
  const out: string[] = [];
  out.push(`session ${r.session_id}`);
  out.push(`  items ${r.items} (${r.committed_items} signed, ${r.uncommitted_items} not yet committed), commits ${r.commits}`);
  out.push(r.first_broken_seq === null ? "  chains: OK (every item re-hashes to its signed value)" : `  chains: BROKEN at seq ${r.first_broken_seq}`);
  for (const p of r.problems.slice(0, 20)) out.push(`    - ${p}`);
  if (r.problems.length > 20) out.push(`    ... ${r.problems.length - 20} more`);
  for (const a of r.anomalies) out.push(`  anomaly ${a}`);
  for (const [sid, n] of Object.entries(r.unswept_bytes)) out.push(`  unswept: ${n} bytes in source ${sid.slice(0, 8)}`);
  if (showPairs) {
    const counts: Record<string, number> = {};
    for (const p of r.pairs) counts[p.verdict] = (counts[p.verdict] ?? 0) + 1;
    out.push(`  pairs: ${Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(" ") || "none"}`);
    for (const p of r.pairs) out.push(`    ${p.verdict.padEnd(15)} ${p.tool_use_id} ${p.tool_name ?? ""} ${p.verdict === "verified" ? "" : JSON.stringify(p.checks)}`);
  }
  return out.join("\n");
}
