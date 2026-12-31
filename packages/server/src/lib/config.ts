import { tmpdir } from "node:os"
import { join } from "node:path"

export const APP_VERSION =
  process.env.APP_VERSION ??
  (() => {
    try {
      return require("node:child_process").execSync("git rev-parse --short HEAD", { stdio: "pipe" }).toString().trim()
    } catch {
      return "dev"
    }
  })()

const DEFAULT_FRONTEND_ORIGIN = "http://localhost:5173"
const DEFAULT_PORT = 3000

// Port this backend listens on.
export const PORT = Number(process.env.PORT ?? DEFAULT_PORT)

// HTTPS port for LAN access (self-signed cert).
export const HTTPS_PORT = Number(process.env.HTTPS_PORT ?? 3443)

// Allowed browser origin for CORS (the Vite dev server).
export const FRONTEND_ORIGIN = process.env.FRONTEND_ORIGIN ?? DEFAULT_FRONTEND_ORIGIN

// Extra origins allowed by CORS (comma-separated).
// Capacitor iOS uses "capacitor://localhost" — added automatically.
// Use this for additional origins such as a staging frontend.
export const EXTRA_ORIGINS: string[] = (process.env.EXTRA_ORIGINS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean)

// Default model variant passed to prompt_async when the frontend doesn't specify one.
// The built-in web UI sends "max"; omitting it may cause a different default.
export const DEFAULT_VARIANT = process.env.DEFAULT_VARIANT ?? "max"

// Bind address for the HTTP/HTTPS listeners. Unset keeps Bun's default
// (all interfaces) so existing LAN access is unchanged.
export const BIND_HOST = process.env.FOURTH_SPARK_HOST?.trim() || undefined

// ---------------------------------------------------------------------------
// Temp / PID directory base — defaults to <os.tmpdir()>/fourth-spark
// ---------------------------------------------------------------------------

export const TMP_BASE_DIR = process.env.FOURTH_SPARK_TMP_DIR ?? join(tmpdir(), "fourth-spark")

// ---------------------------------------------------------------------------
// OpenCode runtime port range
// ---------------------------------------------------------------------------

const DEFAULT_OPENCODE_PORT_BASE = 8081
const DEFAULT_OPENCODE_PORT_MAX = 8199

export const OPENCODE_PORT_BASE = Number(process.env.OPENCODE_PORT_BASE ?? DEFAULT_OPENCODE_PORT_BASE)
export const OPENCODE_PORT_MAX = Number(process.env.OPENCODE_PORT_MAX ?? DEFAULT_OPENCODE_PORT_MAX)

// ---------------------------------------------------------------------------
// OpenCode startup timeouts (ms)
// ---------------------------------------------------------------------------

const DEFAULT_OPENCODE_READY_TIMEOUT_MS = 30_000
const DEFAULT_OPENCODE_POLL_TIMEOUT_MS = 1000
const DEFAULT_OPENCODE_POLL_INTERVAL_MS = 500

export const OPENCODE_READY_TIMEOUT_MS = Number(
  process.env.OPENCODE_READY_TIMEOUT_MS ?? DEFAULT_OPENCODE_READY_TIMEOUT_MS,
)
export const OPENCODE_POLL_TIMEOUT_MS = Number(process.env.OPENCODE_POLL_TIMEOUT_MS ?? DEFAULT_OPENCODE_POLL_TIMEOUT_MS)
export const OPENCODE_POLL_INTERVAL_MS = Number(
  process.env.OPENCODE_POLL_INTERVAL_MS ?? DEFAULT_OPENCODE_POLL_INTERVAL_MS,
)
