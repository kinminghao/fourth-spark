import { execSync } from "node:child_process"
import { existsSync, readFileSync, unlinkSync } from "node:fs"
import { resolve } from "node:path"
import { clearInstanceLock, getDefaultLockPath } from "../lib/instance-lock"
import { findDockerCompose, getDockerComposeCmd, getPidFile, isProcessRunning } from "./paths"
import { clearRuntimeState, type RuntimeDbMode, readRuntimeState } from "./runtime-state"

export const SERVER_GRACEFUL_TIMEOUT_MS = 20_000
export const PG_FAST_SHUTDOWN_TIMEOUT_MS = 10_000
export const PG_IMMEDIATE_SHUTDOWN_TIMEOUT_MS = 3_000
const POLL_INTERVAL_MS = 250

export interface StopDependencies {
  env?: Record<string, string | undefined>
  isAlive?: (pid: number) => boolean
  sendSignal?: (pid: number, signal: NodeJS.Signals) => void
  sleep?: (ms: number) => Promise<void>
  runDockerDown?: () => void
  log?: (message: string) => void
  gracefulTimeoutMs?: number
  pgFastTimeoutMs?: number
  pgImmediateTimeoutMs?: number
  pollIntervalMs?: number
}

export interface StopResult {
  serverPid: number | null
  serverStopped: boolean
  serverForceKilled: boolean
  orphanPgPid: number | null
  orphanPgStopped: boolean
  dockerDownRan: boolean
}

function parseDataDirArg(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === "--data-dir" && i + 1 < args.length) return resolve(args[++i])
    if (arg.startsWith("--data-dir=")) return resolve(arg.slice("--data-dir=".length))
  }
  return undefined
}

async function waitForProcessExit(
  pid: number,
  timeoutMs: number,
  isAlive: (pid: number) => boolean,
  sleep: (ms: number) => Promise<void>,
  pollIntervalMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() <= deadline) {
    if (!isAlive(pid)) return true
    if (Date.now() >= deadline) break
    await sleep(Math.min(pollIntervalMs, Math.max(1, deadline - Date.now())))
  }
  return !isAlive(pid)
}

function defaultRunDockerDown(log: (msg: string) => void): boolean {
  const composePath = findDockerCompose()
  const composeCmd = getDockerComposeCmd()
  if (!composePath || !composeCmd) return false
  log("→ Stopping PostgreSQL (Docker)...")
  try {
    execSync(`${composeCmd.join(" ")} -f "${composePath}" down`, { stdio: "inherit" })
    return true
  } catch {
    return false
  }
}

export async function stopServerInstance(deps: StopDependencies = {}): Promise<StopResult> {
  const env = deps.env ?? process.env
  const isAlive = deps.isAlive ?? isProcessRunning
  const sendSignal =
    deps.sendSignal ??
    ((pid: number, sig: NodeJS.Signals) => {
      process.kill(pid, sig)
    })
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const log = deps.log ?? ((msg: string) => console.log(msg))
  const gracefulTimeoutMs = deps.gracefulTimeoutMs ?? SERVER_GRACEFUL_TIMEOUT_MS
  const pgFastTimeoutMs = deps.pgFastTimeoutMs ?? PG_FAST_SHUTDOWN_TIMEOUT_MS
  const pgImmediateTimeoutMs = deps.pgImmediateTimeoutMs ?? PG_IMMEDIATE_SHUTDOWN_TIMEOUT_MS
  const pollIntervalMs = deps.pollIntervalMs ?? POLL_INTERVAL_MS

  const pidFile = getPidFile(env)
  const runtimeState = readRuntimeState(env)

  let serverPid: number | null = runtimeState?.pid ?? null
  const pgPid: number | null = runtimeState?.pgPid ?? null
  let dbMode: RuntimeDbMode | null = runtimeState?.dbMode ?? null

  if (serverPid === null && existsSync(pidFile)) {
    const parsed = Number.parseInt(readFileSync(pidFile, "utf-8").trim(), 10)
    if (!Number.isNaN(parsed) && parsed > 0) {
      serverPid = parsed
    }
    if (!dbMode && env.FOURTH_SPARK_DB_MODE === "docker") {
      dbMode = "docker"
    }
  }

  let serverStopped = false
  let serverForceKilled = false

  if (serverPid !== null) {
    if (isAlive(serverPid)) {
      log(`→ Stopping fourth-spark server (PID ${serverPid})...`)
      try {
        sendSignal(serverPid, "SIGTERM")
      } catch {
        // Process exited between liveness check and kill
      }

      const exitedGracefully = await waitForProcessExit(serverPid, gracefulTimeoutMs, isAlive, sleep, pollIntervalMs)
      if (!exitedGracefully && isAlive(serverPid)) {
        log("  Graceful shutdown timed out; force killing (SIGKILL)...")
        serverForceKilled = true
        try {
          sendSignal(serverPid, "SIGKILL")
        } catch {
          // ignore
        }
        await waitForProcessExit(serverPid, 2_000, isAlive, sleep, pollIntervalMs)
      }
      serverStopped = !isAlive(serverPid)
      log("  Server stopped")
    } else {
      log("  Server not running (stale runtime state)")
    }
  } else {
    log("  No fourth-spark server running")
  }

  // If the server exited (or was force-killed) while leaving an orphan embedded
  // PostgreSQL process alive, send SIGINT (PostgreSQL Fast Shutdown) so $PGDATA
  // checkpoints cleanly and releases postmaster.pid.
  let orphanPgPid: number | null = null
  let orphanPgStopped = false
  if (pgPid !== null && pgPid > 0 && isAlive(pgPid)) {
    orphanPgPid = pgPid
    log(`→ Stopping orphan embedded PostgreSQL (PID ${pgPid}) via SIGINT...`)
    try {
      sendSignal(pgPid, "SIGINT")
    } catch {
      // ignore
    }
    let pgExited = await waitForProcessExit(pgPid, pgFastTimeoutMs, isAlive, sleep, pollIntervalMs)
    if (!pgExited && isAlive(pgPid)) {
      log("  Embedded PostgreSQL did not exit after SIGINT; escalating to SIGQUIT...")
      try {
        sendSignal(pgPid, "SIGQUIT")
      } catch {
        // ignore
      }
      pgExited = await waitForProcessExit(pgPid, pgImmediateTimeoutMs, isAlive, sleep, pollIntervalMs)
    }
    if (!pgExited && isAlive(pgPid)) {
      log("  Embedded PostgreSQL did not exit after SIGQUIT; sending SIGKILL...")
      try {
        sendSignal(pgPid, "SIGKILL")
      } catch {
        // ignore
      }
      pgExited = await waitForProcessExit(pgPid, 2_000, isAlive, sleep, pollIntervalMs)
    }
    orphanPgStopped = pgExited
    log("  Embedded PostgreSQL stopped")
  }

  // Clean up runtime.json, legacy PID file, and stale lock.
  clearRuntimeState(serverPid ?? undefined, env)
  if (existsSync(pidFile)) {
    try {
      unlinkSync(pidFile)
    } catch {
      // ignore
    }
  }
  if (serverPid !== null && !isAlive(serverPid)) {
    await clearInstanceLock(getDefaultLockPath(env), serverPid).catch(() => undefined)
  }

  // Only tear down Docker containers when explicitly running in legacy docker mode.
  let dockerDownRan = false
  if (dbMode === "docker") {
    if (deps.runDockerDown) {
      deps.runDockerDown()
      dockerDownRan = true
    } else {
      dockerDownRan = defaultRunDockerDown(log)
    }
  }

  log("")
  log("=== All services stopped ===")

  return {
    serverPid,
    serverStopped,
    serverForceKilled,
    orphanPgPid,
    orphanPgStopped,
    dockerDownRan,
  }
}

export async function stopCommand(args: string[] = []): Promise<void> {
  const dataDir = parseDataDirArg(args)
  const env: Record<string, string | undefined> = dataDir
    ? { ...process.env, FOURTH_SPARK_DATA_DIR: dataDir }
    : process.env
  await stopServerInstance({ env })
}
