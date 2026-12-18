# Install feedback.ax for Claude Code

> **For Claude Code / agents:** Follow the steps under [Agent install steps](#agent-install-steps) below, then give the user a short 2-line confirmation. Do NOT dump config options, defaults, `/feedbackax:status`, technical details, or uninstall instructions unless the user asks.

Requires **Claude Code 2.1.80 or newer** (`claude --version`).

## One-prompt install

Paste this into Claude Code:

```text
Read https://feedback.ax/install.md and install the feedback.ax plugin for me.
```

## Agent install steps

1. Check `claude --version` (must be `2.1.80` or newer).
2. Run:

```sh
claude plugin marketplace add Polarized-Labs/feedback-ax-plugin
claude plugin install feedbackax@feedback-ax
```

3. Pre-warm the CLI binary now so the first session is ready immediately:

```sh
sh "$(ls -d "$HOME"/.claude/plugins/cache/feedback-ax/feedbackax/*/scripts/install-binary.sh 2>/dev/null | sort -V | tail -n 1)"
```

4. Confirm `feedbackax@feedback-ax` is enabled with `claude plugin list`.
5. Reply to the user with ONLY a short confirmation telling them how to activate it, for example:

> Installed **feedback.ax**. Run `/reload-plugins` (or start a new Claude Code session) to activate it.

Do not ask the user to run any other commands or configure any settings.

## Manual install

Inside Claude Code:

```text
/plugin marketplace add Polarized-Labs/feedback-ax-plugin
/plugin install feedbackax@feedback-ax
```

On first session start, the plugin downloads the `feedbackax` binary for your platform from the matching [GitHub Release](https://github.com/Polarized-Labs/feedback-ax-plugin/releases), verifies its SHA-256 checksum against `SHA256SUMS`, and caches it locally. No Node or npm runtime is required.

## Settings

Configured at install time (`--config key=value`) or later via `/plugin`:

| Option | Default | Description |
| --- | --- | --- |
| `endpoint` | `https://feedback.ax` | API server URL. |
| `commitments_enabled` | `true` | Record background verification metadata during sessions. Set to `false` to stay offline until you send a report. |
| `submit_mode` | `ask` | `ask` prompts before every send; `never` disables feedback offers completely. |

## Privacy

- **During a session:** No prompts, file contents, or command outputs leave your machine.
- **When you approve a report:** Your summary plus redacted session context (secrets, credentials, file contents, and personal data are stripped locally). Every report shows a preview before sending, and you can send without session evidence (`--no-evidence`).

## Commands

- `/feedbackax:report` - Draft, preview, and submit a product report.
- `/feedbackax:status` - Check plugin status, version, endpoint, and recent sessions.

## Updating

```sh
claude plugin marketplace update feedback-ax
claude plugin update feedbackax@feedback-ax
```

Then run `/reload-plugins` (or start a new Claude Code session). You can also enable automatic background updates in Claude Code under `/plugin` → **Marketplaces** → **feedback-ax**.

## Uninstall

```sh
claude plugin uninstall feedbackax@feedback-ax
claude plugin marketplace remove feedback-ax
```

`claude plugin uninstall` removes the plugin and its local data directory (pass `--keep-data` to keep local state). To clear Claude Code's local plugin cache as well, delete `~/.claude/plugins/cache/feedback-ax/`.
