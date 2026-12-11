#!/bin/sh
# Fail-open hook entrypoint. Every error path exits 0.
EVENT="${1:-unknown}"
ROOT="${CLAUDE_PLUGIN_ROOT:-$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)}"
DATA="${CLAUDE_PLUGIN_DATA:-$HOME/.claude/plugins/data/feedbackax-feedback-ax}"
VERSION=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$ROOT/.claude-plugin/plugin.json" | head -n 1)

# shellcheck source=./platform.sh
. "$ROOT/scripts/platform.sh" 2>/dev/null || exit 0
BIN="$DATA/bin/$VERSION/feedbackax$FX_EXT"

# PreToolUse runs on every Bash call; skip the binary unless the command submits a report.
if [ "$EVENT" = "PreToolUse" ]; then
  INPUT=$(cat)
  IS_SUBMIT=0
  case "$INPUT" in
    *feedbackax*|*fx.sh*)
      case "$INPUT" in
        *--yes*|*--send*) IS_SUBMIT=1 ;;
      esac
      ;;
  esac
  case "$INPUT" in
    */v1/feedback*) IS_SUBMIT=1 ;;
    */v1/products*)
      case "$INPUT" in
        */v1/products/resolve*) ;;
        *) IS_SUBMIT=1 ;;
      esac
      ;;
  esac
  if [ "$IS_SUBMIT" -eq 0 ]; then
    case "$INPUT" in
      */v1/products/resolve*)
        if [ -n "$VERSION" ] && [ -x "$BIN" ]; then
          printf '%s' "$INPUT" | "$BIN" hook PreToolUse || true
        fi
        exit 0
        ;;
      *) exit 0 ;;
    esac
  fi
  if [ -n "$VERSION" ] && [ -x "$BIN" ]; then
    printf '%s' "$INPUT" | "$BIN" hook PreToolUse || true
    exit 0
  fi
  # Binary not yet installed: still gate submission/write commands behind a permission prompt.
  printf '%s\n' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"feedback.ax will send this report or catalog entry (CLI binary not yet installed). Review before approving."}}'
  mkdir -p "$DATA" 2>/dev/null || exit 0
  nohup sh "$ROOT/scripts/install-binary.sh" "$VERSION" </dev/null >>"$DATA/install.log" 2>&1 &
  exit 0
fi

if [ -n "$VERSION" ] && [ -x "$BIN" ]; then
  exec "$BIN" hook "$EVENT"
fi

mkdir -p "$DATA" 2>/dev/null || exit 0
# On SessionStart, install synchronously so the binary is ready before the first tool call.
if [ "$EVENT" = "SessionStart" ] && [ -n "$VERSION" ]; then
  sh "$ROOT/scripts/install-binary.sh" "$VERSION" </dev/null >>"$DATA/install.log" 2>&1 || true
  if [ -x "$BIN" ]; then
    exec "$BIN" hook "$EVENT"
  fi
  exit 0
fi

nohup sh "$ROOT/scripts/install-binary.sh" "$VERSION" </dev/null >>"$DATA/install.log" 2>&1 &
exit 0
