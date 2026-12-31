import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { DesktopDbMode } from "../shared/desktop-protocol"
import { getDesktopDataDir } from "./desktop-config"

export interface LocalRuntimeState {
  pid: number
  port: number
  host: string
  version: string
  dbMode: DesktopDbMode
  pgPort: number | null
  pgPid: number | null
  startedAt: number
}

export interface LegacyServerLockState {
  pid: number
  port: number
  host?: string
}

export interface ProbedLocalInstance {
  url: string
  host: string
  port: number
  pid: number
  version: string
  dbMode: DesktopDbMode
  pgPort: number | null
}

export interface ProbeLocalInstanceOptions {
  dataDir?: string
  env?: Record<string, string | undefined>
  timeoutMs?: number
  checkPidAlive?: (pid: number) => boolean
  fetchFn?: typeof fetch
}

const VALID_DB_MODES = new Set<DesktopDbMode>(["embedded", "external", "docker"])

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    return code === "EPERM"
  }
}

export function resolveRuntimeConnectHost(host: string | undefined): string {
  const trimmed = host?.trim()
  if (!trimmed || trimmed === "0.0.0.0" || trimmed === "::" || trimmed === "[::]") {
    return "127.0.0.1"
  }
  return trimmed
}

export function readLocalRuntimeState(
  dataDir?: string,
  env?: Record<string, string | undefined>,
): LocalRuntimeState | null {
  const resolvedDir = dataDir ?? getDesktopDataDir(env)
  const runtimePath = join(resolvedDir, "runtime.json")
  if (!existsSync(runtimePath)) return null

  try {
    const parsed = JSON.parse(readFileSync(runtimePath, "utf-8")) as Partial<LocalRuntimeState>
    if (typeof parsed !== "object" || parsed === null) return null
    if (typeof parsed.pid !== "number" || !Number.isInteger(parsed.pid) || parsed.pid <= 0) return null
    if (typeof parsed.port !== "number" || !Number.isInteger(parsed.port) || parsed.port <= 0 || parsed.port > 65535) {
      return null
    }
    if (typeof parsed.host !== "string" || !parsed.host.trim()) return null
    if (typeof parsed.version !== "string") return null
    if (typeof parsed.dbMode !== "string" || !VALID_DB_MODES.has(parsed.dbMode as DesktopDbMode)) return null
    if (parsed.pgPort !== null && (typeof parsed.pgPort !== "number" || !Number.isInteger(parsed.pgPort))) {
      return null
    }
    if (parsed.pgPid !== null && (typeof parsed.pgPid !== "number" || !Number.isInteger(parsed.pgPid))) {
      return null
    }
    if (typeof parsed.startedAt !== "number" || !Number.isFinite(parsed.startedAt)) return null

    return {
      pid: parsed.pid,
      port: parsed.port,
      host: parsed.host,
      version: parsed.version,
      dbMode: parsed.dbMode as DesktopDbMode,
      pgPort: parsed.pgPort,
      pgPid: parsed.pgPid,
      startedAt: parsed.startedAt,
    }
  } catch {
    return null
  }
}

export function readLegacyServerLock(
  dataDir?: string,
  env?: Record<string, string | undefined>,
): LegacyServerLockState | null {
  const resolvedDir = dataDir ?? getDesktopDataDir(env)
  const lockPath = join(resolvedDir, "server.lock")
  if (!existsSync(lockPath)) return null

  try {
    const parsed = JSON.parse(readFileSync(lockPath, "utf-8")) as Partial<LegacyServerLockState>
    if (typeof parsed !== "object" || parsed === null) return null
    if (typeof parsed.pid !== "number" || !Number.isInteger(parsed.pid) || parsed.pid <= 0) return null
    if (typeof parsed.port !== "number" || !Number.isInteger(parsed.port) || parsed.port <= 0 || parsed.port > 65535) {
      return null
    }
    const host = typeof parsed.host === "string" && parsed.host.trim() ? parsed.host.trim() : undefined
    return {
      pid: parsed.pid,
      port: parsed.port,
      ...(host ? { host } : {}),
    }
  } catch {
    return null
  }
}

async function probeHealthEndpoint(
  url: string,
  healthPath: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
): Promise<{ version?: string } | null> {
  try {
    const res = await fetchFn(`${url}${healthPath}`, {
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return null
    const body = (await res.json()) as { status?: unknown; version?: unknown }
    if (body?.status !== "ok") return null
    return {
      ...(typeof body.version === "string" && body.version ? { version: body.version } : {}),
    }
  } catch {
    return null
  }
}

/**
 * Probe whether an existing Fourth Spark CLI instance recorded in
 * `<dataDir>/runtime.json` (or legacy `<dataDir>/server.lock` for CLI < v0.21)
 * is alive and serving `/api/health`.
 * Used to gracefully handle `INSTANCE_LOCKED` and offer one-click attach.
 */
export async function probeExistingLocalInstance(
  options: ProbeLocalInstanceOptions = {},
): Promise<ProbedLocalInstance | null> {
  const checkAlive = options.checkPidAlive ?? isProcessAlive
  const fetchFn = options.fetchFn ?? fetch

  // 1. Primary: Phase 1C+ runtime.json
  const state = readLocalRuntimeState(options.dataDir, options.env)
  if (state && checkAlive(state.pid)) {
    const host = resolveRuntimeConnectHost(state.host)
    const url = `http://${host}:${state.port}`
    const health = await probeHealthEndpoint(url, "/api/health?fast=1", fetchFn, options.timeoutMs ?? 2_500)
    if (health) {
      return {
        url,
        host,
        port: state.port,
        pid: state.pid,
        version: health.version ?? state.version,
        dbMode: state.dbMode,
        pgPort: state.pgPort,
      }
    }
  }

  // 2. Fallback: legacy CLI (< v0.21) that only writes server.lock without runtime.json
  const legacyLock = readLegacyServerLock(options.dataDir, options.env)
  if (!legacyLock || !checkAlive(legacyLock.pid)) {
    return null
  }

  const host = resolveRuntimeConnectHost(legacyLock.host)
  const url = `http://${host}:${legacyLock.port}`
  // Legacy < v0.21 /api/health lacks ?fast=1 and may await a 5s GitHub check when cold
  const legacyTimeoutMs = options.timeoutMs ?? 6_000
  const health = await probeHealthEndpoint(url, "/api/health", fetchFn, legacyTimeoutMs)
  if (!health) {
    return null
  }

  return {
    url,
    host,
    port: legacyLock.port,
    pid: legacyLock.pid,
    version: health.version ?? "legacy",
    dbMode: "external",
    pgPort: null,
  }
}
