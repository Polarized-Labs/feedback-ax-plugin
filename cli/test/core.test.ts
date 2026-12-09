import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { anomalyItemHash, eventItemHash, genesisHash, hex, lineItemHash, nextHead, sourceIdOf } from "../core/hash.ts";
import { canonicalEqual, jcs } from "../core/jcs.ts";
import { commitIsSelfConsistent, fold, replay } from "../core/chain.ts";
import { checkToolCalls } from "../core/evidence.ts";
import { indexTranscript, pairOne } from "../core/pairing.ts";
import { ed25519Signer, generateEd25519, keyIdOf, signCommit, verifyCommitSignature } from "../core/sign.ts";
import type { Commit, Evidence } from "../core/types.ts";

test("hash recipe golden values", () => {
  const g = genesisHash("sess-1", Buffer.alloc(32, 7));
  const e = eventItemHash("PostToolUse", Buffer.from('{"a":1}'));
  const sid = sourceIdOf("/tmp/t.jsonl");
  const l = lineItemHash(sid, 1234, Buffer.from('{"type":"user"}'));
  assert.equal(hex(g), "3a158ad7a9aa5676893ebf9c7def50d7414e898fb2f5e22f0e7f909694179821");
  assert.equal(hex(e), "63e1fb932fcfb378eafb5fc4198da6507ef4d1fb58d40bd8262c658d34702726");
  assert.equal(hex(sid), "129c3656ad876cd34c817e7e8543ffce");
  assert.equal(hex(l), "7acc0fdcf4b217cbac45bae3f5a53e9f193c5dacfc8862d51a74d677961cd69d");
  assert.equal(hex(anomalyItemHash({ type: "transcript_shrunk", size: 3 })), "dfd3107a4827e2a364621e9d883bb48b9fbeeb366f15e19a9e036f160da51241");
  assert.equal(hex(nextHead(nextHead(g, e), l)), "95177adc9385ecb61693118db2f399cb654465e4404bf971c4df027ee7031e13");
});

test("event item hash matches plain sha256", () => {
  const raw = Buffer.from('{"session_id":"x"}');
  const manual = createHash("sha256").update(Buffer.concat([Buffer.from("feedbackax/v1/event\0Stop\0"), raw])).digest("hex");
  assert.equal(hex(eventItemHash("Stop", raw)), manual);
});

test("line hash binds byte offset", () => {
  const sid = sourceIdOf("/x");
  const line = Buffer.from("same bytes");
  assert.notEqual(hex(lineItemHash(sid, 0, line)), hex(lineItemHash(sid, 11, line)));
});

test("JCS canonicalization", () => {
  assert.equal(jcs({ b: [1, 2.5, -0, 1e21, "é"], a: { z: null, "€": true, "1": false } }), '{"a":{"1":false,"z":null,"€":true},"b":[1,2.5,0,1e+21,"é"]}');
  assert.equal(jcs({ a: undefined, b: 1 }), '{"b":1}');
  assert.ok(canonicalEqual({ x: 1, y: [1, { b: 2, a: 1 }] }, { y: [1, { a: 1, b: 2 }], x: 1 }));
  assert.throws(() => jcs(NaN));
});

function makeCommits() {
  const { privatePem } = generateEd25519();
  const signer = ed25519Signer(privatePem);
  const genesis = hex(genesisHash("s", Buffer.alloc(32)));
  const items1 = [
    { seq: 1, chain: "transcript" as const, kind: "line" as const, item_hash: hex(Buffer.alloc(32, 1)) },
    { seq: 2, chain: "event" as const, kind: "event" as const, item_hash: hex(Buffer.alloc(32, 2)) },
  ];
  const h1 = fold({ event: genesis, transcript: genesis }, items1);
  const base = { v: 1 as const, kind: "commit" as const, session_id: "s", genesis, transcript_lines: 1, meta: { agent: "claude-code" as const, plugin_version: "0.1.0", hook_event: "PostToolUse", event_time: new Date().toISOString() }, alg: "ed25519" as const, key_id: signer.keyId };
  const c1 = signCommit({ ...base, commit_seq: 1, seq_from: 1, seq_to: 2, prev_event_head: genesis, prev_transcript_head: genesis, event_head: h1.event, transcript_head: h1.transcript, items: items1 }, signer);
  const items2 = [{ seq: 3, chain: "event" as const, kind: "event" as const, item_hash: hex(Buffer.alloc(32, 3)) }];
  const h2 = fold(h1, items2);
  const c2 = signCommit({ ...base, commit_seq: 2, seq_from: 3, seq_to: 3, prev_event_head: h1.event, prev_transcript_head: h1.transcript, event_head: h2.event, transcript_head: h2.transcript, items: items2 }, signer);
  return { signer, genesis, commits: [c1, c2], items: [...items1, ...items2] };
}

test("commits: signature, self-consistency, replay", () => {
  const { signer, genesis, commits, items } = makeCommits();
  assert.equal(keyIdOf(signer.publicKey), signer.keyId);
  for (const c of commits) {
    assert.ok(verifyCommitSignature(c, signer.publicKey));
    assert.equal(commitIsSelfConsistent(c), null);
  }
  const r = replay(genesis, items);
  assert.equal(r.gapAt, null);
  assert.equal(r.headsAt.get(3)!.event, commits[1].event_head);

  const tampered: Commit = { ...commits[1], items: [{ ...commits[1].items[0], item_hash: hex(Buffer.alloc(32, 9)) }] };
  assert.equal(verifyCommitSignature(tampered, signer.publicKey), false);
  assert.match(commitIsSelfConsistent(tampered) ?? "", /does not fold/);
  const other = ed25519Signer(generateEd25519().privatePem);
  assert.equal(verifyCommitSignature(commits[0], other.publicKey), false);
});

test("Claude Code 2.1.340 async REPL, api-request-blob, and nested repl_* ordering verify cleanly", () => {
  const sid = hex(sourceIdOf("/tmp/cc21340.jsonl"));
  const replLine = JSON.stringify({
    type: "assistant",
    uuid: "u-repl",
    message: {
      role: "assistant",
      content: [{ type: "tool_use", id: "toolu_repl1", name: "REPL", input: { code: "await $`weatherly forecast`.nothrow()" } }],
    },
  });
  const replDispatch = JSON.stringify({
    type: "user",
    uuid: "u-repl-res",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "toolu_repl1", content: "(dispatched #1)", is_error: false }],
    },
    toolUseResult: { code: "await $`weatherly forecast`.nothrow()", result: "(dispatched #1)", stdout: "", stderr: "", evalId: 1, asyncDispatched: true },
  });
  const childUse = JSON.stringify({
    type: "assistant",
    uuid: "u-child",
    message: {
      role: "assistant",
      content: [{ type: "tool_use", id: "repl_child1", name: "Bash", input: { command: "weatherly forecast" } }],
    },
  });
  const childRes = JSON.stringify({
    type: "user",
    uuid: "u-child-res",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "repl_child1", content: "Exit code 1\n400 invalid_param", is_error: true }],
    },
  });
  const apiBlob = JSON.stringify({
    type: "api-request-blob",
    message: {
      role: "assistant",
      content: [{ type: "tool_use", id: "poll_phantom1", name: "Poll", input: {} }],
    },
  });

  // Synthetic api-request-blob Poll entry is ignored.
  const idx = indexTranscript([
    { text: replLine, ref: { seq: 1, source_id: sid, offset: 0 } },
    { text: replDispatch, ref: { seq: 2, source_id: sid, offset: 100 } },
    { text: childUse, ref: { seq: 3, source_id: sid, offset: 200 } },
    { text: childRes, ref: { seq: 4, source_id: sid, offset: 300 } },
    { text: apiBlob, ref: { seq: 5, source_id: sid, offset: 400 } },
  ]);
  assert.equal(idx.uses.has("poll_phantom1"), false);

  // Async REPL response matches settled PostToolUse hook via code equality.
  const childHook = JSON.stringify({
    hook_event_name: "PostToolUseFailure",
    tool_name: "Bash",
    tool_use_id: "repl_child1",
    tool_input: { command: "weatherly forecast" },
    error: "Exit code 1\n400 invalid_param",
  });
  const replHook = JSON.stringify({
    hook_event_name: "PostToolUse",
    tool_name: "REPL",
    tool_use_id: "toolu_repl1",
    tool_input: { code: "await $`weatherly forecast`.nothrow()" },
    tool_response: { code: "await $`weatherly forecast`.nothrow()", result: "400 invalid_param", stdout: "", stderr: "", toolsUsed: ["Bash"] },
  });
  const pRepl = pairOne("toolu_repl1", JSON.parse(replHook), idx.uses.get("toolu_repl1"), idx.results.get("toolu_repl1"));
  assert.equal(pRepl.verdict, "verified_drift");

  // Full checkToolCalls passes when child repl_* hook completes (seq 6) before parent REPL hook (seq 7).
  const genesis = hex(genesisHash("s", Buffer.alloc(32)));
  const items = [
    { seq: 1, chain: "transcript" as const, kind: "line" as const, item_hash: "a", source_id: sid, offset: 0 },
    { seq: 2, chain: "transcript" as const, kind: "line" as const, item_hash: "b", source_id: sid, offset: 100 },
    { seq: 3, chain: "transcript" as const, kind: "line" as const, item_hash: "c", source_id: sid, offset: 200 },
    { seq: 4, chain: "transcript" as const, kind: "line" as const, item_hash: "d", source_id: sid, offset: 300 },
    { seq: 5, chain: "transcript" as const, kind: "line" as const, item_hash: "e", source_id: sid, offset: 400 },
    { seq: 6, chain: "event" as const, kind: "event" as const, item_hash: "f", event: "PostToolUseFailure", tool_name: "Bash", tool_use_id: "repl_child1" },
    { seq: 7, chain: "event" as const, kind: "event" as const, item_hash: "g", event: "PostToolUse", tool_name: "REPL", tool_use_id: "toolu_repl1" },
  ];
  const commit = {
    v: 1 as const,
    kind: "commit" as const,
    session_id: "s",
    genesis,
    commit_seq: 1,
    seq_from: 1,
    seq_to: 7,
    prev_event_head: genesis,
    prev_transcript_head: genesis,
    event_head: genesis,
    transcript_head: genesis,
    transcript_lines: 5,
    items,
    meta: { agent: "claude-code" as const, plugin_version: "0.1.2", hook_event: "PostToolUse", event_time: new Date().toISOString() },
    alg: "ed25519" as const,
    key_id: "k",
    sig: "sig",
  };
  const ev: Evidence = {
    v: 3,
    session_id: "s",
    anchors: ["repl_child1"],
    scope: "turn",
    seq_from: 1,
    seq_to: 7,
    head_before: { event: genesis, transcript: genesis },
    items: [
      { seq: 1, kind: "line", item_hash: "a", raw: replLine },
      { seq: 2, kind: "line", item_hash: "b", raw: replDispatch },
      { seq: 3, kind: "line", item_hash: "c", raw: childUse },
      { seq: 4, kind: "line", item_hash: "d", raw: childRes },
      { seq: 5, kind: "line", item_hash: "e", raw: apiBlob },
      { seq: 6, kind: "event", item_hash: "f", raw: childHook },
      { seq: 7, kind: "event", item_hash: "g", raw: replHook },
    ],
  };
  const res = checkToolCalls(ev, [commit]);
  assert.equal(res.ok, true, JSON.stringify(res.problems));
  assert.equal(res.calls.matched, 2);
});
