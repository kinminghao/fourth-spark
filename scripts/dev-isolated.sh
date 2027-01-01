#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"

MODE="all"
DEV_DATA_DIR="${FOURTH_SPARK_DEV_DATA_DIR:-$HOME/.fourth-spark-dev}"
DEV_PORT="${FOURTH_SPARK_DEV_PORT:-3100}"
WEB_PORT="${FOURTH_SPARK_DEV_WEB_PORT:-5174}"
OPENCODE_BASE="${OPENCODE_PORT_BASE:-8201}"
OPENCODE_MAX="${OPENCODE_PORT_MAX:-8299}"
ISOLATED_HOME=0

usage() {
  cat <<'EOF'
Usage: scripts/dev-isolated.sh [server|web|all|desktop] [options]

Launch isolated development instances of Fourth Spark alongside your daily
installed /Applications/Fourth Spark.app without colliding on ports, data dir,
PostgreSQL, OpenCode orphan-PID tracking, or Electron single-instance lock.

Modes:
  all       Start isolated dev server + Vite web together (default; Ctrl+C stops both)
  server    Start isolated dev server only (bun --no-env-file --watch)
  web       Start isolated Vite dev server only (proxied to dev server port)
  desktop   Start an isolated dev Electron shell in remote mode pointing to dev Vite
            (separate FOURTH_SPARK_DATA_DIR + --user-data-dir so daily app stays open)

Options:
  --data-dir <dir>   Dev data directory (default: ~/.fourth-spark-dev)
  --port <port>      Dev server HTTP port (default: 3100)
  --web-port <port>  Dev Vite HTTP port (default: 5174)
  --isolated-home    Set HOME=<data-dir>/home for dev server to also isolate hardcoded
                     ~/.fourth-spark/worktrees, ~/.fourth-spark/repos, and ~/.config/opencode
                     (trade-off: Agent CLI logins & SSH config must be set up separately)
  -h, --help         Show this help message

Isolation defaults:
  FOURTH_SPARK_DATA_DIR = ~/.fourth-spark-dev
  FOURTH_SPARK_TMP_DIR  = ~/.fourth-spark-dev/tmp   (prevents OpenCode PID cleanup cross-kill!)
  PORT                  = 3100
  Vite                  = 127.0.0.1:5174 (VITE_API_TARGET=http://127.0.0.1:3100)
  OPENCODE_PORT_BASE    = 8201 .. OPENCODE_PORT_MAX = 8299
  FOURTH_SPARK_PG_BIN_DIR = auto-reuses ~/.fourth-spark/pg/runtime/16.16.0/bin if present
  Desktop shell         = ~/.fourth-spark-dev-shell (--user-data-dir + remote desktop.json)
EOF
}

if [ $# -gt 0 ]; then
  case "$1" in
    all|server|web|desktop)
      MODE="$1"
      shift
      ;;
  esac
fi

while [ $# -gt 0 ]; do
  case "$1" in
    --data-dir)
      [ $# -ge 2 ] || { echo "Error: --data-dir requires a directory path" >&2; exit 2; }
      DEV_DATA_DIR="$2"
      shift 2
      ;;
    --data-dir=*)
      DEV_DATA_DIR="${1#--data-dir=}"
      shift
      ;;
    --port)
      [ $# -ge 2 ] || { echo "Error: --port requires a port number" >&2; exit 2; }
      DEV_PORT="$2"
      shift 2
      ;;
    --port=*)
      DEV_PORT="${1#--port=}"
      shift
      ;;
    --web-port)
      [ $# -ge 2 ] || { echo "Error: --web-port requires a port number" >&2; exit 2; }
      WEB_PORT="$2"
      shift 2
      ;;
    --web-port=*)
      WEB_PORT="${1#--web-port=}"
      shift
      ;;
    --isolated-home)
      ISOLATED_HOME=1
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

# Guard against accidentally pointing at the daily production instance
PROD_DATA_DIR="$HOME/.fourth-spark"
NORM_DEV_DIR="${DEV_DATA_DIR%/}"
if [ "$NORM_DEV_DIR" = "$PROD_DATA_DIR" ]; then
  echo "Error: refusing to run isolated dev with daily data dir ($PROD_DATA_DIR)." >&2
  exit 1
fi
if [ "$DEV_PORT" = "3000" ]; then
  echo "Error: refusing to use port 3000 in isolated dev mode (reserved for daily app)." >&2
  exit 1
fi

DEV_TMP_DIR="${NORM_DEV_DIR}/tmp"
PG_BIN_DIR="${FOURTH_SPARK_PG_BIN_DIR:-}"
if [ -z "$PG_BIN_DIR" ] && [ -x "$HOME/.fourth-spark/pg/runtime/16.16.0/bin/postgres" ]; then
  PG_BIN_DIR="$HOME/.fourth-spark/pg/runtime/16.16.0/bin"
fi

start_server() {
  mkdir -p "$NORM_DEV_DIR" "$DEV_TMP_DIR"
  local env_args=(
    -u DATABASE_URL
    -u FOURTH_SPARK_LOG_FILE
    -u FOURTH_SPARK_SIDECAR_BIN
    -u PGHOST
    -u PGPORT
    -u PGDATABASE
    -u PGUSER
    -u PGPASSWORD
    "FOURTH_SPARK_DATA_DIR=${NORM_DEV_DIR}"
    "FOURTH_SPARK_TMP_DIR=${DEV_TMP_DIR}"
    "FOURTH_SPARK_HOST=127.0.0.1"
    "PORT=${DEV_PORT}"
    "FRONTEND_ORIGIN=http://127.0.0.1:${WEB_PORT}"
    "OPENCODE_PORT_BASE=${OPENCODE_BASE}"
    "OPENCODE_PORT_MAX=${OPENCODE_MAX}"
  )
  if [ -n "$PG_BIN_DIR" ]; then
    env_args+=("FOURTH_SPARK_PG_BIN_DIR=${PG_BIN_DIR}")
  fi
  if [ "$ISOLATED_HOME" = "1" ]; then
    mkdir -p "${NORM_DEV_DIR}/home"
    env_args+=("HOME=${NORM_DEV_DIR}/home")
  fi

  echo "→ Starting isolated dev server on http://127.0.0.1:${DEV_PORT}"
  echo "  DATA_DIR=${NORM_DEV_DIR} | TMP_DIR=${DEV_TMP_DIR} | OPENCODE=${OPENCODE_BASE}-${OPENCODE_MAX}"
  if [ -n "$PG_BIN_DIR" ]; then
    echo "  PG_BIN_DIR=${PG_BIN_DIR}"
  fi
  if [ "$ISOLATED_HOME" = "1" ]; then
    echo "  HOME=${NORM_DEV_DIR}/home (isolated HOME enabled)"
  fi

  (cd "$ROOT/packages/server" && exec env "${env_args[@]}" bun --no-env-file --watch ./src/index.ts)
}

start_web() {
  echo "→ Starting isolated Vite web on http://127.0.0.1:${WEB_PORT} (API -> http://127.0.0.1:${DEV_PORT})"
  (
    cd "$ROOT/packages/web"
    exec env "VITE_API_TARGET=http://127.0.0.1:${DEV_PORT}" \
      ./node_modules/.bin/vite --host 127.0.0.1 --port "$WEB_PORT" --strictPort
  )
}

start_all() {
  local server_pid=""
  local web_pid=""

  cleanup() {
    local code=$?
    trap - INT TERM EXIT
    if [ -n "$web_pid" ] && kill -0 "$web_pid" 2>/dev/null; then
      kill "$web_pid" 2>/dev/null || true
    fi
    if [ -n "$server_pid" ] && kill -0 "$server_pid" 2>/dev/null; then
      kill "$server_pid" 2>/dev/null || true
    fi
    wait "$web_pid" 2>/dev/null || true
    wait "$server_pid" 2>/dev/null || true
    exit "$code"
  }
  trap cleanup INT TERM EXIT

  start_server &
  server_pid=$!

  start_web &
  web_pid=$!

  # Wait until either child exits (portable across macOS bash 3.2 without wait -n)
  while kill -0 "$server_pid" 2>/dev/null && kill -0 "$web_pid" 2>/dev/null; do
    sleep 1
  done
}

start_desktop() {
  local shell_data="${NORM_DEV_DIR}-shell"
  local shell_tmp="${shell_data}/tmp"
  local shell_electron="${shell_data}/electron"
  local preferred_port=$((DEV_PORT + 1))

  mkdir -p "$shell_data" "$shell_tmp" "$shell_electron"

  printf '{"mode":"remote","remoteUrl":"http://127.0.0.1:%s","preferredPort":%s}\n' \
    "$WEB_PORT" "$preferred_port" > "${shell_data}/desktop.json"

  if [ ! -d "$ROOT/packages/desktop/node_modules/electron" ]; then
    echo "→ Installing workspace dependencies..."
    (cd "$ROOT" && ELECTRON_SKIP_BINARY_DOWNLOAD=1 bun install --frozen-lockfile)
  fi

  if [ ! -d "$ROOT/packages/desktop/node_modules/electron/dist" ]; then
    echo "→ Downloading Electron development binary (setup:electron)..."
    (cd "$ROOT/packages/desktop" && bun run setup:electron)
  fi

  echo "→ Building desktop bundles..."
  (cd "$ROOT/packages/desktop" && bun run build)

  echo "→ Launching isolated dev Electron shell -> http://127.0.0.1:${WEB_PORT}"
  echo "  SHELL_DATA_DIR=${shell_data} | USER_DATA_DIR=${shell_electron}"
  (
    cd "$ROOT/packages/desktop"
    exec env \
      -u DATABASE_URL \
      -u FOURTH_SPARK_SIDECAR_BIN \
      -u FOURTH_SPARK_LOG_FILE \
      "FOURTH_SPARK_DATA_DIR=${shell_data}" \
      "FOURTH_SPARK_TMP_DIR=${shell_tmp}" \
      ./node_modules/.bin/electron \
      --user-data-dir="$shell_electron" \
      .
  )
}

case "$MODE" in
  server) start_server ;;
  web) start_web ;;
  all) start_all ;;
  desktop) start_desktop ;;
esac
