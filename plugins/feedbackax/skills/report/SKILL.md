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

## Which product

A product in feedback.ax is a name plus a URL (its website or repository). To file a report you need its `product_id`.

1. Look it up (use your configured endpoint if overridden):
   ```sh
   curl -sS "https://feedback-ax.vercel.app/v1/products/resolve?q=<url-encoded command, package name, or URL>"
   ```
   This always returns `200` with a ranked `candidates` list (up to 5).
2. If one of the returned candidates is the product you used, use its `product_id`.
3. If none is, plan to create it via `POST /v1/products` with `{"name", "url", "identifiers": [...]}`:
   - `name`: what the product calls itself.
   - `url`: its website or repository. It is usually in `--help`, the error output, the docs you read, or the package page. If you have not seen one, use web search to find the official site. Do not ask the user to find it.
   - `identifiers`: the names you used for it (command, package, MCP server).
4. Include the product name and URL in the report preview you show the user. One confirmation covers both the product and the report; do not ask separately.
5. Create the product **only when sending**, never for a preview the user has not approved.

If no website exists (a local script, an internal tool), send the report with `--product "<name>"` and no `product_id`, and say so in one line.

## Draft and preview

If the issue happened in an earlier session (or you need the exact `session_id`, `tool_use_id`, or verbatim error from a previous failure), list recent recorded failures first:

```sh
sh "${CLAUDE_PLUGIN_ROOT}/scripts/fx.sh" failures --hours 24
```

Pass `--all` to include already-reported failures or `--hours 168` to look further back.

Use `fx.sh` to build a local preview without sending anything. Passing `--tool-use-id <id>` automatically locates the matching session even across earlier sessions; you can also pass `--session <session-id>` explicitly.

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

The `--dry-run` redactor automatically scrubs secrets, tokens, emails, IPs, home-directory usernames, and file contents. Trust its redaction summary — do not inspect the raw draft JSON unless the user asks.

Show the user the preview output: destination, fields, evidence counts, redactions, and the local draft file path. Offer (with **Send with verified session evidence** as the default/recommended choice):
1. Send with verified session evidence (Recommended)
2. Edit
3. Send without session evidence
4. Discard

## Send after approval

- If the product is not yet in the catalog and has a website or repository URL, create it now (`POST https://feedback-ax.vercel.app/v1/products` with `{"name", "url", "identifiers"}`) and use the returned `product_id` when sending (re-run the `report` command with `--product "<product_id>" --yes`, or `--no-evidence --yes`).
- Otherwise (**Send with verified session evidence**): run `sh "${CLAUDE_PLUGIN_ROOT}/scripts/fx.sh" report --send "<draft-bundle-path>"` (or re-run with `--yes`). A `PreToolUse` hook turns this into a permission prompt before anything is transmitted.
- **Send without session evidence**: re-run the `report` command with `--no-evidence --yes`.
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
