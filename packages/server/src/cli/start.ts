import { execSync, spawn } from "node:child_process"
import { closeSync, existsSync, openSync, readFileSync, statSync, truncateSync, writeFileSync } from "node:fs"
import { createConnection, createServer } from "node:net"
import { basename, resolve } from "node:path"
import { resolveEmbeddedPgBinDir } from "../db/embedded-pg"
import {
  ensureDataDir,
  ensureDependencies,
  findDockerCompose,
  getDataDir,
  getDockerComposeCmd,
  getLogFile,
  getPidFile,
  isProcessRunning,
  MAX_LOG_BYTES,
} from "./paths"
import { type RuntimeState, readLiveRuntimeState, resolveConnectHost } from "./runtime-state"

const DEFAULT_PORT = 3000
const DEFAULT_PG_PORT = 5460
const DEFAULT_READY_TIMEOUT_MS = 180_000
const POLL_INTERVAL_MS = 250

export interface StartCliOptions {
  port: number | null
  host?: string
  dataDir?: string
  noUpdateCheck: boolean
}

export function parseStartArgs(args: string[], env: Record<string, string | undefined> = process.env): StartCliOptions {
  let port: number | null = null
  let host: string | undefined
  let dataDir: string | undefined
  let noUpdateCheck = false

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === "--port" && i + 1 < args.length) {
      const val = Number.parseInt(args[++i], 10)
      if (!Number.isNaN(val) && val >= 0 && val <= 65535) port = val
    } else if (arg.startsWith("--port=")) {
      const val = Number.parseInt(arg.slice("--port=".length), 10)
      if (!Number.isNaN(val) && val >= 0 && val <= 65535) port = val
    } else if (arg === "--host" && i + 1 < args.length) {
      host = args[++i]
    } else if (arg.startsWith("--host=")) {
      host = arg.slice("--host=".length)
    } else if (arg === "--data-dir" && i + 1 < args.length) {
      dataDir = args[++i]
    } else if (arg.startsWith("--data-dir=")) {
      dataDir = arg.slice("--data-dir=".length)
    } else if (arg === "--no-update-check") {
      noUpdateCheck = true
    }
  }

  if (port === null && env.PORT?.trim()) {
    const parsedEnvPort = Number(env.PORT.trim())
    if (Number.isInteger(parsedEnvPort) && parsedEnvPort >= 0 && parsedEnvPort <= 65535) {
      port = parsedEnvPort
    }
  }

  if (!host && env.FOURTH_SPARK_HOST?.trim()) {
    host = env.FOURTH_SPARK_HOST.trim()
  }

  return { port, host, dataDir, noUpdateCheck }
}

/**
 * Determine how to invoke the `serve` subcommand for both:
 * - compiled standalone binaries (`/path/to/fourth-spark serve ...`)
 * - development runtime (`bun run src/cli.ts start` -> `bun /abs/src/cli.ts serve ...`)
 */
export function buildServeSpawnCommand(
  serveArgs: string[],
  execPath: string = process.execPath,
  argv: string[] = process.argv,
): { command: string; args: string[] } {
  const execBase = basename(execPath).toLowerCase()
  const isBunRuntime = execBase === "bun" || execBase === "bun.exe"
  const scriptPath = argv[1]
  if (
    isBunRuntime &&
    scriptPath &&
    !scriptPath.startsWith("/$bunfs/") &&
    /\.(ts|tsx|js|mjs|cjs)$/i.test(scriptPath) &&
    existsSync(scriptPath)
  ) {
    return { command: execPath, args: [scriptPath, "serve", ...serveArgs] }
  }
  return { command: execPath, args: ["serve", ...serveArgs] }
}

function isPortFree(port: number, host = "0.0.0.0"): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const srv = createServer()
    srv.once("error", () => resolvePromise(false))
    srv.listen(port, host, () => {
      srv.close(() => resolvePromise(true))
    })
  })
}

async function findFreePort(start: number, host = "0.0.0.0"): Promise<number> {
  for (let p = start; p < start + 100; p++) {
    if (await isPortFree(p, host)) return p
  }
  throw new Error(`No free port found in range ${start}-${start + 99}`)
}

function isPortReachable(port: number, host = "127.0.0.1"): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const sock = createConnection({ port, host })
    sock.once("connect", () => {
      sock.destroy()
      resolvePromise(true)
    })
    sock.once("error", () => {
      sock.destroy()
      resolvePromise(false)
    })
    sock.setTimeout(1000, () => {
      sock.destroy()
      resolvePromise(false)
    })
  })
}

function getContainerPgPort(): number | null {
  try {
    const out = execSync("docker port fourth-spark-db 5432 2>/dev/null", { stdio: "pipe" }).toString().trim()
    const match = out.match(/:(\d+)/)
    if (match) {
      const port = Number.parseInt(match[1], 10)
      if (!Number.isNaN(port)) return port
    }
  } catch {
    // Container not running or no port mapping
  }
  return null
}

async function resolveDockerPgPort(): Promise<number> {
  const existing = getContainerPgPort()
  if (existing) return existing
  if (await isPortFree(DEFAULT_PG_PORT)) return DEFAULT_PG_PORT
  return findFreePort(DEFAULT_PG_PORT + 1)
}

async function startLegacyDockerPostgres(): Promise<string> {
  const composePath = findDockerCompose()
  const composeCmd = getDockerComposeCmd()
  if (!composePath || !composeCmd) {
    console.error(
      "ERROR: FOURTH_SPARK_DB_MODE=docker requested, but docker-compose.yml or docker compose was not found.",
    )
    process.exit(1)
  }

  const pgPort = await resolveDockerPgPort()
  if (pgPort !== DEFAULT_PG_PORT) {
    console.log(`  Port ${DEFAULT_PG_PORT} in use, using ${pgPort} for PostgreSQL`)
  }

  console.log("→ Starting PostgreSQL (legacy Docker mode)...")
  try {
    const composeEnv = { ...process.env, PG_HOST_PORT: String(pgPort) }
    execSync(`${composeCmd.join(" ")} -f "${composePath}" up -d postgres`, { stdio: "pipe", env: composeEnv })
    let ready = false
    for (let i = 0; i < 60; i++) {
      try {
        execSync("docker exec fourth-spark-db pg_isready -U fourth_spark -q", { stdio: "pipe" })
        ready = true
        break
      } catch {
        await new Promise((r) => setTimeout(r, 500))
      }
    }
    if (ready) {
      let hostReachable = false
      for (let i = 0; i < 20; i++) {
        if (await isPortReachable(pgPort)) {
          hostReachable = true
          break
        }
        await new Promise((r) => setTimeout(r, 500))
      }
      if (!hostReachable) ready = false
    }
    console.log(ready ? "  PostgreSQL ready" : "  Warning: PostgreSQL may not be ready")
  } catch {
    console.error("ERROR: Could not start PostgreSQL via Docker.")
    console.error("Make sure Docker is running, or unset FOURTH_SPARK_DB_MODE to use embedded PostgreSQL 16.")
    process.exit(1)
  }

  return `postgresql://fourth_spark:fourth_spark@localhost:${pgPort}/fourth_spark`
}

async function probeHealth(url: string): Promise<boolean> {
  try {
    const res = await fetch(`${url}/api/health?fast=1`, {
      signal: AbortSignal.timeout(2_000),
    })
    return res.ok
  } catch {
    return false
  }
}

function readLogTail(logFile: string, maxLines = 20): string {
  try {
    if (!existsSync(logFile)) return ""
    const lines = readFileSync(logFile, "utf-8").trim().split(/\r?\n/)
    return lines.slice(-maxLines).join("\n")
  } catch {
    return ""
  }
}

export function formatDbSummary(state: RuntimeState): string {
  if (state.dbMode === "embedded") {
    return state.pgPort ? `embedded (localhost:${state.pgPort})` : "embedded"
  }
  if (state.dbMode === "docker") {
    return state.pgPort ? `docker (localhost:${state.pgPort})` : "docker"
  }
  return state.pgPort ? `external (port ${state.pgPort})` : "external"
}

export async function startCommand(args: string[]): Promise<void> {
  const opts = parseStartArgs(args)
  const effectiveEnv: Record<string, string | undefined> = { ...process.env }
  if (opts.dataDir) {
    effectiveEnv.FOURTH_SPARK_DATA_DIR = resolve(opts.dataDir)
  }

  const useLegacyDocker = effectiveEnv.FOURTH_SPARK_DB_MODE === "docker" && !effectiveEnv.DATABASE_URL?.trim()
  await ensureDependencies({ checkRuntimes: false, requireDocker: useLegacyDocker })
  ensureDataDir(effectiveEnv)

  const dataDir = getDataDir(effectiveEnv)
  const logFile = getLogFile(effectiveEnv)
  const pidFile = getPidFile(effectiveEnv)

  // Check if an instance is already running via runtime.json or legacy PID file.
  const liveState = readLiveRuntimeState(effectiveEnv)
  if (liveState) {
    const connectHost = resolveConnectHost(liveState.host)
    console.log(`fourth-spark is already running (PID ${liveState.pid})`)
    console.log(`  URL: http://${connectHost}:${liveState.port}`)
    console.log("Run 'fourth-spark stop' first.")
    process.exit(1)
  }

  if (existsSync(pidFile)) {
    const legacyPid = Number.parseInt(readFileSync(pidFile, "utf-8").trim(), 10)
    if (!Number.isNaN(legacyPid) && isProcessRunning(legacyPid)) {
      console.log(`fourth-spark is already running (PID ${legacyPid})`)
      console.log("Run 'fourth-spark stop' first.")
      process.exit(1)
    }
  }

  // Optional legacy Docker mode (only when user explicitly opts in via FOURTH_SPARK_DB_MODE=docker).
  if (useLegacyDocker) {
    effectiveEnv.DATABASE_URL = await startLegacyDockerPostgres()
  }

  // Resolve HTTP listen port. `--port 0` lets `serve` bind an ephemeral OS port.
  let targetPort: number
  const probeBindHost = opts.host ?? "0.0.0.0"
  if (opts.port === 0) {
    targetPort = 0
  } else if (opts.port !== null) {
    if (!(await isPortFree(opts.port, probeBindHost))) {
      console.error(`ERROR: Port ${opts.port} is already in use.`)
      process.exit(1)
    }
    targetPort = opts.port
  } else {
    if (await isPortFree(DEFAULT_PORT, probeBindHost)) {
      targetPort = DEFAULT_PORT
    } else {
      targetPort = await findFreePort(DEFAULT_PORT + 1, probeBindHost)
      console.log(`  Port ${DEFAULT_PORT} in use, using ${targetPort}`)
    }
  }

  const serveArgs: string[] = ["--port", String(targetPort)]
  if (opts.host) serveArgs.push("--host", opts.host)
  if (opts.dataDir) serveArgs.push("--data-dir", resolve(opts.dataDir))
  if (opts.noUpdateCheck) serveArgs.push("--no-update-check")

  console.log("→ Starting fourth-spark server...")
  if (!effectiveEnv.DATABASE_URL?.trim() && !resolveEmbeddedPgBinDir(dataDir, effectiveEnv)) {
    console.log("  First run will download & initialize embedded PostgreSQL 16 (may take 1–3 minutes)...")
    console.log(`  Follow progress: tail -f ${logFile}`)
  } else {
    console.log("  Waiting for server & database to become ready...")
  }

  try {
    if (existsSync(logFile) && statSync(logFile).size > MAX_LOG_BYTES) {
      truncateSync(logFile, 0)
    }
  } catch {
    // best-effort
  }

  const logFd = openSync(logFile, "a")
  const { command, args: spawnArgs } = buildServeSpawnCommand(serveArgs)
  const child = spawn(command, spawnArgs, {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env: effectiveEnv as NodeJS.ProcessEnv,
  })
  closeSync(logFd)
  child.unref()

  const pid = child.pid
  if (!pid) {
    console.error("ERROR: Failed to spawn fourth-spark server")
    process.exit(1)
  }

  writeFileSync(pidFile, `${pid}\n`)

  const configuredTimeout = Number.parseInt(effectiveEnv.FOURTH_SPARK_START_TIMEOUT_MS ?? "", 10)
  const readyTimeoutMs =
    Number.isFinite(configuredTimeout) && configuredTimeout > 0 ? configuredTimeout : DEFAULT_READY_TIMEOUT_MS
  const deadline = Date.now() + readyTimeoutMs
  let lastProgressHintAt = Date.now()
  let readyState: RuntimeState | null = null

  while (Date.now() < deadline) {
    if (!isProcessRunning(pid)) {
      const tail = readLogTail(logFile)
      console.error(`ERROR: Server exited before becoming ready. Check ${logFile}`)
      if (tail) {
        console.error("")
        console.error(tail)
      }
      process.exit(1)
    }

    const state = readLiveRuntimeState(effectiveEnv)
    if (state && state.pid === pid) {
      const connectHost = resolveConnectHost(state.host)
      const baseUrl = `http://${connectHost}:${state.port}`
      if (await probeHealth(baseUrl)) {
        readyState = state
        break
      }
    }

    if (Date.now() - lastProgressHintAt >= 10_000) {
      lastProgressHintAt = Date.now()
      console.log(`  Still starting... (see ${logFile})`)
    }

    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS))
  }

  if (!readyState) {
    console.error(`ERROR: Server did not become ready within ${Math.round(readyTimeoutMs / 1000)}s.`)
    console.error(`Check logs: ${logFile}`)
    process.exit(1)
  }

  const displayHost = resolveConnectHost(readyState.host)
  const displayUrl =
    displayHost === "127.0.0.1" ? `http://localhost:${readyState.port}` : `http://${displayHost}:${readyState.port}`

  console.log("")
  console.log("=== fourth-spark started ===")
  console.log(`  PID:  ${readyState.pid}`)
  console.log(`  URL:  ${displayUrl}`)
  console.log(`  DB:   ${formatDbSummary(readyState)}`)
  console.log(`  Logs: ${logFile}`)
  console.log("")
  console.log("  fourth-spark stop    — stop all services")
  console.log("  fourth-spark status  — check status")
}
