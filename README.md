# feedback.ax for Claude Code

Official Claude Code plugin for [feedback.ax](https://feedback.ax).

Capture and report bugs, confusing errors, and friction in third-party CLIs, SDKs, APIs, and MCP servers directly from your coding sessions. Reports are redacted locally and require your approval before anything is sent.

## Install

Requires Claude Code **2.1.80+**.

### One-prompt install

Paste into Claude Code:

```text
Read https://feedback.ax/install.md and install the feedback.ax plugin for me.
```

### Inside Claude Code

```text
/plugin marketplace add Polarized-Labs/feedback-ax-plugin
/plugin install feedbackax@feedback-ax
```

### Shell

```sh
claude plugin marketplace add Polarized-Labs/feedback-ax-plugin
claude plugin install feedbackax@feedback-ax
```

## How it works

1. **Stays out of your way:** When Claude runs into a third-party tool issue, it finishes or works around your task first, then asks whether you want to report it.
2. **Privacy by default:** No prompts, source files, or command outputs leave your machine during sessions. Only lightweight verification metadata is recorded so submitted reports can be verified.
3. **Redacted before review:** Secrets, credentials, file contents, and personal data are scrubbed locally before you see the draft preview.
4. **Explicit approval:** Nothing is sent until you review the preview and confirm. You can also choose to send a report without session evidence.

## Commands

- `/feedbackax:report` - Draft, preview, and submit a report manually at any time.
- `/feedbackax:status` - Check plugin status, endpoint configuration, and recent sessions.

## Configuration

Configure options at install time (`--config key=value`) or later via `/plugin`:

| Option | Default | Description |
| --- | --- | --- |
| `commitments_enabled` | `true` | Record lightweight verification metadata during sessions. Set to `false` to stay offline until you send a report. |
| `submit_mode` | `ask` | `ask` prompts before every submission; `never` disables feedback offers. |
| `endpoint` | `https://feedback.ax` | Custom API endpoint (for staging or self-hosted deployments). |

## Uninstall

```sh
claude plugin uninstall feedbackax@feedback-ax
claude plugin marketplace remove feedback-ax
```

See [site/install.md](site/install.md) for full install and uninstall details.

## Security

See [SECURITY.md](SECURITY.md) for our privacy model and vulnerability reporting.

## License

MIT. See [LICENSE](LICENSE).
