# Install feedback.ax for Claude Code

> **For Claude Code / agents:** If a user asked you to follow this file and install feedback.ax, run the steps under [Agent install steps](#agent-install-steps) below. Ask before running install commands if you do not have shell approval.

Requires **Claude Code 2.1.80 or newer** (`claude --version`).

## One-prompt install

Paste this into Claude Code:

```text
Read https://feedback-ax.vercel.app/install.md and install the feedback.ax plugin for me.
```

## Agent install steps

1. Check the Claude Code version (`claude --version`). It must be `2.1.80` or newer.
2. Add the marketplace and install the plugin:

```sh
claude plugin marketplace add Polarized-Labs/feedback-ax-plugin
claude plugin install feedbackax@feedback-ax
```

3. Verify the plugin is installed and enabled:

```sh
claude plugin list
```

4. Tell the user installation succeeded, and remind them to start a new Claude Code session (or reload plugins) and run `/feedbackax:status` to confirm the binary downloaded and the device key is ready.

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
