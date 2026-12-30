#!/usr/bin/env bash
set -euo pipefail

# Assemble platform-specific npm binary packages from GitHub Release archives.
# Each generated package contains ONLY the compiled binary + package.json with
# os/cpu constraints and ZERO install scripts (no postinstall).
#
# Usage:
#   bash scripts/assemble-npm-platforms.sh <artifacts_dir> <out_dir> [version] [--allow-partial]

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ARTIFACTS_DIR="${1:-}"
OUT_DIR="${2:-}"
VERSION="${3:-}"
ALLOW_PARTIAL=0

for arg in "$@"; do
  if [ "$arg" = "--allow-partial" ]; then
    ALLOW_PARTIAL=1
  fi
done

if [ -z "$ARTIFACTS_DIR" ] || [ -z "$OUT_DIR" ]; then
  echo "Usage: $0 <artifacts_dir> <out_dir> [version] [--allow-partial]" >&2
  exit 1
fi

if [ -z "$VERSION" ] || [ "$VERSION" = "--allow-partial" ]; then
  VERSION="$(git -C "$ROOT" describe --tags --always 2>/dev/null | sed 's/^v//')"
  VERSION="${VERSION:-dev}"
fi

rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR"

# Format: pkg_name|os|cpu|ext|bin_name
PLATFORMS=(
  "fourth-spark-darwin-arm64|darwin|arm64|tar.gz|fourth-spark"
  "fourth-spark-darwin-x64|darwin|x64|tar.gz|fourth-spark"
  "fourth-spark-linux-x64|linux|x64|tar.gz|fourth-spark"
  "fourth-spark-linux-arm64|linux|arm64|tar.gz|fourth-spark"
  "fourth-spark-windows-x64|win32|x64|zip|fourth-spark.exe"
)

ASSEMBLED=0

for entry in "${PLATFORMS[@]}"; do
  IFS='|' read -r PKG_NAME OS_NAME CPU_NAME EXT BIN_NAME <<< "$entry"
  ARCHIVE="$ARTIFACTS_DIR/${PKG_NAME}.${EXT}"

  if [ ! -f "$ARCHIVE" ]; then
    if [ "$ALLOW_PARTIAL" -eq 1 ]; then
      echo "→ Skipping missing archive: $ARCHIVE"
      continue
    fi
    echo "ERROR: Missing required platform archive: $ARCHIVE" >&2
    exit 1
  fi

  PKG_DIR="$OUT_DIR/$PKG_NAME"
  mkdir -p "$PKG_DIR/bin"

  echo "→ Assembling $PKG_NAME@$VERSION ($OS_NAME/$CPU_NAME)..."
  if [ "$EXT" = "zip" ]; then
    unzip -j -o -q "$ARCHIVE" "$BIN_NAME" -d "$PKG_DIR/bin"
  else
    tar xzf "$ARCHIVE" -C "$PKG_DIR/bin" "./$BIN_NAME" 2>/dev/null \
      || tar xzf "$ARCHIVE" -C "$PKG_DIR/bin" "$BIN_NAME"
    chmod 755 "$PKG_DIR/bin/$BIN_NAME"
  fi

  if [ ! -s "$PKG_DIR/bin/$BIN_NAME" ]; then
    echo "ERROR: Extracted binary is missing or empty: $PKG_DIR/bin/$BIN_NAME" >&2
    exit 1
  fi

  cat > "$PKG_DIR/package.json" <<EOF
{
  "name": "${PKG_NAME}",
  "version": "${VERSION}",
  "description": "Prebuilt Fourth Spark binary for ${OS_NAME}-${CPU_NAME}",
  "license": "MIT",
  "repository": {
    "type": "git",
    "url": "https://github.com/kinminghao/fourth-spark"
  },
  "os": ["${OS_NAME}"],
  "cpu": ["${CPU_NAME}"],
  "files": ["bin/"],
  "preferUnplugged": true
}
EOF

  cp "$ROOT/npm/README.md" "$PKG_DIR/README.md"
  ASSEMBLED=$((ASSEMBLED + 1))
done

if [ "$ASSEMBLED" -eq 0 ]; then
  echo "ERROR: No platform packages were assembled from $ARTIFACTS_DIR" >&2
  exit 1
fi

echo "=== Assembled $ASSEMBLED platform package(s) in $OUT_DIR ==="
ls -lh "$OUT_DIR"
