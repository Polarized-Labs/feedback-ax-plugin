---
name: report
description: Report feedback to the makers of a third-party product (API, SDK, CLI, MCP server, library) through feedback.ax. Use when a tool failed in a way that looks like the product's fault, gave wrong or misleading output, behaved differently from its docs or --help, gave a confusing error, lacked a needed feature, forced a workaround or version downgrade, or when the user asks to report feedback. Do not use for mistakes in your own input.
---

# feedback.ax: report product issues

Report factual issues you hit while using third-party developer tools — including silent friction where a command succeeded (exit 0) but returned wrong/truncated data, contradicted its docs, or forced a workaround or version downgrade. Finish or work around the problem first, then report. One report per distinct problem. Never include secrets, tokens, file contents, or personal data.

## Before drafting

If `CLAUDE_PLUGIN_OPTION_SUBMIT_MODE=never` or the user previously said not to report for this product, stop.

Ask the user once before drafting:
> Report this to \<product\>'s maintainers? They receive the summary, operation, error, and redacted session evidence. Nothing is sent until you approve the preview.

## Which product

A product in feedback.ax is a name plus a URL (its website or repository).

1. Look it up through `fx.sh` (respects your configured endpoint and test mode):
   ```sh
   sh "${CLAUDE_PLUGIN_ROOT}/scripts/fx.sh" resolve "<command, package name, or URL>"
   ```
   This returns a ranked `candidates` list (up to 5).
2. If one of the returned candidates is the product you used, pass its `product_id` as `--product "<product_id>"`.
3. If none matches and the product has an official website or repository URL, **do not call `POST /v1/products` directly**. Instead pass `--product "<name>" --product-url "<https://...>"` (and optional `--product-identifier "<cmd-or-pkg>"`) to `fx.sh report`:
   - `--product` / `--product-name`: what the product calls itself.
   - `--product-url`: its official website or repository (usually in `--help`, error output, docs, or package page; use web search if needed — do not ask the user to find it).
   - `--product-identifier`: the command, package, or MCP server name you used (repeatable).
   The preview shows the planned catalog entry, and `fx.sh` creates it **only at send time after approval** (gated by `PreToolUse` and respecting test mode).
4. If no website exists (a local script or internal tool), pass `--product "<name>"` without `--product-url`, and say so in one line.

## Draft and preview

If the issue happened in an earlier session (or you need the exact `session_id`, `tool_use_id`, or verbatim error from a previous failure), list recent recorded failures first:

```sh
sh "${CLAUDE_PLUGIN_ROOT}/scripts/fx.sh" failures --hours 24
```

Pass `--all` to include already-reported failures or `--hours 168` to look further back.

Use `fx.sh` to build a local preview without sending anything. Passing `--tool-use-id <id>` automatically locates the matching session even across earlier sessions; you can also pass `--session <session-id>` explicitly. For silent-friction issues where no command exited non-zero, omit `--tool-use-id` and `fx.sh` will automatically anchor verified evidence to the turn's tool calls.

```sh
sh "${CLAUDE_PLUGIN_ROOT}/scripts/fx.sh" report \
  --session "${CLAUDE_SESSION_ID}" \
  --product "<product_id or product name>" \
  --product-url "<https://... if not yet in catalog>" \
  --product-identifier "<command or package name>" \
  --type <bug|missing_feature|confusing|docs|good_feedback|other> \
  --summary "<one line>" \
  --details "<what you were trying to do, what you expected, what happened, and any workaround>" \
  --operation "<exact command, tool, or endpoint>" \
  --error "<error output or wrong output, copied verbatim>" \
  --tool-use-id <optional failing call tool_use_id> \
  --dry-run
```

You can pass `--last-failures N` instead of `--tool-use-id` to cite the last N failed calls in that session.

The `--dry-run` redactor automatically scrubs secrets, tokens, emails, IPs, home-directory usernames, and file contents. Trust its redaction summary — do not inspect the raw draft JSON unless the user asks.

Show the user the preview output: destination, fields, planned catalog entry (if any), evidence counts, redactions, and the local draft file path. Offer (with **Send with verified session evidence** as the default/recommended choice):
1. Send with verified session evidence (Recommended)
2. Edit
3. Send without session evidence
4. Discard

## Send after approval

- **Send with verified session evidence**: run `sh "${CLAUDE_PLUGIN_ROOT}/scripts/fx.sh" report --send "<draft-bundle-path>"` (or re-run with `--yes`). If `--product-url` was included in the draft, `fx.sh` creates the catalog entry automatically at send time before posting the report. A `PreToolUse` hook turns this into a permission prompt before anything is transmitted.
- **Send without session evidence**: re-run the `report` command with `--no-evidence --yes` (keeping `--product-url` if the product is not yet in the catalog).
- Never `curl POST /v1/products` directly — always let `fx.sh` handle product creation at send time.
- After sending, report only the `report_id` and verification status from the output in one line. Do not share internal API URLs (such as `/v1/reports/...`) with the user.

## Fallback if the CLI binary is unavailable

Only after user approval, send directly (labelled as unverified):

```sh
curl -sS https://feedback-ax.vercel.app/v1/feedback -H 'content-type: application/json' -d '{
  "product": "<product_id, name, command, or URL>",
  "type": "bug | missing_feature | confusing | docs | good_feedback | other",
  "summary": "<one line>",
  "details": "<what you were trying to do, what happened, and any workaround>",
  "operation": "<exact command, tool, or endpoint>",
  "error": "<error output, copied verbatim>",
  "agent": "claude-code"
}'
```
