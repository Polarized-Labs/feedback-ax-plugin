import { readFileSync } from "node:fs";
import type { Commit } from "../core/types.ts";
import type { ChainRecord } from "./session.ts";

export type Frame = { seq: number; event: string; t_hook: string; len: number; sha256: string; raw: Buffer };

export function readFrames(path: string): { frames: Frame[]; error?: string } {
  let buf: Buffer;
  try {
    buf = readFileSync(path);
  } catch {
    return { frames: [] };
  }
  const frames: Frame[] = [];
  let pos = 0;
  while (pos < buf.length) {
    const nl = buf.indexOf(10, pos);
    if (nl < 0) return { frames, error: `truncated frame header at byte ${pos}` };
    let h: Omit<Frame, "raw">;
    try {
      h = JSON.parse(buf.subarray(pos, nl).toString("utf8"));
    } catch {
      return { frames, error: `bad frame header at byte ${pos}` };
    }
    const start = nl + 1;
    const end = start + h.len;
    if (end > buf.length) return { frames, error: `frame seq ${h.seq} truncated` };
    frames.push({ ...h, raw: buf.subarray(start, end) });
    pos = end + 1;
  }
  return { frames };
}

function readJsonLines<T>(path: string): T[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const out: T[] = [];
  for (const l of text.split("\n")) {
    if (!l.trim()) continue;
    try {
      out.push(JSON.parse(l));
    } catch {
      // skip torn final line after a crash
    }
  }
  return out;
}

export const readChain = (path: string) => readJsonLines<ChainRecord>(path);
export const readCommits = (path: string) => readJsonLines<Commit>(path);
