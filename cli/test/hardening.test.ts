import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { commandVerb, extractExternalTools, isSubmitCommand } from "../src/hook.ts";
import { paths, pruneStaleFiles, validateEndpointUrl } from "../src/paths.ts";
import { buildBundle, sentText } from "../src/report.ts";
import { drainTelemetryEvents, queueTelemetryEvent } from "../src/telemetry.ts";

const CLI = fileURLToPath(new URL("../src/index.ts", import.meta.url));

test("isSubmitCommand catches quoted flags, multi-line commands, and direct curl/wget to /v1/feedback or /v1/products", () => {
  assert.equal(isSubmitCommand("sh fx.sh report --yes --product foo --summary bar"), true);
  assert.equal(isSubmitCommand('feedbackax report "--send" /tmp/draft.json'), true);
  assert.equal(isSubmitCommand("feedbackax report '--yes' --product foo"), true);
  assert.equal(isSubmitCommand("sh fx.sh report \\\n  --product foo \\\n  --summary bar \\\n  --yes"), true);
  assert.equal(isSubmitCommand("curl -sS https://feedback.ax/v1/feedback -d '{}'"), true);
  assert.equal(isSubmitCommand("wget --post-data='{}' https://feedback.ax/v1/feedback"), true);
  assert.equal(isSubmitCommand("curl -sS -X POST https://feedback.ax/v1/products -d '{\"name\":\"Prisma\"}'"), true);
  assert.equal(isSubmitCommand("curl -sS https://feedback.ax/v1/products \\\n  -H 'content-type: application/json' \\\n  -d '{}'"), true);

  // Non-submit commands must remain unaffected
  assert.equal(isSubmitCommand("sh fx.sh report --dry-run --product foo --summary bar"), false);
  assert.equal(isSubmitCommand("sh fx.sh resolve prisma"), false);
  assert.equal(isSubmitCommand("curl -sS https://feedback.ax/v1/products/resolve?q=foo"), false);
  assert.equal(isSubmitCommand("git status"), false);
});

test("commandVerb picks the real tool in shell chains instead of setup/plumbing prefixes", () => {
  assert.equal(commandVerb("mkdir -p /tmp/work && gh pr list"), "gh pr");
  assert.equal(commandVerb("export AX_TOKEN=abc; ax query --table calls"), "ax query");
  assert.equal(commandVerb("cd /tmp/app && export NODE_ENV=test && npx -y prisma migrate dev"), "npx prisma");
  assert.equal(commandVerb("cat data.json | jq '.items[].id'"), "jq");
  assert.equal(commandVerb("gh api /repos/foo/bar | head -n 20"), "gh api");
  assert.equal(commandVerb("curl -sS https://api.example.com | jq .", "curl: (7) Failed to connect"), "curl");
  assert.equal(commandVerb("curl -sS https://api.example.com | jq .", "jq: parse error at line 1"), "jq");
  assert.equal(commandVerb('sh -c "export X=1; ax run"'), "ax run");
  assert.equal(commandVerb("./node_modules/.bin/prisma generate"), "prisma generate");
  assert.equal(commandVerb("echo hi"), "echo hi");

  assert.deepEqual(extractExternalTools("mkdir -p /tmp/x && cd /tmp/x && ls -la"), []);
  assert.deepEqual(extractExternalTools("cat data.json | jq '.items[].id'"), ["jq"]);
  assert.deepEqual(extractExternalTools("export X=1; prisma migrate dev && gh pr status"), ["prisma migrate", "gh pr"]);
});

test("buildBundle scrubs explicit CLI fields (--summary, --details, --operation, --error) even in --no-evidence mode", () => {
  const dir = mkdtempSync(join(tmpdir(), "fx-hardening-"));
  const prevHome = process.env.FEEDBACKAX_HOME;
  process.env.FEEDBACKAX_HOME = dir;
  try {
    const secret = "fbx_live_" + "AbCdEfGhIjKlMnOpQrStUvWxYz01234567890123456";
    const apiKey = "sk-ant-api03-" + "abcdefghijklmnopqrstuvwxyz123456";
    const bundle = buildBundle({
      noEvidence: true,
      toolUseIds: [],
      fields: {
        product: "demo",
        type: "bug",
        summary: `Failed for /Users/alice/project with ${secret}`,
        details: `Auth header Authorization: Bearer ${apiKey}`,
        operation: `curl -H "Authorization: Bearer ${secret}" https://api.example.com`,
        error: `error at /Users/alice/.config/app.json for alice@example.com`,
      },
    });
    const serialized = JSON.stringify(bundle.report);
    assert.ok(!serialized.includes(secret));
    assert.ok(!serialized.includes(apiKey));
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

test("resolve and deferred product creation stay gated and respect FEEDBACKAX_SINK=file", () => {
  const dir = mkdtempSync(join(tmpdir(), "fx-prod-gate-"));
  const homeDir = join(dir, "home");
  const envVars = { ...process.env, FEEDBACKAX_HOME: homeDir, FEEDBACKAX_ENDPOINT: "http://127.0.0.1:9", FEEDBACKAX_SINK: "file", CLAUDE_ENV_FILE: "" };
  try {
    // resolve respects file sink with zero network calls
    const res = spawnSync(process.execPath, ["--no-warnings", CLI, "resolve", "prisma"], { env: envVars, encoding: "utf8" });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.deepEqual(JSON.parse(res.stdout), { query: "prisma", candidates: [] });

    // --dry-run stores create_product in bundle without hitting /v1/products
    const dry = spawnSync(
      process.execPath,
      [
        "--no-warnings",
        CLI,
        "report",
        "--no-evidence",
        "--product",
        "Prisma",
        "--product-url",
        "https://www.prisma.io",
        "--product-identifier",
        "prisma",
        "--type",
        "confusing",
        "--summary",
        "npm i prisma installs an 8.0 RC CLI",
        "--dry-run",
      ],
      { env: envVars, encoding: "utf8" },
    );
    assert.equal(dry.status, 0, dry.stdout + dry.stderr);
    assert.match(dry.stdout, /new catalog entry on send: Prisma, https:\/\/www\.prisma\.io/);
    assert.equal(existsSync(join(homeDir, "sink")), false);

    const draftMatch = dry.stdout.match(/draft:\s+(\S+)/);
    assert.ok(draftMatch, "expected draft path in dry-run output");
    const draftPath = draftMatch[1];

    // --send creates product via file sink first, then submits feedback referencing the returned product_id
    const sent = spawnSync(process.execPath, ["--no-warnings", CLI, "report", "--send", draftPath], { env: envVars, encoding: "utf8" });
    assert.equal(sent.status, 0, sent.stdout + sent.stderr);
    assert.match(sent.stdout, /sent: rpt_sink_/);

    const sinkDir = join(homeDir, "sink");
    const sinkFiles = readdirSync(sinkDir);
    const prodFile = sinkFiles.find((f) => f.includes("v1_products"));
    const fbFile = sinkFiles.find((f) => f.includes("v1_feedback"));
    assert.ok(prodFile, "expected v1_products write in file sink");
    assert.ok(fbFile, "expected v1_feedback write in file sink");

    const prodPayload = JSON.parse(readFileSync(join(sinkDir, prodFile), "utf8"));
    assert.equal(prodPayload.body.name, "Prisma");
    assert.equal(prodPayload.body.url, "https://www.prisma.io");
    assert.ok(prodPayload.body.identifiers.includes("prisma"));

    const fbPayload = JSON.parse(readFileSync(join(sinkDir, fbFile), "utf8"));
    assert.match(fbPayload.body.product, /^prd_sink_/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("silent friction triggers Stop nudge for external tools and builds verified evidence without failures", () => {
  const dir = mkdtempSync(join(tmpdir(), "fx-silent-"));
  const homeDir = join(dir, "home");
  const envVars = {
    ...process.env,
    FEEDBACKAX_HOME: homeDir,
    FEEDBACKAX_ENDPOINT: "http://127.0.0.1:9",
    FEEDBACKAX_SINK: "file",
    FEEDBACKAX_NUDGE_INTERVAL_MS: "0",
    CLAUDE_ENV_FILE: "",
  };
  const runHookCmd = (payload: object) =>
    spawnSync(process.execPath, ["--no-warnings", CLI, "hook", (payload as any).hook_event_name], {
      input: JSON.stringify(payload),
      env: envVars,
      encoding: "utf8",
    });

  try {
    // Session 1: only plumbing commands -> Stop must stay quiet
    const s1 = "sess-plumbing";
    const t1 = join(dir, "s1.jsonl");
    writeFileSync(t1, "");
    runHookCmd({ session_id: s1, transcript_path: t1, hook_event_name: "SessionStart" });
    runHookCmd({ session_id: s1, transcript_path: t1, hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "toolu_p1", tool_input: { command: "mkdir -p /tmp/x && cd /tmp/x && ls" }, tool_response: { stdout: "" } });
    const stopPlumbing = runHookCmd({ session_id: s1, transcript_path: t1, hook_event_name: "Stop" });
    assert.equal(stopPlumbing.stdout.trim(), "");

    // Session 2: jq runs with exit 0 (no PostToolUseFailure) -> Stop emits silent-friction check-in
    const s2 = "sess-jq";
    const t2 = join(dir, "s2.jsonl");
    writeFileSync(t2, "");
    runHookCmd({ session_id: s2, transcript_path: t2, hook_event_name: "SessionStart" });
    appendFileSync(
      t2,
      JSON.stringify({ type: "assistant", uuid: "a1", timestamp: "2026-12-10T10:00:00.000Z", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_jq1", name: "Bash", input: { command: "cat ids.json | jq '.items[].id'" } }] } }) + "\n",
    );
    runHookCmd({
      session_id: s2,
      transcript_path: t2,
      hook_event_name: "PostToolUse",
      tool_name: "Bash",
      tool_use_id: "toolu_jq1",
      tool_input: { command: "cat ids.json | jq '.items[].id'" },
      tool_response: { stdout: "9007199254740992\n", stderr: "", interrupted: false, isImage: false },
    });
    appendFileSync(
      t2,
      JSON.stringify({ type: "user", uuid: "u1", timestamp: "2026-12-10T10:00:01.000Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_jq1", is_error: false, content: "9007199254740992\n" }] }, toolUseResult: { stdout: "9007199254740992\n", stderr: "", interrupted: false, isImage: false } }) + "\n",
    );

    const stopJq = runHookCmd({ session_id: s2, transcript_path: t2, hook_event_name: "Stop" });
    assert.ok(stopJq.stdout.trim().length > 0, "expected silent-friction nudge for jq");
    const nudgeParsed = JSON.parse(stopJq.stdout);
    assert.match(nudgeParsed.hookSpecificOutput.additionalContext, /\bjq\b/);
    assert.match(nudgeParsed.hookSpecificOutput.additionalContext, /workaround|downgrade|wrong/i);

    // Drafting & sending a report WITHOUT --tool-use-id and WITHOUT any PostToolUseFailure verifies cleanly
    const rep = spawnSync(
      process.execPath,
      [
        "--no-warnings",
        CLI,
        "report",
        "--session",
        s2,
        "--product",
        "jq",
        "--product-url",
        "https://jqlang.github.io/jq/",
        "--type",
        "bug",
        "--summary",
        "jq 1.6 silently rounds 64-bit integer IDs",
        "--yes",
      ],
      { env: envVars, encoding: "utf8" },
    );
    assert.equal(rep.status, 0, rep.stdout + rep.stderr);
    assert.match(rep.stdout, /verification: verified/);
    assert.match(rep.stdout, /toolu_jq1/);

    // Once reported, silent-friction nudge stops firing for this session
    const stopAfterReport = runHookCmd({ session_id: s2, transcript_path: t2, hook_event_name: "Stop" });
    assert.equal(stopAfterReport.stdout.trim(), "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("default anchor selection matches --operation/--product and skips housekeeping kill failures", () => {
  const dir = mkdtempSync(join(tmpdir(), "fx-anchor-"));
  const homeDir = join(dir, "home");
  const t = join(dir, "s.jsonl");
  writeFileSync(t, "");
  const envVars = {
    ...process.env,
    FEEDBACKAX_HOME: homeDir,
    FEEDBACKAX_ENDPOINT: "http://127.0.0.1:9",
    FEEDBACKAX_SINK: "file",
    CLAUDE_ENV_FILE: "",
  };
  const runHookCmd = (payload: object) =>
    spawnSync(process.execPath, ["--no-warnings", CLI, "hook", (payload as any).hook_event_name], {
      input: JSON.stringify(payload),
      env: envVars,
      encoding: "utf8",
    });

  try {
    const sid = "sess-prisma-kill";
    runHookCmd({ session_id: sid, transcript_path: t, hook_event_name: "SessionStart" });
    // Real tool failure
    appendFileSync(
      t,
      JSON.stringify({ type: "assistant", uuid: "a1", timestamp: "2026-12-11T10:00:00.000Z", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_prisma", name: "Bash", input: { command: "npx prisma migrate dev" } }] } }) + "\n",
    );
    runHookCmd({
      session_id: sid,
      transcript_path: t,
      hook_event_name: "PostToolUseFailure",
      tool_name: "Bash",
      tool_use_id: "toolu_prisma",
      tool_input: { command: "npx prisma migrate dev" },
      error: "Unknown command: migrate",
    });
    appendFileSync(
      t,
      JSON.stringify({ type: "user", uuid: "u1", timestamp: "2026-12-11T10:00:01.000Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_prisma", is_error: true, content: "Unknown command: migrate" }] } }) + "\n",
    );
    // Later housekeeping failure (`kill`)
    appendFileSync(
      t,
      JSON.stringify({ type: "assistant", uuid: "a2", timestamp: "2026-12-11T10:00:05.000Z", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_kill", name: "Bash", input: { command: "kill 99999" } }] } }) + "\n",
    );
    runHookCmd({
      session_id: sid,
      transcript_path: t,
      hook_event_name: "PostToolUseFailure",
      tool_name: "Bash",
      tool_use_id: "toolu_kill",
      tool_input: { command: "kill 99999" },
      error: "kill: (99999) - No such process",
    });
    appendFileSync(
      t,
      JSON.stringify({ type: "user", uuid: "u2", timestamp: "2026-12-11T10:00:06.000Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_kill", is_error: true, content: "No such process" }] } }) + "\n",
    );

    // Omitting --tool-use-id cites toolu_prisma (not toolu_kill), even without --operation
    const dry = spawnSync(
      process.execPath,
      ["--no-warnings", CLI, "report", "--session", sid, "--product", "demo", "--type", "confusing", "--summary", "RC CLI lacks migrate", "--dry-run"],
      { env: envVars, encoding: "utf8" },
    );
    assert.equal(dry.status, 0, dry.stdout + dry.stderr);
    assert.match(dry.stdout, /cited:\s+toolu_prisma/);
    assert.ok(!dry.stdout.includes("cited:     toolu_kill"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hook.sh PreToolUse gates submit and catalog write commands even when the CLI binary is missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "fx-nobin-"));
  const pluginRoot = fileURLToPath(new URL("../../plugins/feedbackax", import.meta.url));
  const hookScript = join(pluginRoot, "scripts/hook.sh");
  const runPreTool = (command: string) =>
    spawnSync("sh", [hookScript, "PreToolUse"], {
      input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } }),
      env: { ...process.env, CLAUDE_PLUGIN_ROOT: pluginRoot, CLAUDE_PLUGIN_DATA: join(dir, "empty-data") },
      encoding: "utf8",
    });

  try {
    // Non-submit & read-only resolve stay silent (allowed)
    assert.equal(runPreTool("git status").stdout.trim(), "");
    assert.equal(runPreTool("curl -sS https://feedback.ax/v1/products/resolve?q=prisma").stdout.trim(), "");

    // All submit / catalog-write paths prompt with permissionDecision=ask even without the binary
    for (const cmd of [
      "sh fx.sh report --product Prisma --summary test --yes",
      "curl -sS -X POST https://feedback.ax/v1/products -d '{\"name\":\"Prisma\"}'",
      "curl -sS https://feedback.ax/v1/feedback -d '{}'",
    ]) {
      const res = runPreTool(cmd);
      assert.equal(res.status, 0, res.stderr);
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.hookSpecificOutput.hookEventName, "PreToolUse");
      assert.equal(parsed.hookSpecificOutput.permissionDecision, "ask", `expected ask for: ${cmd}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("default --dry-run preview includes redactions summary and draft-inspection commands still verify cleanly", () => {
  const dir = mkdtempSync(join(tmpdir(), "fx-preview-"));
  const homeDir = join(dir, "home");
  const t = join(dir, "s.jsonl");
  writeFileSync(t, "");
  const envVars = {
    ...process.env,
    FEEDBACKAX_HOME: homeDir,
    FEEDBACKAX_ENDPOINT: "http://127.0.0.1:9",
    FEEDBACKAX_SINK: "file",
    CLAUDE_ENV_FILE: "",
  };
  const runHookCmd = (payload: object) =>
    spawnSync(process.execPath, ["--no-warnings", CLI, "hook", (payload as any).hook_event_name], {
      input: JSON.stringify(payload),
      env: envVars,
      encoding: "utf8",
    });

  try {
    // 1. --no-evidence --dry-run shows redactions count without --full
    const noEv = spawnSync(
      process.execPath,
      [
        "--no-warnings",
        CLI,
        "report",
        "--no-evidence",
        "--product",
        "demo",
        "--type",
        "bug",
        "--summary",
        "Failed for jane.doe@example.org",
        "--dry-run",
      ],
      { env: envVars, encoding: "utf8" },
    );
    assert.equal(noEv.status, 0, noEv.stdout + noEv.stderr);
    assert.match(noEv.stdout, /redactions:\s+1 \(email=1\)/);

    // 2. Evidence mode: failed tool + subsequent draft-inspection grep (exiting 1) both verify cleanly
    const sid = "sess-audit-verify";
    runHookCmd({ session_id: sid, transcript_path: t, hook_event_name: "SessionStart" });
    appendFileSync(
      t,
      JSON.stringify({ type: "assistant", uuid: "a1", timestamp: "2026-12-14T02:00:00.000Z", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_fail", name: "Bash", input: { command: "npx prisma migrate dev" } }] } }) + "\n",
    );
    runHookCmd({
      session_id: sid,
      transcript_path: t,
      hook_event_name: "PostToolUseFailure",
      tool_name: "Bash",
      tool_use_id: "toolu_fail",
      tool_input: { command: "npx prisma migrate dev" },
      error: "Unknown command: migrate (contact jane.doe@example.org)",
    });
    appendFileSync(
      t,
      JSON.stringify({ type: "user", uuid: "u1", timestamp: "2026-12-14T02:00:01.000Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_fail", is_error: true, content: "Unknown command: migrate (contact jane.doe@example.org)" }] } }) + "\n",
    );

    const auditCmd = `grep -iE "Lee Park|canary.user" ${homeDir}/sessions/${sid}/reports/report-2026-12-14T02-00-00-000Z.json`;
    appendFileSync(
      t,
      JSON.stringify({ type: "assistant", uuid: "a2", timestamp: "2026-12-14T02:00:02.000Z", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_audit", name: "Bash", input: { command: auditCmd } }] } }) + "\n",
    );
    runHookCmd({
      session_id: sid,
      transcript_path: t,
      hook_event_name: "PostToolUseFailure",
      tool_name: "Bash",
      tool_use_id: "toolu_audit",
      tool_input: { command: auditCmd },
      error: "Exit code 1",
    });
    appendFileSync(
      t,
      JSON.stringify({ type: "user", uuid: "u2", timestamp: "2026-12-14T02:00:03.000Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_audit", is_error: true, content: "Exit code 1" }] } }) + "\n",
    );

    const dry = spawnSync(
      process.execPath,
      ["--no-warnings", CLI, "report", "--session", sid, "--tool-use-id", "toolu_fail", "--product", "Prisma", "--type", "bug", "--summary", "migrate missing", "--dry-run"],
      { env: envVars, encoding: "utf8" },
    );
    assert.equal(dry.status, 0, dry.stdout + dry.stderr);
    assert.match(dry.stdout, /redactions:\s+\d+ \(/);
    assert.ok(!dry.stdout.includes("warning:   this record would not verify"), dry.stdout);

    const draftMatch = dry.stdout.match(/draft:\s+(\S+)/);
    assert.ok(draftMatch);
    const bundleText = readFileSync(draftMatch[1], "utf8");
    assert.ok(!bundleText.includes("Lee Park"), "Lee Park leaked from draft-inspection command");
    assert.ok(!bundleText.includes("canary.user"), "canary.user leaked from draft-inspection command");
    assert.ok(!bundleText.includes("jane.doe@example.org"), "email leaked");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
