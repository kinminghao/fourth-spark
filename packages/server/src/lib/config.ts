import { tmpdir } from "node:os"
import { join } from "node:path"

export { APP_VERSION } from "./version"

const DEFAULT_FRONTEND_ORIGIN = "http://localhost:5173"
const DEFAULT_PORT = 3000

let runtimeServerPort: number | undefined
let runtimeBindHost: string | undefined

function parseEnvPort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_PORT
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) return DEFAULT_PORT
  return parsed
}

/**
 * Current server HTTP listening port.
 * Returns the runtime-bound port set via `setServerPort()` once Bun.serve
 * starts, or falls back dynamically to `process.env.PORT` / 3000.
 */
export function getServerPort(): number {
  if (runtimeServerPort !== undefined) return runtimeServerPort
  return parseEnvPort(process.env.PORT)
}

/**
 * Update the active server port once the HTTP server has bound (critical for
 * `--port 0` dynamic port allocation and port conflict fallback).
 */
export function setServerPort(port: number): void {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new RangeError(`Invalid server port: ${port}`)
  }
  runtimeServerPort = port
}

/** Clear runtime port override (primarily for tests). */
export function resetServerPort(): void {
  runtimeServerPort = undefined
}

/**
 * Dynamic bind host for the HTTP listener. Unset keeps Bun's default
 * (all interfaces) so existing LAN access is unchanged.
 */
export function getBindHost(): string | undefined {
  return process.env.FOURTH_SPARK_HOST?.trim() || undefined
}

/**
 * Current runtime-bound host set via `setBindHost()` once Bun.serve starts,
 * falling back dynamically to `FOURTH_SPARK_HOST`.
 */
export function getRuntimeBindHost(): string | undefined {
  return runtimeBindHost ?? getBindHost()
}

/**
 * Record the active HTTP bind host once the server starts (used by CORS to
 * allow WSL2 eth0 IP fallback origins without opening wildcards).
 */
export function setBindHost(host: string | undefined): void {
  const trimmed = host?.trim()
  runtimeBindHost = trimmed ? trimmed : undefined
}

/** Clear runtime bind host override (on shutdown and in tests). */
export function resetBindHost(): void {
  runtimeBindHost = undefined
}

/** Dynamic primary frontend origin allowed by CORS. */
export function getFrontendOrigin(): string {
  return process.env.FRONTEND_ORIGIN ?? DEFAULT_FRONTEND_ORIGIN
}

/** Dynamic comma-separated extra origins allowed by CORS. */
export function getExtraOrigins(): string[] {
  return (process.env.EXTRA_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
}

// Backward-compatible static snapshots (prefer dynamic getters above for new code).
export const PORT = getServerPort()
export const FRONTEND_ORIGIN = getFrontendOrigin()
export const EXTRA_ORIGINS: string[] = getExtraOrigins()

// Default model variant passed to prompt_async when the frontend doesn't specify one.
// The built-in web UI sends "max"; omitting it may cause a different default.
export const DEFAULT_VARIANT = process.env.DEFAULT_VARIANT ?? "max"

// Bind address snapshot (prefer getBindHost() for dynamic resolution).
export const BIND_HOST = getBindHost()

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
