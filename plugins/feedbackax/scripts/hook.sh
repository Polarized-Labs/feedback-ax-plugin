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
  case "$INPUT" in
    *feedbackax*|*fx.sh*)
      case "$INPUT" in
        *--yes*|*--send*) ;;
        *) exit 0 ;;
      esac
      ;;
    */v1/feedback*|*/v1/products*)
      ;;
    *) exit 0 ;;
  esac
  if [ -n "$VERSION" ] && [ -x "$BIN" ]; then
    printf '%s' "$INPUT" | "$BIN" hook PreToolUse || true
    exit 0
  fi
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
