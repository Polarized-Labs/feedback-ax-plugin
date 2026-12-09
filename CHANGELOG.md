# Changelog

## 0.1.2

- Stopped printing private `/v1/reports/...` API URLs in CLI report output and updated the `report` skill to share only `report_id` and verification status with end users.
- Fixed evidence verification for Claude Code 2.1.340+ async `REPL` + `Poll` sessions: skip `api-request-blob` cache entries, handle `asyncDispatched` `REPL` responses, and partition nested `repl_*` child completion order from top-level calls.
- Installed the `feedbackax` binary synchronously on `SessionStart` (and allowed `install-binary.sh` to auto-detect version) so tool failures right after install/reload are never dropped.

## 0.1.1

- Added `feedbackax failures [--hours N] [--session ID] [--all] [--json]` to inspect redacted recent failures across sessions.
- Tracked reported `tool_use_id`s per session so already-reported failures are not nudged again on `Stop`.
- Redacted home directory paths (`/Users/<name>`, `/home/<name>`, `C:\Users\<name>`, `$HOME`) to `~`.
- Exported `CLAUDE_PLUGIN_DATA` in `fx.sh` and `FEEDBACKAX_HOME` on `SessionStart` so Bash invocations always share the hooks' state directory.
- Updated the `report` skill for ranked fuzzy product resolution (`GET /v1/products/resolve` candidates), deferred product creation on send, and verified-evidence default preview options.
- Accepted `200` duplicate-collapse responses alongside `201` on report submission.

## 0.1.0

- Initial Claude Code plugin and marketplace release.
- Background SHA-256 hash chaining with Ed25519 device signing across Claude Code hooks and subagent transcripts.
- Local redaction of secrets, file contents, and Claude Code bookkeeping records before report preview.
- Once-per-day end-of-turn nudge for recent tool failures with cross-session `--tool-use-id` resolution.
- `PreToolUse` confirmation gate for report submission.
- Prebuilt binaries for macOS (arm64, x64) and Linux (x64, arm64) with SHA-256 verification and provenance attestations.
