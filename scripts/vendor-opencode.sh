#!/bin/sh
# Place an OpenCode checkout at ./vendor/opencode (kept out of this repository on purpose).
# Usage: scripts/vendor-opencode.sh /path/to/opencode-dev.zip   |   scripts/vendor-opencode.sh /path/to/opencode-dir
set -eu
src="${1:?usage: vendor-opencode.sh <opencode-dev.zip | opencode-directory>}"
here="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$here/vendor"
if [ -d "$src" ]; then
  rm -rf "$here/vendor/opencode"; cp -R "$src" "$here/vendor/opencode"
else
  tmp="$(mktemp -d)"; unzip -q "$src" -d "$tmp"
  rm -rf "$here/vendor/opencode"; mv "$tmp"/* "$here/vendor/opencode"; rmdir "$tmp"
fi
test -f "$here/vendor/opencode/LICENSE" && echo "vendored OpenCode ($(head -1 "$here/vendor/opencode/LICENSE")) -> vendor/opencode"
echo "next: cd vendor/opencode && bun install   (requires Bun)"
