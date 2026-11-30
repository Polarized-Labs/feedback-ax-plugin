import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { anomalyItemHash, eventItemHash, genesisHash, hex, lineItemHash, nextHead, sourceIdOf } from "../core/hash.ts";
import { canonicalEqual, jcs } from "../core/jcs.ts";
import { commitIsSelfConsistent, fold, replay } from "../core/chain.ts";
import { ed25519Signer, generateEd25519, keyIdOf, signCommit, verifyCommitSignature } from "../core/sign.ts";
import type { Commit } from "../core/types.ts";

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
