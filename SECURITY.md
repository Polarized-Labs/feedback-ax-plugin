# Security Policy

## Reporting a vulnerability

Do not open a public GitHub issue for security vulnerabilities. Report them privately through GitHub Security Advisories on this repository.

## Privacy and verification model

- During sessions, no prompts, source files, or tool outputs leave your machine. Background verification metadata can be disabled completely with `commitments_enabled: false`.
- Session context never leaves your machine unless you explicitly approve a report. Secrets, tokens, credentials, file contents, and personal data are redacted locally before previewing.
- Every report submission requires explicit confirmation.
- Prebuilt CLI binaries are verified against `SHA256SUMS` on install and published with GitHub build provenance attestations.
