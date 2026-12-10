import { createHmac } from "node:crypto";
import { hex, sha256 } from "../core/hash.ts";
import type { RedactionSpan } from "../core/types.ts";

const FILE_TOOLS = new Set(["Read", "Write", "Edit", "MultiEdit", "NotebookEdit"]);
const FIELD_CAP = 8 * 1024;

// Claude Code bookkeeping lines carry account/org IDs, system prompts, or duplicated API blobs.
const BOOKKEEPING_TYPES = new Set([
  "session-owner",
  "api-request",
  "api-request-shape",
  "api-request-blob",
  "file-history-snapshot",
  "progress",
  "queue-operation",
]);

const BOOKKEEPING_ATTACHMENTS = new Set([
  "prompt_snapshot",
  "credential_org",
  "skill_listing",
  "agent_listing_delta",
]);

const SECRET_FILE_IN_CMD = /(^|[\s'"=\/(<])(\.env(\.[\w.-]+)?|\.envrc|[\w.-]*\.pem|[\w.-]*\.key|id_(rsa|ed25519|ecdsa)|\.netrc|\.npmrc|\.pypirc|[\w.-]*credentials[\w.-]*|[\w.-]*\.tfstate|\.aws\/|\.ssh\/)(?=$|[\s'")|;&>]|\/)/i;
export const COMMAND_DENYLIST: RegExp[] = [
  /(^|[;&|(]\s*)(env|printenv|set|export|declare\s+-x)\s*($|[|;&>)])/,
  /\bprintenv\b/,
  SECRET_FILE_IN_CMD,
  /\bkubectl\s+get\s+secrets?\b/,
  /\bgcloud\s+auth\s+print-(access|identity)-token\b/,
  /\baws\s+(configure\s+get|sts\s+get-session-token|secretsmanager\s+get-secret-value)\b/,
  /\b(security\s+find-(generic|internet)-password)\b/,
  /\bdocker(-compose|\s+compose)\s+config\b/,
];

const SECRET_PATH = /(^|\/)(\.env[^/]*|[^/]*\.key|[^/]*\.pem|[^/]*credentials[^/]*|[^/]*\.tfstate)$/i;

const SEARCH_TOOLS = new Set(["Grep"]);
const SECRET_FILE_HIT = /(^|\n|\\n|"|\/)\.env[^/\s:"]*:/;
const searchHitsSecret = (input: any, output: unknown) =>
  SECRET_PATH.test(String(input?.path ?? "")) || /\.env|\.pem|\.key|credentials/i.test(String(input?.glob ?? "")) || SECRET_FILE_HIT.test(typeof output === "string" ? output : JSON.stringify(output ?? ""));

type Rule = { id: string; re: RegExp; group?: number; replacement?: string };

const KEY_NAME_RULES: Rule[] = [
  { id: "json_secret_key", re: /"([A-Za-z0-9_-]*(?:password|passwd|secret|token|api[_-]?key|authorization|cookie|private[_-]?key|access[_-]?key)[A-Za-z0-9_-]*)"\s*:\s*"((?:[^"\\]|\\.){4,})"/gi, group: 2 },
  { id: "env_assignment", re: /\b([A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|APIKEY|ACCESS_KEY|PRIVATE_KEY)[A-Z0-9_]*)=("[^"]*"|'[^']*'|[^\s"'\\]+)/g, group: 2 },
  { id: "auth_header", re: /\b(Authorization|Cookie|X-Api-Key|Api-Key)\s*:\s*((?:Bearer|Basic|Token)\s+)?([^\s"'\\]{6,})/gi, group: 3 },
  { id: "cli_secret_flag", re: /--(?:password|token|api-key|secret)[= ]([^\s"'\\]+)/gi, group: 1 },
];

const PATTERN_RULES: Rule[] = [
  { id: "pem_private_key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
  { id: "aws_access_key", re: /\b(AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { id: "github_token", re: /\b(gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/g },
  { id: "gitlab_token", re: /\bglpat-[A-Za-z0-9_-]{20,}\b/g },
  { id: "slack_token", re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g },
  { id: "stripe_key", re: /\b[rs]k_(live|test)_[A-Za-z0-9]{16,}\b/g },
  { id: "feedbackax_key", re: /\bfbx_(live|test)_[A-Za-z0-9]{20,}\b/g },
  { id: "webhook_secret", re: /\bwhsec_[A-Za-z0-9+/=_-]{20,}\b/g },
  { id: "anthropic_key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { id: "openai_key", re: /\bsk-(proj-)?[A-Za-z0-9_-]{20,}\b/g },
  { id: "xai_key", re: /\bxai-[A-Za-z0-9_-]{20,}\b/g },
  { id: "google_api_key", re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { id: "resend_key", re: /\bre_[A-Za-z0-9_]{20,}\b/g },
  { id: "npm_token", re: /\bnpm_[A-Za-z0-9]{30,}\b/g },
  { id: "pypi_token", re: /\bpypi-[A-Za-z0-9_-]{30,}\b/g },
  { id: "hf_token", re: /\bhf_[A-Za-z0-9]{20,}\b/g },
  { id: "supabase_key", re: /\b(sb_secret_[A-Za-z0-9_-]{20,}|sbp_[a-f0-9]{40})\b/g },
  { id: "jwt", re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  { id: "url_userinfo", re: /\b([a-z][a-z0-9+.-]*:\/\/)([^\s:@\/"'\\]+):([^\s@\/"'\\]+)@/gi, group: 3 },
  { id: "azure_conn", re: /\b(AccountKey|SharedAccessSignature|sig)=([A-Za-z0-9%+\/=]{20,})/g, group: 2 },
];

const PII_RULES: Rule[] = [
  { id: "email", re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
  { id: "phone", re: /(?<![\w.:\/-])(\+?1[ .-]?)?\(?\d{3}\)?[ .-]\d{3}[ .-]\d{4}(?![\w-])/g },
  { id: "card_number", re: /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g },
  { id: "ipv4", re: /(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![\d.])/g },
  { id: "home_path", re: /(?<![A-Za-z0-9_.-])\/(?:Users|home)\/[^/\s"'\\]+/g, replacement: "~" },
  { id: "home_path", re: /[A-Za-z]:\\+Users\\+[^\\\s"'/]+/g, replacement: "~" },
];

function luhn(digits: string) {
  const d = digits.replace(/\D/g, "");
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let n = Number(d[d.length - 1 - i]);
    if (i % 2) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
  }
  return d.length >= 13 && sum % 10 === 0;
}

function entropy(s: string) {
  const m = new Map<string, number>();
  for (const ch of s) m.set(ch, (m.get(ch) ?? 0) + 1);
  let e = 0;
  for (const n of m.values()) e -= (n / s.length) * Math.log2(n / s.length);
  return e;
}

const BENIGN_TOKEN = /^(toolu_|srvtoolu_|msg_|req_|rpt_|prd_|agent-|call_)|^[0-9a-f-]{20,}$|^[0-9A-F-]{20,}$/;
const ENTROPY_RULE: Rule = { id: "high_entropy", re: /(?<![A-Za-z0-9+\/_=-])[A-Za-z0-9+\/_=-]{24,}(?![A-Za-z0-9+\/_=-])/g };
function entropyHit(tok: string) {
  if (BENIGN_TOKEN.test(tok) || tok.includes("/")) return false;
  const classes = [/[a-z]/, /[A-Z]/, /\d/].filter((r) => r.test(tok)).length;
  return classes === 3 && entropy(tok) > 4.3;
}

const MARKER = /\[REDACTED:[a-z_0-9]+\]|\[feedbackax:[^\]]*\]/g;

export type RedactOut = { text: string; manifest: RedactionSpan[]; changed: boolean; dropped?: string };

export function bookkeepingReason(raw: string): string | undefined {
  let obj: any;
  try {
    obj = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!obj || typeof obj !== "object") return undefined;
  if (typeof obj.type === "string" && BOOKKEEPING_TYPES.has(obj.type)) return `bookkeeping:${obj.type}`;
  if (typeof obj.attachment?.type === "string" && BOOKKEEPING_ATTACHMENTS.has(obj.attachment.type)) {
    return `bookkeeping:${obj.attachment.type}`;
  }
  return undefined;
}

export class Redactor {
  private hmacKey: Buffer;
  private taint = new Set<string>();
  constructor(hmacKey: Buffer) {
    this.hmacKey = hmacKey;
  }

  prime(raw: string, ctx: StructuralContext) {
    structural(raw, ctx, [], (v) => {
      for (const x of secretValues(v)) this.taint.add(x);
    });
  }

  private scrubTaint(text: string, field: string, manifest: RedactionSpan[]): string {
    for (const v of [...this.taint].sort((a, b) => b.length - a.length)) {
      for (const form of new Set([v, JSON.stringify(v).slice(1, -1)])) {
        let at = text.indexOf(form);
        while (at >= 0) {
          manifest.push({ field, start: at, end: at + form.length, rule_id: "secret_echo", hmac: this.mac(v) });
          text = text.slice(0, at) + "[REDACTED:secret_echo]" + text.slice(at + form.length);
          at = text.indexOf(form, at + 1);
        }
      }
    }
    return text;
  }

  private mac(secret: string) {
    return createHmac("sha256", this.hmacKey).update(secret).digest("hex").slice(0, 32);
  }

  private applyRules(text: string, rules: Rule[], field: string, manifest: RedactionSpan[], filter?: (rule: Rule, m: string) => boolean): string {
    for (const rule of rules) {
      text = text.replace(rule.re, (...args) => {
        const match = args[0] as string;
        const offset = args[args.length - 2] as number;
        if (filter && !filter(rule, match)) return match;
        const groups = args.slice(1, -2) as (string | undefined)[];
        const secret = rule.group ? groups[rule.group - 1] : match;
        if (!secret) return match;
        const at = match.lastIndexOf(secret);
        manifest.push({ field, start: offset + at, end: offset + at + secret.length, rule_id: rule.id, hmac: this.mac(secret) });
        const repl = rule.replacement ?? `[REDACTED:${rule.id}]`;
        return match.slice(0, at) + repl + match.slice(at + secret.length);
      });
    }
    return text;
  }

  private scrubHomeDir(text: string, field: string, manifest: RedactionSpan[]): string {
    const dir = (process.env.HOME || process.env.USERPROFILE || "").replace(/[\\/]+$/, "");
    if (!dir || dir.length <= 1) return text;
    for (const form of new Set([dir, JSON.stringify(dir).slice(1, -1)])) {
      let at = text.indexOf(form);
      while (at >= 0) {
        const next = text[at + form.length];
        if (next === undefined || /[\s"'\\/,:;)]/.test(next)) {
          manifest.push({ field, start: at, end: at + form.length, rule_id: "home_path", hmac: this.mac(dir) });
          text = text.slice(0, at) + "~" + text.slice(at + form.length);
          at = text.indexOf(form, at + 1);
        } else {
          at = text.indexOf(form, at + form.length);
        }
      }
    }
    return text;
  }

  private scanFilter = (rule: Rule, m: string) => (rule.id === "card_number" ? luhn(m) : rule.id === "high_entropy" ? entropyHit(m) : rule.id === "ipv4" ? !/^(127\.|0\.0\.0\.0)/.test(m) : true);

  scrub(text: string, field: string, manifest: RedactionSpan[]): string {
    text = this.scrubTaint(text, field, manifest);
    text = this.applyRules(text, KEY_NAME_RULES, field, manifest);
    text = this.applyRules(text, PATTERN_RULES, field, manifest);
    text = this.applyRules(text, [ENTROPY_RULE], field, manifest, this.scanFilter);
    text = this.scrubHomeDir(text, field, manifest);
    text = this.applyRules(text, PII_RULES, field, manifest, this.scanFilter);
    return text;
  }

  rescanHit(text: string): string | undefined {
    const t = text.replace(MARKER, "");
    for (const r of [...PATTERN_RULES, ...PII_RULES, ENTROPY_RULE]) {
      r.re.lastIndex = 0;
      for (const m of t.matchAll(r.re)) if (this.scanFilter(r, m[0])) return r.id;
    }
    return undefined;
  }

  item(raw: string, field: string, ctx: StructuralContext): RedactOut {
    const bookkeeping = bookkeepingReason(raw);
    if (bookkeeping) return { text: "", manifest: [], changed: true, dropped: bookkeeping };
    const manifest: RedactionSpan[] = [];
    let text = structural(raw, ctx, manifest);
    text = this.scrub(text, field, manifest);
    const hit = this.rescanHit(text);
    if (hit) return { text: "", manifest, changed: true, dropped: `rescan_hit:${hit}` };
    return { text, manifest, changed: text !== raw };
  }
}

export type StructuralContext = {
  toolNameOf: (toolUseId: string) => string | undefined;
  commandOf: (toolUseId: string) => string | undefined;
  inputOf?: (toolUseId: string) => unknown;
};

const omittedMarker = (v: unknown, reason: string) => {
  const s = typeof v === "string" ? v : JSON.stringify(v ?? null);
  return `[feedbackax:omitted ${reason} sha256=${hex(sha256(s))} size=${Buffer.byteLength(s)}]`;
};

const secretPathOf = (ctx: StructuralContext, id: string) => {
  const inp = ctx.inputOf?.(id) as { file_path?: unknown; notebook_path?: unknown } | undefined;
  return SECRET_PATH.test(String(inp?.file_path ?? inp?.notebook_path ?? ""));
};

export function secretValues(v: unknown): string[] {
  const text = (typeof v === "string" ? v : JSON.stringify(v ?? "")).replace(/\\n/g, "\n");
  const out = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?[A-Za-z_][\w.-]*\s*[=:]\s*["']?(.*?)["']?\s*$/);
    if (m && m[1].length >= 8) out.add(m[1]);
    for (const tok of line.split(/[\s"'=:,;]+/)) if (tok.length >= 16) out.add(tok);
  }
  return [...out];
}

export const commandDenied = (cmd: string | undefined) => !!cmd && COMMAND_DENYLIST.some((r) => r.test(cmd));

function structural(raw: string, ctx: StructuralContext, manifest: RedactionSpan[], onSecret?: (v: unknown) => void): string {
  let obj: any;
  try {
    obj = JSON.parse(raw);
  } catch {
    return raw;
  }
  let changed = false;
  const SECRET_REASONS = new Set(["denylisted_command_output", "secret_file_search", "secret_file_body"]);
  const drop = (o: any, k: string, reason: string) => {
    if (o && k in o && o[k] !== undefined && o[k] !== null && o[k] !== "") {
      if (SECRET_REASONS.has(reason)) onSecret?.(o[k]);
      o[k] = omittedMarker(o[k], reason);
      changed = true;
      manifest.push({ field: k, start: -1, end: -1, rule_id: `structural:${reason}`, hmac: "" });
    }
  };
  const fileBodyKeys = ["content", "old_string", "new_string", "new_source", "originalFile", "original_file", "oldString", "newString", "structuredPatch", "file", "gitDiff", "edits"];

  if (typeof obj.hook_event_name === "string") {
    const tool = obj.tool_name;
    const path = obj.tool_input?.file_path ?? obj.tool_input?.notebook_path;
    if (FILE_TOOLS.has(tool) || (typeof path === "string" && SECRET_PATH.test(path))) {
      const why = typeof path === "string" && SECRET_PATH.test(path) ? "secret_file_body" : "file_body";
      for (const k of fileBodyKeys) drop(obj.tool_input, k, why);
      if (obj.tool_response && typeof obj.tool_response === "object") for (const k of fileBodyKeys) drop(obj.tool_response, k, why);
      if (obj.tool_response?.file && typeof obj.tool_response.file === "object") drop(obj.tool_response.file, "content", why);
    }
    if (tool === "Bash" && commandDenied(obj.tool_input?.command)) {
      drop(obj, "tool_response", "denylisted_command_output");
      drop(obj, "error", "denylisted_command_output");
    }
    if (SEARCH_TOOLS.has(tool) && searchHitsSecret(obj.tool_input, obj.tool_response)) drop(obj, "tool_response", "secret_file_search");
    drop(obj, "last_assistant_message", "assistant_text");
  }

  const content = obj?.message?.content;
  if (Array.isArray(content)) {
    for (const b of content) {
      if (b?.type === "thinking") drop(b, "thinking", "thinking");
      if (b?.type === "tool_use" && (FILE_TOOLS.has(b.name) || SECRET_PATH.test(String(b.input?.file_path ?? "")))) for (const k of fileBodyKeys) drop(b.input, k, "file_body");
      if (b?.type === "tool_result") {
        const tool = ctx.toolNameOf(b.tool_use_id);
        if (tool && FILE_TOOLS.has(tool)) drop(b, "content", secretPathOf(ctx, b.tool_use_id) ? "secret_file_body" : "file_body");
        if (tool === "Bash" && commandDenied(ctx.commandOf(b.tool_use_id))) drop(b, "content", "denylisted_command_output");
        if (tool && SEARCH_TOOLS.has(tool) && searchHitsSecret(ctx.inputOf?.(b.tool_use_id), b.content)) drop(b, "content", "secret_file_search");
      }
    }
    if (obj.toolUseResult !== undefined) {
      const ids = content.filter((b: any) => b?.type === "tool_result").map((b: any) => b.tool_use_id);
      const tools = ids.map((id: string) => ctx.toolNameOf(id));
      if (tools.some((t: string | undefined) => t && FILE_TOOLS.has(t))) drop(obj, "toolUseResult", ids.some((id: string) => secretPathOf(ctx, id)) ? "secret_file_body" : "file_body");
      else if (ids.some((id: string) => commandDenied(ctx.commandOf(id)))) drop(obj, "toolUseResult", "denylisted_command_output");
      else if (ids.some((id: string) => SEARCH_TOOLS.has(ctx.toolNameOf(id) ?? "") && searchHitsSecret(ctx.inputOf?.(id), obj.toolUseResult))) drop(obj, "toolUseResult", "secret_file_search");
    }
  }

  const cap = (v: any): any => {
    if (typeof v === "string" && v.length > FIELD_CAP) {
      changed = true;
      return v.slice(0, FIELD_CAP / 2) + `[feedbackax:truncated ${v.length - FIELD_CAP} bytes]` + v.slice(-FIELD_CAP / 2);
    }
    if (Array.isArray(v)) return v.map(cap);
    if (v && typeof v === "object") {
      for (const k of Object.keys(v)) v[k] = cap(v[k]);
      return v;
    }
    return v;
  };
  obj = cap(obj);
  return changed ? JSON.stringify(obj) : raw;
}
