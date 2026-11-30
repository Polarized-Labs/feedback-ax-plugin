# feedback.ax plugin for Claude Code

Official Claude Code plugin and CLI for [feedback.ax](https://feedback.ax).

Records cryptographic SHA-256 hash chains of Claude Code tool calls locally as you work, so when a third-party CLI, SDK, API, or MCP server breaks, you can review and submit verified, redacted product feedback to its maintainers.

## Install

Requires Claude Code **2.1.80+**.

### One-prompt install

Paste into Claude Code:

```text
Read https://feedback-ax.vercel.app/install.md and install the feedback.ax plugin for me.
```

### Slash commands (inside Claude Code)

```text
/plugin marketplace add Polarized-Labs/feedback-ax-plugin
/plugin install feedbackax@feedback-ax
```

### Shell

```sh
claude plugin marketplace add Polarized-Labs/feedback-ax-plugin
claude plugin install feedbackax@feedback-ax
```

See [site/install.md](site/install.md) for settings, local storage paths, and uninstall instructions.

## How privacy and verification work

1. **Hash-only during sessions:** While you work, hooks stream ~300-byte signed SHA-256 commitments (event/transcript chain heads and tool metadata). No prompts, source files, or command outputs leave your machine. Set `commitments_enabled=false` to disable even this.
2. **Quiet by default:** Individual tool failures are recorded silently. At most once every 24 hours, at the end of a turn, if recent sessions hit tool failures, Claude gets a short reminder so it can ask whether anything was a tool bug worth reporting.
3. **Preview and confirm before sending:** Reports are drafted locally with secrets, file contents, `.env` reads, PII, and Claude Code bookkeeping lines redacted before you preview them. A `PreToolUse` hook gates every submit command behind a permission prompt.

## Commands

- `/feedbackax:status` — verify the binary, endpoint, device key, upload queue, and recent sessions.
- `/feedbackax:report` — draft, preview, and submit a report (with or without session evidence).

## Repository layout

- `.claude-plugin/marketplace.json` — Claude Code marketplace manifest.
- `plugins/feedbackax/` — Plugin manifest, hook definitions, POSIX shell wrappers, and skills.
- `cli/` — Zero-dependency TypeScript CLI (`core/` wire protocol and `src/` hooks, redactor, verifier, uploader), compiled into standalone platform binaries on release.
- `site/install.md` — Install instructions (human and one-prompt agent guide).

## Development

```sh
cd cli
npm install
npm run typecheck
npm test
```

Validate manifests with the Claude CLI:

```sh
claude plugin validate . --strict
claude plugin validate ./plugins/feedbackax --strict
```

## Security

See [SECURITY.md](SECURITY.md) for vulnerability reporting and our threat model.

## License

MIT — see [LICENSE](LICENSE).
