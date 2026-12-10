#!/bin/sh
set -u
ROOT="${CLAUDE_PLUGIN_ROOT:-$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)}"
DATA="${CLAUDE_PLUGIN_DATA:-$HOME/.claude/plugins/data/feedbackax-feedback-ax}"
VERSION="${1:-$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$ROOT/.claude-plugin/plugin.json" | head -n 1)}"
case "$VERSION" in
  ""|*[!0-9A-Za-z.-]*|*..*|-*|*-) exit 0 ;;
esac

# shellcheck source=./platform.sh
. "$ROOT/scripts/platform.sh" || {
  echo "$(date) unsupported platform: $(uname -s) $(uname -m)"
  exit 0
}

DEST_DIR="$DATA/bin/$VERSION"
DEST="$DEST_DIR/feedbackax$FX_EXT"
if [ -x "$DEST" ]; then
  ln -sfn "$DEST_DIR" "$DATA/bin/current" 2>/dev/null || true
  exit 0
fi

LOCK="$DATA/.install.lock"
mkdir -p "$DATA" 2>/dev/null || exit 0
if ! mkdir "$LOCK" 2>/dev/null; then
  if [ -n "$(find "$LOCK" -mmin +10 2>/dev/null)" ]; then
    rm -rf "$LOCK" && mkdir "$LOCK" 2>/dev/null || exit 0
  else
    # Another process is actively installing; wait briefly for it to finish.
    waited=0
    while [ -d "$LOCK" ] && [ "$waited" -lt 32 ]; do
      [ -x "$DEST" ] && exit 0
      sleep 0.25 2>/dev/null || sleep 1
      waited=$((waited + 1))
    done
    [ -x "$DEST" ] && exit 0
    exit 0
  fi
fi

# Re-check after acquiring lock in case a prior downloader just finished.
if [ -x "$DEST" ]; then
  rm -rf "$LOCK"
  ln -sfn "$DEST_DIR" "$DATA/bin/current" 2>/dev/null || true
  exit 0
fi

TMP=""
cleanup() {
  rm -rf "$LOCK" "$TMP" "${TMP}.sums"
}
trap cleanup EXIT

BASE="https://github.com/Polarized-Labs/feedback-ax-plugin/releases/download/v$VERSION"
mkdir -p "$DEST_DIR" && TMP=$(mktemp "$DEST_DIR/.dl.XXXXXX") || exit 0

fetch() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --proto '=https' --tlsv1.2 --retry 2 --connect-timeout 10 --max-time 300 -o "$2" "$1" 2>/dev/null
  elif command -v wget >/dev/null 2>&1; then
    wget -q --https-only --secure-protocol=TLSv1_2 -T 30 -O "$2" "$1" 2>/dev/null
  else
    return 1
  fi
}

fetch "$BASE/$FX_ASSET" "$TMP" || {
  echo "$(date) download failed: $BASE/$FX_ASSET"
  exit 0
}
fetch "$BASE/SHA256SUMS" "${TMP}.sums" || {
  echo "$(date) SHA256SUMS download failed"
  exit 0
}

want=$(awk -v f="$FX_ASSET" '$2 == f || $2 == "*" f { print tolower($1) }' "${TMP}.sums" | head -n 1)
if command -v sha256sum >/dev/null 2>&1; then
  got=$(sha256sum "$TMP" | awk '{ print tolower($1) }')
elif command -v shasum >/dev/null 2>&1; then
  got=$(shasum -a 256 "$TMP" | awk '{ print tolower($1) }')
elif command -v openssl >/dev/null 2>&1; then
  got=$(openssl dgst -sha256 "$TMP" | awk '{ print tolower($NF) }')
else
  echo "$(date) no sha256 tool available"
  exit 0
fi

case "$want" in
  ""|*[!0-9a-f]*)
    echo "$(date) invalid checksum entry for $FX_ASSET"
    exit 0
    ;;
esac
if [ "${#want}" -ne 64 ] || [ "$want" != "$got" ]; then
  echo "$(date) checksum mismatch for $FX_ASSET (want=$want got=$got)"
  exit 0
fi

chmod 755 "$TMP" && mv -f "$TMP" "$DEST" && echo "$(date) installed $DEST"
ln -sfn "$DEST_DIR" "$DATA/bin/current" 2>/dev/null || true

# Keep the two newest versioned dirs so concurrent sessions on the prior version keep running.
count=0
# shellcheck disable=SC2012
ls -1t "$DATA/bin" 2>/dev/null | while IFS= read -r name; do
  [ "$name" = "current" ] && continue
  [ "$name" = "$VERSION" ] && { count=$((count + 1)); continue; }
  count=$((count + 1))
  if [ "$count" -gt 2 ]; then
    rm -rf "${DATA:?}/bin/$name"
  fi
done

exit 0
