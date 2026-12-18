import { ensureDir, home, loadConfig, paths, PLUGIN_VERSION, readJson, writeAtomic } from "./paths.ts";

export const DEFAULT_UPDATE_COMMAND =
  "claude plugin marketplace update feedback-ax && claude plugin update feedbackax@feedback-ax";

const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

export type UpdateCheckState = {
  latest_version?: string;
  update_command?: string;
  checked_at?: string;
  notified_version?: string;
  last_notified_at?: string;
};

function parseSemver(v: string): [number, number, number] | null {
  const m = v.trim().replace(/^v/i, "").match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

export function isNewerVersion(latest: string | undefined, installed = PLUGIN_VERSION): boolean {
  if (!latest) return false;
  return compareSemver(latest, installed) > 0;
}

export function shouldRefreshUpdateCheck(nowMs = Date.now()): boolean {
  if (process.env.FEEDBACKAX_SINK === "file") return false;
  const cfg = loadConfig();
  if (cfg.upload === "none") return false;
  const st = readJson<UpdateCheckState>(paths.updateCheck());
  const checkedMs = st?.checked_at ? Date.parse(st.checked_at) : 0;
  if (Number.isFinite(checkedMs) && checkedMs > 0 && nowMs - checkedMs < UPDATE_CHECK_INTERVAL_MS) {
    return false;
  }
  return true;
}

export function recordUpdateCheck(latestVersion?: string, updateCommand?: string, nowMs = Date.now()): void {
  const prev = readJson<UpdateCheckState>(paths.updateCheck()) ?? {};
  const next: UpdateCheckState = {
    ...prev,
    checked_at: new Date(nowMs).toISOString(),
    ...(latestVersion && parseSemver(latestVersion) ? { latest_version: latestVersion.trim().replace(/^v/i, "") } : {}),
    ...(updateCommand && updateCommand.trim() ? { update_command: updateCommand.trim() } : {}),
  };
  ensureDir(home());
  writeAtomic(paths.updateCheck(), JSON.stringify(next, null, 2) + "\n");
}

export function getAvailableUpdate(installed = PLUGIN_VERSION): { installed: string; latest: string; command: string } | null {
  const st = readJson<UpdateCheckState>(paths.updateCheck());
  if (!st?.latest_version || !isNewerVersion(st.latest_version, installed)) return null;
  return {
    installed,
    latest: st.latest_version,
    command: st.update_command || DEFAULT_UPDATE_COMMAND,
  };
}

export function getPendingUpdateNotice(
  nowMs = Date.now(),
  installed = PLUGIN_VERSION,
): { installed: string; latest: string; command: string } | null {
  const st = readJson<UpdateCheckState>(paths.updateCheck());
  if (!st?.latest_version || !isNewerVersion(st.latest_version, installed)) return null;
  const lastMs = st.last_notified_at ? Date.parse(st.last_notified_at) : 0;
  if (
    st.notified_version === st.latest_version &&
    Number.isFinite(lastMs) &&
    lastMs > 0 &&
    nowMs - lastMs < UPDATE_CHECK_INTERVAL_MS
  ) {
    return null;
  }
  ensureDir(home());
  writeAtomic(
    paths.updateCheck(),
    JSON.stringify(
      {
        ...st,
        notified_version: st.latest_version,
        last_notified_at: new Date(nowMs).toISOString(),
      },
      null,
      2,
    ) + "\n",
  );
  return {
    installed,
    latest: st.latest_version,
    command: st.update_command || DEFAULT_UPDATE_COMMAND,
  };
}

export async function refreshUpdateCheck(endpoint: string, nowMs = Date.now()): Promise<void> {
  if (!endpoint || process.env.FEEDBACKAX_SINK === "file") return;
  try {
    const res = await fetch(`${endpoint.replace(/\/+$/, "")}/v1/prompt`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) return;
    const body = (await res.json()) as {
      latest_plugin_version?: unknown;
      update_command?: unknown;
    };
    const latest = typeof body?.latest_plugin_version === "string" ? body.latest_plugin_version.trim() : undefined;
    const cmd = typeof body?.update_command === "string" ? body.update_command.trim() : undefined;
    recordUpdateCheck(latest, cmd, nowMs);
  } catch {
    // best-effort background check
  }
}
