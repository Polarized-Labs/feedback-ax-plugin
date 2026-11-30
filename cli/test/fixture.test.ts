import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ingest } from "../src/session.ts";
import { verifySession } from "../src/verify.ts";
import { ensureDeviceKey } from "../src/keys.ts";
import type { ChainRecord } from "../src/session.ts";

const line = (o: object) => JSON.stringify(o) + "\n";

function buildSyntheticSession() {
  const dir = mkdtempSync(join(tmpdir(), "fbx-synth-"));
  const prevHome = process.env.FEEDBACKAX_HOME;
  process.env.FEEDBACKAX_HOME = join(dir, "home");
  try {
    const dev = ensureDeviceKey();
    const sid = "00000000-0000-4000-8000-000000000001";
    const main = join(dir, `${sid}.jsonl`);
    const subDir = join(dir, sid, "subagents");
    mkdirSync(subDir, { recursive: true });
    const sub = join(subDir, "agent-sub1.jsonl");
    writeFileSync(main, "");

    const run = (payload: Record<string, unknown>) => {
      const raw = Buffer.from(JSON.stringify({ session_id: sid, transcript_path: main, ...payload }));
      ingest({
        sessionId: sid,
        transcriptPath: main,
        extraSources: typeof payload.agent_transcript_path === "string" ? [payload.agent_transcript_path] : [],
        event: { name: String(payload.hook_event_name), raw, payload: JSON.parse(raw.toString()), tHook: "2026-11-29T12:00:00.000Z" },
        producer: String(payload.hook_event_name),
      });
    };

    run({ hook_event_name: "SessionStart", source: "startup" });
    appendFileSync(main, line({ type: "user", uuid: "u0", version: "2.1.332", timestamp: "2026-11-29T12:00:00.100Z", message: { content: "check weatherly" } }));

    // 1. Bash success
    appendFileSync(main, line({ type: "assistant", uuid: "a1", timestamp: "2026-11-29T12:00:01.000Z", message: { content: [{ type: "tool_use", id: "toolu_bash_ok", name: "Bash", input: { command: "echo ok" } }] } }));
    run({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "toolu_bash_ok", tool_input: { command: "echo ok" }, tool_response: { stdout: "ok", stderr: "" } });
    appendFileSync(main, line({ type: "user", uuid: "u1", timestamp: "2026-11-29T12:00:01.100Z", message: { content: [{ type: "tool_result", tool_use_id: "toolu_bash_ok", is_error: false, content: "ok" }] }, toolUseResult: { stdout: "ok", stderr: "" } }));

    // 2. Bash failure
    const err = "Exit code 2\nerror: --units must be metric";
    appendFileSync(main, line({ type: "assistant", uuid: "a2", timestamp: "2026-11-29T12:00:02.000Z", message: { content: [{ type: "tool_use", id: "toolu_bash_err", name: "Bash", input: { command: "weatherly --units celsius" } }] } }));
    run({ hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_use_id: "toolu_bash_err", tool_input: { command: "weatherly --units celsius" }, error: err, is_interrupt: false, duration_ms: 20 });
    appendFileSync(main, line({ type: "user", uuid: "u2", timestamp: "2026-11-29T12:00:02.050Z", message: { content: [{ type: "tool_result", tool_use_id: "toolu_bash_err", is_error: true, content: err }] }, toolUseResult: "Error: " + err }));

    // 3. Write & Read + validation-rejected Read
    appendFileSync(main, line({ type: "assistant", uuid: "a3", timestamp: "2026-11-29T12:00:03.000Z", message: { content: [{ type: "tool_use", id: "toolu_write", name: "Write", input: { file_path: "/tmp/a.txt", content: "hello" } }] } }));
    run({ hook_event_name: "PostToolUse", tool_name: "Write", tool_use_id: "toolu_write", tool_input: { file_path: "/tmp/a.txt", content: "hello" }, tool_response: { type: "create", filePath: "/tmp/a.txt" } });
    appendFileSync(main, line({ type: "user", uuid: "u3", timestamp: "2026-11-29T12:00:03.100Z", message: { content: [{ type: "tool_result", tool_use_id: "toolu_write", is_error: false, content: "ok" }] }, toolUseResult: { type: "create", filePath: "/tmp/a.txt" } }));
    appendFileSync(main, line({ type: "assistant", uuid: "a4", timestamp: "2026-11-29T12:00:03.500Z", message: { content: [{ type: "tool_use", id: "toolu_bad_read", name: "Read", input: { file_path: "/tmp/a.txt", offset: "bad" } }] } }));
    appendFileSync(main, line({ type: "user", uuid: "u4", timestamp: "2026-11-29T12:00:03.510Z", message: { content: [{ type: "tool_result", tool_use_id: "toolu_bad_read", is_error: true, content: "InputValidationError" }] }, toolUseResult: "InputValidationError" }));

    // 4. MCP tool
    appendFileSync(main, line({ type: "assistant", uuid: "a5", timestamp: "2026-11-29T12:00:04.000Z", message: { content: [{ type: "tool_use", id: "toolu_mcp", name: "mcp__weather__forecast", input: { city: "Paris" } }] } }));
    run({ hook_event_name: "PostToolUse", tool_name: "mcp__weather__forecast", tool_use_id: "toolu_mcp", tool_input: { city: "Paris" }, tool_response: [{ type: "text", text: "14C" }] });
    appendFileSync(main, line({ type: "user", uuid: "u5", timestamp: "2026-11-29T12:00:04.100Z", message: { content: [{ type: "tool_result", tool_use_id: "toolu_mcp", is_error: false, content: [{ type: "text", text: "14C" }] }] }, toolUseResult: [{ type: "text", text: "14C" }] }));

    // 5. Subagent transcript
    writeFileSync(sub, line({ type: "assistant", uuid: "sa1", timestamp: "2026-11-29T12:00:05.000Z", message: { content: [{ type: "tool_use", id: "toolu_sub_bash", name: "Bash", input: { command: "echo sub" } }] } }));
    run({ hook_event_name: "PostToolUse", agent_id: "sub1", tool_name: "Bash", tool_use_id: "toolu_sub_bash", tool_input: { command: "echo sub" }, tool_response: { stdout: "sub", stderr: "" } });
    appendFileSync(sub, line({ type: "user", uuid: "su1", timestamp: "2026-11-29T12:00:05.100Z", message: { content: [{ type: "tool_result", tool_use_id: "toolu_sub_bash", is_error: false, content: "sub" }] }, toolUseResult: { stdout: "sub", stderr: "" } }));
    run({ hook_event_name: "SubagentStop", agent_id: "sub1", agent_transcript_path: sub });

    run({ hook_event_name: "Stop", last_assistant_message: "Done" });
    run({ hook_event_name: "SessionEnd" });

    const sDir = join(dir, "home", "sessions", sid);
    return {
      dir,
      sid,
      main,
      publicKey: dev.public_key,
      sessionDir: {
        state: join(sDir, "state.json"),
        events: join(sDir, "events.log"),
        chain: join(sDir, "chain.log"),
        commits: join(sDir, "commits.log"),
      },
    };
  } finally {
    if (prevHome === undefined) delete process.env.FEEDBACKAX_HOME;
    else process.env.FEEDBACKAX_HOME = prevHome;
  }
}

function pickLines(fx: ReturnType<typeof buildSyntheticSession>) {
  const st = JSON.parse(readFileSync(fx.sessionDir.state, "utf8"));
  const mainId = Object.entries(st.sources as Record<string, { kind: string }>).find(([, v]) => v.kind === "main")![0];
  const chain = readFileSync(fx.sessionDir.chain, "utf8").trim().split("\n").map((l) => JSON.parse(l) as ChainRecord);
  const lines = chain.filter((c) => c.kind === "line" && c.source_id === mainId);
  const k = lines[Math.floor(lines.length / 2)];
  const next = lines[lines.indexOf(k) + 1];
  return { k, next, chain };
}

test("synthetic fixture: chains verify and tool verdicts match", () => {
  const fx = buildSyntheticSession();
  const r = verifySession(fx.sid, { sessionDir: fx.sessionDir, publicKey: fx.publicKey });
  assert.equal(r.ok, true, r.problems.join("\n"));
  assert.equal(r.first_broken_seq, null);
  const byId = Object.fromEntries(r.pairs.map((p) => [p.tool_use_id, p.verdict]));
  assert.deepEqual(byId, {
    toolu_bash_ok: "verified",
    toolu_bash_err: "verified",
    toolu_write: "verified",
    toolu_bad_read: "orphan_line",
    toolu_mcp: "verified",
    toolu_sub_bash: "verified",
  });
});

test("mutation: flip one byte in a transcript line -> that seq", () => {
  const fx = buildSyntheticSession();
  const { k } = pickLines(fx);
  const buf = readFileSync(fx.main);
  buf[k.offset! + Math.floor(k.len! / 2)] ^= 0x01;
  writeFileSync(fx.main, buf);
  assert.equal(verifySession(fx.sid, { sessionDir: fx.sessionDir, publicKey: fx.publicKey }).first_broken_seq, k.seq);
});

test("mutation: delete a line -> that seq", () => {
  const fx = buildSyntheticSession();
  const { k } = pickLines(fx);
  const buf = readFileSync(fx.main);
  writeFileSync(fx.main, Buffer.concat([buf.subarray(0, k.offset!), buf.subarray(k.offset! + k.len! + 1)]));
  assert.equal(verifySession(fx.sid, { sessionDir: fx.sessionDir, publicKey: fx.publicKey }).first_broken_seq, k.seq);
});

test("mutation: swap two adjacent lines -> first seq", () => {
  const fx = buildSyntheticSession();
  const { k, next } = pickLines(fx);
  const buf = readFileSync(fx.main);
  const a = buf.subarray(k.offset!, k.offset! + k.len! + 1);
  const b = buf.subarray(next.offset!, next.offset! + next.len! + 1);
  writeFileSync(fx.main, Buffer.concat([buf.subarray(0, k.offset!), b, a, buf.subarray(next.offset! + next.len! + 1)]));
  assert.equal(verifySession(fx.sid, { sessionDir: fx.sessionDir, publicKey: fx.publicKey }).first_broken_seq, k.seq);
});

test("mutation: truncate transcript mid-line -> that seq", () => {
  const fx = buildSyntheticSession();
  const { k } = pickLines(fx);
  truncateSync(fx.main, k.offset! + 5);
  assert.equal(verifySession(fx.sid, { sessionDir: fx.sessionDir, publicKey: fx.publicKey }).first_broken_seq, k.seq);
});

test("mutation: flip one byte in a hook frame -> that event seq", () => {
  const fx = buildSyntheticSession();
  const { chain } = pickLines(fx);
  const ev = chain.find((c) => c.kind === "event" && c.event === "PostToolUseFailure")!;
  const text = readFileSync(fx.sessionDir.events, "latin1");
  const header = text.indexOf(`{"seq":${ev.seq},`);
  const bodyStart = text.indexOf("\n", header) + 1;
  const buf = readFileSync(fx.sessionDir.events);
  buf[bodyStart + 20] ^= 0x01;
  writeFileSync(fx.sessionDir.events, buf);
  assert.equal(verifySession(fx.sid, { sessionDir: fx.sessionDir, publicKey: fx.publicKey }).first_broken_seq, ev.seq);
});

test("mutation: rewriting a signed commit fails signature check", () => {
  const fx = buildSyntheticSession();
  const commits = readFileSync(fx.sessionDir.commits, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const target = commits[2];
  target.items[0].item_hash = "0".repeat(64);
  writeFileSync(fx.sessionDir.commits, commits.map((c) => JSON.stringify(c)).join("\n") + "\n");
  const r = verifySession(fx.sid, { sessionDir: fx.sessionDir, publicKey: fx.publicKey });
  assert.equal(r.first_broken_seq, target.seq_from);
  assert.ok(r.problems.some((p) => p.includes("bad signature")));
});
