#!/usr/bin/env node
import { parseArgs } from "node:util";
import { readdirSync } from "node:fs";
import { home, loadConfig, paths, PLUGIN_VERSION, readJson, saveConfig, validateEndpointUrl } from "./paths.ts";

const lazy = {
  hook: () => import("./hook.ts"),
  keys: () => import("./keys.ts"),
  report: () => import("./report.ts"),
  session: () => import("./session.ts"),
  uploader: () => import("./uploader.ts"),
  verify: () => import("./verify.ts"),
  evidence: () => import("../core/evidence.ts"),
  hash: () => import("../core/hash.ts"),
  sign: () => import("../core/sign.ts"),
  logs: () => import("./logs.ts"),
  telemetry: () => import("./telemetry.ts"),
  update: () => import("./update.ts"),
};

const USAGE = `feedbackax ${PLUGIN_VERSION} - Official CLI for feedback.ax

Usage:
  feedbackax <command> [options]

Commands:
  status   [--json]                               Show plugin status, endpoint, and recent sessions
  report   --product P --type T --summary S       Draft, preview, and submit a product report
           [--product-url URL] [--product-name N] [--product-identifier ID]...
           [--tool-use-id ID]... [--last-failures N] [--scope call|turn|session]
           [--operation O] [--error E] [--details D] [--agent A] [--session ID]
           [--no-evidence] [--dry-run | --yes] [--full]
  report   --send <bundle.json>                   Submit a saved draft report
  resolve  <query>                                Look up a product in the catalog
  failures [--hours N] [--session ID] [--all] [--json]
                                                  List recent recorded tool failures
  verify   [--session ID] [--bundle FILE] [--json] [--no-sweep]
                                                  Verify local session integrity
  install  [--endpoint URL] [--upload hash|none]  Initialize local device configuration`;

async function sessionArg(v: string | undefined, toolUseIds: string[] = []): Promise<string> {
  const mod = await lazy.session();
  for (const id of toolUseIds) {
    const owner = mod.findSessionByToolUseId(id);
    if (owner) return owner;
  }
  const sid = v || process.env.FEEDBACKAX_SESSION_ID || mod.latestSessionId();
  if (!sid) throw new Error("no recorded sessions yet");
  return sid;
}

const VALUE_OPTS = new Set(["--session", "--tool-use-id", "--last-failures", "--scope", "--hours", "--product", "--product-name", "--product-url", "--product-identifier", "--type", "--summary", "--details", "--operation", "--error", "--agent", "--send", "--bundle", "--endpoint", "--upload"]);
function glueValues(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (VALUE_OPTS.has(args[i]) && i + 1 < args.length && args[i + 1].startsWith("-")) out.push(`${args[i]}=${args[++i]}`);
    else out.push(args[i]);
  }
  return out;
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...raw] = argv;
  if (cmd === "--version" || cmd === "-v" || cmd === "version") {
    console.log(PLUGIN_VERSION);
    return 0;
  }
  const rest = glueValues(raw);
  switch (cmd) {
    case "hook": {
      await (await lazy.hook()).runHook(rest[0] ?? "");
      return 0;
    }
    case "uploader": {
      await (await lazy.uploader()).runUploader();
      return 0;
    }
    case "selftest-crypto": {
      const { genesisHash, hex } = await lazy.hash();
      const { ed25519Signer, generateEd25519, verifyEd25519 } = await lazy.sign();
      const expected = "3a158ad7a9aa5676893ebf9c7def50d7414e898fb2f5e22f0e7f909694179821";
      const actual = hex(genesisHash("sess-1", Buffer.alloc(32, 7)));
      if (actual !== expected) throw new Error(`sha256 vector mismatch: ${actual}`);
      const { privatePem } = generateEd25519();
      const signer = ed25519Signer(privatePem);
      const msg = Buffer.from("feedbackax-selftest", "utf8");
      const sig = signer.sign(msg);
      if (!verifyEd25519(signer.publicKey, msg, sig)) throw new Error("ed25519 verify failed");
      if (verifyEd25519(signer.publicKey, Buffer.from("tampered"), sig)) throw new Error("ed25519 accepted tampered message");
      console.log(`ok (${PLUGIN_VERSION}, key_id=${signer.keyId})`);
      return 0;
    }
    case "install": {
      const { values } = parseArgs({ args: rest, options: { endpoint: { type: "string" }, upload: { type: "string" } } });
      if (values.upload && !["hash", "none"].includes(values.upload)) throw new Error("--upload must be hash or none");
      let validatedEndpoint: string | undefined;
      if (values.endpoint) {
        const checked = validateEndpointUrl(values.endpoint);
        if (!checked.ok) throw new Error(`--endpoint ${checked.reason}`);
        if (checked.insecure) console.error(`warning: endpoint uses plain HTTP (${checked.url}); HTTPS is strongly recommended`);
        validatedEndpoint = checked.url;
      }
      saveConfig({ ...(validatedEndpoint ? { endpoint: validatedEndpoint } : {}), ...(values.upload ? { upload: values.upload as "hash" | "none" } : {}) });
      const { ensureDeviceKey } = await lazy.keys();
      const { ensureRegistered } = await lazy.uploader();
      const dev = ensureDeviceKey();
      console.log(`version:    ${PLUGIN_VERSION}`);
      console.log(`state:      ${home()}`);
      console.log(`device key: ${dev.key_id} (${dev.alg}, ${dev.key_type})`);
      const cfg = loadConfig();
      try {
        console.log(`registered: ${await ensureRegistered()} at ${cfg.endpoint}`);
      } catch (e) {
        console.log(`registered: not yet (${(e as Error).message}); retries on first upload`);
      }
      console.log(`upload:     ${cfg.upload}`);
      return 0;
    }
    case "status": {
      const { values } = parseArgs({ args: rest, options: { json: { type: "boolean" } } });
      const cfg = loadConfig();
      const dev = readJson<{ key_id: string; alg: string; key_type: string }>(paths.deviceInfo());
      const q = (() => {
        try {
          return readdirSync(paths.queue()).filter((n) => n.endsWith(".commit.json")).length;
        } catch {
          return 0;
        }
      })();
      const dead = (() => {
        try {
          return readdirSync(paths.dead()).length;
        } catch {
          return 0;
        }
      })();
      let ids: string[] = [];
      try {
        ids = readdirSync(paths.sessionsDir());
      } catch {
        // no sessions yet
      }
      const { loadState, sessionFiles } = await lazy.session();
      const { readCommits } = await lazy.logs();
      const sessions = ids
        .map((id) => {
          const st = loadState(id);
          if (!st) return null;
          const commits = readCommits(sessionFiles(id).commits);
          return {
            session_id: st.session_id,
            seq: st.seq,
            commits: commits.length,
            last_seq_to: st.last_commit.seq_to,
            late_commits: commits.filter((c) => c.late).length,
            lines: st.transcript_lines,
            sources: Object.keys(st.sources).length,
            updated_at: st.updated_at,
            failures: Object.values(st.failures).map((f) => `${f.label}x${f.count}`),
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);

      const { getAvailableUpdate } = await lazy.update();
      const updateAvailable = getAvailableUpdate();

      if (values.json) {
        console.log(JSON.stringify({ version: PLUGIN_VERSION, update_available: updateAvailable, home: home(), endpoint: cfg.endpoint, upload: cfg.upload, submit_mode: cfg.submit_mode, device: dev ?? null, queue: { pending: q, dead }, sessions }, null, 2));
        return 0;
      }
      console.log(`version ${PLUGIN_VERSION}${updateAvailable ? ` (update available: ${updateAvailable.latest})` : ""}\nhome ${home()}\nendpoint ${cfg.endpoint} (upload: ${cfg.upload}, submit_mode: ${cfg.submit_mode})\ndevice ${dev ? `${dev.key_id} ${dev.alg} ${dev.key_type}` : "none"}\nqueue ${q} pending, ${dead} dead`);
      if (updateAvailable) {
        console.log(`update  run: ${updateAvailable.command}`);
      }
      for (const s of sessions) {
        console.log(`session ${s.session_id}  seq ${s.seq}  commits ${s.commits} (last seq_to ${s.last_seq_to}, ${s.late_commits} late)  lines ${s.lines}  sources ${s.sources}  updated ${s.updated_at}${s.failures.length ? `  failures: ${s.failures.join(", ")}` : ""}`);
      }
      return 0;
    }
    case "resolve": {
      const q = rest.join(" ").trim();
      if (!q) throw new Error("usage: feedbackax resolve <query>");
      const { resolveProducts } = await lazy.uploader();
      const r = await resolveProducts(q);
      console.log(JSON.stringify(r.json, null, 2));
      return r.status >= 200 && r.status < 300 ? 0 : 1;
    }
    case "failures": {
      const { values } = parseArgs({
        args: rest,
        options: {
          hours: { type: "string" },
          session: { type: "string" },
          all: { type: "boolean" },
          json: { type: "boolean" },
        },
      });
      const hours = values.hours !== undefined ? Number(values.hours) : 24;
      if (!Number.isFinite(hours) || hours <= 0) throw new Error("--hours must be a positive number");
      const { listRecentFailures } = await lazy.session();
      const items = listRecentFailures({ hours, sessionId: values.session, includeReported: Boolean(values.all) });
      if (values.json) {
        console.log(JSON.stringify({ hours, count: items.length, failures: items }, null, 2));
        return 0;
      }
      if (items.length === 0) {
        console.log(values.all ? `no failures recorded in the last ${hours}h.` : `no unreported failures in the last ${hours}h.`);
        return 0;
      }
      for (const f of items) {
        const tag = f.reported ? " [reported]" : "";
        console.log(`${f.timestamp}  session=${f.session_id}  tool_use_id=${f.tool_use_id || "-"}  ${f.tool_name}${tag}`);
        if (f.operation) console.log(`  op:  ${f.operation}`);
        if (f.error) console.log(`  err: ${f.error}`);
      }
      return 0;
    }
    case "verify": {
      const { values } = parseArgs({ args: rest, options: { session: { type: "string" }, bundle: { type: "string" }, json: { type: "boolean" }, "no-sweep": { type: "boolean" } } });
      const { checkHashes, checkToolCalls } = await lazy.evidence();
      const { loadBundle } = await lazy.report();
      if (values.bundle) {
        const b = loadBundle(values.bundle);
        const ev = (b as any).evidence ?? b;
        const { readCommits } = await lazy.logs();
        const { sessionFiles } = await lazy.session();
        const commits = readCommits(sessionFiles(ev.session_id).commits);
        const hashes = checkHashes(ev, commits);
        const toolCalls = checkToolCalls(ev, commits);
        const problems = [...hashes.problems, ...toolCalls.problems];
        const list = (ps: string[]) => ps.map((p) => `\n    - ${p}`).join("");
        console.log(values.json ? JSON.stringify({ hashes, tool_calls: toolCalls }, null, 2) : `bundle ${values.bundle}\n  verification: ${problems.length ? "fails" : "passes"}${list(problems)}`);
        return problems.length ? 1 : 0;
      }
      const sid = await sessionArg(values.session);
      const { ingest } = await lazy.session();
      const { verifySession, printVerify } = await lazy.verify();
      if (!values["no-sweep"]) ingest({ sessionId: sid, producer: "verify", late: true });
      const r = verifySession(sid);
      console.log(values.json ? JSON.stringify(r, null, 2) : printVerify(r));
      return r.ok ? 0 : 1;
    }
    case "report": {
      const { values } = parseArgs({
        args: rest,
        options: {
          session: { type: "string" },
          "tool-use-id": { type: "string", multiple: true },
          "last-failures": { type: "string" },
          scope: { type: "string" },
          product: { type: "string" },
          "product-name": { type: "string" },
          "product-url": { type: "string" },
          "product-identifier": { type: "string", multiple: true },
          type: { type: "string" },
          summary: { type: "string" },
          details: { type: "string" },
          operation: { type: "string" },
          error: { type: "string" },
          agent: { type: "string" },
          "dry-run": { type: "boolean" },
          "no-evidence": { type: "boolean" },
          full: { type: "boolean" },
          yes: { type: "boolean" },
          send: { type: "string" },
          json: { type: "boolean" },
        },
      });
      const { loadBundle, buildBundle, writeBundle, previewText, sentText, confirmTty, submitBundle } = await lazy.report();
      const { queueTelemetryEvent } = await lazy.telemetry();
      if (values.send) {
        const b = loadBundle(values.send);
        const missing = (["product", "summary"] as const).filter((k) => !b.report[k]?.trim());
        if (missing.length) {
          console.log(`not sent: draft bundle is missing ${missing.join(", ")}`);
          return 1;
        }
        queueTelemetryEvent("approved", { scope: (b.evidence?.scope ?? "none") as string }, b.evidence?.session_id);
        const r = await submitBundle(b);
        console.log(sentText(r.json, values.full, r.status));
        return r.status === 200 || r.status === 201 ? 0 : 1;
      }
      if (values.scope && !["call", "turn", "session"].includes(values.scope)) {
        throw new Error("--scope must be call, turn, or session");
      }
      const toolUseIds = values["tool-use-id"] ?? [];
      const session = values["no-evidence"] ? values.session : await sessionArg(values.session, toolUseIds);
      const b = buildBundle({
        session,
        toolUseIds,
        lastFailures: values["last-failures"] ? Number(values["last-failures"]) : undefined,
        scope: (values.scope as "call" | "turn" | "session" | undefined) ?? "turn",
        noEvidence: values["no-evidence"],
        fields: { product: values.product, type: values.type, summary: values.summary, details: values.details, operation: values.operation, error: values.error, agent: values.agent },
        createProduct: values["product-url"]
          ? { name: values["product-name"], url: values["product-url"], identifiers: values["product-identifier"] }
          : undefined,
      });
      const path = writeBundle(b);
      queueTelemetryEvent(
        "preview_shown",
        {
          scope: (b.evidence?.scope ?? "none") as string,
          items: b.evidence?.items.length ?? 0,
          bytes: Number((b.preview as any)?.bytes ?? 0),
        },
        b.evidence?.session_id,
      );
      console.log(previewText(b, values.full, path));
      if (values["dry-run"]) {
        console.log("dry run: nothing sent.");
        return 0;
      }
      const missing = (["product", "summary"] as const).filter((k) => !b.report[k]);
      if (missing.length) {
        console.log(`not sent: missing ${missing.map((m) => "--" + m).join(", ")}`);
        return 1;
      }
      const go = values.yes || (await confirmTty("Send this report to feedback.ax? [y/N] "));
      if (!go) {
        queueTelemetryEvent("declined", { scope: (b.evidence?.scope ?? "none") as string }, b.evidence?.session_id);
        console.log(`not sent. To send it: re-run with --yes, or feedbackax report --send ${path}`);
        return 0;
      }
      queueTelemetryEvent("approved", { scope: (b.evidence?.scope ?? "none") as string }, b.evidence?.session_id);
      const r = await submitBundle(b);
      console.log(sentText(r.json, values.full, r.status));
      return r.status === 200 || r.status === 201 ? 0 : 1;
    }
    default:
      console.log(USAGE);
      return cmd ? 2 : 0;
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    if (process.argv[2] === "hook") process.exit(0);
    console.error(`feedbackax: ${(e as Error).message}`);
    process.exit(1);
  },
);
