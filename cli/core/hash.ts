// Domain-tagged SHA-256 hashing for session chains.
// Changing any prefix or byte layout breaks wire compatibility with verifiers.
import { createHash } from "node:crypto";
import { jcs } from "./jcs.ts";

type Bytes = Uint8Array | string;

export function sha256(...parts: Bytes[]): Buffer {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest();
}

export const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
export const fromHex = (s: string) => Buffer.from(s, "hex");
const NUL = "\x00";

function u64be(n: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n));
  return b;
}

export const genesisHash = (sessionId: string, nonce: Uint8Array) =>
  sha256("feedbackax/v1/genesis" + NUL, sessionId, NUL, nonce);

export const eventItemHash = (eventName: string, raw: Uint8Array) =>
  sha256("feedbackax/v1/event" + NUL, eventName, NUL, raw);

export const lineItemHash = (sourceId: Uint8Array, offset: number, line: Uint8Array) =>
  sha256("feedbackax/v1/line" + NUL, sourceId, NUL, u64be(offset), line);

export const anomalyItemHash = (anomaly: unknown) => sha256("feedbackax/v1/anomaly" + NUL, jcs(anomaly));

export const traceHash = (traceEvent: unknown) => sha256("feedbackax/v1/trace" + NUL, jcs(traceEvent));

export const nextHead = (head: Uint8Array, itemHash: Uint8Array) => sha256(head, itemHash);

export const sourceIdOf = (absPath: string) => sha256(absPath).subarray(0, 16);
