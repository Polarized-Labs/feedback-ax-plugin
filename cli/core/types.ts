// Wire types shared between the CLI and verifier.
// Two chains per session share one genesis and one global seq counter:
//   event       raw hook stdin frames               (kind "event")
//   transcript  raw transcript JSONL lines/anomalies (kind "line" | "anomaly")

export type ChainName = "event" | "transcript";
export type ItemKind = "event" | "line" | "anomaly";

export type CommitItem = {
  seq: number;
  chain: ChainName;
  kind: ItemKind;
  item_hash: string;
  event?: string;
  tool_use_id?: string;
  tool_name?: string;
  source_id?: string;
  offset?: number;
  len?: number;
  anomaly?: string;
};

export type Commit = {
  v: 1;
  kind: "commit";
  session_id: string;
  commit_seq: number;
  seq_from: number;
  seq_to: number;
  genesis: string;
  prev_event_head: string;
  prev_transcript_head: string;
  event_head: string;
  transcript_head: string;
  transcript_lines: number;
  items: CommitItem[];
  meta: {
    agent: "claude-code";
    cc_version?: string;
    plugin_version: string;
    hook_event: string;
    event_time: string;
  };
  signals?: { exit_class?: "ok" | "error" | "interrupt"; error_fp?: string; duration_ms?: number };
  late?: boolean;
  alg: "ed25519" | "es256";
  key_id: string;
  sig: string;
  cosig?: { alg: "es256"; key_id: string; sig: string };
};

export type RedactionSpan = { field: string; start: number; end: number; rule_id: string; hmac: string };

export type EvidenceItem = {
  seq: number;
  kind: ItemKind;
  item_hash: string;
  raw?: string;
  redacted_text?: string;
  redaction_manifest?: RedactionSpan[];
  omitted?: { reason: string; size: number };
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

export type Evidence = {
  v: 2;
  session_id: string;
  anchors: string[];
  items: EvidenceItem[];
};

export type Tier = "verified" | "unverified" | "failed";

export type Verification = {
  tier: Tier;
  reasons: string[];
  session_id: string | null;
  device: "hardware" | "software" | "none";
  checks: Record<string, unknown>;
};
