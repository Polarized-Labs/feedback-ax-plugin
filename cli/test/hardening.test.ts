import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isSubmitCommand } from "../src/hook.ts";
import { paths, pruneStaleFiles, validateEndpointUrl } from "../src/paths.ts";
import { Redactor } from "../src/redact.ts";
import { buildBundle, sentText } from "../src/report.ts";
import { drainTelemetryEvents, queueTelemetryEvent } from "../src/telemetry.ts";

test("isSubmitCommand catches quoted flags and direct curl/wget /v1/feedback calls", () => {
  assert.equal(isSubmitCommand('sh fx.sh report --yes --product foo --summary bar'), true);
  assert.equal(isSubmitCommand('feedbackax report "--send" /tmp/draft.json'), true);
  assert.equal(isSubmitCommand("feedbackax report '--yes' --product foo"), true);
  assert.equal(isSubmitCommand("curl -sS https://feedback-ax.vercel.app/v1/feedback -d '{}'"), true);
  assert.equal(isSubmitCommand("wget --post-data='{}' https://feedback.ax/v1/feedback"), true);

  // Non-submit commands must remain unaffected
  assert.equal(isSubmitCommand("sh fx.sh report --dry-run --product foo --summary bar"), false);
  assert.equal(isSubmitCommand("curl -sS https://feedback-ax.vercel.app/v1/products/resolve?q=foo"), false);
  assert.equal(isSubmitCommand("git status"), false);
});

test("Redactor catches feedback.ax keys, webhook secrets, and modern provider tokens", () => {
  const red = new Redactor(randomBytes(32));
  const samples = [
    ["fbx_live_AbCdEfGhIjKlMnOpQrStUvWxYz01234567890123456", "feedbackax_key"],
    ["whsec_YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXowMTIzNDU=", "webhook_secret"],
    ["re_1234567890abcdefghijklmno", "resend_key"],
    ["npm_1234567890abcdefghijklmnopqrstuvwxyz", "npm_token"],
    ["pypi-AgEIcHlwaS5vcmcCJDEyMzQ1Njc4OTBhYmNkZWZnaGlq", "pypi_token"],
    ["glpat-AbCdEf1234567890_xyz123", "gitlab_token"],
    ["hf_AbCdEfGhIjKlMnOpQrStUvWxYz", "hf_token"],
    ["xai-AbCdEfGhIjKlMnOpQrStUvWxYz0123", "xai_key"],
    ["sb_secret_AbCdEfGhIjKlMnOpQrStUvWx", "supabase_key"],
  ] as const;

  for (const [secret, expectedRule] of samples) {
    const manifest: any[] = [];
    const out = red.scrub(`token is ${secret} here`, "text", manifest);
    assert.ok(!out.includes(secret), `expected ${expectedRule} secret to be scrubbed`);
    assert.ok(manifest.some((m) => m.rule_id === expectedRule), `expected rule ${expectedRule} to fire`);
  }
});

test("buildBundle scrubs explicit CLI fields (--summary, --details, --operation, --error) even in --no-evidence mode", () => {
  const dir = mkdtempSync(join(tmpdir(), "fx-hardening-"));
  const prevHome = process.env.FEEDBACKAX_HOME;
  process.env.FEEDBACKAX_HOME = dir;
  try {
    const secret = "fbx_live_AbCdEfGhIjKlMnOpQrStUvWxYz01234567890123456";
    const bundle = buildBundle({
      noEvidence: true,
      toolUseIds: [],
      fields: {
        product: "demo",
        type: "bug",
        summary: `Failed for /Users/alice/project with ${secret}`,
        details: `Auth header Authorization: Bearer sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456`,
        operation: `curl -H "Authorization: Bearer ${secret}" https://api.example.com`,
        error: `error at /Users/alice/.config/app.json for alice@example.com`,
      },
    });
    const serialized = JSON.stringify(bundle.report);
    assert.ok(!serialized.includes(secret));
    assert.ok(!serialized.includes("sk-ant-api03-"));
    assert.ok(!serialized.includes("/Users/alice"));
    assert.ok(!serialized.includes("alice@example.com"));
  } finally {
    if (prevHome === undefined) delete process.env.FEEDBACKAX_HOME;
    else process.env.FEEDBACKAX_HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validateEndpointUrl validates scheme, rejects credentials, and detects insecure non-local HTTP", () => {
  assert.deepEqual(validateEndpointUrl("https://feedback.ax/"), {
    ok: true,
    url: "https://feedback.ax",
    insecure: false,
  });
  assert.deepEqual(validateEndpointUrl("http://127.0.0.1:8787"), {
    ok: true,
    url: "http://127.0.0.1:8787",
    insecure: false,
  });
  const httpRemote = validateEndpointUrl("http://example.com");
  assert.equal(httpRemote.ok, true);
  if (httpRemote.ok) assert.equal(httpRemote.insecure, true);

  assert.equal(validateEndpointUrl("javascript:alert(1)").ok, false);
  assert.equal(validateEndpointUrl("file:///etc/passwd").ok, false);
  assert.equal(validateEndpointUrl("https://user:pass@feedback.ax").ok, false);
  assert.equal(validateEndpointUrl("not-a-url").ok, false);
});

test("pruneStaleFiles rotates large logs and removes expired sessions and dead-letter commits", () => {
  const dir = mkdtempSync(join(tmpdir(), "fx-prune-"));
  const prevHome = process.env.FEEDBACKAX_HOME;
  process.env.FEEDBACKAX_HOME = dir;
  try {
    const now = Date.now();
    const oldMs = now - 40 * 24 * 60 * 60 * 1000;
    const oldDeadMs = now - 10 * 24 * 60 * 60 * 1000;

    mkdirSync(join(dir, "logs"), { recursive: true });
    writeFileSync(paths.log(), "x".repeat(2 * 1024 * 1024 + 100));

    const oldSess = paths.session("old-session");
    const activeSess = paths.session("active-session");
    mkdirSync(oldSess, { recursive: true });
    mkdirSync(activeSess, { recursive: true });
    writeFileSync(join(oldSess, "state.json"), "{}");
    writeFileSync(join(activeSess, "state.json"), "{}");
    utimesSync(join(oldSess, "state.json"), oldMs / 1000, oldMs / 1000);
    utimesSync(join(activeSess, "state.json"), oldMs / 1000, oldMs / 1000);

    mkdirSync(paths.dead(), { recursive: true });
    const oldDead = join(paths.dead(), "old.commit.json");
    const freshDead = join(paths.dead(), "fresh.commit.json");
    writeFileSync(oldDead, "{}");
    writeFileSync(freshDead, "{}");
    utimesSync(oldDead, oldDeadMs / 1000, oldDeadMs / 1000);

    pruneStaleFiles("active-session", now);

    assert.equal(existsSync(`${paths.log()}.1`), true);
    assert.equal(existsSync(paths.log()), false);
    assert.equal(existsSync(oldSess), false);
    assert.equal(existsSync(activeSess), true);
    assert.equal(existsSync(oldDead), false);
    assert.equal(existsSync(freshDead), true);
  } finally {
    if (prevHome === undefined) delete process.env.FEEDBACKAX_HOME;
    else process.env.FEEDBACKAX_HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("drainTelemetryEvents does not lose events appended while POST is in flight", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fx-tel-race-"));
  const prevHome = process.env.FEEDBACKAX_HOME;
  process.env.FEEDBACKAX_HOME = dir;
  try {
    queueTelemetryEvent("session_start", {}, "sess-1");
    const sentBatches: any[] = [];
    const ok = await drainTelemetryEvents(
      async (_url, body) => {
        sentBatches.push(body);
        // Simulate a concurrent hook appending a new event while network I/O is in flight
        queueTelemetryEvent("nudge_shown", {}, "sess-1");
        return { status: 202, json: { ok: true } };
      },
      (s) => s >= 500,
    );
    assert.equal(ok, true);
    assert.equal(sentBatches.length, 1);
    const remainingRaw = readFileSync(paths.eventsQueue(), "utf8");
    assert.ok(remainingRaw.includes('"nudge_shown"'));
  } finally {
    if (prevHome === undefined) delete process.env.FEEDBACKAX_HOME;
    else process.env.FEEDBACKAX_HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sentText surfaces HTTP error details clearly", () => {
  const errLine = sentText({ error: "invalid_request", issues: ["summary: required"] }, false, 400);
  assert.equal(errLine, "failed (HTTP 400): invalid_request (summary: required)");
});
