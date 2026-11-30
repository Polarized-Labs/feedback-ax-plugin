---
name: report
description: Report feedback to the makers of a third-party product (API, SDK, CLI, MCP server, library) through feedback.ax. Use when a tool failed in a way that looks like the product's fault, behaved differently from its docs or --help, gave a confusing error, lacked a needed feature, forced a workaround, or when the user asks to report feedback. Do not use for mistakes in your own input.
---

# feedback.ax: report product issues

Report factual issues you hit while using third-party developer tools. Finish or work around the problem first, then report. One report per distinct problem. Never include secrets, tokens, file contents, or personal data.

## Before drafting

If `CLAUDE_PLUGIN_OPTION_SUBMIT_MODE=never` or the user previously said not to report for this product, stop.

Ask the user once before drafting:
> Report this to \<product\>'s maintainers? They receive the summary, operation, error, and redacted session evidence. Nothing is sent until you approve the preview.

## Resolve the product

First check whether the product is already in the catalog (use your configured endpoint if overridden):

```sh
curl -sS "https://feedback-ax.vercel.app/v1/products/resolve?q=<url-encoded query>"
```

- `200 {"product_id", "name"}`: use `product_id`.
- `404`: if this is a real product with a homepage or docs URL, create it (`POST /v1/products` with `{"name", "url", "identifiers"}`), or pass the product name/URL directly in `--product`.

## Draft and preview

Use `fx.sh` to build a local preview without sending anything. If the issue happened in an earlier session (for example from a daily reminder), pass `--session <session-id>` from that reminder; passing `--tool-use-id <id>` also locates the matching session automatically.

```sh
sh "${CLAUDE_PLUGIN_ROOT}/scripts/fx.sh" report \
  --session "${CLAUDE_SESSION_ID}" \
  --product "<product_id, name, command, or URL>" \
  --type <bug|missing_feature|confusing|docs|good_feedback|other> \
  --summary "<one line>" \
  --details "<what you were trying to do, what you expected, what happened, and any workaround>" \
  --operation "<exact command, tool, or endpoint>" \
  --error "<error output, copied verbatim>" \
  --tool-use-id <failing call tool_use_id> \
  --dry-run
```

You can pass `--last-failures N` instead of `--tool-use-id` to cite the last N failed calls in that session.

Show the user the preview output: destination, fields, evidence counts, redactions, and the local draft file path. Offer:
1. Send
2. Edit
3. Send without session evidence
4. Discard

## Send after approval

- **Send**: run `sh "${CLAUDE_PLUGIN_ROOT}/scripts/fx.sh" report --send "<draft-bundle-path>"` (or re-run with `--yes`). A `PreToolUse` hook turns this into a permission prompt before anything is transmitted.
- **Send without session evidence**: re-run the `report` command with `--no-evidence --yes`.
- After sending, report the `report_id`, `status_url`, and verification label from the output in one line.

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
