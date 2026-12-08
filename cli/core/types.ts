// Wire types shared by the CLI and the server (research 5.7, 5.11, adapted to two chains).
//
// Two chains per session, sharing one genesis and one seq counter:
//   event chain       raw hook stdin frames               (kind "event")
//   transcript chain  raw transcript JSONL lines + anomalies (kind "line" | "anomaly")
// seq is global across both chains, so "first broken seq" names one item unambiguously.

export type ChainName = "event" | "transcript";
export type ItemKind = "event" | "line" | "anomaly";
export type EvidenceScope = "call" | "turn" | "session";

export type CommitItem = {
  seq: number;
  chain: ChainName;
  kind: ItemKind;
  item_hash: string; // 64-hex
  // event items
  event?: string;
  tool_use_id?: string;
  tool_name?: string;
  // line items
  source_id?: string; // 32-hex
  offset?: number;
  len?: number;
  // anomaly items
  anomaly?: string;
};

export type Commit = {
  v: 1;
  kind: "commit";
  session_id: string;
  commit_seq: number; // hook number within the session (1, 2, ...)
  seq_from: number;
  seq_to: number;
  genesis: string;
  prev_event_head: string;
  prev_transcript_head: string;
  event_head: string;
  transcript_head: string;
  transcript_lines: number; // lines covered so far, all sources
  items: CommitItem[];
  meta: {
    agent: "claude-code";
    cc_version?: string;
    plugin_version: string;
    hook_event: string; // which hook (or "report") produced this commit
    event_time: string; // client clock, ISO-8601
  };
  signals?: { exit_class?: "ok" | "error" | "interrupt"; error_fp?: string; duration_ms?: number };
  late?: boolean; // produced by a final sweep (report/verify), not by a live hook
  alg: "ed25519" | "es256";
  key_id: string;
  sig: string; // base64 over JCS(commit minus sig/cosig)
  cosig?: { alg: "es256"; key_id: string; sig: string }; // seam for hardware cosigning (v2)
};

export type RedactionSpan = { field: string; start: number; end: number; rule_id: string; hmac: string };

/**
 * One recorded item (hook message, transcript line or anomaly) as sent in a report. Exactly one of
 * raw / redacted_text / omitted / already_on_server is set:
 *   raw                the original text, unchanged: the server hashes it again and compares
 *   redacted_text      secrets were scrubbed, so it can be read but no longer hashes to item_hash
 *   omitted            not sent at all (file bodies, env dumps, Claude Code bookkeeping); hash only
 *   already_on_server  the server already holds this seq in session_evidence; hash only for chain verification
 */
export type EvidenceItem = {
  seq: number;
  kind: ItemKind;
  item_hash: string;
  raw?: string;
  redacted_text?: string;
  redaction_manifest?: RedactionSpan[];
  omitted?: { reason: string; size: number };
  already_on_server?: boolean;
};

export type PairVerdict =
  | "verified"
  | "verified_rewritten"
  | "verified_drift"
  | "pending"
  | "orphan_hook"
  | "orphan_line"
  | "mismatch";

export type Pair = { tool_use_id: string; tool_name?: string; verdict: PairVerdict; checks: Record<string, string> };

/**
 * The evidence attached to a report.
 *   v: 2 (legacy) — full session from seq 1 to max item seq.
 *   v: 3          — range-scoped (`call` | `turn` | `session`) from `seq_from` to `seq_to`,
 *                   joined to the live chain via `head_before` (chain heads at `seq_from - 1`).
 * Hashes, event names and file positions are never trusted from here: the server takes them
 * from the commits it received live, matched on session_id.
 */
export type Evidence = {
  v: 2 | 3;
  session_id: string;
  anchors: string[]; // tool_use_ids the report is about
  scope?: EvidenceScope;
  seq_from?: number;
  seq_to?: number;
  head_before?: { event: string; transcript: string };
  items: EvidenceItem[];
};

export type Tier = "verified" | "unverified" | "failed";

export type Verification = {
  /** verified: a live record exists and both checks pass. unverified: nothing to check against
   *  (no evidence, or no commits for this session_id). failed: a live record exists but a check failed. */
  tier: Tier;
  reasons: string[];
  session_id: string | null;
  device: "hardware" | "software" | "none";
  checks: Record<string, unknown>;
};
