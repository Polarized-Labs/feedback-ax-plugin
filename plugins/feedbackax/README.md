# feedback.ax for Claude Code

Official Claude Code plugin for [feedback.ax](https://feedback.ax). Report third-party CLI, SDK, API, and MCP server issues with redacted, verifiable context, always reviewed and approved by you before sending.

## Install

```text
/plugin marketplace add Polarized-Labs/feedback-ax-plugin
/plugin install feedbackax@feedback-ax
```

## Privacy and approval

- **Nothing sensitive leaves during sessions:** No prompts, file contents, or command outputs are transmitted while you work. Lightweight verification metadata is recorded in the background when `commitments_enabled` is `true` (and can be disabled at any time).
- **Local redaction:** Before a draft is previewed, secrets, credentials, file contents, and personal data are scrubbed locally.
- **Explicit confirmation:** Every report shows a local preview and requires your confirmation before sending. You can also submit without session evidence.
- **Verified binary downloads:** On first use, the plugin downloads the platform CLI executable from [GitHub Releases](https://github.com/Polarized-Labs/feedback-ax-plugin/releases) and verifies its SHA-256 checksum before installing.

## Commands

- `/feedbackax:report` - Draft, review, and submit a report.
- `/feedbackax:status` - Inspect plugin status and configuration.

## Configuration

Configure at install time (`--config key=value`) or via `/plugin`:

- `commitments_enabled=false` - Disable background verification metadata during sessions.
- `submit_mode=never` - Disable feedback offers and reminders.
- `endpoint=https://...` - Override the API URL (default `https://feedback.ax`).

## Uninstall

```sh
claude plugin uninstall feedbackax@feedback-ax
claude plugin marketplace remove feedback-ax
```

`claude plugin uninstall` removes the plugin and its local data directory (pass `--keep-data` to retain local state). To clear Claude Code's local plugin cache as well, remove `~/.claude/plugins/cache/feedback-ax/`.

Privacy policy: https://docs.feedback.ax/privacy
