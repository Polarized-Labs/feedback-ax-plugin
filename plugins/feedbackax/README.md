# feedbackax plugin for Claude Code

Records Claude Code tool calls and transcript lines locally as a session runs, streams signed SHA-256 hashes (no content) to feedback.ax, and lets you approve and send redacted evidence when reporting a third-party product bug.

## Install

```
/plugin install feedbackax --marketplace Polarized-Labs/feedback-ax-plugin
```

## What this plugin runs

| Hook | Trigger | Behaviour |
| --- | --- | --- |
| `SessionStart` | Session starts | Adds the downloaded CLI directory to `PATH` via `CLAUDE_ENV_FILE` and ensures a local Ed25519 device key exists. |
| `PreToolUse` | Before `Bash` calls | Exits immediately (`0`) for all normal commands. Only intercepts `feedbackax` / `fx.sh` submit commands (`--yes` or `--send`) and returns `permissionDecision: "ask"` so Claude Code prompts you before sending. |
| `PostToolUse` | After a tool call succeeds | Appends new transcript lines and the hook frame to local SHA-256 chains, signs the heads, and queues a hash-only commit. |
| `PostToolUseFailure` | After a tool call fails | Same as `PostToolUse`, plus records the failure locally. Does not interrupt mid-task. |
| `SubagentStop` | Subagent finishes | Sweeps subagent transcript lines and chains the event. |
| `Stop` | Claude finishes a turn | Sweeps remaining lines. At most once every 24 hours, if recent sessions recorded tool failures and `submit_mode` is not `never`, adds a short note so Claude can ask if you want to report a tool issue. |
| `SessionEnd` | Session exits | Final local sweep, sign, and queue. No network wait. |

All hooks are fail-open and exit `0`.

## What leaves your machine

1. **During sessions (when `commitments_enabled` is `true`):** signed commits (~300 bytes each) containing SHA-256 hashes, sequence numbers, hook event names, tool names/IDs, timestamps, and an Ed25519 signature. No prompts, file contents, command outputs, or transcript text are sent.
2. **When you approve a report:** the report fields you reviewed plus the redacted session record (file bodies, denylisted commands like `.env`/`printenv`, secrets, PII, and Claude Code bookkeeping lines such as `session-owner` and `prompt_snapshot` are scrubbed or replaced with hashes only).
3. **First-use binary download:** `scripts/install-binary.sh` downloads the platform CLI executable and `SHA256SUMS` from [GitHub Releases](https://github.com/Polarized-Labs/feedback-ax-plugin/releases), verifies the SHA-256 checksum, and installs it under `${CLAUDE_PLUGIN_DATA}/bin/<version>/`.

## Opt-outs and settings

Configure at install time with `--config key=value` or via `/plugin`:

- `commitments_enabled=false` — stops sending live hash commitments during sessions.
- `submit_mode=never` — disables daily feedback reminders and report offers.
- `endpoint=https://...` — override the API URL (default `https://feedback-ax.vercel.app`).

## Uninstall

```sh
claude plugin disable feedbackax@feedback-ax
claude plugin uninstall feedbackax@feedback-ax
```

Pass `--keep-data` to `uninstall` to keep local keys and session logs under `~/.claude/plugins/data/feedbackax-feedback-ax/`.

Privacy policy: https://feedback.ax/privacy
