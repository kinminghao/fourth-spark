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

/**
 * Probe whether an existing Fourth Spark CLI instance recorded in
 * `<dataDir>/runtime.json` is alive and serving `/api/health?fast=1`.
 * Used to gracefully handle `INSTANCE_LOCKED` and offer one-click attach.
 */
export async function probeExistingLocalInstance(
  options: ProbeLocalInstanceOptions = {},
): Promise<ProbedLocalInstance | null> {
  const state = readLocalRuntimeState(options.dataDir, options.env)
  if (!state) return null

  const checkAlive = options.checkPidAlive ?? isProcessAlive
  if (!checkAlive(state.pid)) return null

  const host = resolveRuntimeConnectHost(state.host)
  const url = `http://${host}:${state.port}`
  const fetchFn = options.fetchFn ?? fetch
  const timeoutMs = options.timeoutMs ?? 2_500

  try {
    const res = await fetchFn(`${url}/api/health?fast=1`, {
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return null
    const body = (await res.json()) as { status?: unknown; version?: unknown }
    if (body?.status !== "ok") return null

    return {
      url,
      host,
      port: state.port,
      pid: state.pid,
      version: typeof body.version === "string" ? body.version : state.version,
      dbMode: state.dbMode,
      pgPort: state.pgPort,
    }
  } catch {
    return null
  }
}
