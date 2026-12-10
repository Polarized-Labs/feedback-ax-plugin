#!/bin/sh
ROOT="${CLAUDE_PLUGIN_ROOT:-$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)}"
DATA="${CLAUDE_PLUGIN_DATA:-$HOME/.claude/plugins/data/feedbackax-feedback-ax}"
VERSION=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$ROOT/.claude-plugin/plugin.json" | head -n 1)

# shellcheck source=./platform.sh
if ! . "$ROOT/scripts/platform.sh" 2>/dev/null; then
  echo "feedbackax: unsupported platform ($(uname -s) $(uname -m))"
  exit 1
fi

BIN="$DATA/bin/$VERSION/feedbackax$FX_EXT"
if [ -n "$VERSION" ] && [ -x "$BIN" ]; then
  export CLAUDE_PLUGIN_DATA="$DATA"
  exec "$BIN" "$@"
fi

# Attempt synchronous install on first CLI invocation so /feedbackax:status and /feedbackax:report work immediately.
mkdir -p "$DATA" 2>/dev/null || true
if [ -n "$VERSION" ]; then
  sh "$ROOT/scripts/install-binary.sh" "$VERSION" </dev/null >>"$DATA/install.log" 2>&1 || true
  if [ -x "$BIN" ]; then
    export CLAUDE_PLUGIN_DATA="$DATA"
    exec "$BIN" "$@"
  fi
fi

echo "feedbackax binary not installed yet (v${VERSION})."
if [ -f "$DATA/install.log" ]; then
  echo "--- install.log (tail) ---"
  tail -n 20 "$DATA/install.log"
fi
exit 1
