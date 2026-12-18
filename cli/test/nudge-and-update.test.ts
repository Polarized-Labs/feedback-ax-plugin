import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { compareSemver, isNewerVersion } from "../src/update.ts";

const CLI = resolve(import.meta.dirname, "../src/index.ts");

function runCli(args: string[], env: NodeJS.ProcessEnv, input?: string): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    const p = spawn(process.execPath, ["--no-warnings", CLI, ...args], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d.toString()));
    p.stderr.on("data", (d) => (stderr += d.toString()));
    if (input !== undefined) p.stdin.end(input);
    else p.stdin.end();
    p.on("exit", (code) => resolvePromise({ status: code ?? 1, stdout, stderr }));
  });
}

function cleanupDir(dir: string) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // Detached background uploader may still be exiting.
  }
}

test("compareSemver and isNewerVersion handle standard and pre-release versions", () => {
  assert.equal(compareSemver("0.1.8", "0.1.8"), 0);
  assert.equal(compareSemver("0.1.9", "0.1.8"), 1);
  assert.equal(compareSemver("0.1.8", "0.1.9"), -1);
  assert.equal(compareSemver("0.2.0", "0.1.9"), 1);
  assert.equal(compareSemver("1.0.0", "0.9.9"), 1);
  assert.equal(compareSemver("v0.1.9", "0.1.8"), 1);
  assert.equal(isNewerVersion("0.1.9", "0.1.8"), true);
  assert.equal(isNewerVersion("0.1.8", "0.1.8"), false);
  assert.equal(isNewerVersion("0.1.7", "0.1.8"), false);
  assert.equal(isNewerVersion("not-a-version", "0.1.8"), false);
});

test("Stop general check-in fires for coding/SDK sessions without Bash commands and honors remote general_checkin_prompt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fx-general-nudge-"));
  const homeDir = join(dir, "home");
  const transcript = join(dir, "s.jsonl");
  writeFileSync(transcript, "");

  let promptHits = 0;
  const server = createServer((req, res) => {
    if (req.url === "/v1/prompt") {
      promptHits++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          version: "v2",
          prompt: "Failure template: {{FAILURES}}",
          checkin_prompt: "Tools template: {{TOOLS}}",
          general_checkin_prompt: "Remote general check-in: ask about bugs, friction, missing features, or good feedback.",
          latest_plugin_version: "0.1.8",
          update_command: "claude plugin marketplace update feedback-ax && claude plugin update feedbackax@feedback-ax",
        }),
      );
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as any).port;

  const envVars: NodeJS.ProcessEnv = {
    ...process.env,
    FEEDBACKAX_HOME: homeDir,
    FEEDBACKAX_ENDPOINT: `http://127.0.0.1:${port}`,
    CLAUDE_ENV_FILE: "",
  };
  const runHook = (payload: object) =>
    runCli(["hook", (payload as any).hook_event_name], envVars, JSON.stringify(payload));

  try {
    const sid = "sess-sdk-work";
    await runHook({ session_id: sid, transcript_path: transcript, hook_event_name: "SessionStart" });
    // Fewer than 3 meaningful tools -> stay quiet
    await runHook({ session_id: sid, transcript_path: transcript, hook_event_name: "PostToolUse", tool_name: "Edit", tool_use_id: "toolu_e1", tool_input: { file_path: "a.ts" } });
    await runHook({ session_id: sid, transcript_path: transcript, hook_event_name: "PostToolUse", tool_name: "WebFetch", tool_use_id: "toolu_w1", tool_input: { url: "https://docs.example.com" } });
    const stopEarly = await runHook({ session_id: sid, transcript_path: transcript, hook_event_name: "Stop" });
    assert.equal(stopEarly.stdout.trim(), "");

    // 3rd meaningful tool triggers the general check-in using remote general_checkin_prompt
    await runHook({ session_id: sid, transcript_path: transcript, hook_event_name: "PostToolUse", tool_name: "Write", tool_use_id: "toolu_w2", tool_input: { file_path: "b.ts" } });
    const stopGeneral = await runHook({ session_id: sid, transcript_path: transcript, hook_event_name: "Stop" });
    assert.ok(stopGeneral.stdout.trim().length > 0, "expected general check-in nudge");
    const parsed = JSON.parse(stopGeneral.stdout);
    assert.match(parsed.hookSpecificOutput.additionalContext, /Remote general check-in/);
    assert.match(parsed.hookSpecificOutput.additionalContext, /good feedback/i);
    assert.ok(promptHits >= 1);
  } finally {
    server.close();
    cleanupDir(dir);
  }
});

test("Stop non-failure check-in sees earlier-session tools, honors remote checkin_prompt, and surfaces plugin updates on SessionStart + status", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fx-update-nudge-"));
  const homeDir = join(dir, "home");
  const t1 = join(dir, "s1.jsonl");
  const t2 = join(dir, "s2.jsonl");
  writeFileSync(t1, "");
  writeFileSync(t2, "");

  let latestVersion = "0.1.8";
  const server = createServer((req, res) => {
    if (req.url === "/v1/prompt") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          version: "v2",
          prompt: "Failure template: {{FAILURES}}",
          checkin_prompt: "Remote tools check-in for {{TOOLS}}: ask about friction, missing features, or good feedback.",
          general_checkin_prompt: "Remote general check-in",
          latest_plugin_version: latestVersion,
          update_command: "claude plugin marketplace update feedback-ax && claude plugin update feedbackax@feedback-ax",
        }),
      );
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as any).port;

  const envVars: NodeJS.ProcessEnv = {
    ...process.env,
    FEEDBACKAX_HOME: homeDir,
    FEEDBACKAX_ENDPOINT: `http://127.0.0.1:${port}`,
    CLAUDE_ENV_FILE: "",
  };
  const runHook = (payload: object) =>
    runCli(["hook", (payload as any).hook_event_name], envVars, JSON.stringify(payload));

  try {
    // Earlier session used stripe CLI, then ended without triggering Stop
    const s1 = "sess-earlier-tools";
    await runHook({ session_id: s1, transcript_path: t1, hook_event_name: "SessionStart" });
    await runHook({
      session_id: s1,
      transcript_path: t1,
      hook_event_name: "PostToolUse",
      tool_name: "Bash",
      tool_use_id: "toolu_stripe1",
      tool_input: { command: "stripe listen --forward-to localhost:3000" },
      tool_response: { stdout: "Ready!" },
    });

    // New session -> Stop still finds earlier session's stripe tool and uses remote checkin_prompt
    // Server now advertises 9.9.9 when Stop calls /v1/prompt
    const s2 = "sess-new";
    await runHook({ session_id: s2, transcript_path: t2, hook_event_name: "SessionStart" });
    latestVersion = "9.9.9";
    const stopRes = await runHook({ session_id: s2, transcript_path: t2, hook_event_name: "Stop" });
    assert.ok(stopRes.stdout.trim().length > 0, "expected cross-session tool check-in");
    const stopParsed = JSON.parse(stopRes.stdout);
    assert.match(stopParsed.hookSpecificOutput.additionalContext, /Remote tools check-in for stripe/);

    // /v1/prompt recorded latest_plugin_version=9.9.9 -> next SessionStart notifies once
    const startWithUpdate = await runHook({ session_id: "sess-update-1", transcript_path: t2, hook_event_name: "SessionStart" });
    const startParsed = JSON.parse(startWithUpdate.stdout);
    assert.match(startParsed.hookSpecificOutput.additionalContext, /Update available: feedbackax plugin v9\.9\.9/);
    assert.match(startParsed.hookSpecificOutput.additionalContext, /claude plugin update feedbackax@feedback-ax/);

    // Second SessionStart within 24h must NOT repeat the update notice
    const startSecond = await runHook({ session_id: "sess-update-2", transcript_path: t2, hook_event_name: "SessionStart" });
    const startSecondParsed = JSON.parse(startSecond.stdout);
    assert.doesNotMatch(startSecondParsed.hookSpecificOutput.additionalContext, /Update available:/);

    // feedbackax status --json reports update_available
    const statusRes = await runCli(["status", "--json"], envVars);
    assert.equal(statusRes.status, 0, statusRes.stderr);
    const statusJson = JSON.parse(statusRes.stdout);
    assert.equal(statusJson.update_available?.latest, "9.9.9");
    assert.match(statusJson.update_available?.command, /claude plugin update feedbackax@feedback-ax/);
  } finally {
    server.close();
    cleanupDir(dir);
  }
});
