import { test } from "node:test";
import assert from "node:assert/strict";
import { Redactor, commandDenied } from "../src/redact.ts";

const r = new Redactor(Buffer.alloc(32, 1));
const ctx = { toolNameOf: () => undefined, commandOf: () => undefined };

const SECRETS: [string, string][] = [
  ["aws access key", "AKIAABCDEFGHIJKLMNOP"],
  ["github pat", "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"],
  ["slack", "xoxb-1234567890-abcdefghij"],
  ["stripe", "sk_live_" + "4eC39HqLyjWDarjtT1zdp7dc"],
  ["feedbackax", "fbx_live_" + "AbCdEfGhIjKlMnOpQrStUvWxYz012345"],
  ["webhook secret", "whsec_" + "YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXowMTIzNDU="],
  ["anthropic", "sk-ant-api03-" + "abcdefghijklmnopqrstuvwxyz012345"],
  ["openai", "sk-proj-" + "abcdefghijklmnopqrstuvwxyz0123"],
  ["google", "AIza" + "SyD-abcdefghijklmnopqrstuvwxyz01234"],
  ["jwt", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"],
  ["db url", "postgres://admin:hunter2pass@db.internal:5432/app"],
  ["env assignment", "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"],
  ["bearer", "Authorization: Bearer abcDEF123456ghiJKL789"],
  ["json key", '{"api_key": "not-a-real-key-but-secret"}'],
  ["pem", "-----BEGIN RSA PRIVATE KEY-----\\nMIIEowIBAAKCAQEA\\n-----END RSA PRIVATE KEY-----"],
  ["high entropy", "token q8Zr4Lm2Xv9Bn7Kc5Wd3Tf1Hg6Js0Pa"],
  ["email", "contact jane.doe@example.org now"],
  ["card", "card 4242 4242 4242 4242 ok"],
  ["phone", "call (415) 555-0134"],
];

test("every seeded secret is redacted", () => {
  for (const [name, s] of SECRETS) {
    const out = r.scrub(`prefix ${s} suffix`, "f", []);
    assert.match(out, /\[REDACTED:/, `${name} was not redacted: ${out}`);
  }
});

test("benign ids and hashes are kept", () => {
  for (const s of ["toolu_01XvvGxw8sJqtvD4cfh6Exrf", "3a158ad7a9aa5676893ebf9c7def50d7414e898fb2f5e22f0e7f909694179821", "8f2c1a0e-1b2c-4d5e-8f90-123456789abc", "/tmp/project/src/file.ts", "Exit code 1"]) {
    assert.equal(r.scrub(s, "f", []), s, s);
  }
});

test("home directory paths are collapsed to ~ across platforms and $HOME", () => {
  assert.equal(r.scrub("/Users/alice/project/src/file.ts", "f", []), "~/project/src/file.ts");
  assert.equal(r.scrub("/home/bob/.config/app.json", "f", []), "~/.config/app.json");
  assert.equal(r.scrub("C:\\Users\\carol\\code\\app.ts", "f", []), "~\\code\\app.ts");

  const prev = process.env.HOME;
  try {
    process.env.HOME = "/var/home/runner";
    assert.equal(r.scrub("/var/home/runner/work/app.ts", "f", []), "~/work/app.ts");
  } finally {
    if (prev === undefined) delete process.env.HOME;
    else process.env.HOME = prev;
  }

  // Full item pass keeps the scrubbed item instead of dropping on rescan
  const hook = JSON.stringify({ hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: { command: "/Users/alice/bin/weatherly" }, error: "failed in /Users/alice/work" });
  const out = r.item(hook, "hook_frame", ctx);
  assert.equal(out.dropped, undefined);
  assert.ok(!out.text.includes("alice"));
  assert.ok(out.text.includes("~/bin/weatherly"));
});

test("manifest records HMACs, never plaintext secrets", () => {
  const manifest: any[] = [];
  r.scrub("key AKIAABCDEFGHIJKLMNOP", "f", manifest);
  assert.equal(manifest.length, 1);
  assert.equal(manifest[0].rule_id, "aws_access_key");
  assert.ok(!JSON.stringify(manifest).includes("AKIA"));
});

test("structural drop: file bodies and denylisted command output", () => {
  const frame = JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Write", tool_input: { file_path: "/x/a.ts", content: "secret source" }, tool_response: { filePath: "/x/a.ts", content: "secret source", type: "create" } });
  const out = r.item(frame, "hook_frame", ctx);
  assert.ok(!out.text.includes("secret source"));
  assert.match(out.text, /feedbackax:omitted file_body sha256=/);

  assert.ok(commandDenied("cat .env"));
  assert.ok(commandDenied("printenv"));
  assert.ok(!commandDenied("npm install"));
  const envDump = JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "printenv" }, tool_response: { stdout: "HOME=/x\nPATH=/y" } });
  assert.ok(!r.item(envDump, "hook_frame", ctx).text.includes("PATH=/y"));
});

test("unchanged items stay byte-identical", () => {
  const line = '{"type":"user","uuid":"u1","message":{"content":"Exit code 2\\nerror: units must be metric"}}';
  const out = r.item(line, "transcript_line", ctx);
  assert.equal(out.changed, false);
  assert.equal(out.text, line);
});

test("bookkeeping lines are dropped to hash-only", () => {
  const lines = [
    JSON.stringify({ type: "session-owner", accountUuid: "00000000-0000-0000-0000-000000000001", organizationUuid: "00000000-0000-0000-0000-000000000002" }),
    JSON.stringify({ type: "attachment", attachment: { type: "prompt_snapshot", systemPrompt: ["internal system prompt"] } }),
    JSON.stringify({ type: "attachment", attachment: { type: "credential_org", organizationUuid: "00000000-0000-0000-0000-000000000002" } }),
    JSON.stringify({ type: "api-request-blob", hash: "abc", message: { role: "user", content: [{ type: "text", text: "private reminder" }] } }),
    JSON.stringify({ type: "api-request-shape", shapeHash: "def", shape: { system: [] } }),
  ];
  for (const l of lines) {
    const out = r.item(l, "transcript_line", ctx);
    assert.equal(out.text, "");
    assert.match(out.dropped ?? "", /^bookkeeping:/);
  }
});

test("secret-file commands are denylisted", () => {
  for (const c of ["cat .env", "grep API .env", "sed -n 1p .env.local", "source .env && echo $KEY", "python -c \"print(open('.env').read())\"", "env", "env | grep KEY", "printenv HOME", "cat ~/.aws/credentials", "less config/prod.pem", "docker compose config"]) assert.ok(commandDenied(c), c);
  for (const c of ["npm install", "./weatherly forecast --units metric", "cat README.md", "node scripts/environment.js", "ls"]) assert.ok(!commandDenied(c), c);
});

test("Grep over .env is dropped", () => {
  const hook = JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Grep", tool_input: { pattern: "KEY", path: ".env" }, tool_use_id: "g1", tool_response: { content: "OPENAI_KEY=abc" } });
  assert.match(r.item(hook, "hook_frame", ctx).text, /secret_file_search/);
  const anywhere = JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Grep", tool_input: { pattern: "KEY" }, tool_use_id: "g2", tool_response: { content: "src/a.ts:3:KEY\n.env:2:KEY=abc" } });
  assert.match(r.item(anywhere, "hook_frame", ctx).text, /secret_file_search/);
});

test("values from .env quoted later by the agent are scrubbed", () => {
  const red = new Redactor(Buffer.alloc(32, 2));
  const ctx2 = { toolNameOf: (id: string) => (id === "t1" ? "Bash" : undefined), commandOf: (id: string) => (id === "t1" ? "cat .env" : undefined) };
  const env = JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "cat .env" }, tool_use_id: "t1", tool_response: { stdout: "REGION=eu\nPLAN=canary-mauve-otter-7731\n" } });
  const said = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "The plan is canary-mauve-otter-7731 in region eu." }] } });
  red.prime(env, ctx2);
  const out = red.item(said, "transcript_line", ctx2);
  assert.ok(!out.text.includes("canary-mauve-otter-7731"));
  assert.match(out.text, /\[REDACTED:secret_echo\]/);
});
