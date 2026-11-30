# shellcheck shell=sh
os=$(uname -s 2>/dev/null)
arch=$(uname -m 2>/dev/null)
FX_EXT=""

case "$os" in
  Darwin)
    os=darwin
    if [ "$(sysctl -n sysctl.proc_translated 2>/dev/null)" = "1" ]; then
      arch=arm64
    fi
    ;;
  Linux)
    os=linux
    ;;
  MINGW*|MSYS*|CYGWIN*)
    os=windows
    FX_EXT=".exe"
    ;;
  *)
    return 1
    ;;
esac

case "$arch" in
  x86_64|amd64) arch=x64 ;;
  arm64|aarch64) arch=arm64 ;;
  *) return 1 ;;
esac

libc=""
if [ "$os" = "linux" ]; then
  if ls /lib/ld-musl-* >/dev/null 2>&1 || ldd --version 2>&1 | grep -qi musl; then
    libc="-musl"
  fi
fi

FX_ASSET="feedbackax-$os-$arch$libc$FX_EXT"
export FX_ASSET FX_EXT
