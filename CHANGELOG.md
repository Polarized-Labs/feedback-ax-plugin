# Changelog

## 0.1.0

- Initial Claude Code plugin and marketplace release.
- Background SHA-256 hash chaining with Ed25519 device signing across Claude Code hooks and subagent transcripts.
- Local redaction of secrets, file contents, and Claude Code bookkeeping records before report preview.
- Once-per-day end-of-turn nudge for recent tool failures with cross-session `--tool-use-id` resolution.
- `PreToolUse` confirmation gate for report submission.
- Prebuilt binaries for macOS (arm64, x64) and Linux (x64, arm64) with SHA-256 verification and provenance attestations.
