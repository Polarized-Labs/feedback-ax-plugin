# Changelog

## 0.1.8

- Broadened the once-per-24h `Stop` check-in, `SessionStart` context, and `report` skill to invite all feedback types — not only broken commands, but also DX friction on working tools, missing features, doc gaps, and `good_feedback`.
- Made non-failure check-ins (`checkin_prompt` and `general_checkin_prompt`) remote-configurable via `GET /v1/prompt`, scanned recent external tools across the last 24h of sessions, and added a general check-in for coding/SDK sessions without CLI commands.
- Added background plugin update checks via `GET /v1/prompt` (`latest_plugin_version` / `update_command`, cached once per 24h in `update-check.json`), surfacing a concise update reminder on `SessionStart` and in `feedbackax status`.

## 0.1.7

- Added a `windows-x64` release target (`feedbackax-windows-x64.exe`) so Git Bash users on Windows get a binary from `install-binary.sh`; previously `platform.sh` requested it but the release never published it.
- Switched default API endpoint from `https://feedback-ax.vercel.app` to `https://feedback.ax` and privacy policy links to `https://docs.feedback.ax/privacy`.
- Cleaned up README, plugin manifest, `SECURITY.md`, install guide, and CLI `--help` copy.

## 0.1.6

- Added `file_body` echo tainting (`Read`/`Write`/`Edit`/`MultiEdit`/`NotebookEdit` and Bash file-write heredocs) so file contents later printed by a script or quoted in output are redacted as `[REDACTED:file_content]` without harming CLI error messages or package versions.
- Extended personal-name and handle redaction to email local-parts (e.g. `canary.user`, `lee.park`), pipe/table rows (`|` / `│`), `Name (email)` parentheses, nested JSON contact objects, and role-prefixed mentions so names typed into subsequent agent commands are scrubbed.
- Structurally omitted draft-inspection self-audit commands (e.g. `grep ... report-*.json` under the plugin data dir) symmetrically across hook frames and transcripts while preserving evidence verification.
- Included the `redactions:` count and breakdown in default `--dry-run` preview output (both with evidence and `--no-evidence`) without requiring `--full`.
- Updated uninstall docs (`site/install.md` and `plugins/feedbackax/README.md`) to include `claude plugin marketplace remove feedback-ax` and accurately describe automatic data directory cleanup.

## 0.1.5

- Added structured personal-name and PII redaction (contact/customer JSON objects with email/phone siblings in both raw and JSON-escaped stdout, explicit PII fields like `customer`/`first_name`/`fullName`, RFC/git `Author:` headers, CSV rows next to emails, and cross-turn `personTaint` echo scrubbing) without affecting package/product names.
- Fixed `.env` over-redaction in `secretValues()` so compound commands like `cat .env && npx prisma -v` still taint and scrub real secrets without blanking tool versions, package names, or credential-free paths.
- Improved default evidence anchor selection when `--tool-use-id` is omitted: matches `--operation`, `--error`, and `--product` first, and skips housekeeping failures (`kill`, `pkill`, `rm`, etc.) instead of blindly citing the last failed command.
- Made `hook.sh` `PreToolUse` fail-closed with a `permissionDecision: "ask"` prompt on submit and catalog-write commands even when the CLI binary has not been downloaded yet, and removed the raw `curl` fallback from `SKILL.md`.

## 0.1.4

- Closed the ungated `POST /v1/products` path: added `feedbackax resolve <query>` and `--product-url` / `--product-name` / `--product-identifier` on `report`, deferring product creation into `submitBundle()` at send time (gated by `PreToolUse`, honoring `FEEDBACKAX_SINK=file` and `FEEDBACKAX_ENDPOINT`), and gated direct `curl`/`wget` calls to `/v1/products` in `PreToolUse`.
- Added silent-friction support: `Stop` check-in now prompts once per interval when third-party external tools ran without command failures (for wrong output, forced workarounds, downgrades, or doc mismatches), and `report` automatically anchors verified evidence to the turn's `PostToolUse` call when no failure occurred.
- Fixed reminder command labels in `commandVerb()` for chained commands (`mkdir ... && gh ...`, `export X=...; ax ...`, pipelines, and `sh -c` wrappers) so setup/plumbing prefixes are skipped and error output disambiguates failing commands.
- Removed overly broad third-party token regexes (keeping `fbx_live_*`/`fbx_test_*` and `whsec_*`) and allowlisted `cli/test/hardening.test.ts` in `.gitleaks.toml`.

## 0.1.3

- Scrubbed explicit `--summary`, `--details`, `--operation`, and `--error` report flags through `Redactor` in both standard and `--no-evidence` modes, and added redaction rules for feedback.ax API keys (`fbx_live_*` / `fbx_test_*`) and webhook signing secrets (`whsec_*`).
- Hardened the `PreToolUse` consent gate to also intercept quoted `--yes`/`--send` flags and direct `curl`/`wget` calls to `/v1/feedback`.
- Hardened `CLAUDE_ENV_FILE` exports against newline/shell injection and validated `--endpoint` URLs against non-HTTP(S) schemes and embedded credentials.
- Hardened `install-binary.sh` with version validation, HTTPS-only TLS 1.2 enforcement, concurrent lock waiting, `openssl` SHA-256 fallback, synchronous first-run install in `fx.sh`, and a 30s `SessionStart` hook timeout.
- Added best-effort local disk hygiene on `SessionStart` (2 MB `hook.log` rotation, 30-day session pruning, 7-day dead-letter queue pruning) and atomic rename draining in telemetry so concurrent hook events are never dropped.
- Added Linux musl (`linux-x64-musl`, `linux-arm64-musl`) targets to the release workflow and verified `PLUGIN_VERSION` alignment in CI.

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
