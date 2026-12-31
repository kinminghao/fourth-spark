#!/usr/bin/env sh
# Fourth Spark standalone installer (macOS / Linux / Windows WSL)
# Zero Node.js, zero npm, zero Docker required.
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/kinminghao/fourth-spark/main/scripts/install.sh | bash
#   sh scripts/install.sh [--version <v>] [--canary] [--dir <dir>] [--dry-run]

set -eu

REPO="${FOURTH_SPARK_REPO:-kinminghao/fourth-spark}"
DEFAULT_INSTALL_DIR="${HOME}/.fourth-spark/bin"
CUSTOM_DIR_SPECIFIED=0
if [ -n "${FOURTH_SPARK_INSTALL_DIR:-}" ]; then
  INSTALL_DIR="${FOURTH_SPARK_INSTALL_DIR}"
  CUSTOM_DIR_SPECIFIED=1
else
  INSTALL_DIR="${DEFAULT_INSTALL_DIR}"
fi
CHANNEL="stable"
REQUESTED_VERSION=""
DRY_RUN=0
TMP_DIR=""
STAGED_BIN=""

print_usage() {
  cat <<'EOF'
Fourth Spark standalone installer (macOS / Linux / Windows WSL)

Usage:
  install.sh [options]

Options:
  --version <v>   Install a specific release version (e.g. 0.5.0 or v0.5.0)
  --canary        Install the latest pre-release (canary) build
  --dir <dir>     Install directory (default: ~/.fourth-spark/bin; skips ~/.local/bin symlink)
  --dry-run       Print detected platform, URLs, and target paths without installing
  -h, --help      Show this help message

Environment variables:
  FOURTH_SPARK_REPO         GitHub repository (default: kinminghao/fourth-spark)
  FOURTH_SPARK_INSTALL_DIR  Install directory override (default: ~/.fourth-spark/bin)
EOF
}

log_info() {
  printf '%s\n' "$*"
}

log_err() {
  printf 'ERROR: %s\n' "$*" >&2
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --canary)
      CHANNEL="canary"
      shift
      ;;
    --version)
      if [ "$#" -lt 2 ]; then
        log_err "--version requires a value"
        exit 1
      fi
      REQUESTED_VERSION="$2"
      shift 2
      ;;
    --version=*)
      REQUESTED_VERSION="${1#--version=}"
      shift
      ;;
    --dir)
      if [ "$#" -lt 2 ]; then
        log_err "--dir requires a value"
        exit 1
      fi
      INSTALL_DIR="$2"
      CUSTOM_DIR_SPECIFIED=1
      shift 2
      ;;
    --dir=*)
      INSTALL_DIR="${1#--dir=}"
      CUSTOM_DIR_SPECIFIED=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      print_usage
      exit 0
      ;;
    *)
      log_err "Unknown option: $1"
      print_usage >&2
      exit 1
      ;;
  esac
done

# ---------------------------------------------------------------------------
# Detect OS, architecture, and WSL environment
# ---------------------------------------------------------------------------
OS_RAW="$(uname -s)"
ARCH_RAW="$(uname -m)"

case "$OS_RAW" in
  Darwin) OS_NAME="darwin" ;;
  Linux)  OS_NAME="linux" ;;
  *)
    log_err "Unsupported operating system: $OS_RAW (supported: macOS, Linux, Windows WSL)"
    exit 1
    ;;
esac

case "$ARCH_RAW" in
  arm64|aarch64) ARCH_NAME="arm64" ;;
  x86_64|amd64)  ARCH_NAME="x64" ;;
  *)
    log_err "Unsupported architecture: $ARCH_RAW (supported: arm64, x86_64)"
    exit 1
    ;;
esac

PLATFORM="${OS_NAME}-${ARCH_NAME}"
case "$PLATFORM" in
  darwin-arm64|darwin-x64|linux-x64|linux-arm64) ;;
  *)
    log_err "Unsupported platform combination: $PLATFORM"
    exit 1
    ;;
esac

IS_WSL=0
if [ "$OS_NAME" = "linux" ]; then
  if [ -n "${WSL_DISTRO_NAME:-}" ]; then
    IS_WSL=1
  elif [ -r /proc/version ] && grep -qiE 'microsoft|wsl' /proc/version 2>/dev/null; then
    IS_WSL=1
  fi
fi

ASSET_NAME="fourth-spark-${PLATFORM}.tar.gz"
TARGET_BIN="${INSTALL_DIR}/fourth-spark"

# ---------------------------------------------------------------------------
# HTTP & SHA-256 helpers
# ---------------------------------------------------------------------------
http_get_text() {
  url="$1"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL -H "User-Agent: fourth-spark-installer" "$url"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO- --header="User-Agent: fourth-spark-installer" "$url"
  else
    log_err "Neither curl nor wget is installed. Please install curl and retry."
    exit 1
  fi
}

http_download() {
  url="$1"
  dest="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fSL -H "User-Agent: fourth-spark-installer" -o "$dest" "$url"
  elif command -v wget >/dev/null 2>&1; then
    wget -q --header="User-Agent: fourth-spark-installer" -O "$dest" "$url"
  else
    log_err "Neither curl nor wget is installed. Please install curl and retry."
    exit 1
  fi
}

compute_sha256() {
  file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print tolower($1)}'
  else
    log_err "Neither sha256sum nor shasum is available to verify download integrity."
    exit 1
  fi
}

lookup_expected_sha256() {
  sums_file="$1"
  asset="$2"
  awk -v target="$asset" '
    { sub(/\r$/, "") }
    /^[[:space:]]*#/ || NF < 2 { next }
    {
      hash = tolower($1)
      name = $2
      sub(/^\*/, "", name)
      sub(/^\.\//, "", name)
      if (name == target) {
        print hash
        exit 0
      }
    }
  ' "$sums_file"
}

validate_tar_paths() {
  archive="$1"
  unsafe="$(tar -tzf "$archive" | awk '
    {
      sub(/\r$/, "")
      if ($0 ~ /^\// || $0 ~ /^\\/ || $0 ~ /^[A-Za-z]:/ || $0 ~ /(^|\/)\.\.(\/|$)/) {
        print $0
        exit 0
      }
    }
  ')"
  if [ -n "$unsafe" ]; then
    log_err "Refusing to extract archive with unsafe path entry: ${unsafe}"
    exit 1
  fi
}

# Parse first prerelease tag_name from GitHub Releases JSON (handles both
# single-line minified JSON and pretty-printed JSON without greedy regex bugs).
extract_first_canary_tag() {
  sed 's/"tag_name"/\n"tag_name"/g; s/"prerelease"/\n"prerelease"/g' | awk '
    /^"tag_name"[[:space:]]*:/ {
      t = $0
      sub(/^"tag_name"[[:space:]]*:[[:space:]]*"/, "", t)
      sub(/".*$/, "", t)
      current_tag = t
    }
    /^"prerelease"[[:space:]]*:[[:space:]]*true/ {
      if (current_tag != "") {
        print current_tag
        exit 0
      }
    }
  '
}

resolve_release_tag() {
  if [ -n "$REQUESTED_VERSION" ]; then
    cleaned="${REQUESTED_VERSION#v}"
    printf 'v%s' "$cleaned"
    return
  fi

  if [ "$CHANNEL" = "stable" ]; then
    # Use GitHub's releases/latest/download redirect directly to avoid the
    # 60 req/hr unauthenticated REST API rate limit.
    printf 'latest'
    return
  fi

  if [ "$DRY_RUN" -eq 1 ]; then
    printf '<latest-canary>'
    return
  fi

  api_url="https://api.github.com/repos/${REPO}/releases?per_page=20"
  json="$(http_get_text "$api_url")"
  tag="$(printf '%s\n' "$json" | extract_first_canary_tag)"
  if [ -z "$tag" ]; then
    log_err "Could not find a canary pre-release in ${REPO}."
    exit 1
  fi
  printf '%s' "$tag"
}

RELEASE_TAG="$(resolve_release_tag)"

if [ -n "${FOURTH_SPARK_DOWNLOAD_BASE_URL:-}" ]; then
  BASE_DOWNLOAD_URL="${FOURTH_SPARK_DOWNLOAD_BASE_URL%/}"
elif [ "$RELEASE_TAG" = "latest" ]; then
  BASE_DOWNLOAD_URL="https://github.com/${REPO}/releases/latest/download"
else
  BASE_DOWNLOAD_URL="https://github.com/${REPO}/releases/download/${RELEASE_TAG}"
fi

ARCHIVE_URL="${BASE_DOWNLOAD_URL}/${ASSET_NAME}"
CHECKSUMS_URL="${BASE_DOWNLOAD_URL}/SHA256SUMS.txt"

if [ "$DRY_RUN" -eq 1 ]; then
  log_info "Fourth Spark installer (dry-run)"
  log_info "  Repository:   ${REPO}"
  log_info "  Platform:     ${PLATFORM}"
  log_info "  WSL detected: $([ "$IS_WSL" -eq 1 ] && printf 'yes' || printf 'no')"
  log_info "  Channel:      ${CHANNEL}"
  log_info "  Release tag:  ${RELEASE_TAG}"
  log_info "  Archive URL:  ${ARCHIVE_URL}"
  log_info "  Checksums:    ${CHECKSUMS_URL}"
  log_info "  Install path: ${TARGET_BIN}"
  if [ "$CUSTOM_DIR_SPECIFIED" -eq 1 ]; then
    log_info "  Symlink:      skipped (custom install directory)"
  fi
  exit 0
fi

# ---------------------------------------------------------------------------
# Download, verify SHA-256, and install single binary atomically
# ---------------------------------------------------------------------------
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/fourth-spark-install.XXXXXX")"
cleanup() {
  if [ -n "$TMP_DIR" ]; then
    rm -rf "$TMP_DIR"
  fi
  if [ -n "$STAGED_BIN" ]; then
    rm -f "$STAGED_BIN"
  fi
}
trap cleanup EXIT INT TERM

ARCHIVE_FILE="${TMP_DIR}/${ASSET_NAME}"
CHECKSUMS_FILE="${TMP_DIR}/SHA256SUMS.txt"
EXTRACT_DIR="${TMP_DIR}/extract"

log_info "Installing Fourth Spark (${RELEASE_TAG}, ${PLATFORM})..."
log_info "→ Downloading ${ASSET_NAME}..."
http_download "$ARCHIVE_URL" "$ARCHIVE_FILE"

log_info "→ Downloading SHA256SUMS.txt..."
if ! http_download "$CHECKSUMS_URL" "$CHECKSUMS_FILE"; then
  log_err "Failed to download SHA256SUMS.txt from ${CHECKSUMS_URL}; refusing to install unverified binary."
  exit 1
fi

EXPECTED_SHA="$(lookup_expected_sha256 "$CHECKSUMS_FILE" "$ASSET_NAME")"
if [ -z "$EXPECTED_SHA" ]; then
  log_err "SHA256SUMS.txt does not contain an entry for ${ASSET_NAME}."
  exit 1
fi

ACTUAL_SHA="$(compute_sha256 "$ARCHIVE_FILE")"
if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
  log_err "SHA-256 checksum mismatch for ${ASSET_NAME}!"
  log_err "  Expected: ${EXPECTED_SHA}"
  log_err "  Actual:   ${ACTUAL_SHA}"
  exit 1
fi
log_info "  SHA-256 verified (${ACTUAL_SHA})"

log_info "→ Extracting binary..."
validate_tar_paths "$ARCHIVE_FILE"
mkdir -p "$EXTRACT_DIR" "$INSTALL_DIR"
INSTALL_DIR="$(cd "$INSTALL_DIR" && pwd)"
TARGET_BIN="${INSTALL_DIR}/fourth-spark"

tar xzf "$ARCHIVE_FILE" -C "$EXTRACT_DIR"

EXTRACTED_BIN=""
if [ -f "${EXTRACT_DIR}/fourth-spark" ] && [ ! -L "${EXTRACT_DIR}/fourth-spark" ]; then
  EXTRACTED_BIN="${EXTRACT_DIR}/fourth-spark"
else
  EXTRACTED_BIN="$(find "$EXTRACT_DIR" -maxdepth 2 -type f -name 'fourth-spark' | head -n 1 || true)"
fi

if [ -z "$EXTRACTED_BIN" ] || [ ! -f "$EXTRACTED_BIN" ] || [ -L "$EXTRACTED_BIN" ] || [ ! -s "$EXTRACTED_BIN" ]; then
  log_err "Downloaded archive did not contain a valid regular 'fourth-spark' binary."
  exit 1
fi

chmod 755 "$EXTRACTED_BIN"
STAGED_BIN="${INSTALL_DIR}/.fourth-spark.new.$$"
cp "$EXTRACTED_BIN" "$STAGED_BIN"
chmod 755 "$STAGED_BIN"
mv -f "$STAGED_BIN" "$TARGET_BIN"
STAGED_BIN=""

SYMLINK_PATH=""
LOCAL_BIN="${HOME}/.local/bin"
if [ "$CUSTOM_DIR_SPECIFIED" -eq 0 ] && [ "$INSTALL_DIR" != "$LOCAL_BIN" ] && [ -d "$LOCAL_BIN" ] && [ -w "$LOCAL_BIN" ]; then
  if [ ! -e "${LOCAL_BIN}/fourth-spark" ] || [ -L "${LOCAL_BIN}/fourth-spark" ]; then
    ln -sf "$TARGET_BIN" "${LOCAL_BIN}/fourth-spark"
    SYMLINK_PATH="${LOCAL_BIN}/fourth-spark"
  fi
fi

INSTALLED_VERSION="$("$TARGET_BIN" --version 2>/dev/null || true)"

log_info ""
log_info "=== Fourth Spark installed ==="
log_info "  Binary:  ${TARGET_BIN}"
if [ -n "$SYMLINK_PATH" ]; then
  log_info "  Symlink: ${SYMLINK_PATH}"
fi
if [ -n "$INSTALLED_VERSION" ]; then
  log_info "  Version: ${INSTALLED_VERSION}"
fi

# Check whether INSTALL_DIR (or SYMLINK_PATH dir) is on PATH
IN_PATH=0
case ":${PATH:-}:" in
  *":${INSTALL_DIR}:"*) IN_PATH=1 ;;
esac
if [ -n "$SYMLINK_PATH" ]; then
  case ":${PATH:-}:" in
    *":${LOCAL_BIN}:"*) IN_PATH=1 ;;
  esac
fi

if [ "$IN_PATH" -eq 0 ]; then
  log_info ""
  log_info "Add Fourth Spark to your PATH:"
  log_info "  export PATH=\"${INSTALL_DIR}:\$PATH\""
  log_info "  # Add the line above to ~/.zshrc or ~/.bashrc, then restart your shell"
fi

log_info ""
log_info "Next steps:"
log_info "  fourth-spark start     # Start background server with embedded PostgreSQL 16"
log_info "  fourth-spark status    # Inspect server, API, and database status"
log_info "  fourth-spark stop      # Stop server and embedded PostgreSQL cleanly"

if [ "$IS_WSL" -eq 1 ]; then
  log_info ""
  log_info "WSL detected:"
  log_info "  Start Fourth Spark inside WSL with 'fourth-spark start',"
  log_info "  then open http://localhost:3000 directly in your Windows browser."
fi
