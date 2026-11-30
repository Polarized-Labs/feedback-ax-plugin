import { closeSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs";

const STALE_MS = 10_000;
const sleeper = new Int32Array(new SharedArrayBuffer(4));
const sleep = (ms: number) => Atomics.wait(sleeper, 0, 0, ms);

function holderAlive(path: string): boolean {
  try {
    const pid = Number(readFileSync(path, "utf8"));
    if (!pid) return true;
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function acquire(path: string, timeoutMs: number): (() => void) | null {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const fd = openSync(path, "wx", 0o600);
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return () => {
        try {
          unlinkSync(path);
        } catch {
          // already released
        }
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    try {
      const age = Date.now() - statSync(path).mtimeMs;
      if (age > STALE_MS || (age > 200 && !holderAlive(path))) unlinkSync(path);
    } catch {
      // raced with holder release
    }
    if (Date.now() > deadline) return null;
    sleep(3);
  }
}

export function isHeld(path: string): boolean {
  try {
    statSync(path);
    return holderAlive(path);
  } catch {
    return false;
  }
}
