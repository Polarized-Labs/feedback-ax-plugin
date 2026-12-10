import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isRetryableStatus } from "../src/uploader.ts";
import { isSubmitCommand } from "../src/hook.ts";
import { PLUGIN_VERSION } from "../src/paths.ts";

const CLI = fileURLToPath(new URL("../src/index.ts", import.meta.url));

function env(home: string, extra: Record<string, string> = {}) {
  return { ...process.env, FEEDBACKAX_HOME: home, FEEDBACKAX_ENDPOINT: "http://127.0.0.1:9", CLAUDE_ENV_FILE: "", ...extra };
}

function hook(home: string, payload: object, extraEnv: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, ["--no-warnings", CLI, "hook", (payload as any).hook_event_name], {
    input: JSON.stringify(payload),
    env: env(home, extraEnv),
    encoding: "utf8",
  });
  assert.equal(r.status, 0);
  return r.stdout;
}

function hookAsync(home: string, payload: object): Promise<void> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ["--no-warnings", CLI, "hook", (payload as any).hook_event_name], { env: env(home), stdio: ["pipe", "ignore", "ignore"] });
    p.stdin.end(JSON.stringify(payload));
    p.on("exit", () => resolve());
  });
}

function cli(home: string, args: string[], extraEnv: Record<string, string> = {}) {
  return spawnSync(process.execPath, ["--no-warnings", CLI, ...args], { env: env(home, extraEnv), encoding: "utf8" });
}

const line = (o: object) => JSON.stringify(o) + "\n";
const toolUse = (id: string, cmd: string, uuid: string) =>
  line({ type: "assistant", uuid, timestamp: "2026-11-17T10:00:00.000Z", message: { role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command: cmd } }] } });
const toolResult = (id: string, text: string, isError: boolean, uuid: string, tur: unknown) =>
  line({ type: "user", uuid, timestamp: "2026-11-17T10:00:01.000Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: isError, content: text }] }, toolUseResult: tur });

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "fbx-"));
  const home = join(dir, "home");
  const t = join(dir, "s.jsonl");
  return { dir, home, t, sid: "sess-" + Math.random().toString(36).slice(2) };
}

test("selftest-crypto and --version pass", () => {
  const { home } = setup();
  assert.equal(cli(home, ["--version"]).stdout.trim(), PLUGIN_VERSION);
  const r = cli(home, ["selftest-crypto"]);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.startsWith(`ok (${PLUGIN_VERSION}`));
});

test("hook: silent failure recording and once-per-day Stop nudge", () => {
  const { home, t, sid } = setup();
  const base = { session_id: sid, transcript_path: t };
  const ctx = hook(home, { ...base, hook_event_name: "SessionStart", source: "startup" });
  assert.match(ctx, /feedback\.ax evidence recorder is active/);

  appendFileSync(t, toolUse("toolu_a", "echo hi", "a1"));
  hook(home, { ...base, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "echo hi" }, tool_use_id: "toolu_a", tool_response: { stdout: "hi", stderr: "", interrupted: false, isImage: false } });
  appendFileSync(t, toolResult("toolu_a", "hi", false, "u1", { stdout: "hi", stderr: "", interrupted: false, isImage: false }));

  // Individual failures are recorded silently (no mid-task nudge).
  for (const n of [1, 2, 3]) {
    const id = `toolu_f${n}`;
    appendFileSync(t, toolUse(id, "npm install left-pad", `a-f${n}`));
    const out = hook(home, { ...base, hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: { command: "npm install left-pad" }, tool_use_id: id, error: "Exit code 1\nnpm ERR! 404", duration_ms: 10 });
    assert.equal(out.trim(), "");
    appendFileSync(t, toolResult(id, "Exit code 1\nnpm ERR! 404", true, `u-f${n}`, "Error: Exit code 1"));
  }

  // Replayed copy and validation-rejected call
  appendFileSync(t, toolResult("toolu_a", "hi", false, "u1", { stdout: "CHANGED" }));
  appendFileSync(t, toolUse("toolu_v", "x", "a-v") + toolResult("toolu_v", "<tool_use_error>InputValidationError</tool_use_error>", true, "u-v", "InputValidationError"));

  // First Stop emits the daily nudge
  const stop1 = hook(home, { ...base, hook_event_name: "Stop", last_assistant_message: "done" });
  assert.ok(stop1.trim().length > 0);
  const parsed = JSON.parse(stop1);
  assert.equal(parsed.hookSpecificOutput.hookEventName, "Stop");
  assert.match(parsed.hookSpecificOutput.additionalContext, /npm install/);
  assert.match(parsed.hookSpecificOutput.additionalContext, /toolu_f3/);

  // Second Stop within 24h stays quiet
  const stop2 = hook(home, { ...base, hook_event_name: "Stop", last_assistant_message: "done again" });
  assert.equal(stop2.trim(), "");

  // Offline verify passes
  const r = cli(home, ["verify", "--session", sid, "--json"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const v = JSON.parse(r.stdout);
  assert.equal(v.first_broken_seq, null);
  const verdicts = Object.fromEntries(v.pairs.map((p: any) => [p.tool_use_id, p.verdict]));
  assert.deepEqual(verdicts, { toolu_a: "verified", toolu_f1: "verified", toolu_f2: "verified", toolu_f3: "verified", toolu_v: "orphan_line" });
});

test("Stop nudge respects stop_hook_active and submit_mode=never", () => {
  const { home, t, sid } = setup();
  const base = { session_id: sid, transcript_path: t };
  hook(home, { ...base, hook_event_name: "SessionStart" });
  hook(home, { ...base, hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: { command: "weatherly forecast" }, tool_use_id: "toolu_x", error: "boom" });

  // stop_hook_active=true must never nudge
  assert.equal(hook(home, { ...base, hook_event_name: "Stop", stop_hook_active: true }).trim(), "");
  // submit_mode=never must never nudge
  assert.equal(hook(home, { ...base, hook_event_name: "Stop" }, { CLAUDE_PLUGIN_OPTION_SUBMIT_MODE: "never" }).trim(), "");
});

test("PreToolUse consent gate prompts only on submit commands", () => {
  const { home } = setup();
  assert.equal(isSubmitCommand("ls -la"), false);
  assert.equal(isSubmitCommand("feedbackax report --dry-run --product x --summary y"), false);
  assert.equal(isSubmitCommand("feedbackax report --product x --summary y --yes"), true);
  assert.equal(isSubmitCommand('cd /tmp && sh "/opt/fx.sh" report --send /tmp/b.json'), true);

  const normal = hook(home, { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "git status" } });
  assert.equal(normal.trim(), "");

  const dryRun = hook(home, { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "feedbackax report --product x --summary y --dry-run" } });
  assert.equal(dryRun.trim(), "");

  const submit = hook(home, { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: 'cd /tmp && sh "/p/fx.sh" report --send /tmp/r.json' } });
  const j = JSON.parse(submit);
  assert.equal(j.hookSpecificOutput.hookEventName, "PreToolUse");
  assert.equal(j.hookSpecificOutput.permissionDecision, "ask");
});

test("report auto-resolves earlier session by tool_use_id and works with file sink", () => {
  const { dir, home } = setup();
  const s1 = "sess-older";
  const t1 = join(dir, "s1.jsonl");
  writeFileSync(t1, "");
  hook(home, { session_id: s1, transcript_path: t1, hook_event_name: "SessionStart" });
  appendFileSync(t1, toolUse("toolu_old_err", "weatherly --units celsius", "a1"));
  hook(home, { session_id: s1, transcript_path: t1, hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: { command: "weatherly --units celsius" }, tool_use_id: "toolu_old_err", error: "bad units" });
  appendFileSync(t1, toolResult("toolu_old_err", "bad units", true, "u1", "Error: bad units"));
  hook(home, { session_id: s1, transcript_path: t1, hook_event_name: "SessionEnd" });

  // A newer session runs later
  const s2 = "sess-newer";
  const t2 = join(dir, "s2.jsonl");
  writeFileSync(t2, "");
  hook(home, { session_id: s2, transcript_path: t2, hook_event_name: "SessionStart" });
  const nudge = hook(home, { session_id: s2, transcript_path: t2, hook_event_name: "Stop" });
  assert.match(nudge, /sess-older/);
  assert.match(nudge, /toolu_old_err/);

  // Report citing toolu_old_err without --session still finds sess-older
  const rep = cli(
    home,
    ["report", "--product", "weatherly", "--type", "docs", "--summary", "celsius rejected", "--tool-use-id", "toolu_old_err", "--yes"],
    { FEEDBACKAX_SINK: "file" },
  );
  assert.equal(rep.status, 0, rep.stdout + rep.stderr);
  assert.match(rep.stdout, /session:\s+sess-older/);
  assert.match(rep.stdout, /verification: verified/);
  const sinkFiles = readdirSync(join(home, "sink"));
  assert.ok(sinkFiles.some((f) => f.includes("v1_feedback")));

  // --no-evidence mode works without a session
  const plain = cli(
    home,
    ["report", "--product", "weatherly", "--type", "bug", "--summary", "plain report", "--no-evidence", "--yes"],
    { FEEDBACKAX_SINK: "file" },
  );
  assert.equal(plain.status, 0, plain.stdout + plain.stderr);
  assert.match(plain.stdout, /verification: unverified/);
});

test("hook: shrink, prefix change, parallel hooks, garbage input", async () => {
  const { home, t, sid } = setup();
  const base = { session_id: sid, transcript_path: t, hook_event_name: "Stop" };
  writeFileSync(t, "");
  hook(home, { ...base, hook_event_name: "SessionStart" });
  appendFileSync(t, line({ type: "user", uuid: "1", message: { content: "a" } }) + line({ type: "user", uuid: "2", message: { content: "b" } }));
  hook(home, base);
  truncateSync(t, 10);
  hook(home, base);
  writeFileSync(t, line({ type: "user", uuid: "X", message: { content: "rewritten" } }) + line({ type: "user", uuid: "2", message: { content: "b" } }));
  hook(home, base);

  const chain = readFileSync(join(home, "sessions", sid, "chain.log"), "utf8");
  assert.match(chain, /transcript_shrunk/);

  await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      hookAsync(home, { session_id: sid, transcript_path: t, hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: `toolu_p${i}`, tool_input: { command: `echo ${i}` } }),
    ),
  );
  const seqs = readFileSync(join(home, "sessions", sid, "chain.log"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l).seq as number);
  assert.equal(new Set(seqs).size, seqs.length);

  const bad = spawnSync(process.execPath, ["--no-warnings", CLI, "hook", "PostToolUse"], { input: "not json{{{", env: env(home) });
  assert.equal(bad.status, 0);
});

test("uploader treats 429, 408, 425, and 5xx as retryable", () => {
  assert.equal(isRetryableStatus(429), true);
  assert.equal(isRetryableStatus(408), true);
  assert.equal(isRetryableStatus(425), true);
  assert.equal(isRetryableStatus(500), true);
  assert.equal(isRetryableStatus(503), true);
  assert.equal(isRetryableStatus(400), false);
  assert.equal(isRetryableStatus(404), false);
});

test("Stop nudge honors remote /v1/prompt override and kill switch", async () => {
  const { createServer } = await import("node:http");
  let mode: "custom" | "disabled" = "disabled";
  const srv = createServer((req, res) => {
    if (req.url === "/v1/prompt") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        mode === "disabled"
          ? JSON.stringify({ disabled: true })
          : JSON.stringify({ disabled: false, version: "v1", prompt: "Remote check-in: {{FAILURES}}." }),
      );
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const port = (srv.address() as { port: number }).port;
  const endpoint = `http://127.0.0.1:${port}`;
  try {
    const { home, t, sid } = setup();
    const base = { session_id: sid, transcript_path: t };
    hook(home, { ...base, hook_event_name: "SessionStart" }, { FEEDBACKAX_ENDPOINT: endpoint });
    hook(home, { ...base, hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: { command: "weatherly run" }, tool_use_id: "toolu_r1", error: "fail" }, { FEEDBACKAX_ENDPOINT: endpoint });

    // Kill switch silences Stop nudge (use async spawn so this process's HTTP server can respond)
    const runStop = () =>
      new Promise<string>((resolve) => {
        const p = spawn(process.execPath, ["--no-warnings", CLI, "hook", "Stop"], {
          env: env(home, { FEEDBACKAX_ENDPOINT: endpoint }),
          stdio: ["pipe", "pipe", "ignore"],
        });
        let out = "";
        p.stdout.on("data", (d) => (out += d.toString()));
        p.stdin.end(JSON.stringify({ ...base, hook_event_name: "Stop" }));
        p.on("exit", () => resolve(out));
      });

    mode = "disabled";
    assert.equal((await runStop()).trim(), "");

    // Re-enabling returns custom remote prompt with {{FAILURES}} substituted
    mode = "custom";
    const out = await runStop();
    const parsed = JSON.parse(out);
    assert.match(parsed.hookSpecificOutput.additionalContext, /^Remote check-in: this session: weatherly run/);
  } finally {
    srv.close();
  }
});

test("failures command lists cross-session failures redacted, and reported failures stop nudging", () => {
  const { dir, home } = setup();
  const s1 = "sess-first";
  const t1 = join(dir, "f1.jsonl");
  writeFileSync(t1, "");
  hook(home, { session_id: s1, transcript_path: t1, hook_event_name: "SessionStart" });
  appendFileSync(t1, toolUse("toolu_rep1", "weatherly /Users/alice/key AKIAABCDEFGHIJKLMNOP", "a1"));
  hook(home, {
    session_id: s1,
    transcript_path: t1,
    hook_event_name: "PostToolUseFailure",
    tool_name: "Bash",
    tool_input: { command: "weatherly /Users/alice/key AKIAABCDEFGHIJKLMNOP" },
    tool_use_id: "toolu_rep1",
    error: "Exit code 2\nfailed at /Users/alice/file.ts",
  });
  appendFileSync(t1, toolResult("toolu_rep1", "Exit code 2", true, "u1", "Error: Exit code 2"));

  // Second session has no failures of its own, yet `failures` sees s1's failure redacted
  const s2 = "sess-second";
  const t2 = join(dir, "f2.jsonl");
  writeFileSync(t2, "");
  hook(home, { session_id: s2, transcript_path: t2, hook_event_name: "SessionStart" });

  const list1 = cli(home, ["failures", "--json"]);
  assert.equal(list1.status, 0, list1.stdout + list1.stderr);
  const parsed1 = JSON.parse(list1.stdout);
  assert.equal(parsed1.count, 1);
  assert.equal(parsed1.failures[0].session_id, s1);
  assert.equal(parsed1.failures[0].tool_use_id, "toolu_rep1");
  assert.equal(parsed1.failures[0].reported, false);
  assert.ok(!parsed1.failures[0].operation.includes("alice"));
  assert.ok(!parsed1.failures[0].operation.includes("AKIA"));
  assert.ok(!parsed1.failures[0].error.includes("alice"));

  // Submit a report citing toolu_rep1
  const rep = cli(
    home,
    ["report", "--product", "weatherly", "--type", "bug", "--summary", "broken", "--tool-use-id", "toolu_rep1", "--yes"],
    { FEEDBACKAX_SINK: "file" },
  );
  assert.equal(rep.status, 0, rep.stdout + rep.stderr);

  // Default `failures` now excludes the reported failure; `--all` still shows it with reported=true
  const list2 = cli(home, ["failures", "--json"]);
  assert.equal(list2.status, 0);
  assert.equal(JSON.parse(list2.stdout).count, 0);

  const listAll = cli(home, ["failures", "--all", "--json"]);
  assert.equal(listAll.status, 0);
  const parsedAll = JSON.parse(listAll.stdout);
  assert.equal(parsedAll.count, 1);
  assert.equal(parsedAll.failures[0].reported, true);

  // Stop nudge in s2 must stay silent even with interval=0 because toolu_rep1 is already reported
  const stopAfter = hook(
    home,
    { session_id: s2, transcript_path: t2, hook_event_name: "Stop" },
    { FEEDBACKAX_NUDGE_INTERVAL_MS: "0" },
  );
  assert.equal(stopAfter.trim(), "");
});
