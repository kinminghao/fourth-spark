import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, rmSync, statSync } from "node:fs"
import { join, resolve } from "node:path"
import postgres from "postgres"
import { type EmbeddedPostgresHandle, PG_DEFAULT_DB, PG_DEFAULT_USER, startEmbeddedPostgres } from "../db/embedded-pg"
import { DatabaseDowngradeError, redactDatabaseUrlCredentials, runMigrations } from "../db/migrate"
import { acquireInstanceLock, getDefaultLockPath, InstanceLockError } from "../lib/instance-lock"
import { getDataDir } from "./log-path"

export const DEFAULT_DOCKER_CONTAINER = "fourth-spark-db"
export const MIGRATE_EVENT_PREFIX = "__FOURTH_SPARK_MIGRATE__ "
export const MIGRATE_PROTOCOL_VERSION = 1

const VALID_DOCKER_CONTAINER_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/
const VALID_PG_IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/
const DOCKER_READY_TIMEOUT_MS = 30_000
const DOCKER_READY_POLL_MS = 500
const FATAL_PG_RESTORE_RE =
  /does not appear to be a valid archive|could not open input file|input file is too short|connection to server .* failed|FATAL:/i

export type MigrateErrorCode =
  | "DOCKER_UNAVAILABLE"
  | "CONTAINER_NOT_FOUND"
  | "CONTAINER_START_FAILED"
  | "DUMP_FAILED"
  | "INSTANCE_LOCKED"
  | "RESTORE_FAILED"
  | "MIGRATION_FAILED"
  | "VERIFICATION_FAILED"
  | "INVALID_ARGS"

export class MigrateError extends Error {
  readonly code: MigrateErrorCode

  constructor(code: MigrateErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "MigrateError"
    this.code = code
  }
}

export interface MigrateFromDockerOptions {
  container: string
  dataDir: string
  dockerUser: string
  dockerDb: string
  json: boolean
  fromUrl?: string
}

export interface MigrationVerificationReport {
  container: string
  dumpPath: string
  sourceTables: string[]
  targetTables: string[]
  missingTables: string[]
  preMigrateBackupPath?: string | null
  autoStartedContainer?: boolean
  migrationsApplied?: boolean
}

export interface MigrateEventFrame {
  protocol: typeof MIGRATE_PROTOCOL_VERSION
  type: "progress" | "done" | "error"
  step?: string
  message: string
  report?: MigrationVerificationReport
  errorCode?: MigrateErrorCode
}

export interface CommandExecResult {
  status: number | null
  stdout: string
  stderr: string
  error?: Error
}

export interface MigrateFromDockerDeps {
  env: Record<string, string | undefined>
  stdoutWrite: (chunk: string) => void
  stderrWrite: (chunk: string) => void
  execFileSyncFn: (file: string, args: string[], options?: { timeout?: number }) => string
  spawnDumpToFileFn: (file: string, args: string[], destPath: string, timeoutMs: number) => CommandExecResult
  spawnSyncFn: (file: string, args: string[], timeoutMs: number) => CommandExecResult
  acquireLockFn: typeof acquireInstanceLock
  startEmbeddedPgFn: typeof startEmbeddedPostgres
  runMigrationsFn: typeof runMigrations
  listTablesByUrlFn: (connectionUrl: string) => Promise<string[]>
  recreateTargetDatabaseFn: (embeddedPg: EmbeddedPostgresHandle) => Promise<void>
  sleepFn: (ms: number) => Promise<void>
  nowFn: () => number
}

export function formatMigrateEventLine(frame: Omit<MigrateEventFrame, "protocol">): string {
  const envelope: MigrateEventFrame = {
    protocol: MIGRATE_PROTOCOL_VERSION,
    ...frame,
  }
  return `${MIGRATE_EVENT_PREFIX}${JSON.stringify(envelope)}\n`
}

export function parseMigrateEventLine(line: string): MigrateEventFrame | null {
  const trimmed = line.replace(/\r?\n$/, "")
  if (!trimmed.startsWith(MIGRATE_EVENT_PREFIX)) return null
  try {
    const parsed = JSON.parse(trimmed.slice(MIGRATE_EVENT_PREFIX.length)) as Record<string, unknown>
    if (typeof parsed !== "object" || parsed === null) return null
    if (parsed.protocol !== MIGRATE_PROTOCOL_VERSION) return null
    if (parsed.type !== "progress" && parsed.type !== "done" && parsed.type !== "error") return null
    if (typeof parsed.message !== "string") return null
    return {
      protocol: MIGRATE_PROTOCOL_VERSION,
      type: parsed.type,
      ...(typeof parsed.step === "string" ? { step: parsed.step } : {}),
      message: parsed.message,
      ...(parsed.report && typeof parsed.report === "object"
        ? { report: parsed.report as MigrationVerificationReport }
        : {}),
      ...(typeof parsed.errorCode === "string" ? { errorCode: parsed.errorCode as MigrateErrorCode } : {}),
    }
  } catch {
    return null
  }
}

/**
 * Validate a Docker container name/ID to prevent CLI option injection (e.g. leading `-`).
 */
export function assertValidDockerContainerName(container: string): string {
  const trimmed = container.trim()
  if (!trimmed || trimmed.startsWith("-") || !VALID_DOCKER_CONTAINER_RE.test(trimmed)) {
    throw new MigrateError(
      "INVALID_ARGS",
      `Invalid Docker container name "${container}". Container names must start with an alphanumeric character and contain only [a-zA-Z0-9_.-].`,
    )
  }
  return trimmed
}

function redactAnyUrlCredentials(input: string): string {
  return redactDatabaseUrlCredentials(input).replace(/([a-z][a-z0-9+.-]*:\/\/[^:/@\s]+:)([^@\s]+)(@)/gi, "$1***$3")
}

function assertValidDatabaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  if (!trimmed || (!trimmed.startsWith("postgres://") && !trimmed.startsWith("postgresql://"))) {
    throw new MigrateError(
      "INVALID_ARGS",
      `Invalid --from-url "${redactAnyUrlCredentials(rawUrl)}": must start with postgres:// or postgresql://`,
    )
  }
  try {
    const parsed = new URL(trimmed)
    if (!parsed.hostname) {
      throw new Error("missing hostname")
    }
  } catch {
    throw new MigrateError(
      "INVALID_ARGS",
      `Invalid --from-url "${redactAnyUrlCredentials(rawUrl)}": malformed PostgreSQL connection URL`,
    )
  }
  return trimmed
}

export function parseMigrateFromDockerArgs(
  args: string[],
  env: Record<string, string | undefined> = process.env,
): MigrateFromDockerOptions {
  let container = DEFAULT_DOCKER_CONTAINER
  let containerExplicit = false
  let dataDir = getDataDir(env)
  let dockerUser = PG_DEFAULT_USER
  let dockerDb = PG_DEFAULT_DB
  let json = false
  let fromUrl: string | undefined

  const readFlagValue = (
    flag: string,
    inlineValue: string | undefined,
    idx: number,
  ): { value: string; nextIdx: number } => {
    if (inlineValue !== undefined) {
      if (!inlineValue.trim()) {
        throw new MigrateError("INVALID_ARGS", `Option ${flag} requires a non-empty value.`)
      }
      return { value: inlineValue, nextIdx: idx }
    }
    if (idx + 1 >= args.length) {
      throw new MigrateError("INVALID_ARGS", `Option ${flag} requires a value.`)
    }
    return { value: args[idx + 1], nextIdx: idx + 1 }
  }

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === "--json") {
      json = true
    } else if (arg === "--container" || arg.startsWith("--container=")) {
      const { value, nextIdx } = readFlagValue(
        "--container",
        arg.startsWith("--container=") ? arg.slice("--container=".length) : undefined,
        i,
      )
      container = value
      containerExplicit = true
      i = nextIdx
    } else if (arg === "--data-dir" || arg.startsWith("--data-dir=")) {
      const { value, nextIdx } = readFlagValue(
        "--data-dir",
        arg.startsWith("--data-dir=") ? arg.slice("--data-dir=".length) : undefined,
        i,
      )
      dataDir = resolve(value)
      i = nextIdx
    } else if (arg === "--user" || arg.startsWith("--user=")) {
      const { value, nextIdx } = readFlagValue(
        "--user",
        arg.startsWith("--user=") ? arg.slice("--user=".length) : undefined,
        i,
      )
      dockerUser = value
      i = nextIdx
    } else if (arg === "--db" || arg.startsWith("--db=")) {
      const { value, nextIdx } = readFlagValue(
        "--db",
        arg.startsWith("--db=") ? arg.slice("--db=".length) : undefined,
        i,
      )
      dockerDb = value
      i = nextIdx
    } else if (arg === "--from-url" || arg.startsWith("--from-url=")) {
      const { value, nextIdx } = readFlagValue(
        "--from-url",
        arg.startsWith("--from-url=") ? arg.slice("--from-url=".length) : undefined,
        i,
      )
      fromUrl = assertValidDatabaseUrl(value)
      i = nextIdx
    } else {
      throw new MigrateError("INVALID_ARGS", `Unknown option for migrate-from-docker: ${arg}`)
    }
  }

  const validatedContainer = !fromUrl || containerExplicit ? assertValidDockerContainerName(container) : container

  return {
    container: validatedContainer,
    dataDir,
    dockerUser,
    dockerDb,
    json,
    ...(fromUrl ? { fromUrl } : {}),
  }
}

export function buildDockerDumpArgs(container: string, user: string, db: string): string[] {
  const safeContainer = assertValidDockerContainerName(container)
  return ["exec", safeContainer, "pg_dump", "-U", user, "-Fc", db]
}

export function buildPgRestoreArgs(connectionUrl: string, dumpPath: string): string[] {
  return ["--no-owner", "--no-privileges", "-d", connectionUrl, dumpPath]
}

export function formatMigrationVerificationReport(report: MigrationVerificationReport): string {
  const lines = [
    "",
    "=== Docker -> Embedded PostgreSQL Migration Report ===",
    `  Source container:  ${report.container}`,
    `  Snapshot archive:  ${report.dumpPath}`,
    ...(report.preMigrateBackupPath ? [`  Pre-migrate backup: ${report.preMigrateBackupPath}`] : []),
    ...(report.autoStartedContainer ? ["  Container state:   temporarily started for export and stopped again"] : []),
    `  Source tables:     ${report.sourceTables.length}`,
    `  Restored tables:   ${report.targetTables.length}`,
    ...(report.migrationsApplied !== undefined
      ? [`  Schema upgraded:   ${report.migrationsApplied ? "yes (pending migrations applied)" : "already up to date"}`]
      : []),
  ]
  if (report.missingTables.length > 0) {
    lines.push(`  Missing tables:    ${report.missingTables.join(", ")}`)
  } else {
    lines.push("  Table verification: OK (all source tables present)")
  }
  lines.push("")
  lines.push("  Original Docker container and volume were NOT modified or removed.")
  lines.push("  Once you verify your data in Fourth Spark, you may stop/remove them manually.")
  return lines.join("\n")
}

function extractCommandErrorDetail(err: unknown): { code?: string; message: string; stderr: string } {
  if (!err || typeof err !== "object") {
    return { message: String(err), stderr: "" }
  }
  const errObj = err as { code?: unknown; message?: unknown; stderr?: unknown }
  const stderr =
    Buffer.isBuffer(errObj.stderr) || typeof errObj.stderr === "string" ? errObj.stderr.toString("utf-8").trim() : ""
  return {
    code: typeof errObj.code === "string" ? errObj.code : undefined,
    message: typeof errObj.message === "string" ? errObj.message : String(err),
    stderr,
  }
}

function isDockerDaemonError(detail: { code?: string; message: string; stderr: string }): boolean {
  if (detail.code === "ENOENT") return true
  const combined = `${detail.message}\n${detail.stderr}`
  return /cannot connect to the docker daemon|is the docker daemon running|error during connect|permission denied.*docker\.sock|failed to connect to the docker api|docker daemon is not running|not recognized as an internal or external command|command not found/i.test(
    combined,
  )
}

function isContainerNotFoundError(detail: { message: string; stderr: string }): boolean {
  const combined = `${detail.message}\n${detail.stderr}`
  return /no such (object|container)/i.test(combined)
}

function inspectDockerContainerState(container: string, deps: MigrateFromDockerDeps): boolean {
  const safeContainer = assertValidDockerContainerName(container)
  try {
    const out = deps
      .execFileSyncFn("docker", ["inspect", "-f", "{{.State.Running}}", safeContainer], { timeout: 10_000 })
      .trim()
    if (out === "true") return true
    if (out === "false") return false
    throw new MigrateError(
      "CONTAINER_START_FAILED",
      `Docker container "${safeContainer}" returned unexpected running state "${out || "unknown"}".`,
    )
  } catch (err) {
    if (err instanceof MigrateError) throw err
    const detail = extractCommandErrorDetail(err)
    if (isDockerDaemonError(detail)) {
      throw new MigrateError(
        "DOCKER_UNAVAILABLE",
        `Docker 不可用或未运行，请先启动 Docker Desktop 后重试。(${detail.stderr || detail.message})`,
        { cause: err },
      )
    }
    if (isContainerNotFoundError(detail)) {
      throw new MigrateError(
        "CONTAINER_NOT_FOUND",
        `未找到旧版 Docker 容器 "${safeContainer}"。请确认容器名称是否正确，或使用 --from-url 手动指定数据库地址。`,
        { cause: err },
      )
    }

    // Disambiguate unknown docker inspect errors by probing docker daemon health.
    try {
      deps.execFileSyncFn("docker", ["info"], { timeout: 5_000 })
    } catch (infoErr) {
      const infoDetail = extractCommandErrorDetail(infoErr)
      throw new MigrateError(
        "DOCKER_UNAVAILABLE",
        `Docker 不可用或未运行，请先启动 Docker Desktop 后重试。(${infoDetail.stderr || infoDetail.message})`,
        { cause: infoErr },
      )
    }

    throw new MigrateError(
      "CONTAINER_NOT_FOUND",
      `未找到旧版 Docker 容器 "${safeContainer}"：${detail.stderr || detail.message}`,
      { cause: err },
    )
  }
}

async function startStoppedDockerContainer(
  container: string,
  user: string,
  db: string,
  deps: MigrateFromDockerDeps,
  onStarted: () => void,
): Promise<void> {
  const safeContainer = assertValidDockerContainerName(container)
  try {
    deps.execFileSyncFn("docker", ["start", safeContainer], { timeout: 30_000 })
  } catch (err) {
    const detail = extractCommandErrorDetail(err)
    throw new MigrateError(
      "CONTAINER_START_FAILED",
      `无法临时启动旧版 Docker 容器 "${safeContainer}"：${detail.stderr || detail.message}`,
      { cause: err },
    )
  }

  onStarted()

  const deadline = deps.nowFn() + DOCKER_READY_TIMEOUT_MS
  let lastDetail = ""
  while (true) {
    try {
      deps.execFileSyncFn("docker", ["exec", safeContainer, "pg_isready", "-U", user, "-d", db], {
        timeout: 5_000,
      })
      return
    } catch (err) {
      const detail = extractCommandErrorDetail(err)
      lastDetail = detail.stderr || detail.message
    }

    if (deps.nowFn() >= deadline) {
      throw new MigrateError(
        "CONTAINER_START_FAILED",
        `已临时启动 Docker 容器 "${safeContainer}"，但 PostgreSQL 在 30 秒内未就绪：${lastDetail || "pg_isready timeout"}`,
      )
    }
    await deps.sleepFn(DOCKER_READY_POLL_MS)
  }
}

function listDockerPublicTables(container: string, user: string, db: string, deps: MigrateFromDockerDeps): string[] {
  const safeContainer = assertValidDockerContainerName(container)
  try {
    const out = deps
      .execFileSyncFn(
        "docker",
        [
          "exec",
          safeContainer,
          "psql",
          "-U",
          user,
          "-d",
          db,
          "-tAc",
          "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
        ],
        { timeout: 15_000 },
      )
      .trim()
    return out ? out.split(/\r?\n/).filter(Boolean) : []
  } catch (err) {
    const detail = extractCommandErrorDetail(err)
    throw new MigrateError(
      "DUMP_FAILED",
      `无法读取 Docker 容器 "${safeContainer}" 中的表列表：${detail.stderr || detail.message}`,
      { cause: err },
    )
  }
}

async function listTablesByUrl(connectionUrl: string): Promise<string[]> {
  const client = postgres(connectionUrl, { max: 1, connect_timeout: 10 })
  try {
    const rows = await client<{ tablename: string }[]>`
      SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename
    `
    return rows.map((r) => r.tablename)
  } finally {
    await client.end({ timeout: 2 }).catch(() => undefined)
  }
}

async function recreateTargetDatabase(embeddedPg: EmbeddedPostgresHandle): Promise<void> {
  const dbName = embeddedPg.database || PG_DEFAULT_DB
  if (!VALID_PG_IDENTIFIER_RE.test(dbName)) {
    throw new MigrateError("RESTORE_FAILED", `Invalid target PostgreSQL database identifier "${dbName}".`)
  }
  const maintUrl = new URL(embeddedPg.connectionUrl)
  maintUrl.pathname = "/postgres"

  const client = postgres(maintUrl.toString(), { max: 1, connect_timeout: 5 })
  try {
    await client`
      SELECT pg_terminate_backend(pid)
      FROM pg_stat_activity
      WHERE datname = ${dbName} AND pid <> pg_backend_pid()
    `
    await client.unsafe(`DROP DATABASE IF EXISTS "${dbName}"`)
    await client.unsafe(`CREATE DATABASE "${dbName}"`)
  } finally {
    await client.end({ timeout: 2 }).catch(() => undefined)
  }
}

function defaultSpawnDumpToFile(file: string, args: string[], destPath: string, timeoutMs: number): CommandExecResult {
  const dumpFd = openSync(destPath, "w", 0o600)
  try {
    const res = spawnSync(file, args, {
      stdio: ["ignore", dumpFd, "pipe"],
      timeout: timeoutMs,
    })
    return {
      status: res.status,
      stdout: "",
      stderr: res.stderr ? res.stderr.toString("utf-8") : "",
      ...(res.error ? { error: res.error } : {}),
    }
  } finally {
    closeSync(dumpFd)
  }
}

function defaultSpawnSync(file: string, args: string[], timeoutMs: number): CommandExecResult {
  const res = spawnSync(file, args, {
    encoding: "utf-8",
    timeout: timeoutMs,
  })
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    ...(res.error ? { error: res.error } : {}),
  }
}

function createDefaultDeps(): MigrateFromDockerDeps {
  return {
    env: process.env,
    stdoutWrite: (chunk: string) => {
      process.stdout.write(chunk)
    },
    stderrWrite: (chunk: string) => {
      process.stderr.write(chunk)
    },
    execFileSyncFn: (file, args, options) =>
      execFileSync(file, args, { stdio: "pipe", timeout: options?.timeout ?? 15_000 }).toString("utf-8"),
    spawnDumpToFileFn: defaultSpawnDumpToFile,
    spawnSyncFn: defaultSpawnSync,
    acquireLockFn: acquireInstanceLock,
    startEmbeddedPgFn: startEmbeddedPostgres,
    runMigrationsFn: runMigrations,
    listTablesByUrlFn: listTablesByUrl,
    recreateTargetDatabaseFn: recreateTargetDatabase,
    sleepFn: (ms: number) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms)),
    nowFn: () => Date.now(),
  }
}

function classifyMigrateErrorCode(err: unknown): MigrateErrorCode {
  if (err instanceof MigrateError) return err.code
  if (err instanceof InstanceLockError || (err instanceof Error && err.name === "InstanceLockError")) {
    return "INSTANCE_LOCKED"
  }
  if (err instanceof DatabaseDowngradeError || (err instanceof Error && err.name === "DatabaseDowngradeError")) {
    return "MIGRATION_FAILED"
  }
  return "MIGRATION_FAILED"
}

function runDumpToFileOrThrow(
  file: string,
  args: string[],
  destPath: string,
  errorCode: MigrateErrorCode,
  label: string,
  deps: MigrateFromDockerDeps,
): void {
  const dumpResult = deps.spawnDumpToFileFn(file, args, destPath, 300_000)
  if (dumpResult.error) {
    rmSync(destPath, { force: true })
    throw new MigrateError(
      errorCode,
      `Failed to execute ${label}: ${redactDatabaseUrlCredentials(dumpResult.error.message)}`,
      { cause: dumpResult.error },
    )
  }
  if (dumpResult.status !== 0) {
    rmSync(destPath, { force: true })
    const stderr = redactDatabaseUrlCredentials(dumpResult.stderr.trim())
    throw new MigrateError(errorCode, `${label} exited with code ${dumpResult.status}: ${stderr}`)
  }
  chmodSync(destPath, 0o600)
  if (!existsSync(destPath) || statSync(destPath).size === 0) {
    rmSync(destPath, { force: true })
    throw new MigrateError(errorCode, `Exported dump file "${destPath}" is empty`)
  }
}

export async function migrateFromDockerCommand(
  args: string[],
  depsOverride?: Partial<MigrateFromDockerDeps>,
): Promise<MigrationVerificationReport> {
  const deps: MigrateFromDockerDeps = {
    ...createDefaultDeps(),
    ...depsOverride,
  }
  const requestedJson = args.includes("--json")

  const emitProgress = (jsonMode: boolean, step: string, message: string) => {
    if (jsonMode) {
      deps.stdoutWrite(formatMigrateEventLine({ type: "progress", step, message }))
    } else {
      deps.stdoutWrite(`→ ${message}\n`)
    }
  }

  let jsonMode = requestedJson

  try {
    const opts = parseMigrateFromDockerArgs(args, deps.env)
    jsonMode = opts.json

    const backupsDir = join(opts.dataDir, "backups")
    mkdirSync(backupsDir, { recursive: true, mode: 0o700 })
    chmodSync(backupsDir, 0o700)

    const timestamp = new Date(deps.nowFn()).toISOString().replace(/[:.]/g, "-")
    const dumpPath = join(backupsDir, `docker-migrate-${timestamp}.dump`)

    let sourceTables: string[] = []
    let startedContainerByUs = false
    let containerWasRunning = false

    // Step 1 (Docker mode): Verify Docker availability & container existence before acquiring lock
    if (!opts.fromUrl) {
      emitProgress(jsonMode, "docker_check", `正在检查旧版 Docker 容器 "${opts.container}"...`)
      containerWasRunning = inspectDockerContainerState(opts.container, deps)
    }

    // Acquire exclusive server.lock so we never race a live fourth-spark server
    emitProgress(jsonMode, "lock", "正在获取本地实例独占锁...")
    const lockPath = getDefaultLockPath({ ...deps.env, FOURTH_SPARK_DATA_DIR: opts.dataDir })
    let lock: Awaited<ReturnType<typeof acquireInstanceLock>>
    try {
      lock = await deps.acquireLockFn("serve", {
        path: lockPath,
        label: "fourth-spark server (stop it before running db migrate-from-docker)",
      })
    } catch (err) {
      if (err instanceof InstanceLockError || (err instanceof Error && err.name === "InstanceLockError")) {
        throw new MigrateError("INSTANCE_LOCKED", err.message, { cause: err })
      }
      throw err
    }

    let embeddedPg: EmbeddedPostgresHandle | null = null
    try {
      // Step 2 (Docker mode): Export from Docker (auto-starting & restoring stopped container in finally)
      if (!opts.fromUrl) {
        try {
          if (!containerWasRunning) {
            emitProgress(
              jsonMode,
              "docker_start",
              `检测到旧版容器 "${opts.container}" 已停止，正在临时启动以导出数据...`,
            )
            await startStoppedDockerContainer(opts.container, opts.dockerUser, opts.dockerDb, deps, () => {
              startedContainerByUs = true
            })
          }

          sourceTables = listDockerPublicTables(opts.container, opts.dockerUser, opts.dockerDb, deps)
          emitProgress(
            jsonMode,
            "docker_dump",
            `已发现 ${sourceTables.length} 张旧版数据表，正在从容器 "${opts.container}" 导出快照...`,
          )

          const dumpArgs = buildDockerDumpArgs(opts.container, opts.dockerUser, opts.dockerDb)
          runDumpToFileOrThrow("docker", dumpArgs, dumpPath, "DUMP_FAILED", "docker exec pg_dump", deps)
        } finally {
          if (startedContainerByUs) {
            emitProgress(jsonMode, "docker_stop", `正在将临时启动的容器 "${opts.container}" 恢复为停止状态...`)
            try {
              deps.execFileSyncFn("docker", ["stop", opts.container], { timeout: 30_000 })
            } catch (stopErr) {
              const detail = extractCommandErrorDetail(stopErr)
              deps.stderrWrite(
                `Warning: failed to stop temporarily started Docker container "${opts.container}": ${detail.stderr || detail.message}\n`,
              )
            }
          }
        }
      }

      // Step 3: Start embedded PostgreSQL 16
      emitProgress(jsonMode, "pg_start", "正在启动内置嵌入式 PostgreSQL 16...")
      embeddedPg = await deps.startEmbeddedPgFn({
        dataDir: opts.dataDir,
        env: deps.env,
        onProgress: (ev) => {
          if (ev.phase === "pg_download" && ev.progress !== undefined && ev.progress % 20 === 0) {
            emitProgress(jsonMode, "pg_download", `${ev.message} (${ev.progress}%)`)
          } else if (ev.phase !== "pg_download") {
            emitProgress(jsonMode, "pg_start", ev.message)
          }
        },
      })

      // Step 2 (--from-url mode): Stream export from external URL using embedded pg_dump
      if (opts.fromUrl) {
        const redactedSource = redactDatabaseUrlCredentials(opts.fromUrl)
        emitProgress(jsonMode, "url_inspect", `正在连接源数据库 (${redactedSource}) 并读取表清单...`)
        try {
          sourceTables = await deps.listTablesByUrlFn(opts.fromUrl)
        } catch (err) {
          const msg = redactDatabaseUrlCredentials(err instanceof Error ? err.message : String(err))
          throw new MigrateError("DUMP_FAILED", `无法连接源数据库 (${redactedSource})：${msg}`, { cause: err })
        }

        emitProgress(jsonMode, "url_dump", `已发现 ${sourceTables.length} 张源数据表，正在导出快照...`)
        const pgDumpBin = join(embeddedPg.binDir, "pg_dump")
        runDumpToFileOrThrow(pgDumpBin, ["-Fc", opts.fromUrl], dumpPath, "DUMP_FAILED", "pg_dump", deps)
      }

      // Step 4: Backup current embedded database before replacing it
      let preMigrateBackupPath: string | null = null
      const existingTargetTables = await deps.listTablesByUrlFn(embeddedPg.connectionUrl)
      if (existingTargetTables.length > 0) {
        emitProgress(
          jsonMode,
          "backup_current",
          `检测到当前内置数据库已有 ${existingTargetTables.length} 张表，正在自动留底备份...`,
        )
        const backupPath = join(backupsDir, `pre-docker-migrate-${timestamp}.dump`)
        const pgDumpBin = join(embeddedPg.binDir, "pg_dump")
        runDumpToFileOrThrow(
          pgDumpBin,
          ["-Fc", embeddedPg.connectionUrl],
          backupPath,
          "RESTORE_FAILED",
          "pre-migrate pg_dump",
          deps,
        )
        preMigrateBackupPath = backupPath
      }

      // Step 5: Cleanly drop & recreate target database so old snapshot restores without table conflicts
      emitProgress(jsonMode, "recreate_db", "正在重建干净的目标数据库...")
      try {
        await deps.recreateTargetDatabaseFn(embeddedPg)
      } catch (err) {
        const msg = redactDatabaseUrlCredentials(err instanceof Error ? err.message : String(err))
        throw new MigrateError("RESTORE_FAILED", `重建目标数据库失败：${msg}`, { cause: err })
      }

      // Step 6: Restore dump into embedded PostgreSQL 16
      emitProgress(jsonMode, "pg_restore", "正在将旧版数据快照导入嵌入式 PostgreSQL 16...")
      const pgRestoreBin = join(embeddedPg.binDir, "pg_restore")
      const restoreArgs = buildPgRestoreArgs(embeddedPg.connectionUrl, dumpPath)
      const restoreResult = deps.spawnSyncFn(pgRestoreBin, restoreArgs, 300_000)
      if (restoreResult.error) {
        throw new MigrateError(
          "RESTORE_FAILED",
          `Failed to execute pg_restore: ${redactDatabaseUrlCredentials(restoreResult.error.message)}`,
          { cause: restoreResult.error },
        )
      }
      const restoreStderr = redactDatabaseUrlCredentials(restoreResult.stderr.trim())
      if (restoreResult.status !== 0 && restoreStderr) {
        deps.stderrWrite(`pg_restore warnings (exit ${restoreResult.status}):\n${restoreStderr}\n`)
        if (FATAL_PG_RESTORE_RE.test(restoreStderr)) {
          throw new MigrateError("RESTORE_FAILED", `pg_restore failed (exit ${restoreResult.status}): ${restoreStderr}`)
        }
      }

      // Verify restore didn't produce an empty database when source had tables or failed with empty source
      const restoredTablesBeforeMigrate = await deps.listTablesByUrlFn(embeddedPg.connectionUrl)
      if (restoreResult.status !== 0 && sourceTables.length > 0 && restoredTablesBeforeMigrate.length === 0) {
        throw new MigrateError(
          "RESTORE_FAILED",
          `pg_restore exited with code ${restoreResult.status} and restored 0 tables${restoreStderr ? `: ${restoreStderr}` : ""}`,
        )
      }
      if (restoreResult.status !== 0 && sourceTables.length === 0) {
        throw new MigrateError(
          "RESTORE_FAILED",
          `pg_restore exited with code ${restoreResult.status}${restoreStderr ? `: ${restoreStderr}` : ""}`,
        )
      }

      // Step 7: Automatically apply pending Drizzle schema migrations to upgrade old schema
      emitProgress(jsonMode, "schema_migrate", "正在自动升级数据库表结构至当前最新版本...")
      let migrationsApplied: boolean
      try {
        migrationsApplied = await deps.runMigrationsFn(embeddedPg.connectionUrl, {
          pgBinDir: embeddedPg.binDir,
          dataDir: opts.dataDir,
          env: deps.env,
        })
      } catch (err) {
        if (err instanceof DatabaseDowngradeError) {
          throw err
        }
        const msg = redactDatabaseUrlCredentials(err instanceof Error ? err.message : String(err))
        throw new MigrateError("MIGRATION_FAILED", `自动升级数据库表结构失败：${msg}`, { cause: err })
      }

      // Step 8: Per-table verification (every source table must be present; extra new tables from migrations are allowed)
      emitProgress(jsonMode, "verify", "正在校验迁移后的数据表完整性...")
      const targetTables = await deps.listTablesByUrlFn(embeddedPg.connectionUrl)
      const targetSet = new Set(targetTables)
      const missingTables = sourceTables.filter((t) => !targetSet.has(t))

      const report: MigrationVerificationReport = {
        container: opts.fromUrl ? redactDatabaseUrlCredentials(opts.fromUrl) : opts.container,
        dumpPath,
        sourceTables,
        targetTables,
        missingTables,
        preMigrateBackupPath,
        autoStartedContainer: startedContainerByUs,
        migrationsApplied,
      }

      if (!jsonMode) {
        deps.stdoutWrite(`${formatMigrationVerificationReport(report)}\n`)
      }

      if (missingTables.length > 0) {
        throw new MigrateError(
          "VERIFICATION_FAILED",
          `Migration verification failed: ${missingTables.length} table(s) missing in embedded PostgreSQL (${missingTables.join(", ")}). Check pg_restore warnings above.`,
        )
      }

      if (jsonMode) {
        deps.stdoutWrite(
          formatMigrateEventLine({
            type: "done",
            step: "done",
            message: `迁移完成：已成功导入 ${sourceTables.length} 张旧版数据表（当前共 ${targetTables.length} 张表）`,
            report,
          }),
        )
      }

      return report
    } finally {
      if (embeddedPg) {
        await embeddedPg.stop().catch(() => undefined)
      }
      await lock.release().catch(() => undefined)
    }
  } catch (err) {
    if (jsonMode) {
      const errorCode = classifyMigrateErrorCode(err)
      const rawMessage = err instanceof Error ? err.message : String(err)
      deps.stdoutWrite(
        formatMigrateEventLine({
          type: "error",
          errorCode,
          message: redactDatabaseUrlCredentials(rawMessage),
        }),
      )
    }
    throw err
  }
}

export async function dbCommand(args: string[]): Promise<void> {
  const subcommand = args[0]
  switch (subcommand) {
    case "migrate-from-docker":
      await migrateFromDockerCommand(args.slice(1))
      return
    case "--help":
    case "-h":
    case undefined:
      console.log(`Usage: fourth-spark db <subcommand> [options]

Subcommands:
  migrate-from-docker    Copy data from legacy Docker container (fourth-spark-db)
                         into embedded PostgreSQL 16 without removing Docker volumes
                         (auto-starts stopped containers temporarily and upgrades schema)

Options for migrate-from-docker:
  --container <name>     Docker container name (default: fourth-spark-db)
  --data-dir <path>      Target Fourth Spark data directory
  --user <name>          PostgreSQL user in Docker container (default: fourth_spark)
  --db <name>            PostgreSQL database in Docker container (default: fourth_spark)
  --from-url <url>       Migrate directly from a PostgreSQL URL instead of Docker
  --json                 Emit structured NDJSON progress frames on stdout`)
      return
    default:
      console.error(`Unknown db subcommand: ${subcommand}`)
      console.error("Run 'fourth-spark db --help' for usage.")
      process.exit(1)
  }
}
