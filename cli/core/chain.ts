import { fromHex, hex, nextHead } from "./hash.ts";
import type { ChainName, Commit } from "./types.ts";

export type Heads = { event: string; transcript: string };

export function fold(start: Heads, items: { chain: ChainName; item_hash: string }[]): Heads {
  let ev: Buffer = fromHex(start.event);
  let tr: Buffer = fromHex(start.transcript);
  for (const it of items) {
    if (it.chain === "event") ev = nextHead(ev, fromHex(it.item_hash));
    else tr = nextHead(tr, fromHex(it.item_hash));
  }
  return { event: hex(ev), transcript: hex(tr) };
}

export function commitIsSelfConsistent(c: Commit): string | null {
  if (c.items.length === 0) return "no items";
  if (c.items[0].seq !== c.seq_from || c.items[c.items.length - 1].seq !== c.seq_to) return "seq range does not match items";
  for (let i = 1; i < c.items.length; i++) if (c.items[i].seq !== c.items[i - 1].seq + 1) return `seq gap at ${c.items[i].seq}`;
  if (c.seq_from === 1 && (c.prev_event_head !== c.genesis || c.prev_transcript_head !== c.genesis)) return "first commit does not start at genesis";
  const h = fold({ event: c.prev_event_head, transcript: c.prev_transcript_head }, c.items);
  if (h.event !== c.event_head) return "event_head does not fold from items";
  if (h.transcript !== c.transcript_head) return "transcript_head does not fold from items";
  return null;
}

export function replay(genesis: string, items: { seq: number; chain: ChainName; item_hash: string }[]) {
  const headsAt = new Map<number, Heads>();
  let ev: Buffer = fromHex(genesis);
  let tr: Buffer = fromHex(genesis);
  let expected = 1;
  let gapAt: number | null = null;
  for (const it of items) {
    if (it.seq !== expected && gapAt === null) gapAt = expected;
    expected = it.seq + 1;
    if (it.chain === "event") ev = nextHead(ev, fromHex(it.item_hash));
    else tr = nextHead(tr, fromHex(it.item_hash));
    headsAt.set(it.seq, { event: hex(ev), transcript: hex(tr) });
  }
  return { headsAt, gapAt, last: { event: hex(ev), transcript: hex(tr) } };
}
