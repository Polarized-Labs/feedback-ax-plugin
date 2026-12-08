import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureDeviceKey } from "../src/keys.ts";
import { ingest } from "../src/session.ts";
import { buildBundle, previewText, stripKnownSeqs } from "../src/report.ts";
import { checkHashes, checkToolCalls } from "../core/evidence.ts";
import type { Commit } from "../core/types.ts";

let dir: string;
const line = (o: unknown) => `${JSON.stringify(o)}\n`;

function recordSession(sid: string): Commit[] {
  const t = join(dir, `${sid}.jsonl`);
  writeFileSync(t, "");
  const commits: Commit[] = [];
  const fire = (name: string, extra: Record<string, unknown>) => {
    const ev = { session_id: sid, transcript_path: t, hook_event_name: name, ...extra };
    const raw = Buffer.from(JSON.stringify(ev));
    const r = ingest({ sessionId: sid, transcriptPath: t, event: { name, raw, payload: ev, tHook: new Date().toISOString() }, producer: name });
    if (r.commit) commits.push(r.commit);
  };

  // Turn 1
  appendFileSync(t, line({ type: "user", uuid: "u1", message: { content: "Turn 1" } }));
  fire("UserPromptSubmit", { prompt_id: "p1", prompt: "Turn 1" });
  appendFileSync(
    t,
    line({ type: "assistant", uuid: "a1", message: { content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "echo hi" } }] } }) +
      line({ type: "user", uuid: "r1", message: { content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "hi", is_error: false }] } }),
  );
  fire("PostToolUse", { prompt_id: "p1", tool_use_id: "toolu_1", tool_name: "Bash", tool_input: { command: "echo hi" }, tool_response: "hi" });
  fire("Stop", { prompt_id: "p1" });

  // Turn 2
  appendFileSync(t, line({ type: "user", uuid: "u2", message: { content: "Turn 2" } }));
  fire("UserPromptSubmit", { prompt_id: "p2", prompt: "Turn 2" });
  appendFileSync(
    t,
    line({ type: "assistant", uuid: "a2", message: { content: [{ type: "tool_use", id: "toolu_2", name: "Bash", input: { command: "acme deploy" } }] } }) +
      line({ type: "user", uuid: "r2", message: { content: [{ type: "tool_result", tool_use_id: "toolu_2", content: "boom", is_error: true }] } }),
  );
  fire("PostToolUseFailure", { prompt_id: "p2", tool_use_id: "toolu_2", tool_name: "Bash", tool_input: { command: "acme deploy" }, error: "boom" });
  fire("Stop", { prompt_id: "p2" });

  return commits;
}

before(() => {
  dir = mkdtempSync(join(tmpdir(), "fx-plugin-range-"));
  process.env.FEEDBACKAX_HOME = dir;
  ensureDeviceKey();
});

after(() => {
  rmSync(dir, { recursive: true, force: true });
});

test("v3 turn, call, and session scopes verify locally and turn preview explains scope", () => {
  const sid = "plugin-range-session";
  const commits = recordSession(sid);

  const turnB = buildBundle({
    session: sid,
    toolUseIds: ["toolu_2"],
    scope: "turn",
    fields: { product: "acme", type: "bug", summary: "deploy failed" },
    noSweep: true,
  });
  assert.ok(turnB.evidence);
  assert.equal(turnB.evidence.v, 3);
  assert.equal(turnB.evidence.scope, "turn");
  assert.ok((turnB.evidence.seq_from ?? 0) > 1);
  assert.ok(Buffer.byteLength(JSON.stringify(turnB.evidence)) < 500 * 1024);
  assert.match(previewText(turnB), /turn 2 of this session \(seq \d+–\d+, \d+ items, .* KB\); earlier turns stay on this machine/);

  for (const scope of ["turn", "call", "session"] as const) {
    const b = buildBundle({
      session: sid,
      toolUseIds: ["toolu_2"],
      scope,
      fields: { product: "acme", type: "bug", summary: `scope ${scope}` },
      noSweep: true,
    });
    const h = checkHashes(b.evidence!, commits);
    const tc = checkToolCalls(b.evidence!, commits);
    assert.equal(h.ok, true, `${scope} hashes: ${JSON.stringify(h.problems)}`);
    assert.equal(tc.ok, true, `${scope} toolCalls: ${JSON.stringify(tc.problems)}`);
  }
});

test("stripKnownSeqs replaces known items with already_on_server and bad head_before fails checkHashes", () => {
  const sid = "plugin-range-strip";
  const commits = recordSession(sid);
  const b = buildBundle({
    session: sid,
    toolUseIds: ["toolu_2"],
    scope: "turn",
    fields: { product: "acme", type: "bug", summary: "strip test" },
    noSweep: true,
  });
  const known = b.evidence!.items.slice(0, 2).map((i) => i.seq);
  const stripped = stripKnownSeqs(b.evidence!, known);
  assert.equal(stripped.items[0].already_on_server, true);
  assert.equal(stripped.items[0].raw, undefined);
  assert.equal(stripped.items[2].already_on_server, undefined);

  const forged = structuredClone(b.evidence!);
  forged.head_before = { event: "ff".repeat(32), transcript: "ff".repeat(32) };
  const h = checkHashes(forged, commits);
  assert.equal(h.ok, false);
  assert.ok(h.problems.some((p) => p.includes("range does not join the live chain")));
});
