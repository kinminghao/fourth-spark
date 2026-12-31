import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { getDataDir } from "./log-path"

export type RuntimeDbMode = "embedded" | "external" | "docker"

export interface RuntimeState {
  pid: number
  port: number
  host: string
  version: string
  dbMode: RuntimeDbMode
  pgPort: number | null
  pgPid: number | null
  startedAt: number
}

const VALID_DB_MODES = new Set<RuntimeDbMode>(["embedded", "external", "docker"])

export function getRuntimeStatePath(env: Record<string, string | undefined> = process.env): string {
  return join(getDataDir(env), "runtime.json")
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === "EPERM") return true
    return false
  }
}

export function resolveConnectHost(host: string | undefined): string {
  const trimmed = host?.trim()
  if (!trimmed || trimmed === "0.0.0.0" || trimmed === "::" || trimmed === "[::]") {
    return "127.0.0.1"
  }
  return trimmed
}

function parseRuntimeState(raw: string): RuntimeState | null {
  try {
    const parsed = JSON.parse(raw) as Partial<RuntimeState>
    if (typeof parsed !== "object" || parsed === null) return null
    if (typeof parsed.pid !== "number" || !Number.isInteger(parsed.pid) || parsed.pid <= 0) return null
    if (typeof parsed.port !== "number" || !Number.isInteger(parsed.port) || parsed.port < 0 || parsed.port > 65535) {
      return null
    }
    if (typeof parsed.host !== "string" || parsed.host.length === 0) return null
    if (typeof parsed.version !== "string") return null
    if (typeof parsed.dbMode !== "string" || !VALID_DB_MODES.has(parsed.dbMode as RuntimeDbMode)) return null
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
      dbMode: parsed.dbMode as RuntimeDbMode,
      pgPort: parsed.pgPort,
      pgPid: parsed.pgPid,
      startedAt: parsed.startedAt,
    }
  } catch {
    return null
  }
}

/**
 * Atomically persist the active runtime state to `<dataDir>/runtime.json`
 * via a temporary sibling file and `renameSync`.
 */
export function writeRuntimeState(state: RuntimeState, env: Record<string, string | undefined> = process.env): string {
  const targetPath = getRuntimeStatePath(env)
  mkdirSync(dirname(targetPath), { recursive: true })

  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
  try {
    renameSync(tmpPath, targetPath)
  } catch (err) {
    try {
      unlinkSync(tmpPath)
    } catch {
      // best-effort cleanup
    }
    throw err
  }
  return targetPath
}

/**
 * Read `<dataDir>/runtime.json` without verifying whether `pid` is alive.
 * Returns `null` when missing or malformed.
 */
export function readRuntimeState(env: Record<string, string | undefined> = process.env): RuntimeState | null {
  const targetPath = getRuntimeStatePath(env)
  if (!existsSync(targetPath)) return null
  try {
    return parseRuntimeState(readFileSync(targetPath, "utf-8"))
  } catch {
    return null
  }
}

/**
 * Read `<dataDir>/runtime.json` and verify that the recorded `pid` is alive.
 * Returns `null` if the file is absent, invalid, or belongs to a dead process.
 */
export function readLiveRuntimeState(
  env: Record<string, string | undefined> = process.env,
  checkAlive: (pid: number) => boolean = isPidAlive,
): RuntimeState | null {
  const state = readRuntimeState(env)
  if (!state) return null
  if (!checkAlive(state.pid)) return null
  return state
}

/**
 * Remove `<dataDir>/runtime.json`.
 * When `expectedPid` is provided, only deletes the file if it belongs to that
 * PID (or is malformed), preventing a dying process from clobbering a newer
 * server's state file.
 */
export function clearRuntimeState(
  expectedPid?: number,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const targetPath = getRuntimeStatePath(env)
  if (!existsSync(targetPath)) return false

  if (expectedPid !== undefined) {
    const current = readRuntimeState(env)
    if (current && current.pid !== expectedPid) {
      return false
    }
  }

  try {
    unlinkSync(targetPath)
    return true
  } catch {
    return false
  }
}
