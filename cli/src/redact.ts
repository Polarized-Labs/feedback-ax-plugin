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
  { id: "slack_token", re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g },
  { id: "stripe_key", re: /\b[rs]k_(live|test)_[A-Za-z0-9]{16,}\b/g },
  { id: "feedbackax_key", re: /\bfbx_(live|test)_[A-Za-z0-9]{20,}\b/g },
  { id: "webhook_secret", re: /\bwhsec_[A-Za-z0-9+/=_-]{20,}\b/g },
  { id: "anthropic_key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { id: "openai_key", re: /\bsk-(proj-)?[A-Za-z0-9_-]{20,}\b/g },
  { id: "google_api_key", re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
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

const BENIGN_ENV_KEYS = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "PWD", "OLDPWD", "TERM", "COLORTERM",
  "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "TEMP", "TMP", "EDITOR", "VISUAL", "PAGER",
  "HOSTNAME", "HOSTTYPE", "OSTYPE", "SHLVL", "NODE_ENV", "CI", "TZ", "PORT", "HOST",
  "LOG_LEVEL", "DEBUG", "VERSION", "NODE_VERSION", "NPM_VERSION", "ARCH", "OS",
  "COLUMNS", "LINES", "DISPLAY", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME",
]);
const SECRET_ENV_KEY_RE = /(SECRET|TOKEN|KEY|PASS|PWD|AUTH|CRED|SIGN|PRIVATE|CERT|COOKIE|SESSION|BEARER|WEBHOOK|JWT|DSN|CONN|CANARY)/i;
const BENIGN_VALUE_RE = /^(?:true|false|yes|no|on|off|null|none|undefined|\d+|v?\d+\.\d+\.\d+(?:[.-][A-Za-z0-9.-]+)?|(?:file:)?\.?\.?\/[\w./-]+|localhost(?::\d+)?|127\.0\.0\.1(?::\d+)?|https?:\/\/[^@\s]+)$/i;

const EXPLICIT_PII_KEY_RE = /(\\*)"(full[_-]?name|first[_-]?name|last[_-]?name|given[_-]?name|family[_-]?name|middle[_-]?name|customer[_-]?name|client[_-]?name|user[_-]?name|username|display[_-]?name|contact[_-]?name|author[_-]?name|owner[_-]?name|recipient[_-]?name|person[_-]?name|account[_-]?holder|billing[_-]?name|shipping[_-]?name|customer|patient|employee|fullName|firstName|lastName|givenName|familyName|customerName|clientName|userName|displayName|contactName|authorName|ownerName|recipientName|personName|street|street[_-]?address|home[_-]?address|mailing[_-]?address|billing[_-]?address|shipping[_-]?address|ssn|social[_-]?security|date[_-]?of[_-]?birth|birth[_-]?date|dob)\1"\s*:\s*\1"((?:(?!\1")[^"\\]|\\(?!"))+)\1"/gi;

const CONTACT_OBJ_RE = /\{[^{}]{8,600}\}/g;
const CONTACT_SIBLING_RE = /(?:\\*"(?:email|e[_-]?mail|phone|mobile|tel|telephone|address|street|ssn|dob|birth[_-]?date|date[_-]?of[_-]?birth|first[_-]?name|last[_-]?name|firstName|lastName|customer[_-]?id|user[_-]?id)\\*"\s*:|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|\[REDACTED:(?:email|phone)\])/i;
const OBJ_NAME_FIELD_RE = /(\\*)"(name|author|owner|contact)\1"\s*:\s*\1"((?:(?!\1")[^"\\]|\\(?!"))+)\1"/gi;

const NAME_BEFORE_EMAIL_RE = /(?<![A-Za-z0-9_])([A-Z][a-zA-Z'’-]+(?:\s+[A-Z][a-zA-Z'’.-]+){1,3})(\s*<(?:[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|\[REDACTED:email\])>)/g;
const HEADER_PERSON_NAME_RE = /(^|\n|\\n)((?:Author|Committer|Signed-off-by|Co-authored-by|From|To|Cc|Reply-To)\s*:\s*)([A-Z][a-zA-Z'’-]+(?:\s+[A-Z][a-zA-Z'’.-]+){1,3})(?=\s*(?:\n|\\n|$|[,<]))/g;
const GIT_USER_NAME_RE = /(\bgit\s+config\b[^\n;]*?\buser\.name\s+)(?:"([^"\n]{2,80})"|'([^'\n]{2,80})'|([^\s"';&|]{2,80}))/gi;
const CSV_NAME_BEFORE_EMAIL_RE = /(^|[,;\t]\s*)("?)([A-Z][a-zA-Z'’-]+(?:\s+[A-Z][a-zA-Z'’.-]+){1,2})\2(?=\s*[,;\t]\s*"?(?:[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|\[REDACTED:email\]))/gm;
const CSV_NAME_AFTER_EMAIL_RE = /((?:[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|\[REDACTED:email\])"?\s*[,;\t]\s*"?)([A-Z][a-zA-Z'’-]+(?:\s+[A-Z][a-zA-Z'’.-]+){1,2})(?="?(?:\s*[,;\t\r\n]|\\n|$))/g;

function isAlreadyRedacted(val: string): boolean {
  return /^\[(?:REDACTED:|feedbackax:)/.test(val.trim());
}

function maybePersonName(raw: string): string | undefined {
  const cleaned = raw.trim().replace(/\s+/g, " ");
  if (cleaned.length < 5 || cleaned.length > 80 || isAlreadyRedacted(cleaned)) return undefined;
  const words = cleaned.split(" ");
  if (words.length < 2 || words.length > 4) return undefined;
  if (!words.every((w) => /^[A-Za-z][A-Za-z'’.-]*$/.test(w))) return undefined;
  return cleaned;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractPersonNames(text: string): string[] {
  const names = new Set<string>();
  const add = (v: string | undefined) => {
    const n = v ? maybePersonName(v) : undefined;
    if (n) names.add(n);
  };

  EXPLICIT_PII_KEY_RE.lastIndex = 0;
  for (const m of text.matchAll(EXPLICIT_PII_KEY_RE)) add(m[3]);

  CONTACT_OBJ_RE.lastIndex = 0;
  for (const objMatch of text.matchAll(CONTACT_OBJ_RE)) {
    const seg = objMatch[0];
    if (!CONTACT_SIBLING_RE.test(seg)) continue;
    OBJ_NAME_FIELD_RE.lastIndex = 0;
    for (const nm of seg.matchAll(OBJ_NAME_FIELD_RE)) add(nm[3]);
  }

  NAME_BEFORE_EMAIL_RE.lastIndex = 0;
  for (const m of text.matchAll(NAME_BEFORE_EMAIL_RE)) add(m[1]);

  HEADER_PERSON_NAME_RE.lastIndex = 0;
  for (const m of text.matchAll(HEADER_PERSON_NAME_RE)) add(m[3]);

  GIT_USER_NAME_RE.lastIndex = 0;
  for (const m of text.matchAll(GIT_USER_NAME_RE)) add(m[2] ?? m[3] ?? m[4]);

  CSV_NAME_BEFORE_EMAIL_RE.lastIndex = 0;
  for (const m of text.matchAll(CSV_NAME_BEFORE_EMAIL_RE)) add(m[3]);

  CSV_NAME_AFTER_EMAIL_RE.lastIndex = 0;
  for (const m of text.matchAll(CSV_NAME_AFTER_EMAIL_RE)) add(m[2]);

  return [...names];
}

export class Redactor {
  private hmacKey: Buffer;
  private taint = new Set<string>();
  private personTaint = new Set<string>();
  constructor(hmacKey: Buffer) {
    this.hmacKey = hmacKey;
  }

  prime(raw: string, ctx: StructuralContext) {
    structural(raw, ctx, [], (v) => {
      for (const x of secretValues(v)) this.taint.add(x);
    });
    for (const name of extractPersonNames(raw)) this.personTaint.add(name);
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
    for (const name of [...this.personTaint].sort((a, b) => b.length - a.length)) {
      const re = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(name)}(?![A-Za-z0-9_])`, "gi");
      text = text.replace(re, (match, offset: number) => {
        manifest.push({ field, start: offset, end: offset + match.length, rule_id: "person_name", hmac: this.mac(name.toLowerCase()) });
        return "[REDACTED:person_name]";
      });
    }
    return text;
  }

  private scrubStructuredPii(text: string, field: string, manifest: RedactionSpan[]): string {
    const record = (offset: number, secret: string, ruleId = "person_name") => {
      manifest.push({ field, start: offset, end: offset + secret.length, rule_id: ruleId, hmac: this.mac(secret) });
      const pn = maybePersonName(secret);
      if (pn) this.personTaint.add(pn);
      return `[REDACTED:${ruleId}]`;
    };

    // 1. Explicit person-name / PII JSON fields (raw or JSON-escaped quotes).
    text = text.replace(EXPLICIT_PII_KEY_RE, (match, _bs: string, _key: string, val: string, offset: number) => {
      if (!val || isAlreadyRedacted(val)) return match;
      const at = match.lastIndexOf(val);
      return match.slice(0, at) + record(offset + at, val, "person_name") + match.slice(at + val.length);
    });

    // 2. Contextual "name"/"author"/"owner"/"contact" inside JSON objects that also carry email/phone/contact PII.
    text = text.replace(CONTACT_OBJ_RE, (obj, objOffset: number) => {
      if (!CONTACT_SIBLING_RE.test(obj)) return obj;
      return obj.replace(OBJ_NAME_FIELD_RE, (match, _bs: string, _key: string, val: string, relOffset: number) => {
        if (!val || isAlreadyRedacted(val)) return match;
        const at = match.lastIndexOf(val);
        return match.slice(0, at) + record(objOffset + relOffset + at, val, "person_name") + match.slice(at + val.length);
      });
    });

    // 3. RFC-style `Name <email>`, git/email headers, git config user.name, and CSV name-next-to-email.
    text = text.replace(NAME_BEFORE_EMAIL_RE, (match, name: string, rest: string, offset: number) => {
      if (isAlreadyRedacted(name)) return match;
      return record(offset, name, "person_name") + rest;
    });
    text = text.replace(HEADER_PERSON_NAME_RE, (match, pre: string, hdr: string, name: string, offset: number) => {
      if (isAlreadyRedacted(name)) return match;
      return pre + hdr + record(offset + pre.length + hdr.length, name, "person_name");
    });
    text = text.replace(GIT_USER_NAME_RE, (match, pre: string, dq: string | undefined, sq: string | undefined, bare: string | undefined, offset: number) => {
      const val = dq ?? sq ?? bare ?? "";
      if (!val || isAlreadyRedacted(val)) return match;
      const at = match.lastIndexOf(val);
      return match.slice(0, at) + record(offset + at, val, "person_name") + match.slice(at + val.length);
    });
    text = text.replace(CSV_NAME_BEFORE_EMAIL_RE, (match, pre: string, q: string, name: string, offset: number) => {
      if (isAlreadyRedacted(name)) return match;
      return pre + q + record(offset + pre.length + q.length, name, "person_name") + q;
    });
    text = text.replace(CSV_NAME_AFTER_EMAIL_RE, (match, pre: string, name: string, offset: number) => {
      if (isAlreadyRedacted(name)) return match;
      return pre + record(offset + pre.length, name, "person_name");
    });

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
    text = this.scrubStructuredPii(text, field, manifest);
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

function extractTextForSecrets(v: unknown): string {
  if (typeof v === "string") return v;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    const parts: string[] = [];
    for (const k of ["stdout", "stderr", "content", "text", "error"]) {
      if (typeof o[k] === "string") parts.push(o[k] as string);
    }
    if (parts.length > 0) return parts.join("\n");
  }
  return JSON.stringify(v ?? "");
}

export function secretValues(v: unknown): string[] {
  const text = extractTextForSecrets(v).replace(/\\n/g, "\n");
  const out = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    // Only taint genuine ENV_VAR=VALUE assignments (never `key: value` CLI output like `prisma : 8.0.0-rc.43`).
    const m = line.match(/^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s#]+))\s*(?:#.*)?$/);
    if (m) {
      const key = m[1];
      const val = (m[2] ?? m[3] ?? m[4] ?? "").trim();
      if (val.length < 8 || BENIGN_ENV_KEYS.has(key) || BENIGN_VALUE_RE.test(val)) continue;
      if (SECRET_ENV_KEY_RE.test(key) || !/\s/.test(val)) out.add(val);
      continue;
    }
    // Outside KEY=VALUE lines, only taint tokens that actually look like secrets (known prefix or high entropy).
    for (const tok of line.split(/[\s"'=:,;()\[\]{}]+/)) {
      if (tok.length < 16) continue;
      const matchesRule = PATTERN_RULES.some((r) => {
        r.re.lastIndex = 0;
        return r.re.test(tok);
      });
      if (matchesRule || entropyHit(tok)) out.add(tok);
    }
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
