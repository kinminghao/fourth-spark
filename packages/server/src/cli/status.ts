import { execFileSync, execSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { createConnection } from "node:net"
import { join, resolve } from "node:path"
import { resolveEmbeddedPgBinDir } from "../db/embedded-pg"
import { getBindHost, getServerPort } from "../lib/config"
import { APP_VERSION } from "../lib/version"
import { getDataDir, getLogFile, getPidFile, isProcessRunning } from "./paths"
import { type RuntimeDbMode, readRuntimeState, resolveConnectHost } from "./runtime-state"

export interface StatusReport {
  version: string
  server: {
    running: boolean
    pid: number | null
    host: string
    port: number
    url: string
  }
  api: {
    reachable: boolean
    version?: string
    url: string
  }
  database: {
    mode: RuntimeDbMode
    running: boolean
    detail: string
  }
  logFile: string
}

export interface StatusDependencies {
  env?: Record<string, string | undefined>
  isAlive?: (pid: number) => boolean
  fetchFn?: typeof fetch
  checkPgTcp?: (host: string, port: number) => Promise<boolean>
  checkPgIsReady?: (binDir: string, host: string, port: number) => boolean
  checkDockerPg?: () => boolean
}

function parseDataDirArg(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === "--data-dir" && i + 1 < args.length) return resolve(args[++i])
    if (arg.startsWith("--data-dir=")) return resolve(arg.slice("--data-dir=".length))
  }
  return undefined
}

function defaultCheckPgTcp(host: string, port: number): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const sock = createConnection({ host, port })
    sock.once("connect", () => {
      sock.destroy()
      resolvePromise(true)
    })
    sock.once("error", () => {
      sock.destroy()
      resolvePromise(false)
    })
    sock.setTimeout(1_000, () => {
      sock.destroy()
      resolvePromise(false)
    })
  })
}

function defaultCheckPgIsReady(binDir: string, host: string, port: number): boolean {
  const pgIsReadyBin = join(binDir, "pg_isready")
  if (!existsSync(pgIsReadyBin)) return false
  try {
    execFileSync(
      pgIsReadyBin,
      ["-h", host, "-p", String(port), "-U", "fourth_spark", "-d", "fourth_spark", "-t", "1"],
      {
        stdio: "pipe",
        timeout: 2_000,
      },
    )
    return true
  } catch {
    return false
  }
}

function defaultCheckDockerPg(): boolean {
  try {
    execSync("docker exec fourth-spark-db pg_isready -U fourth_spark -q", { stdio: "pipe", timeout: 3_000 })
    return true
  } catch {
    return false
  }
}

export async function collectStatus(deps: StatusDependencies = {}): Promise<StatusReport> {
  const env = deps.env ?? process.env
  const isAlive = deps.isAlive ?? isProcessRunning
  const fetchFn = deps.fetchFn ?? fetch
  const checkPgTcp = deps.checkPgTcp ?? defaultCheckPgTcp
  const checkPgIsReady = deps.checkPgIsReady ?? defaultCheckPgIsReady
  const checkDockerPg = deps.checkDockerPg ?? defaultCheckDockerPg

  const logFile = getLogFile(env)
  const pidFile = getPidFile(env)
  const runtimeState = readRuntimeState(env)

  let serverPid: number | null = runtimeState?.pid ?? null
  if (serverPid === null && existsSync(pidFile)) {
    const parsed = Number.parseInt(readFileSync(pidFile, "utf-8").trim(), 10)
    if (!Number.isNaN(parsed) && parsed > 0) serverPid = parsed
  }

  const serverRunning = serverPid !== null && isAlive(serverPid)
  const rawHost = runtimeState?.host ?? env.FOURTH_SPARK_HOST?.trim() ?? getBindHost() ?? "127.0.0.1"
  const connectHost = resolveConnectHost(rawHost)
  const envPortRaw = env.PORT?.trim()
  const envPort =
    envPortRaw !== undefined && envPortRaw !== "" && Number.isInteger(Number(envPortRaw))
      ? Number(envPortRaw)
      : undefined
  const port =
    runtimeState?.port ?? (envPort !== undefined && envPort >= 0 && envPort <= 65535 ? envPort : getServerPort())
  const url = `http://${connectHost}:${port}`

  let apiReachable = false
  let apiVersion: string | undefined
  try {
    const res = await fetchFn(`${url}/api/health?fast=1`, {
      signal: AbortSignal.timeout(2_500),
    })
    if (res.ok) {
      const data = (await res.json()) as { status?: string; version?: string }
      apiReachable = true
      apiVersion = data.version ?? "unknown"
    }
  } catch {
    apiReachable = false
  }

  const dbMode: RuntimeDbMode =
    runtimeState?.dbMode ??
    (env.DATABASE_URL?.trim()
      ? env.FOURTH_SPARK_DB_MODE === "docker"
        ? "docker"
        : "external"
      : env.FOURTH_SPARK_DB_MODE === "docker"
        ? "docker"
        : "embedded")

  let dbRunning = false
  let dbDetail = "stopped"

  if (dbMode === "embedded") {
    const pgPid = runtimeState?.pgPid ?? null
    const pgPort = runtimeState?.pgPort ?? null
    const pgAlive = pgPid !== null && isAlive(pgPid)

    if (pgAlive && pgPort !== null) {
      const binDir = resolveEmbeddedPgBinDir(getDataDir(env), env)
      const pgReady = binDir ? checkPgIsReady(binDir, "127.0.0.1", pgPort) : false
      const tcpOk = pgReady || (await checkPgTcp("127.0.0.1", pgPort))
      dbRunning = tcpOk
      dbDetail = tcpOk
        ? `embedded (running, PID ${pgPid}, 127.0.0.1:${pgPort})`
        : `embedded (PID ${pgPid}, port ${pgPort} unreachable)`
    } else if (pgAlive) {
      dbRunning = true
      dbDetail = `embedded (running, PID ${pgPid})`
    } else {
      dbRunning = false
      dbDetail = "embedded (stopped)"
    }
  } else if (dbMode === "external") {
    dbRunning = apiReachable
    const portHint = runtimeState?.pgPort ? `, port ${runtimeState.pgPort}` : ""
    dbDetail = apiReachable ? `external (connected${portHint})` : `external (configured via DATABASE_URL${portHint})`
  } else {
    dbRunning = checkDockerPg()
    const portHint = runtimeState?.pgPort ? `, port ${runtimeState.pgPort}` : ""
    dbDetail = dbRunning ? `docker (running${portHint})` : "docker (stopped)"
  }

  return {
    version: runtimeState?.version ?? APP_VERSION,
    server: {
      running: serverRunning,
      pid: serverPid,
      host: connectHost,
      port,
      url,
    },
    api: {
      reachable: apiReachable,
      ...(apiVersion ? { version: apiVersion } : {}),
      url,
    },
    database: {
      mode: dbMode,
      running: dbRunning,
      detail: dbDetail,
    },
    logFile,
  }
}

export function formatStatusReport(report: StatusReport): string {
  const lines = [
    `fourth-spark ${report.version}`,
    "",
    report.server.running
      ? `Server:     running (PID ${report.server.pid}, ${report.server.url})`
      : "Server:     stopped",
    report.api.reachable
      ? `API:        reachable (${report.api.version ?? "unknown"}) — ${report.api.url}`
      : `API:        unreachable (${report.api.url})`,
    `Database:   ${report.database.detail}`,
    "",
    `Logs: ${report.logFile}`,
  ]
  return lines.join("\n")
}

export async function statusCommand(args: string[] = []): Promise<void> {
  const dataDir = parseDataDirArg(args)
  const env: Record<string, string | undefined> = dataDir
    ? { ...process.env, FOURTH_SPARK_DATA_DIR: dataDir }
    : process.env
  const report = await collectStatus({ env })
  console.log(formatStatusReport(report))
}
