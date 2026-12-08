import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { paths } from "../src/paths.ts";
import { drainTelemetryEvents, ensureInstallId, hasQueuedTelemetryEvents, queueTelemetryEvent } from "../src/telemetry.ts";

let dir: string;

before(() => {
  dir = mkdtempSync(join(tmpdir(), "fx-telemetry-"));
  process.env.FEEDBACKAX_HOME = dir;
});

after(() => {
  rmSync(dir, { recursive: true, force: true });
});

test("ensureInstallId persists install.json once and queues one-time install event", () => {
  const id1 = ensureInstallId();
  const id2 = ensureInstallId();
  assert.equal(id1, id2);
  assert.match(id1, /^inst_[0-9a-f]{32}$/);
  const disk = JSON.parse(readFileSync(paths.install(), "utf8"));
  assert.equal(disk.install_id, id1);
  assert.equal(hasQueuedTelemetryEvents(), true);
});

test("drainTelemetryEvents batches <= 50 events, sends to /v1/events, and clears queue on 202", async () => {
  for (let i = 0; i < 55; i++) {
    queueTelemetryEvent("preview_shown", { scope: "turn", items: i }, `sess_${i}`);
  }
  const batches: any[] = [];
  const ok = await drainTelemetryEvents(
    async (url, body) => {
      assert.ok(url.endsWith("/v1/events"), url);
      batches.push(body);
      return { status: 202, json: { ok: true } };
    },
    (s) => s >= 500 || s === 429,
  );
  assert.equal(ok, true);
  assert.equal(batches.length, 2);
  assert.equal(batches[0].events.length, 50);
  assert.equal(batches[1].events.length, 6); // 55 preview_shown + 1 install = 56 total
  assert.equal(hasQueuedTelemetryEvents(), false);
});
