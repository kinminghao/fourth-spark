#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"

MODE="dir"
ARCH=""
OUTPUT_DIR=""
DO_INSTALL=0
DO_OPEN=0
SKIP_INSTALL_DEPS=0
EXPLICIT_VERSION=""

usage() {
  cat <<'EOF'
Usage: scripts/install-desktop-mac.sh [options]

Build a local macOS Vianes Desktop app from source (zero Apple Developer
account or GitHub Release download required).

Options:
  --dir                 Build unpacked .app only (default, fastest for local use)
  --dmg                 Build both .app and .dmg installer
  --arch <arm64|x64>    Target architecture (default: host uname -m)
  --output-dir <dir>    Copy built artifact (.dmg in --dmg mode, .app in --dir mode)
                        into <dir> (e.g. ~/Desktop)
  --install             Safely back up and replace /Applications/Vianes.app
  --open                Open /Applications/Vianes.app after --install
  --version <semver>    Override packaged app version (default: git describe)
  --skip-install-deps   Skip automatic bun install check for desktop workspace
  -h, --help            Show this help message

Examples:
  # Build .app and install to /Applications (with backup & quarantine check)
  bash scripts/install-desktop-mac.sh --install

  # Build arm64 .dmg and copy to ~/Desktop without touching /Applications
  bash scripts/install-desktop-mac.sh --dmg --output-dir "$HOME/Desktop"
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --dir)
      MODE="dir"
      shift
      ;;
    --dmg)
      MODE="dmg"
      shift
      ;;
    --arch)
      [ $# -ge 2 ] || { echo "Error: --arch requires a value (arm64|x64)" >&2; exit 2; }
      ARCH="$2"
      shift 2
      ;;
    --arch=*)
      ARCH="${1#--arch=}"
      shift
      ;;
    --output-dir)
      [ $# -ge 2 ] || { echo "Error: --output-dir requires a directory path" >&2; exit 2; }
      OUTPUT_DIR="$2"
      shift 2
      ;;
    --output-dir=*)
      OUTPUT_DIR="${1#--output-dir=}"
      shift
      ;;
    --install)
      DO_INSTALL=1
      shift
      ;;
    --open)
      DO_OPEN=1
      shift
      ;;
    --version)
      [ $# -ge 2 ] || { echo "Error: --version requires a value" >&2; exit 2; }
      EXPLICIT_VERSION="$2"
      shift 2
      ;;
    --version=*)
      EXPLICIT_VERSION="${1#--version=}"
      shift
      ;;
    --skip-install-deps)
      SKIP_INSTALL_DEPS=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [ "$(uname -s)" != "Darwin" ]; then
  echo "Error: scripts/install-desktop-mac.sh must be run on macOS (Darwin)." >&2
  exit 1
fi

if [ -z "$ARCH" ]; then
  HOST_ARCH="$(uname -m)"
  case "$HOST_ARCH" in
    arm64) ARCH="arm64" ;;
    x86_64) ARCH="x64" ;;
    *)
      echo "Error: unsupported macOS architecture: $HOST_ARCH (use --arch arm64|x64)" >&2
      exit 1
      ;;
  esac
fi

if [ "$ARCH" != "arm64" ] && [ "$ARCH" != "x64" ]; then
  echo "Error: invalid --arch '$ARCH' (expected arm64 or x64)" >&2
  exit 2
fi

for cmd in git bun; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "Error: required command '$cmd' not found in PATH." >&2
    exit 1
  fi
done

compute_version() {
  if [ -n "$EXPLICIT_VERSION" ]; then
    printf '%s\n' "${EXPLICIT_VERSION#v}"
    return
  fi
  local raw
  raw="$(git -C "$ROOT" describe --tags --always 2>/dev/null | sed 's/^v//' || true)"
  if [[ "$raw" =~ ^[0-9]+\.[0-9]+\.[0-9]+([-.+][0-9A-Za-z.+-]+)?$ ]]; then
    printf '%s\n' "$raw"
  elif [ -n "$raw" ]; then
    printf '0.0.0-local.%s\n' "$raw"
  else
    printf '0.0.0-local\n'
  fi
}

assert_no_quarantine() {
  local target="$1"
  local attrs
  attrs="$(xattr -r "$target" 2>/dev/null || true)"
  case "$attrs" in
    *com.apple.quarantine*)
      echo "Error: com.apple.quarantine detected on $target" >&2
      exit 1
      ;;
  esac
}

VERSION="$(compute_version)"
BUN_TARGET="bun-darwin-${ARCH}"
if [ "$ARCH" = "arm64" ]; then
  APP_SUBDIR="mac-arm64"
  EXPECTED_FILE_ARCH="arm64"
else
  APP_SUBDIR="mac"
  EXPECTED_FILE_ARCH="x86_64"
fi

echo "=== Vianes macOS Local Desktop Build ==="
echo "  Mode:    $MODE"
echo "  Arch:    $ARCH ($BUN_TARGET)"
echo "  Version: $VERSION"
echo "  Root:    $ROOT"

export CSC_IDENTITY_AUTO_DISCOVERY=false
unset RUN_DRIZZLE_GENERATE

if [ "$SKIP_INSTALL_DEPS" = "0" ]; then
  if [ ! -d "$ROOT/packages/desktop/node_modules" ] || { [ ! -x "$ROOT/node_modules/.bin/electron-builder" ] && [ ! -x "$ROOT/packages/desktop/node_modules/.bin/electron-builder" ]; }; then
    echo "→ Installing workspace dependencies (ELECTRON_SKIP_BINARY_DOWNLOAD=1)..."
    (cd "$ROOT" && ELECTRON_SKIP_BINARY_DOWNLOAD=1 bun install --frozen-lockfile)
  fi
fi

echo "→ [1/4] Building standalone sidecar ($BUN_TARGET)..."
bash "$ROOT/scripts/build.sh" "$BUN_TARGET"

SIDECAR_BUILT="$ROOT/dist/${BUN_TARGET}/fourth-spark"
if [ ! -x "$SIDECAR_BUILT" ]; then
  echo "Error: expected compiled sidecar at $SIDECAR_BUILT" >&2
  exit 1
fi

echo "→ [2/4] Staging sidecar for desktop packaging..."
bun run "$ROOT/packages/desktop/scripts/stage-sidecar.ts" \
  --binary "$SIDECAR_BUILT" \
  --os darwin \
  --arch "$ARCH"

echo "→ [3/4] Building desktop main/preload/boot bundles..."
(cd "$ROOT/packages/desktop" && bun run build)

echo "→ [4/4] Packaging macOS desktop ($MODE, $ARCH, v$VERSION)..."
EB_ARGS=(--mac)
if [ "$MODE" = "dmg" ]; then
  EB_ARGS+=(dmg)
else
  EB_ARGS+=(--dir)
fi
EB_ARGS+=("--${ARCH}" --publish never "-c.extraMetadata.version=${VERSION}")

(cd "$ROOT/packages/desktop" && bunx electron-builder "${EB_ARGS[@]}")

APP_PATH="$ROOT/dist/desktop/${APP_SUBDIR}/Vianes.app"
PACKAGED_SIDECAR="$APP_PATH/Contents/Resources/bin/fourth-spark"

if [ ! -d "$APP_PATH" ]; then
  echo "Error: packaged app bundle not found at $APP_PATH" >&2
  exit 1
fi
if [ ! -x "$PACKAGED_SIDECAR" ]; then
  echo "Error: packaged sidecar is missing or not executable: $PACKAGED_SIDECAR" >&2
  exit 1
fi

SIDECAR_FILE_INFO="$(file "$PACKAGED_SIDECAR")"
case "$SIDECAR_FILE_INFO" in
  *"Mach-O"*"${EXPECTED_FILE_ARCH}"*) ;;
  *)
    echo "Error: unexpected sidecar binary architecture: $SIDECAR_FILE_INFO (expected $EXPECTED_FILE_ARCH)" >&2
    exit 1
    ;;
esac

assert_no_quarantine "$APP_PATH"
echo "✓ Verified app bundle: $APP_PATH"
echo "  Sidecar: $SIDECAR_FILE_INFO"
echo "  Quarantine: none"

DMG_PATH=""
if [ "$MODE" = "dmg" ]; then
  DMG_PATH="$ROOT/dist/desktop/Fourth-Spark-${VERSION}-darwin-${ARCH}.dmg"
  if [ ! -f "$DMG_PATH" ]; then
    echo "Error: expected DMG installer not found at $DMG_PATH" >&2
    exit 1
  fi
  assert_no_quarantine "$DMG_PATH"
  echo "✓ Verified DMG: $DMG_PATH ($(ls -lh "$DMG_PATH" | awk '{print $5}'))"
fi

if [ -n "$OUTPUT_DIR" ]; then
  mkdir -p "$OUTPUT_DIR"
  if [ "$MODE" = "dmg" ]; then
    DEST_DMG="$OUTPUT_DIR/$(basename "$DMG_PATH")"
    cp -f "$DMG_PATH" "$DEST_DMG"
    assert_no_quarantine "$DEST_DMG"
    echo "✓ Copied DMG to: $DEST_DMG"
    ls -lh "$DEST_DMG"
  else
    DEST_APP="$OUTPUT_DIR/Vianes.app"
    rm -rf "$DEST_APP"
    ditto "$APP_PATH" "$DEST_APP"
    assert_no_quarantine "$DEST_APP"
    echo "✓ Copied app bundle to: $DEST_APP"
  fi
fi

assert_no_running_desktop_apps() {
  if pgrep -f "/Applications/Vianes.app/Contents/MacOS/Vianes" >/dev/null 2>&1; then
    echo "Error: /Applications/Vianes.app is currently running." >&2
    echo "请先完全退出 Vianes（Cmd+Q 或托盘菜单「完全退出 Vianes」），再执行 --install / --open。" >&2
    exit 1
  fi
  if pgrep -f "Fourth Spark\.app/Contents/MacOS/" >/dev/null 2>&1; then
    echo "Error: Legacy 'Fourth Spark.app' is currently running." >&2
    echo "请先完全退出旧版 Fourth Spark.app（Cmd+Q 或托盘菜单「完全退出」），再执行 --install / --open，避免与新版 Vianes.app 并发竞争 ~/.fourth-spark 锁与活态 userData 数据库。" >&2
    exit 1
  fi
}

if [ "$DO_INSTALL" = "1" ]; then
  DEST="/Applications/Vianes.app"
  assert_no_running_desktop_apps
  if [ ! -w "/Applications" ]; then
    echo "Error: /Applications is not writable by the current user." >&2
    echo "Copy \"$APP_PATH\" into /Applications via Finder instead." >&2
    exit 1
  fi

  STAGE="$(mktemp -d /Applications/.fourth-spark.XXXXXX)"
  ditto "$APP_PATH" "$STAGE/Vianes.app"
  if [ -e "$DEST" ]; then
    mv "$DEST" "$STAGE/previous.app"
  fi
  if ! mv "$STAGE/Vianes.app" "$DEST"; then
    if [ -e "$STAGE/previous.app" ]; then
      mv "$STAGE/previous.app" "$DEST"
    fi
    echo "Error: failed to replace $DEST; restored previous app." >&2
    exit 1
  fi
  assert_no_quarantine "$DEST"
  echo "✓ Installed to: $DEST"
  if [ -e "/Applications/Fourth Spark.app" ]; then
    echo "  Note: Legacy '/Applications/Fourth Spark.app' is still present; your ~/.fourth-spark data and userData preferences are preserved automatically. Remove the old app after verifying Vianes.app."
  fi
  if [ -e "$STAGE/previous.app" ]; then
    echo "  Previous app backup: $STAGE/previous.app"
  else
    rmdir "$STAGE" 2>/dev/null || true
  fi
  if [ "$DO_OPEN" = "1" ]; then
    assert_no_running_desktop_apps
    open "$DEST"
  fi
fi

echo "=== Done ==="
