import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { join } from "node:path";
import { checkHashes, checkToolCalls } from "../core/evidence.ts";
import { jcs } from "../core/jcs.ts";
import { indexTranscript, normWs, safeParse, type HookEvent } from "../core/pairing.ts";
import type { Commit, Evidence, EvidenceItem, EvidenceScope } from "../core/types.ts";
import { commandVerb } from "./hook.ts";
import { hmacKey } from "./keys.ts";
import { readChain, readCommits, readFrames, type Frame } from "./logs.ts";
import { ensureDir, home, loadConfig, validateEndpointUrl, writeAtomic } from "./paths.ts";
import { Redactor, type StructuralContext } from "./redact.ts";
import { findSessionByToolUseId, ingest, loadState, markReported, sessionFiles, type ChainRecord } from "./session.ts";
import { drainOnce, fetchKnownSeqs, postJson } from "./uploader.ts";
import { fileLines } from "./verify.ts";

const ITEM_CAP = 256 * 1024;
const BUNDLE_CAP = 5 * 1024 * 1024;
const CALL_LINES_BEFORE = 10;
const CALL_LINES_AFTER = 5;
const TOOL_EVENTS = new Set(["PostToolUse", "PostToolUseFailure"]);

export type ReportFields = {
  product: string;
  type: string;
  summary: string;
  details?: string;
  operation?: string;
  error?: string;
  agent?: string;
  tool_use_id?: string;
};

export type CreateProductSpec = {
  name: string;
  url: string;
  identifiers?: string[];
};

export type ReportOptions = {
  session?: string;
  toolUseIds: string[];
  lastFailures?: number;
  scope?: EvidenceScope;
  fields: Partial<ReportFields>;
  createProduct?: Partial<CreateProductSpec>;
  noSweep?: boolean;
  noEvidence?: boolean;
};

export type Bundle = {
  report: ReportFields;
  create_product?: CreateProductSpec;
  evidence: Evidence | null;
  preview: Record<string, unknown>;
};

function normalizeCreateProduct(spec: Partial<CreateProductSpec> | undefined, productField: string): CreateProductSpec | undefined {
  const rawUrl = spec?.url?.trim();
  if (!rawUrl || /^prd_[a-z0-9]+$/i.test(productField.trim())) return undefined;
  const checked = validateEndpointUrl(rawUrl);
  if (!checked.ok) throw new Error(`--product-url ${checked.reason}`);
  const name = (spec?.name?.trim() || productField.trim());
  if (!name) throw new Error("--product or --product-name is required when --product-url is set");
  const ids = [...new Set([...(spec?.identifiers ?? []), productField].map((s) => s.trim()).filter(Boolean))];
  return {
    name,
    url: checked.url,
    ...(ids.length > 0 ? { identifiers: ids } : {}),
  };
}

const isOwn = (h: any) => typeof h?.tool_input?.command === "string" && /\b(feedbackax|fx\.sh)\b/.test(h.tool_input.command);

function resolveSessionId(o: ReportOptions): string {
  for (const id of o.toolUseIds) {
    const owner = findSessionByToolUseId(id);
    if (owner) return owner;
  }
  if (o.session) return o.session;
  throw new Error("no session specified and none matched the provided --tool-use-id");
}

function headsBefore(seqFrom: number, genesis: string, chain: ChainRecord[]): { event: string; transcript: string } {
  let event = genesis;
  let transcript = genesis;
  for (const rec of chain) {
    if (rec.seq >= seqFrom) break;
    if (rec.chain === "event") event = rec.head;
    else transcript = rec.head;
  }
  return { event, transcript };
}

function selectEvidenceRange(
  scope: EvidenceScope,
  anchors: string[],
  chain: ChainRecord[],
  hooks: { fr: Frame; h: HookEvent & { prompt_id?: string } }[],
  commits: Commit[],
  lastCommitted: number,
  useSeqByToolId: Map<string, number>,
  resultSeqByToolId: Map<string, number>,
): { seqFrom: number; seqTo: number; turnNumber: number | null } {
  const snapToCommitEnd = (target: number) => {
    const sorted = [...commits].sort((a, b) => a.seq_to - b.seq_to);
    const hit = sorted.find((c) => c.seq_to >= target);
    return hit ? hit.seq_to : lastCommitted;
  };

  if (scope === "session" || lastCommitted === 0) {
    return { seqFrom: 1, seqTo: lastCommitted, turnNumber: null };
  }

  const inRangeHooks = hooks.filter(({ fr }) => fr.seq <= lastCommitted);
  const anchorHooks = inRangeHooks.filter(
    ({ h }) => h.tool_use_id && anchors.includes(h.tool_use_id) && TOOL_EVENTS.has(h.hook_event_name ?? ""),
  );

  let seqFrom = lastCommitted;
  let seqTo = 1;
  let turnNumber: number | null = null;

  if (scope === "call") {
    const anchorSeqs: number[] = [];
    for (const { fr, h } of anchorHooks) {
      anchorSeqs.push(fr.seq);
      const u = h.tool_use_id ? useSeqByToolId.get(h.tool_use_id) : undefined;
      const r = h.tool_use_id ? resultSeqByToolId.get(h.tool_use_id) : undefined;
      if (u !== undefined) anchorSeqs.push(u);
      if (r !== undefined) anchorSeqs.push(r);
    }
    if (anchorSeqs.length === 0) {
      return { seqFrom: 1, seqTo: lastCommitted, turnNumber: null };
    }
    const minAnchor = Math.min(...anchorSeqs);
    const maxAnchor = Math.max(...anchorSeqs);
    const lineSeqs = chain.filter((r) => r.seq <= lastCommitted && r.kind === "line").map((r) => r.seq);

    const linesBefore = lineSeqs.filter((s) => s < minAnchor);
    const linesAfter = lineSeqs.filter((s) => s > maxAnchor);
    seqFrom = linesBefore.length > 0 ? linesBefore[Math.max(0, linesBefore.length - CALL_LINES_BEFORE)] : minAnchor;
    seqTo = linesAfter.length > 0 ? linesAfter[Math.min(linesAfter.length - 1, CALL_LINES_AFTER - 1)] : maxAnchor;
    seqFrom = Math.min(seqFrom, minAnchor);
    seqTo = snapToCommitEnd(Math.max(seqTo, maxAnchor));
  } else {
    // `turn` scope: from the UserPromptSubmit (or first hook carrying the anchor's prompt_id)
    // preceding each anchor to the Stop following it, inclusive. Union across anchors.
    const promptStarts = inRangeHooks
      .filter(({ h }) => h.hook_event_name === "UserPromptSubmit")
      .map(({ fr }) => fr.seq)
      .sort((a, b) => a - b);
    const stopSeqs = inRangeHooks
      .filter(({ h }) => h.hook_event_name === "Stop")
      .map(({ fr }) => fr.seq)
      .sort((a, b) => a - b);
    const firstSeqByPromptId = new Map<string, number>();
    for (const { fr, h } of inRangeHooks) {
      if (typeof h.prompt_id === "string" && h.prompt_id.length > 0) {
        const cur = firstSeqByPromptId.get(h.prompt_id);
        if (cur === undefined || fr.seq < cur) firstSeqByPromptId.set(h.prompt_id, fr.seq);
      }
    }

    if (anchorHooks.length === 0) {
      return { seqFrom: 1, seqTo: lastCommitted, turnNumber: 1 };
    }

    for (const { fr, h } of anchorHooks) {
      const aSeq = fr.seq;
      let start: number | undefined;
      if (typeof h.prompt_id === "string" && h.prompt_id.length > 0) {
        start = firstSeqByPromptId.get(h.prompt_id);
      }
      if (start === undefined) {
        const prevPrompt = [...promptStarts].reverse().find((s) => s <= aSeq);
        if (prevPrompt !== undefined) start = prevPrompt;
      }
      if (start === undefined) {
        const prevStop = [...stopSeqs].reverse().find((s) => s < aSeq);
        start = prevStop !== undefined ? prevStop + 1 : 1;
      }
      const useSeq = h.tool_use_id ? useSeqByToolId.get(h.tool_use_id) : undefined;
      if (useSeq !== undefined && useSeq < start) start = useSeq;

      const nextStop = stopSeqs.find((s) => s > aSeq);
      let end = nextStop ?? lastCommitted;
      const resSeq = h.tool_use_id ? resultSeqByToolId.get(h.tool_use_id) : undefined;
      end = Math.max(end, aSeq, resSeq ?? aSeq);

      seqFrom = Math.min(seqFrom, start);
      seqTo = Math.max(seqTo, end);
    }

    seqTo = snapToCommitEnd(seqTo);
    const promptsUpTo = promptStarts.filter((s) => s <= seqFrom).length;
    const stopsBefore = stopSeqs.filter((s) => s < seqFrom).length;
    turnNumber = Math.max(1, promptsUpTo || stopsBefore + 1);
  }

  // Ensure every hook call inside [seqFrom, seqTo] also includes its transcript tool_use line.
  for (const { fr, h } of inRangeHooks) {
    if (fr.seq >= seqFrom && fr.seq <= seqTo && h.tool_use_id && TOOL_EVENTS.has(h.hook_event_name ?? "")) {
      const u = useSeqByToolId.get(h.tool_use_id);
      if (u !== undefined && u < seqFrom) seqFrom = u;
    }
  }

  seqFrom = Math.max(1, Math.min(seqFrom, lastCommitted));
  seqTo = Math.max(seqFrom, Math.min(seqTo, lastCommitted));
  return { seqFrom, seqTo, turnNumber };
}

/**
 * Replaces items the server already holds in `session_evidence` with hash-only `already_on_server` markers.
 */
export function stripKnownSeqs(evidence: Evidence, knownSeqs: Iterable<number>): Evidence {
  const known = new Set(knownSeqs);
  if (known.size === 0) return evidence;
  return {
    ...evidence,
    items: evidence.items.map((it) =>
      known.has(it.seq) ? { seq: it.seq, kind: it.kind, item_hash: it.item_hash, already_on_server: true } : it,
    ),
  };
}

const HOUSEKEEPING_CMDS = new Set([
  "kill", "pkill", "killall", "rm", "rmdir", "cd", "ls", "pwd", "cat", "head",
  "tail", "echo", "printf", "mkdir", "touch", "cp", "mv", "true", "false",
  "sleep", "test", "[", "which", "ps", "lsof", "ss", "netstat", "fuser",
]);
const PRODUCT_STOP_WORDS = new Set(["cli", "sdk", "api", "app", "tool", "the", "and", "for", "with"]);

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function selectDefaultAnchors(
  hooks: { fr: Frame; h: HookEvent & { prompt_id?: string } }[],
  o: ReportOptions,
  createProduct?: CreateProductSpec,
): string[] {
  const candidates = hooks.filter(
    ({ h }) => TOOL_EVENTS.has(h.hook_event_name ?? "") && Boolean(h.tool_use_id) && !isOwn(h),
  );
  if (candidates.length === 0) return [];

  const fails = candidates.filter(({ h }) => h.hook_event_name === "PostToolUseFailure");
  if (o.lastFailures !== undefined) {
    return fails.slice(-Math.max(1, o.lastFailures)).map(({ h }) => h.tool_use_id!);
  }

  const cmdOf = (h: HookEvent) => (typeof (h.tool_input as any)?.command === "string" ? ((h.tool_input as any).command as string) : "");
  const binOf = (h: HookEvent) => {
    const cmd = cmdOf(h);
    if (!cmd) return (h.tool_name ?? "").toLowerCase();
    const verb = commandVerb(cmd, typeof h.error === "string" ? h.error : undefined);
    const parts = verb.split(/\s+/);
    return (parts[0] === "npx" || parts[0] === "bunx" || parts[0] === "uvx" || parts[0] === "pnpx" ? parts[1] ?? parts[0] : parts[0]).toLowerCase();
  };
  const isHousekeeping = (h: HookEvent) => h.tool_name === "Bash" && HOUSEKEEPING_CMDS.has(binOf(h));
  const pickLatest = (list: typeof candidates): string[] => {
    if (list.length === 0) return [];
    const failedMatches = list.filter(({ h }) => h.hook_event_name === "PostToolUseFailure");
    const chosen = failedMatches.length > 0 ? failedMatches[failedMatches.length - 1] : list[list.length - 1];
    return [chosen.h.tool_use_id!];
  };

  // Priority 1: match --operation explicitly (exact substring first, then command/tool verb).
  const op = normWs(o.fields.operation ?? "");
  if (op.length >= 2) {
    const opLower = op.toLowerCase();
    const exact = candidates.filter(({ h }) => {
      const c = normWs(cmdOf(h)).toLowerCase();
      if (c.length >= 3 && (c.includes(opLower) || opLower.includes(c))) return true;
      return (h.tool_name ?? "").toLowerCase() === opLower;
    });
    if (exact.length > 0) return pickLatest(exact);

    const opVerb = commandVerb(op);
    const opTokens = opVerb
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length >= 2 && !HOUSEKEEPING_CMDS.has(t) && !["npx", "bunx", "uvx", "pnpx", "npm", "pnpm", "yarn"].includes(t));
    if (opTokens.length > 0) {
      const verbMatches = candidates.filter(({ h }) => {
        if (isHousekeeping(h)) return false;
        const hay = `${cmdOf(h)} ${h.tool_name ?? ""}`.toLowerCase();
        return opTokens.some((tok) => new RegExp(`(?:^|[\\s/'":._-])${escapeRegExp(tok)}(?:$|[\\s/'":._-])`).test(hay));
      });
      if (verbMatches.length > 0) return pickLatest(verbMatches);
    }
  }

  // Priority 2: match --error snippet or --product / product identifiers.
  const errLine = normWs((o.fields.error ?? "").split("\n").find((l) => l.trim().length >= 8) ?? "");
  if (errLine.length >= 8) {
    const snippet = errLine.slice(0, 80).toLowerCase();
    const errMatches = candidates.filter(({ h }) => {
      if (isHousekeeping(h)) return false;
      const errText = normWs(typeof h.error === "string" ? h.error : JSON.stringify(h.tool_response ?? "")).toLowerCase();
      return errText.includes(snippet);
    });
    if (errMatches.length > 0) return pickLatest(errMatches);
  }

  const productRaw = [
    o.fields.product && !/^prd_[a-z0-9]+$/i.test(o.fields.product.trim()) ? o.fields.product : "",
    createProduct?.name ?? "",
    ...(createProduct?.identifiers ?? []),
  ]
    .join(" ")
    .toLowerCase();
  const productTokens = [...new Set(productRaw.split(/[\s/@:_()\[\]{}'"]+/).filter((t) => t.length >= 2 && !PRODUCT_STOP_WORDS.has(t) && !HOUSEKEEPING_CMDS.has(t)))];
  if (productTokens.length > 0) {
    const prodMatches = candidates.filter(({ h }) => {
      if (isHousekeeping(h)) return false;
      const hay = `${cmdOf(h)} ${h.tool_name ?? ""}`.toLowerCase();
      return productTokens.some((tok) => new RegExp(`(?:^|[\\s/'":._-])${escapeRegExp(tok)}(?:$|[\\s/'":._-])`).test(hay));
    });
    if (prodMatches.length > 0) return pickLatest(prodMatches);
  }

  // Priority 3: latest non-housekeeping failure (never let `kill $PID` shadow the real tool failure).
  if (fails.length > 0) {
    const realFails = fails.filter(({ h }) => !isHousekeeping(h));
    const chosen = realFails.length > 0 ? realFails[realFails.length - 1] : fails[fails.length - 1];
    return [chosen.h.tool_use_id!];
  }

  // Priority 4: silent-friction fallback to latest non-housekeeping Bash/MCP PostToolUse call.
  const uses = candidates.filter(({ h }) => h.hook_event_name === "PostToolUse");
  const external = uses.filter(
    ({ h }) => (h.tool_name === "Bash" && !isHousekeeping(h)) || (typeof h.tool_name === "string" && h.tool_name.startsWith("mcp__")),
  );
  const pool = external.length > 0 ? external : uses;
  return pool.length > 0 ? [pool[pool.length - 1].h.tool_use_id!] : [];
}

export function buildBundle(o: ReportOptions): Bundle {
  const productVal = o.fields.product?.trim() || o.createProduct?.name?.trim() || "";
  const createProduct = normalizeCreateProduct(o.createProduct, productVal);

  if (o.noEvidence) {
    const red = new Redactor(hmacKey());
    const scrub = (s: string | undefined) => (s === undefined ? undefined : red.scrub(s, "report", []));
    const report: ReportFields = {
      product: productVal,
      type: o.fields.type ?? "bug",
      summary: scrub(o.fields.summary) ?? "",
      details: scrub(o.fields.details),
      operation: scrub(o.fields.operation),
      error: scrub(o.fields.error),
      agent: o.fields.agent ?? "claude-code (feedbackax)",
    };
    return {
      report,
      ...(createProduct ? { create_product: createProduct } : {}),
      evidence: null,
      preview: {
        session: o.session ?? null,
        cited: [],
        no_evidence: true,
        local_checks: { ok: true, problems: [] },
      },
    };
  }

  const sid = resolveSessionId(o);
  if (!loadState(sid)) throw new Error(`no recorded session ${sid} in ${home()}`);
  if (!o.noSweep) ingest({ sessionId: sid, producer: "report", late: true });
  const st = loadState(sid)!;
  const f = sessionFiles(sid);
  const chain = readChain(f.chain);
  const commits = readCommits(f.commits);
  const { frames } = readFrames(f.events);
  const frameBySeq = new Map(frames.map((fr) => [fr.seq, fr]));
  const hooks = frames.map((fr) => ({ fr, h: (safeParse(fr.raw.toString("utf8")) ?? {}) as HookEvent & { prompt_id?: string } }));

  let anchors = [...o.toolUseIds];
  if (anchors.length === 0) {
    anchors = selectDefaultAnchors(hooks, o, createProduct);
  }
  anchors = [...new Set(anchors)];
  if (anchors.length === 0) throw new Error("no anchors: pass --tool-use-id, or there are no recorded tool calls in this session");

  const lineText = new Map<string, string>();
  for (const [sourceId, src] of Object.entries(st.sources)) {
    for (const l of fileLines(src.path)) lineText.set(`${sourceId}:${l.offset}`, l.text);
  }
  const tool = indexTranscript(
    chain
      .filter((r) => r.kind === "line")
      .map((r) => ({ text: lineText.get(`${r.source_id}:${r.offset}`) ?? "", ref: { seq: r.seq } })),
  );
  const useSeqByToolId = new Map<string, number>();
  for (const [id, u] of tool.uses.entries()) if (u.ref.seq !== undefined) useSeqByToolId.set(id, u.ref.seq);
  const resultSeqByToolId = new Map<string, number>();
  for (const [id, res] of tool.results.entries()) if (res.ref.seq !== undefined) resultSeqByToolId.set(id, res.ref.seq);

  const ctx: StructuralContext = {
    toolNameOf: (id) => tool.uses.get(id)?.name,
    commandOf: (id) => {
      const inp = tool.uses.get(id)?.input as { command?: unknown } | undefined;
      return typeof inp?.command === "string" ? inp.command : undefined;
    },
    inputOf: (id) => tool.uses.get(id)?.input,
  };

  const red = new Redactor(hmacKey());
  for (const fr of frames) red.prime(fr.raw.toString("utf8"), ctx);
  for (const t of lineText.values()) red.prime(t, ctx);

  const lastCommitted = commits.reduce((m, c) => Math.max(m, c.seq_to), 0);
  const scope: EvidenceScope = o.scope ?? "turn";
  const { seqFrom, seqTo, turnNumber } = selectEvidenceRange(
    scope,
    anchors,
    chain,
    hooks,
    commits,
    lastCommitted,
    useSeqByToolId,
    resultSeqByToolId,
  );
  const headBefore = headsBefore(seqFrom, st.genesis, chain);

  const items: EvidenceItem[] = [];
  const counts: Record<string, number> = {};
  const bump = (k: string) => (counts[k] = (counts[k] ?? 0) + 1);

  for (const rec of chain) {
    if (rec.seq < seqFrom || rec.seq > seqTo) continue;
    const it: EvidenceItem = { seq: rec.seq, kind: rec.kind, item_hash: rec.item_hash };
    items.push(it);
    let raw: string | undefined;
    let original: Buffer | undefined;
    if (rec.kind === "event") {
      const fr = frameBySeq.get(rec.seq);
      if (fr) {
        original = fr.raw;
        raw = fr.raw.toString("utf8");
      }
    } else if (rec.kind === "line") {
      raw = lineText.get(`${rec.source_id}:${rec.offset}`);
      if (raw !== undefined) original = Buffer.from(raw, "utf8");
    } else {
      raw = jcs(rec.anomaly_body ?? {});
      original = Buffer.from(raw, "utf8");
    }
    if (raw === undefined) {
      it.omitted = { reason: rec.kind === "line" ? "not_in_transcript" : "not_in_event_log", size: rec.len ?? 0 };
      bump(`hash_only:${it.omitted.reason}`);
      continue;
    }
    const r =
      rec.kind === "anomaly"
        ? { text: raw, manifest: [], changed: false }
        : red.item(raw, rec.kind === "event" ? "hook_frame" : "transcript_line", ctx);
    for (const m of r.manifest) bump(m.rule_id);
    const roundTrips = Buffer.from(raw, "utf8").equals(original!);
    if ("dropped" in r && r.dropped) {
      it.omitted = { reason: r.dropped, size: Buffer.byteLength(raw) };
      bump(`hash_only:${r.dropped.split(":")[0]}`);
    } else if (!r.changed && roundTrips) {
      it.raw = raw;
    } else {
      it.redacted_text = r.text;
      it.redaction_manifest = r.manifest;
    }
    const size = Buffer.byteLength(it.raw ?? it.redacted_text ?? "");
    if (size > ITEM_CAP) {
      delete it.raw;
      delete it.redacted_text;
      delete it.redaction_manifest;
      it.omitted = { reason: "item_size_cap", size };
      bump("hash_only:item_size_cap");
    }
  }

  let total = items.reduce((n, i) => n + Buffer.byteLength(i.raw ?? i.redacted_text ?? ""), 0);
  for (const it of [...items].sort(
    (a, b) => Buffer.byteLength(b.raw ?? b.redacted_text ?? "") - Buffer.byteLength(a.raw ?? a.redacted_text ?? ""),
  )) {
    if (total <= BUNDLE_CAP) break;
    const sz = Buffer.byteLength(it.raw ?? it.redacted_text ?? "");
    delete it.raw;
    delete it.redacted_text;
    delete it.redaction_manifest;
    it.omitted = { reason: "bundle_size_cap", size: sz };
    bump("hash_only:bundle_size_cap");
    total -= sz;
  }

  const evidence: Evidence = {
    v: 3,
    session_id: st.session_id,
    anchors,
    scope,
    seq_from: seqFrom,
    seq_to: seqTo,
    head_before: headBefore,
    items,
  };

  const first = hooks.find(({ h }) => h.tool_use_id === anchors[0] && h.hook_event_name?.startsWith("PostToolUse"))?.h;
  const scrub = (s: string | undefined) => (s === undefined ? undefined : red.scrub(s, "report", []));
  const firstCmd = typeof (first?.tool_input as any)?.command === "string" ? (first!.tool_input as any).command : first?.tool_name;
  const report: ReportFields = {
    product: productVal,
    type: o.fields.type ?? "bug",
    summary: scrub(o.fields.summary) ?? "",
    details: scrub(o.fields.details),
    operation: scrub(o.fields.operation ?? firstCmd),
    error: scrub(o.fields.error ?? first?.error?.slice(0, 2000)),
    agent: o.fields.agent ?? `claude-code${st.cc_version ? "/" + st.cc_version : ""} (feedbackax)`,
    tool_use_id: o.fields.tool_use_id ?? anchors[0],
  };

  const hashes = checkHashes(evidence, commits);
  const toolCalls = checkToolCalls(evidence, commits);
  const preview = {
    session: st.session_id,
    scope,
    seq_from: seqFrom,
    seq_to: seqTo,
    turn_number: turnNumber,
    cited: toolCalls.cited.map((c) => `${c.tool_use_id} ${c.tool_name ?? ""}${c.failed ? " (failed)" : ""}`),
    items: {
      total: items.length,
      hook_events: items.filter((i) => i.kind === "event").length,
      transcript_lines: items.filter((i) => i.kind === "line").length,
      original_text: items.filter((i) => i.raw !== undefined).length,
      redacted: items.filter((i) => i.redacted_text !== undefined).length,
      hash_only: items.filter((i) => i.omitted).length,
    },
    redactions: counts,
    commits: commits.length,
    bytes: Buffer.byteLength(JSON.stringify(evidence)),
    local_checks: { ok: hashes.ok && toolCalls.ok, problems: [...hashes.problems, ...toolCalls.problems] },
  };
  return { report, ...(createProduct ? { create_product: createProduct } : {}), evidence, preview };
}

export function previewText(b: Bundle, full = false, draftPath?: string): string {
  const r = b.report;
  const p = b.preview as any;
  const cfg = loadConfig();
  const productLine = b.create_product
    ? `${r.product || b.create_product.name} (new catalog entry on send: ${b.create_product.name}, ${b.create_product.url})`
    : r.product || "(missing: pass --product)";
  const out = [
    "feedback.ax report (not sent yet)",
    `  endpoint:  ${cfg.endpoint}`,
    `  product:   ${productLine}`,
    `  type:      ${r.type}`,
    `  summary:   ${r.summary || "(missing: pass --summary)"}`,
    `  operation: ${r.operation ?? ""}`,
    `  error:     ${(r.error ?? "").split("\n").slice(0, 3).join(" | ").slice(0, 300)}`,
  ];
  if (b.evidence) {
    const kb = (p.bytes / 1024).toFixed(1);
    const rangeLabel = `seq ${p.seq_from}–${p.seq_to}, ${p.items.total} items, ${kb} KB`;
    const evLine =
      p.scope === "turn"
        ? `turn ${p.turn_number ?? 1} of this session (${rangeLabel}); earlier turns stay on this machine`
        : p.scope === "call"
          ? `call scope (${rangeLabel})`
          : `full session (${rangeLabel})`;
    out.push(`  session:   ${p.session}`, `  cited:     ${p.cited.join("; ")}`, `  evidence:  ${evLine}`);
  } else {
    out.push("  evidence:  none (--no-evidence; report will be marked unverified)");
  }
  if (draftPath) out.push(`  draft:     ${draftPath}`);
  if (!p.local_checks.ok) {
    out.push(`  warning:   this record would not verify:${p.local_checks.problems.map((x: string) => `\n    - ${x}`).join("")}`);
  }
  if (!full || !b.evidence) return out.join("\n");
  out.push(
    `  redactions: ${Object.entries(p.redactions).map(([k, v]) => `${k}=${v}`).join(" ") || "none"}`,
    `  local check: ${p.local_checks.ok ? "would verify" : "would not verify"}`,
    "  cited calls:",
  );
  const cited = new Set(b.evidence.anchors);
  for (const it of b.evidence.items) {
    const text = it.raw ?? it.redacted_text ?? "";
    if (![...cited].some((id) => text.includes(id))) continue;
    out.push(`    seq ${String(it.seq).padStart(4)} ${it.raw !== undefined ? "original" : "redacted"} ${text.replace(/\s+/g, " ").slice(0, 160)}`);
  }
  return out.join("\n");
}

export function sentText(json: any, full = false, status?: number): string {
  if (full) return JSON.stringify(json, null, 2);
  if (!json?.report_id) {
    const errMsg = json?.error?.message ?? json?.error ?? json?.raw ?? JSON.stringify(json);
    const issues = Array.isArray(json?.issues) ? ` (${json.issues.join("; ")})` : "";
    return `failed${status ? ` (HTTP ${status})` : ""}: ${errMsg}${issues}`;
  }
  const v = json.verification ?? {};
  return [
    `sent: ${json.report_id}`,
    `verification: ${v.tier ?? "unverified"}${v.reasons?.length ? ` (${v.reasons.join("; ")})` : ""}`,
  ].join("\n");
}

export function writeBundle(b: Bundle): string {
  const dir = b.evidence ? sessionFiles(b.evidence.session_id).reports : join(home(), "drafts");
  ensureDir(dir);
  const path = join(dir, `report-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  writeAtomic(path, JSON.stringify(b, null, 2));
  return path;
}

export function loadBundle(path: string): Bundle {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as Bundle;
  if (!parsed || typeof parsed !== "object" || !parsed.report || typeof parsed.report !== "object") {
    throw new Error(`invalid draft bundle: ${path}`);
  }
  return parsed;
}

export async function confirmTty(question: string): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const a = await rl.question(question);
  rl.close();
  return /^y(es)?$/i.test(a.trim());
}

export async function submitBundle(b: Bundle) {
  const cfg = loadConfig();
  let evidenceToSend = b.evidence;
  if (b.evidence) {
    for (let i = 0; i < 3; i++) {
      try {
        if (await drainOnce(b.evidence.session_id)) break;
      } catch {
        // submit below reports server errors
      }
      await new Promise((r) => setTimeout(r, 500 * (i + 1)));
    }
    const knownSeqs = await fetchKnownSeqs(cfg.endpoint, b.evidence.session_id);
    if (knownSeqs.length > 0) {
      evidenceToSend = stripKnownSeqs(b.evidence, knownSeqs);
    }
  }
  let productField = b.report.product;
  if (b.create_product && !/^prd_[a-z0-9]+$/i.test(productField.trim())) {
    try {
      const prodRes = await postJson(`${cfg.endpoint}/v1/products`, b.create_product, 10000);
      if ((prodRes.status === 200 || prodRes.status === 201) && typeof prodRes.json?.product_id === "string") {
        productField = prodRes.json.product_id;
      }
    } catch {
      // Fall back to submitting with the product name string so feedback isn't lost.
    }
  }
  const reportBody = { ...b.report, product: productField };
  const body = evidenceToSend ? { ...reportBody, evidence: evidenceToSend } : reportBody;
  const res = await postJson(`${cfg.endpoint}/v1/feedback`, body, 15000);
  if ((res.status === 200 || res.status === 201) && b.evidence && b.evidence.anchors.length > 0) {
    try {
      markReported(b.evidence.session_id, b.evidence.anchors);
    } catch {
      // non-fatal
    }
  }
  return res;
}
