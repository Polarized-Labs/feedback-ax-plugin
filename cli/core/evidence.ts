// Verifying a report's evidence against what was received live. One verification, two parts.
// The server runs it against the commits it received live for the report's session_id;
// `feedbackax verify --bundle` runs the same code against the commits in the local log.
//
// hashes:     starting from head_before (or genesis for v:2), every item in seq_from..seq_to
//             hashes to the item_hash that arrived live for that seq, no seq in the range is
//             missing, and head_before joins the live chain at seq_from - 1.
// tool_calls: inside the report's range, the tool calls Claude Code reported to the hooks and
//             the tool calls in the transcript are the same calls (by tool_use_id), in the same
//             order, with the same tool and input.
import { fold, type Heads } from "./chain.ts";
import { anomalyItemHash, eventItemHash, fromHex, hex, lineItemHash } from "./hash.ts";
import { indexTranscript, pairOne, safeParse, type HookEvent } from "./pairing.ts";
import type { Commit, CommitItem, Evidence, EvidenceItem, EvidenceScope } from "./types.ts";

export type LiveCommit = Commit & { received_at?: string; server_late?: boolean };
export type StoredEvidenceMeta = { item_hash: string; kind: string };

const TOOL_EVENTS = new Set(["PostToolUse", "PostToolUseFailure"]);
const listSeqs = (seqs: number[]) =>
  seqs.length > 8 ? `${seqs.slice(0, 8).join(", ")} and ${seqs.length - 8} more` : seqs.join(", ");

export function evidenceRange(ev: Evidence): { seqFrom: number; seqTo: number; scope: EvidenceScope } {
  const maxItemSeq = ev.items.reduce((m, i) => Math.max(m, i.seq), 0);
  if (ev.v === 3 && typeof ev.seq_from === "number" && typeof ev.seq_to === "number") {
    return { seqFrom: ev.seq_from, seqTo: ev.seq_to, scope: ev.scope ?? "turn" };
  }
  return { seqFrom: 1, seqTo: maxItemSeq, scope: ev.scope ?? "session" };
}

/**
 * Compute both chain heads immediately after `targetSeq` directly from the live commits.
 * Returns genesis heads when `targetSeq === 0`, or null if no live commit covers `targetSeq`.
 */
export function liveHeadsAt(allLive: LiveCommit[], targetSeq: number): Heads | null {
  if (allLive.length === 0) return null;
  const sorted = [...allLive].sort((a, b) => a.seq_from - b.seq_from || a.seq_to - b.seq_to);
  if (targetSeq === 0) {
    return { event: sorted[0].genesis, transcript: sorted[0].genesis };
  }
  const hit = sorted.find((c) => c.seq_from <= targetSeq && targetSeq <= c.seq_to);
  if (!hit) return null;
  if (hit.seq_to === targetSeq) {
    return { event: hit.event_head, transcript: hit.transcript_head };
  }
  const prefixItems = hit.items.filter((i) => i.seq <= targetSeq);
  return fold({ event: hit.prev_event_head, transcript: hit.prev_transcript_head }, prefixItems);
}

/**
 * A report covers `[seq_from, seq_to]` (or `1..max` for v:2). Keep only the live commits
 * overlapping that range; `seq_to` must be the end of a live commit.
 */
export function inScope(ev: Evidence, allLive: LiveCommit[]) {
  const { seqFrom, seqTo, scope } = evidenceRange(ev);
  const live = allLive.filter((c) => c.seq_to >= seqFrom && c.seq_from <= seqTo);
  const lastItemSeq = ev.items.reduce((m, i) => Math.max(m, i.seq), 0);
  const end = ev.items.length ? Math.min(seqTo, lastItemSeq) : seqTo;
  return {
    seqFrom,
    seqTo,
    end,
    scope,
    live,
    endsOnCommit:
      allLive.some((c) => c.seq_to === seqTo) &&
      (ev.items.length === 0 || allLive.some((c) => c.seq_to === lastItemSeq)),
  };
}

/** Every item the live commits recorded, by seq, plus whether it came in a late (report-time) commit. */
export function committedItems(live: LiveCommit[], seqFrom = 1, seqTo = Number.POSITIVE_INFINITY) {
  const bySeq = new Map<number, { item: CommitItem; late: boolean }>();
  for (const c of live) {
    const late = c.late === true || c.server_late === true;
    for (const it of c.items) {
      if (it.seq >= seqFrom && it.seq <= seqTo) {
        bySeq.set(it.seq, { item: it, late });
      }
    }
  }
  return bySeq;
}

/** Hash an evidence item's text again, using the event name / file position recorded live. */
export function rehash(text: string, c: CommitItem): string | null {
  const bytes = Buffer.from(text, "utf8");
  if (c.kind === "event" && c.event) return hex(eventItemHash(c.event, bytes));
  if (c.kind === "line" && c.source_id && typeof c.offset === "number") {
    return hex(lineItemHash(fromHex(c.source_id), c.offset, bytes));
  }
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
  seq_from: number;
  last_seq: number;
  items: { total: number; rehashed: number; redacted: number; omitted: number; reused?: number };
};

/** hashes: was every item in `[seq_from, seq_to]` recorded, in this exact form, while the session ran? */
export function checkHashes(
  ev: Evidence,
  allLive: LiveCommit[],
  existingServerItems?: Map<number, StoredEvidenceMeta>,
): HashesResult {
  const problems: string[] = [];
  const { live, seqFrom, seqTo, end, endsOnCommit } = inScope(ev, allLive);
  const counts = { total: ev.items.length, rehashed: 0, redacted: 0, omitted: 0, reused: 0 };
  if (allLive.length === 0) {
    return {
      ok: false,
      problems: ["no commits were received for this session"],
      live_commits: 0,
      seq_from: seqFrom,
      last_seq: 0,
      items: counts,
    };
  }
  if (seqFrom < 1 || seqTo < seqFrom) {
    problems.push(`invalid evidence range ${seqFrom}..${seqTo}`);
  }
  if (allLive.length && ev.items.length && !endsOnCommit) {
    problems.push(`the evidence ends at seq ${end}, which is not the end of any commit received live`);
  }

  // Range join check: confirm `head_before` equals the live chain heads at `seq_from - 1`.
  if (ev.v === 3 || ev.head_before !== undefined) {
    const expectedBefore = liveHeadsAt(allLive, seqFrom - 1);
    if (
      !ev.head_before ||
      !expectedBefore ||
      ev.head_before.event !== expectedBefore.event ||
      ev.head_before.transcript !== expectedBefore.transcript
    ) {
      problems.push("range does not join the live chain");
    }
  }

  const committed = committedItems(live, seqFrom, seqTo);
  const lastSeq = [...committed.keys()].reduce((m, s) => Math.max(m, s), 0);
  const sent = new Map(ev.items.map((i) => [i.seq, i]));

  const missing: number[] = [];
  if (lastSeq >= seqFrom) {
    for (let s = seqFrom; s <= lastSeq; s++) {
      if (!sent.has(s)) missing.push(s);
    }
  }
  if (missing.length) problems.push(`seq ${listSeqs(missing)} recorded live but missing from the evidence`);

  const notCommitted: number[] = [];
  const hashDiffers: number[] = [];
  const textDiffers: number[] = [];
  const goneFromFile: number[] = [];
  const missingOnServer: number[] = [];

  for (const it of ev.items) {
    if (it.seq < seqFrom || it.seq > seqTo) {
      notCommitted.push(it.seq);
      continue;
    }
    const c = committed.get(it.seq);
    if (!c) {
      notCommitted.push(it.seq);
      continue;
    }
    if (c.item.item_hash !== it.item_hash || c.item.kind !== it.kind) hashDiffers.push(it.seq);

    if (it.already_on_server) {
      if (existingServerItems) {
        const stored = existingServerItems.get(it.seq);
        if (!stored || stored.item_hash !== it.item_hash || stored.kind !== it.kind) {
          missingOnServer.push(it.seq);
        }
      }
      counts.reused++;
    } else if (it.raw !== undefined) {
      if (rehash(it.raw, c.item) === c.item.item_hash) counts.rehashed++;
      else textDiffers.push(it.seq);
    } else if (it.redacted_text !== undefined) {
      counts.redacted++;
    } else {
      counts.omitted++;
      if (it.omitted?.reason === "not_in_transcript") goneFromFile.push(it.seq);
    }
  }

  // Also fold from head_before across the range to verify continuous chain heads through seq_to.
  if (ev.head_before && endsOnCommit && missing.length === 0 && hashDiffers.length === 0 && notCommitted.length === 0) {
    const ordered: { chain: CommitItem["chain"]; item_hash: string }[] = [];
    for (let s = seqFrom; s <= seqTo; s++) {
      const c = committed.get(s);
      const it = sent.get(s);
      if (c && it) ordered.push({ chain: c.item.chain, item_hash: it.item_hash });
    }
    const folded = fold(ev.head_before, ordered);
    const expectedEnd = liveHeadsAt(allLive, seqTo);
    if (!expectedEnd || folded.event !== expectedEnd.event || folded.transcript !== expectedEnd.transcript) {
      problems.push("range does not join the live chain");
    }
  }

  if (notCommitted.length && endsOnCommit) problems.push(`seq ${listSeqs(notCommitted)} in the evidence but never recorded live`);
  if (hashDiffers.length) problems.push(`seq ${listSeqs(hashDiffers)}: hash differs from the one received live`);
  if (textDiffers.length) problems.push(`seq ${listSeqs(textDiffers)}: text does not hash to what was recorded live (edited after the fact)`);
  if (goneFromFile.length) problems.push(`seq ${listSeqs(goneFromFile)}: line is no longer in the transcript file`);
  if (missingOnServer.length) problems.push(`seq ${listSeqs(missingOnServer)}: marked already_on_server but missing or mismatched in session_evidence`);

  // Cited anchors must fall inside [seq_from, seq_to] and have been recorded live (not late).
  for (const id of ev.anchors) {
    const hook = [...committed.values()].find(
      ({ item }) => item.kind === "event" && item.tool_use_id === id && TOOL_EVENTS.has(item.event ?? ""),
    );
    if (!hook) problems.push(`cited call ${id} is not in the record`);
    else if (hook.late) problems.push(`cited call ${id} was only recorded at report time`);
  }

  return { ok: problems.length === 0, problems, live_commits: live.length, seq_from: seqFrom, last_seq: lastSeq, items: counts };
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

/** hashes, one row per seq inside the report's range: the live hash, the report's text, and whether they match. */
export function matchRows(ev: Evidence, allLive: LiveCommit[], textCap = 4000): ItemRow[] {
  const { live, seqFrom, seqTo } = inScope(ev, allLive);
  const committed = committedItems(live, seqFrom, seqTo);
  const receivedAt = new Map<number, string | undefined>();
  for (const c of live) {
    for (const it of c.items) {
      if (it.seq >= seqFrom && it.seq <= seqTo) receivedAt.set(it.seq, c.received_at);
    }
  }
  const sent = new Map(ev.items.map((i) => [i.seq, i]));
  const seqs = [...new Set([...committed.keys(), ...sent.keys()])].sort((a, b) => a - b);
  return seqs.map((seq) => {
    const c = committed.get(seq);
    const it = sent.get(seq);
    const text = it ? (it.raw ?? it.redacted_text ?? null) : null;
    let label =
      c?.item.kind === "event"
        ? `${c.item.event ?? "event"}${c.item.tool_name ? " " + c.item.tool_name : ""}`
        : c?.item.kind === "anomaly"
          ? `anomaly ${c.item.anomaly ?? ""}`
          : "line";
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
      text:
        text === null
          ? null
          : text.length > textCap
            ? text.slice(0, textCap) + ` … [${text.length - textCap} more chars]`
            : text,
      note: it?.omitted
        ? `${it.omitted.reason}, ${it.omitted.size} bytes`
        : it?.redaction_manifest?.length
          ? it.redaction_manifest.map((m) => m.rule_id).join(", ")
          : undefined,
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

/** tool_calls: inside `[seq_from, seq_to]`, do hook events and transcript lines describe the same calls in the same order? */
export function checkToolCalls(ev: Evidence, allLive: LiveCommit[]): ToolCallsResult {
  const problems: string[] = [];
  const { live, seqFrom, seqTo } = inScope(ev, allLive);
  const committed = committedItems(live, seqFrom, seqTo);
  const sent = new Map(ev.items.map((i) => [i.seq, i]));

  // All hook tool_use_ids seen anywhere in the session outside the range (so boundary transcript lines aren't falsely flagged).
  const outOfRangeHookIds = new Set<string>();
  for (const c of allLive) {
    for (const it of c.items) {
      if ((it.seq < seqFrom || it.seq > seqTo) && it.kind === "event" && it.tool_use_id && TOOL_EVENTS.has(it.event ?? "")) {
        outOfRangeHookIds.add(it.tool_use_id);
      }
    }
  }

  // Tool calls as the hooks saw them inside [seq_from, seq_to], in order.
  const hookCalls = [...committed.values()]
    .map(({ item }) => item)
    .filter((i) => i.kind === "event" && i.tool_use_id && TOOL_EVENTS.has(i.event ?? ""))
    .sort((a, b) => a.seq - b.seq);

  // Tool calls as the transcript shows them inside [seq_from, seq_to].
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

  // 1. Every hook call in range is in the transcript, with the same tool, input and error.
  let matched = 0;
  const rows: CallRow[] = [];
  const rowOf = new Map<string, CallRow>();
  for (const h of hookCalls) {
    const id = h.tool_use_id!;
    const use = index.uses.get(id);
    const row: CallRow = {
      tool_use_id: id,
      tool_name: h.tool_name,
      hook_seq: h.seq,
      transcript_seq: use?.ref.seq ?? null,
      status: "match",
    };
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
      const what = Object.entries(p?.checks ?? {})
        .filter(([, v]) => v === "mismatch")
        .map(([k]) => k);
      problems.push(`call ${id} (${h.tool_name}): hook event and transcript disagree on ${what.join(", ") || "name"}`);
      row.status = "mismatch";
      row.detail = `differs: ${what.join(", ") || "name"}`;
      continue;
    }
    matched++;
  }

  // 2. Same order within each transcript file.
  // Partition top-level calls from nested REPL-spawned calls (`repl_*`): in Claude Code 2.1.340+,
  // child `repl_*` calls complete (and fire PostToolUse) before their enclosing `REPL`/`Poll`
  // parent finishes, even though the parent appeared earlier in the transcript.
  const lastByLane = new Map<string, { offset: number; id: string }>();
  for (const h of hookCalls) {
    const ref = index.uses.get(h.tool_use_id!)?.ref;
    if (!ref?.source_id || typeof ref.offset !== "number") continue;
    const lane = `${ref.source_id}:${h.tool_use_id!.startsWith("repl_") ? "repl" : "top"}`;
    const prev = lastByLane.get(lane);
    if (prev && ref.offset < prev.offset) {
      problems.push(`calls ${prev.id} and ${h.tool_use_id} are in a different order in the transcript than in the hook record`);
      const row = rowOf.get(h.tool_use_id!)!;
      if (row.status === "match") {
        row.status = "out_of_order";
        row.detail = `appears before ${prev.id} in the transcript`;
      }
    }
    lastByLane.set(lane, { offset: ref.offset, id: h.tool_use_id! });
  }

  // 3. Every call in the transcript inside the range that ran was also seen by a hook
  //    (ignoring calls whose hook lives outside this slice).
  const hookIds = new Set(hookCalls.map((h) => h.tool_use_id));
  let allowed = 0;
  for (const use of index.uses.values()) {
    if (hookIds.has(use.id)) continue;
    if (outOfRangeHookIds.has(use.id)) continue;
    const before = use.ref.source_id !== undefined && (use.ref.offset ?? 0) < (preexisting.get(use.ref.source_id) ?? 0);
    const result = index.results.get(use.id);
    const why = before
      ? "written before recording began"
      : !result
        ? "no result yet"
        : result.is_error
          ? "rejected before running"
          : undefined;
    rows.push({
      tool_use_id: use.id,
      tool_name: use.name,
      hook_seq: null,
      transcript_seq: use.ref.seq ?? null,
      status: why ? "no_hook_allowed" : "no_hook",
      detail: why,
    });
    if (why) allowed++;
    else problems.push(`call ${use.id} (${use.name}) is in the transcript but no hook saw it run`);
  }

  // 4. Every cited anchor must have a hook inside the range.
  for (const id of ev.anchors) {
    if (!hookIds.has(id)) {
      problems.push(`cited call ${id} is outside the evidence range`);
    }
  }

  const cited = ev.anchors.map((id) => {
    const h = hookCalls.find((c) => c.tool_use_id === id);
    return {
      tool_use_id: id,
      tool_name: h?.tool_name ?? index.uses.get(id)?.name,
      failed: h?.event === "PostToolUseFailure" || index.results.get(id)?.is_error === true,
    };
  });
  return {
    ok: problems.length === 0,
    problems,
    calls: { hook_events: hookCalls.length, transcript: index.uses.size, matched, transcript_only_allowed: allowed },
    cited,
    rows,
  };
}
