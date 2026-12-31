import { execFileSync, execSync } from "node:child_process"
import { existsSync, readFileSync, realpathSync, unlinkSync } from "node:fs"
import { join, resolve } from "node:path"
import { clearInstanceLock, getDefaultLockPath } from "../lib/instance-lock"
import { findDockerCompose, getDataDir, getDockerComposeCmd, getPidFile, isProcessRunning } from "./paths"
import { clearRuntimeState, type RuntimeDbMode, readRuntimeState } from "./runtime-state"

export const SERVER_GRACEFUL_TIMEOUT_MS = 20_000
export const PG_FAST_SHUTDOWN_TIMEOUT_MS = 10_000
export const PG_IMMEDIATE_SHUTDOWN_TIMEOUT_MS = 3_000
const POLL_INTERVAL_MS = 250

export interface StopDependencies {
  env?: Record<string, string | undefined>
  isAlive?: (pid: number) => boolean
  getProcessCommand?: (pid: number) => string | null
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
  serverPidMismatch: boolean
  orphanPgPid: number | null
  orphanPgStopped: boolean
  orphanPgSkipped: boolean
  dockerDownRan: boolean
  failed: boolean
  error?: string
}

function parseDataDirArg(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === "--data-dir" && i + 1 < args.length) return resolve(args[++i])
    if (arg.startsWith("--data-dir=")) return resolve(arg.slice("--data-dir=".length))
  }
  return undefined
}

/**
 * Inspect the command line of a running PID to guard against OS PID reuse
 * before sending termination signals.
 */
export function readProcessCommandLine(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null

  if (process.platform === "linux") {
    try {
      const raw = readFileSync(`/proc/${pid}/cmdline`)
      if (raw.length > 0) {
        const cmd = raw.toString("utf-8").replace(/\0+/g, " ").trim()
        if (cmd.length > 0) return cmd
      }
    } catch {
      // Fall through to `ps`
    }
  }

  try {
    const out = execFileSync("ps", ["-p", String(pid), "-o", "command="], {
      stdio: "pipe",
      timeout: 2_000,
    })
      .toString("utf-8")
      .trim()
    return out.length > 0 ? out : null
  } catch {
    return null
  }
}

/**
 * Return true iff `cmd` looks like a Fourth Spark server process (compiled
 * standalone binary or development `bun run ... cli.ts/index.ts`).
 */
export function isFourthSparkServerCommand(cmd: string): boolean {
  const trimmed = cmd.trim()
  if (!trimmed) return false
  if (/(^|[\\/\s])fourth-spark(\.exe)?(\s|$)/i.test(trimmed)) return true
  if (/\b(bun|node)(\.exe)?\b/i.test(trimmed) && /(^|[\\/\s])(cli|index)\.(ts|tsx|js|mjs|cjs)(\s|$)/i.test(trimmed)) {
    return true
  }
  return false
}

/**
 * Read the postmaster PID recorded on line 1 of `<pgDataDir>/postmaster.pid`.
 */
export function readPostmasterPid(pgDataDir: string): number | null {
  const pidPath = join(pgDataDir, "postmaster.pid")
  if (!existsSync(pidPath)) return null
  try {
    const firstLine = readFileSync(pidPath, "utf-8").split(/\r?\n/)[0]?.trim() ?? ""
    const parsed = Number.parseInt(firstLine, 10)
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null
  } catch {
    return null
  }
}

/**
 * Verify that `cmd` is a `postgres` process pointing specifically at `pgDataDir`.
 * Handles symlinked paths such as `/tmp/...` vs `/private/tmp/...` on macOS.
 */
export function isOwnedEmbeddedPostgresCommand(cmd: string, pgDataDir: string): boolean {
  const trimmed = cmd.trim()
  if (!trimmed || !/\bpostgres(\.exe)?\b/i.test(trimmed)) return false

  const candidates = new Set<string>([pgDataDir, resolve(pgDataDir)])
  try {
    candidates.add(realpathSync(pgDataDir))
  } catch {
    // Directory may not exist or be resolvable; stick with normalized path
  }

  for (const dir of candidates) {
    if (trimmed.includes(dir)) return true
  }
  return false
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

function trySendSignal(
  sendSignal: (pid: number, signal: NodeJS.Signals) => void,
  pid: number,
  signal: NodeJS.Signals,
): { ok: true } | { ok: false; error: Error } {
  try {
    sendSignal(pid, signal)
    return { ok: true }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === "ESRCH") {
      // Process already exited between liveness check and signal delivery
      return { ok: true }
    }
    return { ok: false, error: err instanceof Error ? err : new Error(String(err)) }
  }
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
  const getProcessCommand = deps.getProcessCommand ?? readProcessCommandLine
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

  const dataDir = getDataDir(env)
  const pgDataDir = join(dataDir, "pg", "data", "16")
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
  let serverPidMismatch = false
  const errors: string[] = []

  if (serverPid !== null) {
    if (isAlive(serverPid)) {
      const cmd = getProcessCommand(serverPid)
      if (!cmd || !isFourthSparkServerCommand(cmd)) {
        serverPidMismatch = true
        log(`  Server not running (PID ${serverPid} does not match fourth-spark; ignoring stale runtime state)`)
      } else {
        log(`→ Stopping fourth-spark server (PID ${serverPid})...`)
        const termResult = trySendSignal(sendSignal, serverPid, "SIGTERM")
        if (!termResult.ok) {
          errors.push(`Failed to signal server PID ${serverPid} (SIGTERM): ${termResult.error.message}`)
          log(`  ERROR: Failed to stop server PID ${serverPid}: ${termResult.error.message}`)
        } else {
          const exitedGracefully = await waitForProcessExit(
            serverPid,
            gracefulTimeoutMs,
            isAlive,
            sleep,
            pollIntervalMs,
          )
          if (!exitedGracefully && isAlive(serverPid)) {
            log("  Graceful shutdown timed out; force killing (SIGKILL)...")
            const killResult = trySendSignal(sendSignal, serverPid, "SIGKILL")
            if (!killResult.ok) {
              errors.push(`Failed to signal server PID ${serverPid} (SIGKILL): ${killResult.error.message}`)
              log(`  ERROR: Failed to force-kill server PID ${serverPid}: ${killResult.error.message}`)
            } else {
              serverForceKilled = true
              await waitForProcessExit(serverPid, 2_000, isAlive, sleep, pollIntervalMs)
            }
          }
          if (!isAlive(serverPid)) {
            serverStopped = true
            log("  Server stopped")
          } else if (errors.length === 0) {
            errors.push(`Server PID ${serverPid} is still running after stop attempts`)
            log(`  ERROR: Server PID ${serverPid} is still running`)
          }
        }
      }
    } else {
      log("  Server not running (stale runtime state)")
    }
  } else {
    log("  No fourth-spark server running")
  }

  // If an embedded PostgreSQL PID recorded in runtime.json is still alive after
  // server shutdown, verify ALL THREE ownership checks before sending SIGINT:
  //   1. runtimeState.dbMode === "embedded"
  //   2. <dataDir>/pg/data/16/postmaster.pid exists and line 1 === pgPid
  //   3. process command line confirms `postgres` pointing to that $PGDATA
  let orphanPgPid: number | null = null
  let orphanPgStopped = false
  let orphanPgSkipped = false
  if (pgPid !== null && pgPid > 0 && isAlive(pgPid)) {
    const isEmbeddedMode = runtimeState?.dbMode === "embedded"
    const postmasterPid = isEmbeddedMode ? readPostmasterPid(pgDataDir) : null
    const pgCmd = isEmbeddedMode && postmasterPid === pgPid ? getProcessCommand(pgPid) : null
    const verifiedOwnedPg =
      isEmbeddedMode && postmasterPid === pgPid && pgCmd !== null && isOwnedEmbeddedPostgresCommand(pgCmd, pgDataDir)

    if (!verifiedOwnedPg) {
      orphanPgSkipped = true
      log(`  Skipping PID ${pgPid} (not a verified embedded PostgreSQL process for ${pgDataDir}; refusing to signal)`)
    } else {
      orphanPgPid = pgPid
      log(`→ Stopping orphan embedded PostgreSQL (PID ${pgPid}) via SIGINT...`)
      const intResult = trySendSignal(sendSignal, pgPid, "SIGINT")
      if (!intResult.ok) {
        errors.push(`Failed to signal embedded PostgreSQL PID ${pgPid} (SIGINT): ${intResult.error.message}`)
        log(`  ERROR: Failed to stop embedded PostgreSQL PID ${pgPid}: ${intResult.error.message}`)
      } else {
        let pgExited = await waitForProcessExit(pgPid, pgFastTimeoutMs, isAlive, sleep, pollIntervalMs)
        if (!pgExited && isAlive(pgPid)) {
          log("  Embedded PostgreSQL did not exit after SIGINT; escalating to SIGQUIT...")
          const quitResult = trySendSignal(sendSignal, pgPid, "SIGQUIT")
          if (!quitResult.ok) {
            errors.push(`Failed to signal embedded PostgreSQL PID ${pgPid} (SIGQUIT): ${quitResult.error.message}`)
          } else {
            pgExited = await waitForProcessExit(pgPid, pgImmediateTimeoutMs, isAlive, sleep, pollIntervalMs)
          }
        }
        if (!pgExited && isAlive(pgPid)) {
          log("  Embedded PostgreSQL did not exit after SIGQUIT; sending SIGKILL...")
          const killResult = trySendSignal(sendSignal, pgPid, "SIGKILL")
          if (!killResult.ok) {
            errors.push(`Failed to signal embedded PostgreSQL PID ${pgPid} (SIGKILL): ${killResult.error.message}`)
          } else {
            pgExited = await waitForProcessExit(pgPid, 2_000, isAlive, sleep, pollIntervalMs)
          }
        }
        if (pgExited) {
          orphanPgStopped = true
          log("  Embedded PostgreSQL stopped")
        } else if (errors.length === 0) {
          errors.push(`Embedded PostgreSQL PID ${pgPid} is still running after stop attempts`)
          log(`  ERROR: Embedded PostgreSQL PID ${pgPid} is still running`)
        }
      }
    }
  }

  const failed = errors.length > 0

  // Preserve runtime.json / PID_FILE / server.lock if stopping a verified live
  // process failed (e.g. EPERM) so subsequent attempts can still locate it.
  if (!failed) {
    clearRuntimeState(serverPid ?? undefined, env)
    if (existsSync(pidFile)) {
      try {
        unlinkSync(pidFile)
      } catch {
        // ignore
      }
    }
    if (serverPid !== null && (serverPidMismatch || !isAlive(serverPid))) {
      await clearInstanceLock(getDefaultLockPath(env), serverPid).catch(() => undefined)
    }
  }

  // Only tear down Docker containers when explicitly running in legacy docker mode.
  let dockerDownRan = false
  if (!failed && dbMode === "docker") {
    if (deps.runDockerDown) {
      deps.runDockerDown()
      dockerDownRan = true
    } else {
      dockerDownRan = defaultRunDockerDown(log)
    }
  }

  log("")
  if (failed) {
    log("=== Stop failed (runtime state preserved) ===")
  } else {
    log("=== All services stopped ===")
  }

  return {
    serverPid,
    serverStopped,
    serverForceKilled,
    serverPidMismatch,
    orphanPgPid,
    orphanPgStopped,
    orphanPgSkipped,
    dockerDownRan,
    failed,
    ...(errors.length > 0 ? { error: errors.join("; ") } : {}),
  }
}

export async function stopCommand(args: string[] = []): Promise<void> {
  const dataDir = parseDataDirArg(args)
  const env: Record<string, string | undefined> = dataDir
    ? { ...process.env, FOURTH_SPARK_DATA_DIR: dataDir }
    : process.env
  const result = await stopServerInstance({ env })
  if (result.failed) {
    process.exitCode = 1
  }
}
