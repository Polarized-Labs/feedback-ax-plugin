# Install feedback.ax for Claude Code

> **For Claude Code / agents:** Follow the steps under [Agent install steps](#agent-install-steps) below, then give the user a short 2-line confirmation. Do NOT dump config options, defaults, `/feedbackax:status`, technical details, or uninstall instructions unless the user asks.

Requires **Claude Code 2.1.80 or newer** (`claude --version`).

## One-prompt install

Paste this into Claude Code:

```text
Read https://feedback-ax.vercel.app/install.md and install the feedback.ax plugin for me.
```

## Agent install steps

1. Check `claude --version` (must be `2.1.80` or newer).
2. Run:

```sh
claude plugin marketplace add Polarized-Labs/feedback-ax-plugin
claude plugin install feedbackax@feedback-ax
```

3. Pre-warm the CLI binary now so the very first session records evidence immediately:

```sh
sh "$(ls -d "$HOME"/.claude/plugins/cache/feedback-ax/feedbackax/*/scripts/install-binary.sh 2>/dev/null | sort -V | tail -n 1)"
```

4. Confirm `feedbackax@feedback-ax` is enabled with `claude plugin list`.
5. Reply to the user with ONLY a short confirmation telling them how to activate it — for example:

> Installed **feedback.ax**! Run `/reload-plugins` (or start a new Claude Code session) to activate it, and you're all set.

Do not ask the user to run any other commands or configure any settings.

## Manual install

Inside Claude Code:

```text
/plugin marketplace add Polarized-Labs/feedback-ax-plugin
/plugin install feedbackax@feedback-ax
```

On first session start, the plugin downloads the `feedbackax` binary for your platform from the matching [GitHub Release](https://github.com/Polarized-Labs/feedback-ax-plugin/releases), verifies its SHA-256 against `SHA256SUMS`, and caches it under `${CLAUDE_PLUGIN_DATA}/bin/<version>/`. No npm or Node runtime is required.

## Settings

Configured at install time (`--config key=value`) or later via `/plugin`:

| Option | Default | Meaning |
| --- | --- | --- |
| `endpoint` | `https://feedback-ax.vercel.app` | API server URL. |
| `commitments_enabled` | `true` | Stream signed SHA-256 hashes of session events in the background. Set to `false` to stay offline until you send a report. |
| `submit_mode` | `ask` | `ask` prompts before every send; `never` disables nudges and report offers completely. |

## What leaves your machine

- **During a session** (when `commitments_enabled` is `true`): signed SHA-256 hashes (~300 bytes per hook event). No prompts, file contents, or tool output leave your machine.
- **When you approve a report**: your feedback summary plus the redacted session record (file bodies, `.env` / secret-reading commands, credentials, PII, and internal Claude Code bookkeeping lines are scrubbed or omitted). Every report shows a preview before sending, and you can choose to send without session evidence (`--no-evidence`).
- **Confirmation gate**: a `PreToolUse` hook intercepts every submit command (`--yes` or `--send`) and prompts for approval.

## Commands

- `/feedbackax:status` — check binary version, endpoint, device key, queue, and recent sessions.
- `/feedbackax:report` — draft, inspect, and submit a product issue report.

## Uninstall

```sh
claude plugin uninstall feedbackax@feedback-ax
```

Delete `${CLAUDE_PLUGIN_DATA}` (typically `~/.claude/plugins/data/feedbackax-feedback-ax/`) if you also want to remove cached binaries, keys, and local session logs.
