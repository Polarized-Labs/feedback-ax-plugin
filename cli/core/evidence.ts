import { anomalyItemHash, eventItemHash, fromHex, hex, lineItemHash } from "./hash.ts";
import { indexTranscript, pairOne, safeParse, type HookEvent } from "./pairing.ts";
import type { Commit, CommitItem, Evidence, EvidenceItem } from "./types.ts";

export type LiveCommit = Commit & { received_at?: string; server_late?: boolean };

const TOOL_EVENTS = new Set(["PostToolUse", "PostToolUseFailure"]);
const listSeqs = (seqs: number[]) => (seqs.length > 8 ? `${seqs.slice(0, 8).join(", ")} and ${seqs.length - 8} more` : seqs.join(", "));

export function inScope(ev: Evidence, live: LiveCommit[]) {
  const end = ev.items.reduce((m, i) => Math.max(m, i.seq), 0);
  return { end, live: live.filter((c) => c.seq_to <= end), endsOnCommit: live.some((c) => c.seq_to === end) };
}

export function committedItems(live: LiveCommit[]) {
  const bySeq = new Map<number, { item: CommitItem; late: boolean }>();
  for (const c of live) for (const it of c.items) bySeq.set(it.seq, { item: it, late: c.late === true || c.server_late === true });
  return bySeq;
}

export function rehash(text: string, c: CommitItem): string | null {
  const bytes = Buffer.from(text, "utf8");
  if (c.kind === "event" && c.event) return hex(eventItemHash(c.event, bytes));
  if (c.kind === "line" && c.source_id && typeof c.offset === "number") return hex(lineItemHash(fromHex(c.source_id), c.offset, bytes));
  if (c.kind === "anomaly") {
    const body = safeParse(text);
    return body === undefined ? null : hex(anomalyItemHash(body));
  }
  return null;
}

export type HashesResult = {
  ok: boolean;
  problems: string[];
  live_commits: number;
  last_seq: number;
  items: { total: number; rehashed: number; redacted: number; omitted: number };
};

export function checkHashes(ev: Evidence, allLive: LiveCommit[]): HashesResult {
  const problems: string[] = [];
  const { live, end, endsOnCommit } = inScope(ev, allLive);
  if (allLive.length && ev.items.length && !endsOnCommit) problems.push(`the evidence ends at seq ${end}, which is not the end of any commit received live`);
  const committed = committedItems(live);
  const lastSeq = live.reduce((m, c) => Math.max(m, c.seq_to), 0);
  const counts = { total: ev.items.length, rehashed: 0, redacted: 0, omitted: 0 };
  if (allLive.length === 0) return { ok: false, problems: ["no commits were received for this session"], live_commits: 0, last_seq: 0, items: counts };

  const sent = new Map(ev.items.map((i) => [i.seq, i]));
  const missing: number[] = [];
  for (let s = 1; s <= lastSeq; s++) if (!sent.has(s)) missing.push(s);
  if (missing.length) problems.push(`seq ${listSeqs(missing)} recorded live but missing from the evidence`);

  const notCommitted: number[] = [];
  const hashDiffers: number[] = [];
  const textDiffers: number[] = [];
  const goneFromFile: number[] = [];
  for (const it of ev.items) {
    const c = committed.get(it.seq);
    if (!c) {
      notCommitted.push(it.seq);
      continue;
    }
    if (c.item.item_hash !== it.item_hash || c.item.kind !== it.kind) hashDiffers.push(it.seq);
    if (it.raw !== undefined) {
      if (rehash(it.raw, c.item) === c.item.item_hash) counts.rehashed++;
      else textDiffers.push(it.seq);
    } else if (it.redacted_text !== undefined) counts.redacted++;
    else {
      counts.omitted++;
      if (it.omitted?.reason === "not_in_transcript") goneFromFile.push(it.seq);
    }
  }
  if (notCommitted.length && endsOnCommit) problems.push(`seq ${listSeqs(notCommitted)} in the evidence but never recorded live`);
  if (hashDiffers.length) problems.push(`seq ${listSeqs(hashDiffers)}: hash differs from the one received live`);
  if (textDiffers.length) problems.push(`seq ${listSeqs(textDiffers)}: text does not hash to what was recorded live (edited after the fact)`);
  if (goneFromFile.length) problems.push(`seq ${listSeqs(goneFromFile)}: line is no longer in the transcript file`);

  for (const id of ev.anchors) {
    const hook = [...committed.values()].find(({ item }) => item.kind === "event" && item.tool_use_id === id && TOOL_EVENTS.has(item.event ?? ""));
    if (!hook) problems.push(`cited call ${id} is not in the record`);
    else if (hook.late) problems.push(`cited call ${id} was only recorded at report time`);
  }
  return { ok: problems.length === 0, problems, live_commits: live.length, last_seq: lastSeq, items: counts };
}

export type ItemRow = {
  seq: number;
  kind: string;
  label: string;
  live_hash: string | null;
  sent_hash: string | null;
  status: "match" | "edited" | "redacted" | "hash_only" | "missing" | "not_recorded";
  late: boolean;
  received_at: string | null;
  text: string | null;
  note?: string;
};

export function matchRows(ev: Evidence, allLive: LiveCommit[], textCap = 4000): ItemRow[] {
  const { live } = inScope(ev, allLive);
  const committed = committedItems(live);
  const receivedAt = new Map<number, string | undefined>();
  for (const c of live) for (const it of c.items) receivedAt.set(it.seq, c.received_at);
  const sent = new Map(ev.items.map((i) => [i.seq, i]));
  const seqs = [...new Set([...committed.keys(), ...sent.keys()])].sort((a, b) => a - b);
  return seqs.map((seq) => {
    const c = committed.get(seq);
    const it = sent.get(seq);
    const text = it ? (it.raw ?? it.redacted_text ?? null) : null;
    let label = c?.item.kind === "event" ? `${c.item.event ?? "event"}${c.item.tool_name ? " " + c.item.tool_name : ""}` : c?.item.kind === "anomaly" ? `anomaly ${c.item.anomaly ?? ""}` : "line";
    if (c?.item.kind === "line" && text) {
      const o = safeParse(text);
      label = o?.type ? `${o.type}${o.attachment?.type ? "/" + o.attachment.type : ""}` : "line";
    }
    let status: ItemRow["status"];
    if (!it) status = "missing";
    else if (!c) status = "not_recorded";
    else if (c.item.item_hash !== it.item_hash) status = "edited";
    else if (it.raw !== undefined) status = rehash(it.raw, c.item) === c.item.item_hash ? "match" : "edited";
    else if (it.redacted_text !== undefined) status = "redacted";
    else status = "hash_only";
    return {
      seq,
      kind: c?.item.kind ?? it?.kind ?? "?",
      label,
      live_hash: c?.item.item_hash ?? null,
      sent_hash: it?.item_hash ?? null,
      status,
      late: c?.late ?? false,
      received_at: receivedAt.get(seq) ?? null,
      text: text === null ? null : text.length > textCap ? text.slice(0, textCap) + ` … [${text.length - textCap} more chars]` : text,
      note: it?.omitted ? `${it.omitted.reason}, ${it.omitted.size} bytes` : it?.redaction_manifest?.length ? it.redaction_manifest.map((m) => m.rule_id).join(", ") : undefined,
    };
  });
}

export type CallRow = {
  tool_use_id: string;
  tool_name?: string;
  hook_seq: number | null;
  transcript_seq: number | null;
  status: "match" | "mismatch" | "not_in_transcript" | "out_of_order" | "no_hook" | "no_hook_allowed";
  detail?: string;
};

export type ToolCallsResult = {
  ok: boolean;
  problems: string[];
  calls: { hook_events: number; transcript: number; matched: number; transcript_only_allowed: number };
  cited: { tool_use_id: string; tool_name?: string; failed: boolean }[];
  rows: CallRow[];
};

const textOf = (i: EvidenceItem) => i.raw ?? i.redacted_text;

export function checkToolCalls(ev: Evidence, allLive: LiveCommit[]): ToolCallsResult {
  const problems: string[] = [];
  const { live } = inScope(ev, allLive);
  const committed = committedItems(live);
  const sent = new Map(ev.items.map((i) => [i.seq, i]));

  const hookCalls = [...committed.values()]
    .map(({ item }) => item)
    .filter((i) => i.kind === "event" && i.tool_use_id && TOOL_EVENTS.has(i.event ?? ""))
    .sort((a, b) => a.seq - b.seq);

  const lines: { text: string; ref: { seq: number; source_id?: string; offset?: number } }[] = [];
  const preexisting = new Map<string, number>();
  for (const [seq, { item }] of [...committed.entries()].sort((a, b) => a[0] - b[0])) {
    const t = sent.get(seq) && textOf(sent.get(seq)!);
    if (t === undefined) continue;
    if (item.kind === "line") lines.push({ text: t, ref: { seq, source_id: item.source_id, offset: item.offset } });
    if (item.kind === "anomaly" && item.anomaly === "coverage_begins") {
      const b = safeParse(t);
      if (b?.source_id) preexisting.set(b.source_id, Number(b.preexisting_bytes) || 0);
    }
  }
  const index = indexTranscript(lines);

  let matched = 0;
  const rows: CallRow[] = [];
  const rowOf = new Map<string, CallRow>();
  for (const h of hookCalls) {
    const id = h.tool_use_id!;
    const use = index.uses.get(id);
    const row: CallRow = { tool_use_id: id, tool_name: h.tool_name, hook_seq: h.seq, transcript_seq: use?.ref.seq ?? null, status: "match" };
    rows.push(row);
    rowOf.set(id, row);
    if (!use) {
      row.status = "not_in_transcript";
      problems.push(`call ${id} (${h.tool_name}) was reported to the hooks but is not in the transcript`);
      continue;
    }
    const frame = safeParse(textOf(sent.get(h.seq) ?? ({} as EvidenceItem)) ?? "") as HookEvent | undefined;
    const p = frame ? pairOne(id, frame, use, index.results.get(id)) : undefined;
    if (use.name !== h.tool_name || p?.verdict === "mismatch") {
      const what = Object.entries(p?.checks ?? {}).filter(([, v]) => v === "mismatch").map(([k]) => k);
      problems.push(`call ${id} (${h.tool_name}): hook event and transcript disagree on ${what.join(", ") || "name"}`);
      row.status = "mismatch";
      row.detail = `differs: ${what.join(", ") || "name"}`;
      continue;
    }
    matched++;
  }

  const lastBySource = new Map<string, { offset: number; id: string }>();
  for (const h of hookCalls) {
    const ref = index.uses.get(h.tool_use_id!)?.ref;
    if (!ref?.source_id || typeof ref.offset !== "number") continue;
    const prev = lastBySource.get(ref.source_id);
    if (prev && ref.offset < prev.offset) {
      problems.push(`calls ${prev.id} and ${h.tool_use_id} are in a different order in the transcript than in the hook record`);
      const row = rowOf.get(h.tool_use_id!)!;
      if (row.status === "match") {
        row.status = "out_of_order";
        row.detail = `appears before ${prev.id} in the transcript`;
      }
    }
    lastBySource.set(ref.source_id, { offset: ref.offset, id: h.tool_use_id! });
  }

  const hookIds = new Set(hookCalls.map((h) => h.tool_use_id));
  let allowed = 0;
  for (const use of index.uses.values()) {
    if (hookIds.has(use.id)) continue;
    const before = use.ref.source_id !== undefined && (use.ref.offset ?? 0) < (preexisting.get(use.ref.source_id) ?? 0);
    const result = index.results.get(use.id);
    const why = before ? "written before recording began" : !result ? "no result yet" : result.is_error ? "rejected before running" : undefined;
    rows.push({ tool_use_id: use.id, tool_name: use.name, hook_seq: null, transcript_seq: use.ref.seq ?? null, status: why ? "no_hook_allowed" : "no_hook", detail: why });
    if (why) allowed++;
    else problems.push(`call ${use.id} (${use.name}) is in the transcript but no hook saw it run`);
  }

  const cited = ev.anchors.map((id) => {
    const h = hookCalls.find((c) => c.tool_use_id === id);
    return { tool_use_id: id, tool_name: h?.tool_name ?? index.uses.get(id)?.name, failed: h?.event === "PostToolUseFailure" || index.results.get(id)?.is_error === true };
  });
  return { ok: problems.length === 0, problems, calls: { hook_events: hookCalls.length, transcript: index.uses.size, matched, transcript_only_allowed: allowed }, cited, rows };
}
