#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TARGET="${1:-}"
DIST="$ROOT/dist"

if [ -n "$TARGET" ]; then
  DIST="$ROOT/dist/$TARGET"
fi

EMBEDDED_ASSETS_GENERATED=0
cleanup() {
  if [ "$EMBEDDED_ASSETS_GENERATED" = "1" ]; then
    echo "→ Restoring embedded assets stub..."
    bun run "$ROOT/scripts/generate-embedded-assets.ts" --reset
  fi
  rm -f "$ROOT"/.*.bun-build
}
trap 'exit 130' INT
trap 'exit 143' TERM
trap cleanup EXIT

# Extract version from git tag (e.g. v0.4.0 → 0.4.0), fallback to commit hash
VERSION="$(git -C "$ROOT" describe --tags --always 2>/dev/null | sed 's/^v//')"
VERSION="${VERSION:-dev}"
export APP_VERSION="$VERSION"

echo "=== Building Fourth Spark ${VERSION}${TARGET:+ ($TARGET)} ==="

rm -rf "$DIST"
mkdir -p "$DIST"

echo "→ Building web (version: $VERSION)..."
cd "$ROOT/packages/web"
APP_VERSION="$VERSION" bunx vite build

# Committed SQL migrations in packages/server/drizzle/ are the source of truth
# (0010+ are hand-authored without drizzle-kit snapshots, so running
# drizzle-kit generate unconditionally would mint random duplicate migrations
# and dirty the working tree). Opt in explicitly via RUN_DRIZZLE_GENERATE=1.
if [ "${RUN_DRIZZLE_GENERATE:-0}" = "1" ]; then
  echo "→ Generating latest DB migrations (RUN_DRIZZLE_GENERATE=1)..."
  cd "$ROOT/packages/server"
  bunx drizzle-kit generate
fi

echo "→ Generating embedded assets manifest..."
cd "$ROOT"
EMBEDDED_ASSETS_GENERATED=1
bun run "$ROOT/scripts/generate-embedded-assets.ts"

echo "→ Copying static assets..."
cp -r "$ROOT/packages/web/dist" "$DIST/public"

echo "→ Compiling server${TARGET:+ for $TARGET}..."
cd "$ROOT"
COMPILE_ARGS=(packages/server/src/cli.ts --compile --outfile "$DIST/fourth-spark")
COMPILE_ARGS+=(--define "process.env.APP_VERSION=\"$VERSION\"")
if [ -n "$TARGET" ]; then
  COMPILE_ARGS+=(--target "$TARGET")
fi
bun build "${COMPILE_ARGS[@]}"

echo "→ Copying runtime assets..."
cp "$ROOT/docker-compose.yml" "$DIST/"
cp -r "$ROOT/packages/server/drizzle" "$DIST/drizzle"
# docker-compose.yml bind-mounts this script; without it Docker creates the
# missing host path as a root-owned directory on first start, which breaks
# later npm upgrades (EACCES while cleaning the package directory).
mkdir -p "$DIST/scripts"
cp "$ROOT/scripts/init-test-db.sh" "$DIST/scripts/"

echo ""
echo "=== Build complete ==="
echo "Output: $DIST/"
ls -lh "$DIST/"

if [ -z "$TARGET" ]; then
  echo ""
  echo "→ Assembling npm main package..."
  NPM_DIST="$ROOT/dist/npm"
  rm -rf "$NPM_DIST"
  mkdir -p "$NPM_DIST/bin"
  cp "$ROOT/npm/package.json" "$NPM_DIST/"
  cp "$ROOT/npm/README.md" "$NPM_DIST/"
  cp "$ROOT/npm/cli.js" "$NPM_DIST/bin/"
  chmod +x "$NPM_DIST/bin/cli.js"
  sed -i.bak "s/\"0\.0\.0\"/\"$VERSION\"/g" "$NPM_DIST/package.json" && rm -f "$NPM_DIST/package.json.bak"
  cp -r "$DIST/public" "$NPM_DIST/public"
  cp -r "$DIST/drizzle" "$NPM_DIST/drizzle"
  cp "$ROOT/docker-compose.yml" "$NPM_DIST/"
  mkdir -p "$NPM_DIST/scripts"
  cp "$ROOT/scripts/init-test-db.sh" "$NPM_DIST/scripts/"
  echo "npm package: $NPM_DIST/"
  ls -lh "$NPM_DIST/"
fi
