# Security Policy

## Reporting a vulnerability

Please do not open a public GitHub issue for security vulnerabilities. Report them privately through GitHub Security Advisories on this repository or by contacting `security@feedback.ax`.

## Privacy model

- During a session, the plugin streams only signed SHA-256 hashes of hook events and transcript lines (and can be disabled completely via `commitments_enabled: false`).
- Session text never leaves your machine unless you explicitly approve a report, and even then all file bodies, secret-reading commands, high-entropy tokens, credentials, and PII are scrubbed before previewing.
- Every report submission is gated by a `PreToolUse` hook requiring confirmation.
- Prebuilt binaries are verified against `SHA256SUMS` on install and published with GitHub build provenance attestations.
