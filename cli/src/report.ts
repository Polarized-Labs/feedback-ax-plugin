import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { join } from "node:path";
import { checkHashes, checkToolCalls } from "../core/evidence.ts";
import { jcs } from "../core/jcs.ts";
import { indexTranscript, safeParse, type HookEvent } from "../core/pairing.ts";
import type { Evidence, EvidenceItem } from "../core/types.ts";
import { hmacKey } from "./keys.ts";
import { readChain, readCommits, readFrames } from "./logs.ts";
import { ensureDir, home, loadConfig, writeAtomic } from "./paths.ts";
import { Redactor, type StructuralContext } from "./redact.ts";
import { findSessionByToolUseId, ingest, loadState, markReported, sessionFiles } from "./session.ts";
import { drainOnce, postJson } from "./uploader.ts";
import { fileLines } from "./verify.ts";

const ITEM_CAP = 256 * 1024;
const BUNDLE_CAP = 3 * 1024 * 1024;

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

export type ReportOptions = {
  session?: string;
  toolUseIds: string[];
  lastFailures?: number;
  fields: Partial<ReportFields>;
  noSweep?: boolean;
  noEvidence?: boolean;
};

export type Bundle = { report: ReportFields; evidence: Evidence | null; preview: Record<string, unknown> };

const isOwn = (h: any) => typeof h?.tool_input?.command === "string" && /\b(feedbackax|fx\.sh)\b/.test(h.tool_input.command);

function resolveSessionId(o: ReportOptions): string {
  for (const id of o.toolUseIds) {
    const owner = findSessionByToolUseId(id);
    if (owner) return owner;
  }
  if (o.session) return o.session;
  throw new Error("no session specified and none matched the provided --tool-use-id");
}

export function buildBundle(o: ReportOptions): Bundle {
  if (o.noEvidence) {
    const report: ReportFields = {
      product: o.fields.product ?? "",
      type: o.fields.type ?? "bug",
      summary: o.fields.summary ?? "",
      details: o.fields.details,
      operation: o.fields.operation,
      error: o.fields.error,
      agent: o.fields.agent ?? "claude-code (feedbackax)",
    };
    return {
      report,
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
  const hooks = frames.map((fr) => ({ fr, h: (safeParse(fr.raw.toString("utf8")) ?? {}) as HookEvent }));

  let anchors = [...o.toolUseIds];
  if (anchors.length === 0) {
    const fails = hooks.filter(({ h }) => h.hook_event_name === "PostToolUseFailure" && h.tool_use_id && !isOwn(h));
    anchors = fails.slice(-(o.lastFailures ?? 1)).map(({ h }) => h.tool_use_id!);
  }
  anchors = [...new Set(anchors)];
  if (anchors.length === 0) throw new Error("no anchors: pass --tool-use-id, or there are no recorded failures in this session");

  const lineText = new Map<string, string>();
  for (const [sourceId, src] of Object.entries(st.sources)) for (const l of fileLines(src.path)) lineText.set(`${sourceId}:${l.offset}`, l.text);
  const tool = indexTranscript(chain.filter((r) => r.kind === "line").map((r) => ({ text: lineText.get(`${r.source_id}:${r.offset}`) ?? "", ref: {} })));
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
  const items: EvidenceItem[] = [];
  const counts: Record<string, number> = {};
  const bump = (k: string) => (counts[k] = (counts[k] ?? 0) + 1);

  for (const rec of chain) {
    if (rec.seq > lastCommitted) continue;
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
    const r = rec.kind === "anomaly" ? { text: raw, manifest: [], changed: false } : red.item(raw, rec.kind === "event" ? "hook_frame" : "transcript_line", ctx);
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
  for (const it of [...items].sort((a, b) => Buffer.byteLength(b.raw ?? b.redacted_text ?? "") - Buffer.byteLength(a.raw ?? a.redacted_text ?? ""))) {
    if (total <= BUNDLE_CAP) break;
    const sz = Buffer.byteLength(it.raw ?? it.redacted_text ?? "");
    delete it.raw;
    delete it.redacted_text;
    delete it.redaction_manifest;
    it.omitted = { reason: "bundle_size_cap", size: sz };
    bump("hash_only:bundle_size_cap");
    total -= sz;
  }

  const evidence: Evidence = { v: 2, session_id: st.session_id, anchors, items };

  const first = hooks.find(({ h }) => h.tool_use_id === anchors[0] && h.hook_event_name?.startsWith("PostToolUse"))?.h;
  const scrub = (s: string | undefined) => (s === undefined ? undefined : red.scrub(s, "report", []));
  const firstCmd = typeof (first?.tool_input as any)?.command === "string" ? (first!.tool_input as any).command : first?.tool_name;
  const report: ReportFields = {
    product: o.fields.product ?? "",
    type: o.fields.type ?? "bug",
    summary: o.fields.summary ?? "",
    details: o.fields.details,
    operation: o.fields.operation ?? scrub(firstCmd),
    error: o.fields.error ?? scrub(first?.error?.slice(0, 2000)),
    agent: o.fields.agent ?? `claude-code${st.cc_version ? "/" + st.cc_version : ""} (feedbackax)`,
    tool_use_id: o.fields.tool_use_id ?? anchors[0],
  };

  const hashes = checkHashes(evidence, commits);
  const toolCalls = checkToolCalls(evidence, commits);
  const preview = {
    session: st.session_id,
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
  return { report, evidence, preview };
}

export function previewText(b: Bundle, full = false, draftPath?: string): string {
  const r = b.report;
  const p = b.preview as any;
  const cfg = loadConfig();
  const out = [
    "feedback.ax report (not sent yet)",
    `  endpoint:  ${cfg.endpoint}`,
    `  product:   ${r.product || "(missing: pass --product)"}`,
    `  type:      ${r.type}`,
    `  summary:   ${r.summary || "(missing: pass --summary)"}`,
    `  operation: ${r.operation ?? ""}`,
    `  error:     ${(r.error ?? "").split("\n").slice(0, 3).join(" | ").slice(0, 300)}`,
  ];
  if (b.evidence) {
    out.push(
      `  session:   ${p.session}`,
      `  cited:     ${p.cited.join("; ")}`,
      `  evidence:  ${p.items.total} items (${p.items.original_text} original, ${p.items.redacted} redacted, ${p.items.hash_only} hash-only; ${(p.bytes / 1024).toFixed(1)} KB)`,
    );
  } else {
    out.push("  evidence:  none (--no-evidence; report will be marked unverified)");
  }
  if (draftPath) out.push(`  draft:     ${draftPath}`);
  if (!p.local_checks.ok) out.push(`  warning:   this record would not verify:${p.local_checks.problems.map((x: string) => `\n    - ${x}`).join("")}`);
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

export function sentText(json: any, full = false): string {
  if (full || !json?.report_id) return JSON.stringify(json, null, 2);
  const v = json.verification ?? {};
  return [`sent: ${json.report_id}`, `status: ${json.status_url}`, `verification: ${v.tier ?? "unverified"}${v.reasons?.length ? ` (${v.reasons.join("; ")})` : ""}`].join("\n");
}

export function writeBundle(b: Bundle): string {
  const dir = b.evidence ? sessionFiles(b.evidence.session_id).reports : join(home(), "drafts");
  ensureDir(dir);
  const path = join(dir, `report-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  writeAtomic(path, JSON.stringify(b, null, 2));
  return path;
}

export const loadBundle = (path: string) => JSON.parse(readFileSync(path, "utf8")) as Bundle;

export async function confirmTty(question: string): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const a = await rl.question(question);
  rl.close();
  return /^y(es)?$/i.test(a.trim());
}

export async function submitBundle(b: Bundle) {
  if (b.evidence) {
    for (let i = 0; i < 3; i++) {
      try {
        if (await drainOnce(b.evidence.session_id)) break;
      } catch {
        // submit below reports server errors
      }
      await new Promise((r) => setTimeout(r, 500 * (i + 1)));
    }
  }
  const cfg = loadConfig();
  const body = b.evidence ? { ...b.report, evidence: b.evidence } : { ...b.report };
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
