#!/bin/sh
set -eu

if [ "$#" -gt 1 ]; then
  echo "Usage: sh install.sh [vX.Y.Z]" >&2
  exit 1
fi
if ! command -v gh >/dev/null 2>&1; then
  echo "Install GitHub CLI (gh) and run gh auth login first." >&2
  exit 1
fi
if ! gh auth status >/dev/null 2>&1; then
  echo "GitHub CLI is not authenticated; run gh auth login first." >&2
  exit 1
fi
case $(uname -s) in
  Darwin) os=darwin ;;
  Linux) os=linux ;;
  *) echo "Unsupported operating system: $(uname -s)" >&2; exit 1 ;;
esac
case $(uname -m) in
  x86_64|amd64) arch=x64 ;;
  arm64|aarch64) arch=arm64 ;;
  *) echo "Unsupported architecture: $(uname -m)" >&2; exit 1 ;;
esac
repo=${TACK_REPO:-ryanbahniuk/tack}
asset=tack-$os-$arch
tmp=$(mktemp -d)
install_tmp=
trap 'rm -rf "$tmp"; [ -z "$install_tmp" ] || rm -f "$install_tmp"' 0
trap 'exit 1' HUP INT TERM
if [ "$#" -eq 1 ]; then
  gh release download "$1" -R "$repo" -p "$asset" -p SHA256SUMS -D "$tmp"
else
  gh release download -R "$repo" -p "$asset" -p SHA256SUMS -D "$tmp"
fi
(
  cd "$tmp"
  awk -v name="$asset" '$2 == name || $2 == "*" name { print; found++ } END { if (found != 1) exit 1 }' SHA256SUMS > CHECKSUM
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum -c CHECKSUM
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 -c CHECKSUM
  else
    echo "Install sha256sum or shasum to verify the download." >&2
    exit 1
  fi
)
dir=${TACK_INSTALL_DIR:-$HOME/.local/bin}
mkdir -p "$dir"
install_tmp=$(mktemp "$dir/.tack.XXXXXXXX")
cp "$tmp/$asset" "$install_tmp"
chmod 755 "$install_tmp"
mv -f "$install_tmp" "$dir/tack"
install_tmp=
"$dir/tack" --version
case :$PATH: in
  *:"$dir":*) ;;
  *) echo "Add $dir to your PATH to run tack by name." ;;
esac
echo "Remote hosts: use remoteTackBin: \"$dir/tack\" or tack host add --remote-tack-bin $dir/tack"
