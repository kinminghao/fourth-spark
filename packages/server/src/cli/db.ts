import { type ChildProcess, spawn } from "node:child_process"
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, rmSync, statSync } from "node:fs"
import { join, resolve } from "node:path"
import postgres from "postgres"
import { type EmbeddedPostgresHandle, PG_DEFAULT_DB, PG_DEFAULT_USER, startEmbeddedPostgres } from "../db/embedded-pg"
import { DatabaseDowngradeError, redactDatabaseUrlCredentials, runMigrations } from "../db/migrate"
import { attachDesktopStdinController, type DesktopStdinController } from "../lib/desktop-protocol"
import { acquireInstanceLock, getDefaultLockPath, InstanceLockError } from "../lib/instance-lock"
import { reconfigureLogger } from "../middleware/logger"
import { getDataDir } from "./log-path"

export const DEFAULT_DOCKER_CONTAINER = "fourth-spark-db"
export const DEFAULT_DOCKER_VOLUME = "fourth-spark_pgdata"
export const DEFAULT_DOCKER_PG_IMAGE = "postgres:16-alpine"
export const MAX_DOCKER_VOLUME_NAME_LENGTH = 255
export const STAGING_MIGRATE_DB = "fourth_spark_migrate_tmp"
export const SWAP_OLD_DB = "fourth_spark_old_swap"
export const MIGRATE_EVENT_PREFIX = "__FOURTH_SPARK_MIGRATE__ "
export const MIGRATE_PROTOCOL_VERSION = 1

const VALID_DOCKER_CONTAINER_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/
const VALID_DOCKER_VOLUME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/
const LEGACY_DOCKER_VOLUME_RE = /^fourth[-_]?spark.*_pgdata$/i
const VALID_PG_IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/
const DOCKER_READY_TIMEOUT_MS = 30_000
const DOCKER_EPHEMERAL_READY_TIMEOUT_MS = 45_000
const DOCKER_RUN_EPHEMERAL_TIMEOUT_MS = 180_000
const DOCKER_EPHEMERAL_STOP_GRACE_SECONDS = "10"
const DOCKER_READY_POLL_MS = 500
const CHILD_KILL_ESCALATION_MS = 2_000

/**
 * Strict allowlist of known benign cross-version pg_restore errors.
 * Any error block NOT matching this allowlist (including COPY failed, DDL failures,
 * invalid archive, I/O or connection errors) is treated as fatal RESTORE_FAILED.
 */
const BENIGN_PG_RESTORE_ALLOWLIST: RegExp[] = [
  /unrecognized configuration parameter\s+"transaction_timeout"/i,
  /COMMENT\s+ON\s+EXTENSION\b/i,
  /must be owner of extension\b/i,
  /permission denied for (?:extension|language)\b/i,
]

const NEVER_BENIGN_PG_RESTORE_RE =
  /COPY failed|does not appear to be a valid archive|could not open input file|input file is too short|connection to server .* failed|FATAL:/i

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
  | "ABORTED"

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
  containerExplicit?: boolean
  volume?: string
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
  sourceVolume?: string
  usedEphemeralContainer?: boolean
}

export interface MigrateEventFrame {
  protocol: typeof MIGRATE_PROTOCOL_VERSION
  type: "progress" | "done" | "error"
  step?: string
  message: string
  report?: MigrationVerificationReport
  errorCode?: MigrateErrorCode
  preMigrateBackupPath?: string | null
}

export interface CommandExecResult {
  status: number | null
  stdout: string
  stderr: string
  error?: Error
  aborted?: boolean
}

export interface AsyncExecOptions {
  timeoutMs?: number
  signal?: AbortSignal
}

export interface PgRestoreStderrAnalysis {
  fatalErrors: string[]
  benignErrors: string[]
  summaryIgnoredCount: number | null
}

export interface MigrateFromDockerDeps {
  env: Record<string, string | undefined>
  stdoutWrite: (chunk: string) => void
  stderrWrite: (chunk: string) => void
  execCommandFn: (file: string, args: string[], options?: AsyncExecOptions) => Promise<CommandExecResult>
  spawnDumpToFileFn: (
    file: string,
    args: string[],
    destPath: string,
    options?: AsyncExecOptions,
  ) => Promise<CommandExecResult>
  acquireLockFn: typeof acquireInstanceLock
  startEmbeddedPgFn: typeof startEmbeddedPostgres
  runMigrationsFn: typeof runMigrations
  listTablesByUrlFn: (connectionUrl: string) => Promise<string[]>
  prepareStagingDatabaseFn: (embeddedPg: EmbeddedPostgresHandle, stagingDb: string) => Promise<string>
  swapStagingDatabaseFn: (embeddedPg: EmbeddedPostgresHandle, stagingDb: string, swapOldDb: string) => Promise<void>
  cleanupStagingDatabaseFn: (embeddedPg: EmbeddedPostgresHandle, stagingDb: string) => Promise<void>
  sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>
  nowFn: () => number
  /** Optional external AbortSignal (used by tests or programmatic callers). */
  signal?: AbortSignal
  /** Optional custom stdin stream for desktop EOF watchdog testing. */
  stdin?: NodeJS.ReadableStream
  /** Skip registering global process SIGTERM/SIGINT and default process.stdin listeners (useful in unit tests). */
  skipSignalHandlers?: boolean
}

export function redactAnyUrlCredentials(input: string): string {
  return redactDatabaseUrlCredentials(input).replace(/([a-z][a-z0-9+.-]*:\/\/[^:/@\s]+:)([^@\s]+)(@)/gi, "$1***$3")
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
      ...(typeof parsed.preMigrateBackupPath === "string" || parsed.preMigrateBackupPath === null
        ? { preMigrateBackupPath: parsed.preMigrateBackupPath }
        : {}),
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

function hasWhitespaceOrControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x20 || code === 0x7f) return true
  }
  return /\s/.test(value)
}

/**
 * Validate a Docker named volume to prevent CLI option injection (leading `-`) and
 * host bind-mount injection (path separators, `:`, whitespace, or control chars).
 */
export function assertValidDockerVolumeName(volume: string): string {
  const trimmed = volume.trim()
  if (
    !trimmed ||
    trimmed !== volume ||
    trimmed.length > MAX_DOCKER_VOLUME_NAME_LENGTH ||
    trimmed.startsWith("-") ||
    hasWhitespaceOrControlChar(volume) ||
    !VALID_DOCKER_VOLUME_RE.test(trimmed)
  ) {
    throw new MigrateError(
      "INVALID_ARGS",
      `Invalid Docker volume name "${redactAnyUrlCredentials(volume)}". Volume names must be 1-${MAX_DOCKER_VOLUME_NAME_LENGTH} chars, start with an alphanumeric character, and contain only [a-zA-Z0-9_.-].`,
    )
  }
  return trimmed
}

/**
 * Validate `--user` / `--db` arguments to prevent CLI option injection via leading `-`
 * or control characters.
 */
export function assertSafePgCliArg(flag: string, value: string): string {
  const trimmed = value.trim()
  if (!trimmed || trimmed.startsWith("-") || hasWhitespaceOrControlChar(trimmed)) {
    throw new MigrateError(
      "INVALID_ARGS",
      `Invalid ${flag} value "${redactAnyUrlCredentials(value)}": must be non-empty, must not start with "-", and must not contain whitespace or control characters.`,
    )
  }
  return trimmed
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
  let volume: string | undefined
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
    } else if (arg === "--volume" || arg.startsWith("--volume=")) {
      const { value, nextIdx } = readFlagValue(
        "--volume",
        arg.startsWith("--volume=") ? arg.slice("--volume=".length) : undefined,
        i,
      )
      volume = assertValidDockerVolumeName(value)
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
      dockerUser = assertSafePgCliArg("--user", value)
      i = nextIdx
    } else if (arg === "--db" || arg.startsWith("--db=")) {
      const { value, nextIdx } = readFlagValue(
        "--db",
        arg.startsWith("--db=") ? arg.slice("--db=".length) : undefined,
        i,
      )
      dockerDb = assertSafePgCliArg("--db", value)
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
      throw new MigrateError("INVALID_ARGS", `Unknown option for migrate-from-docker: ${redactAnyUrlCredentials(arg)}`)
    }
  }

  if (volume && fromUrl) {
    throw new MigrateError(
      "INVALID_ARGS",
      "Options --volume and --from-url cannot be used together. Choose either a Docker named volume or a PostgreSQL URL.",
    )
  }
  if (volume && containerExplicit) {
    throw new MigrateError(
      "INVALID_ARGS",
      "Options --volume and --container cannot be used together. Use --volume to export from a named volume or --container for an existing container.",
    )
  }

  const validatedContainer = !fromUrl || containerExplicit ? assertValidDockerContainerName(container) : container

  return {
    container: validatedContainer,
    ...(containerExplicit ? { containerExplicit: true } : {}),
    ...(volume ? { volume } : {}),
    dataDir,
    dockerUser,
    dockerDb,
    json,
    ...(fromUrl ? { fromUrl } : {}),
  }
}

export function buildDockerDumpArgs(container: string, user: string, db: string): string[] {
  const safeContainer = assertValidDockerContainerName(container)
  const safeUser = assertSafePgCliArg("--user", user)
  const safeDb = assertSafePgCliArg("--db", db)
  return ["exec", safeContainer, "pg_dump", "-U", safeUser, "-Fc", safeDb]
}

export function buildEphemeralVolumeRunArgs(params: {
  containerName: string
  volume: string
  user: string
  db: string
  image?: string
}): string[] {
  const safeContainer = assertValidDockerContainerName(params.containerName)
  const safeVolume = assertValidDockerVolumeName(params.volume)
  const safeUser = assertSafePgCliArg("--user", params.user)
  const safeDb = assertSafePgCliArg("--db", params.db)
  const image = params.image ?? DEFAULT_DOCKER_PG_IMAGE
  return [
    "run",
    "-d",
    "--name",
    safeContainer,
    "--label",
    "fourth-spark.ephemeral-migrate=1",
    "-e",
    `POSTGRES_USER=${safeUser}`,
    "-e",
    `POSTGRES_PASSWORD=${safeUser}`,
    "-e",
    `POSTGRES_DB=${safeDb}`,
    "-v",
    `${safeVolume}:/var/lib/postgresql/data`,
    image,
  ]
}

export function buildPgRestoreArgs(connectionUrl: string, dumpPath: string): string[] {
  return ["--no-owner", "--no-privileges", "-d", connectionUrl, dumpPath]
}

/**
 * Analyze `pg_restore` stderr output with a strict benign allowlist.
 * Every `pg_restore: error:` / `ERROR:` block must explicitly match a known benign
 * cross-version hint (e.g. `transaction_timeout` or `COMMENT ON EXTENSION`), otherwise
 * it is flagged in `fatalErrors`.
 */
export function analyzePgRestoreStderr(stderr: string): PgRestoreStderrAnalysis {
  const lines = stderr.replace(/\r\n?/g, "\n").split("\n")
  const errorBlocks: string[] = []
  let currentBlock: string[] | null = null
  let summaryIgnoredCount: number | null = null

  const flushBlock = () => {
    if (currentBlock && currentBlock.length > 0) {
      errorBlocks.push(currentBlock.join("\n"))
    }
    currentBlock = null
  }

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed) {
      flushBlock()
      continue
    }

    const summaryMatch = /^pg_restore:\s*warning:\s*errors ignored on restore:\s*(\d+)/i.exec(trimmed)
    if (summaryMatch) {
      flushBlock()
      summaryIgnoredCount = Number.parseInt(summaryMatch[1], 10)
      continue
    }

    if (/^pg_restore:\s*error:/i.test(trimmed)) {
      flushBlock()
      currentBlock = [trimmed]
      continue
    }

    if (/^(?:ERROR|FATAL):/i.test(trimmed)) {
      flushBlock()
      currentBlock = [trimmed]
      continue
    }

    if (currentBlock && /^(?:Command was:|CONTEXT:|DETAIL:|HINT:|LINE\s+\d+:|\s*\^)/i.test(trimmed)) {
      currentBlock.push(trimmed)
      continue
    }

    if (/^pg_restore:\s*warning:/i.test(trimmed)) {
      flushBlock()
      continue
    }

    // Continuation line belonging to an active error block
    if (currentBlock) {
      currentBlock.push(trimmed)
    }
  }
  flushBlock()

  const fatalErrors: string[] = []
  const benignErrors: string[] = []

  for (const block of errorBlocks) {
    const isNeverBenign = NEVER_BENIGN_PG_RESTORE_RE.test(block)
    const isAllowlisted = !isNeverBenign && BENIGN_PG_RESTORE_ALLOWLIST.some((pattern) => pattern.test(block))
    if (isAllowlisted) {
      benignErrors.push(block)
    } else {
      fatalErrors.push(block)
    }
  }

  return { fatalErrors, benignErrors, summaryIgnoredCount }
}

export function formatMigrationVerificationReport(report: MigrationVerificationReport): string {
  const lines = [
    "",
    "=== Docker -> Embedded PostgreSQL Migration Report ===",
    `  Source container:  ${report.container}`,
    ...(report.sourceVolume ? [`  Source volume:     ${report.sourceVolume}`] : []),
    `  Snapshot archive:  ${report.dumpPath}`,
    ...(report.preMigrateBackupPath ? [`  Pre-migrate backup: ${report.preMigrateBackupPath}`] : []),
    ...(report.usedEphemeralContainer
      ? ["  Container state:   exported via temporary postgres:16-alpine container (gracefully stopped & removed)"]
      : report.autoStartedContainer
        ? ["  Container state:   temporarily started for export and stopped again"]
        : []),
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

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new MigrateError("ABORTED", "数据迁移已中止")
  }
}

function terminateChildGracefully(child: ChildProcess): () => void {
  try {
    child.kill("SIGTERM")
  } catch {
    // process may have exited already
  }
  const killTimer = setTimeout(() => {
    try {
      child.kill("SIGKILL")
    } catch {
      // ignore
    }
  }, CHILD_KILL_ESCALATION_MS)
  killTimer.unref?.()
  return () => clearTimeout(killTimer)
}

export function defaultExecCommandAsync(
  file: string,
  args: string[],
  options: AsyncExecOptions = {},
): Promise<CommandExecResult> {
  const { timeoutMs = 15_000, signal } = options
  if (signal?.aborted) {
    return Promise.resolve({
      status: null,
      stdout: "",
      stderr: "",
      aborted: true,
      error: new MigrateError("ABORTED", "数据迁移已中止"),
    })
  }

  return new Promise<CommandExecResult>((resolvePromise) => {
    let settled = false
    let aborted = false
    let timedOut = false
    let stdout = ""
    let stderr = ""
    let cancelKillTimer: (() => void) | null = null

    let child: ChildProcess
    try {
      child = spawn(file, args, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      })
    } catch (err) {
      resolvePromise({
        status: null,
        stdout: "",
        stderr: "",
        error: err instanceof Error ? err : new Error(String(err)),
      })
      return
    }

    const cleanup = () => {
      clearTimeout(timeoutTimer)
      cancelKillTimer?.()
      signal?.removeEventListener("abort", onAbort)
    }

    const finish = (result: CommandExecResult) => {
      if (settled) return
      settled = true
      cleanup()
      resolvePromise(result)
    }

    const onAbort = () => {
      aborted = true
      cancelKillTimer = terminateChildGracefully(child)
    }
    signal?.addEventListener("abort", onAbort, { once: true })

    const timeoutTimer = setTimeout(() => {
      timedOut = true
      cancelKillTimer = terminateChildGracefully(child)
    }, timeoutMs)
    timeoutTimer.unref?.()

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout += typeof chunk === "string" ? chunk : chunk.toString("utf-8")
    })
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += typeof chunk === "string" ? chunk : chunk.toString("utf-8")
    })

    child.on("error", (err) => {
      finish({ status: null, stdout, stderr, error: err, aborted })
    })

    child.on("close", (code) => {
      if (aborted) {
        finish({
          status: code,
          stdout,
          stderr,
          aborted: true,
          error: new MigrateError("ABORTED", "数据迁移已中止"),
        })
        return
      }
      if (timedOut) {
        finish({
          status: code,
          stdout,
          stderr,
          error: new Error(`${file} timed out after ${timeoutMs}ms`),
        })
        return
      }
      finish({ status: code, stdout, stderr })
    })
  })
}

export function defaultSpawnDumpToFileAsync(
  file: string,
  args: string[],
  destPath: string,
  options: AsyncExecOptions = {},
): Promise<CommandExecResult> {
  const { timeoutMs = 300_000, signal } = options
  if (signal?.aborted) {
    return Promise.resolve({
      status: null,
      stdout: "",
      stderr: "",
      aborted: true,
      error: new MigrateError("ABORTED", "数据迁移已中止"),
    })
  }

  let dumpFd: number
  try {
    dumpFd = openSync(destPath, "w", 0o600)
  } catch (err) {
    return Promise.resolve({
      status: null,
      stdout: "",
      stderr: "",
      error: err instanceof Error ? err : new Error(String(err)),
    })
  }

  let fdClosed = false
  const closeDumpFd = () => {
    if (fdClosed) return
    fdClosed = true
    try {
      closeSync(dumpFd)
    } catch {
      // ignore
    }
  }

  return new Promise<CommandExecResult>((resolvePromise) => {
    let settled = false
    let aborted = false
    let timedOut = false
    let stderr = ""
    let cancelKillTimer: (() => void) | null = null

    let child: ChildProcess
    try {
      child = spawn(file, args, {
        stdio: ["ignore", dumpFd, "pipe"],
        windowsHide: true,
      })
    } catch (err) {
      closeDumpFd()
      resolvePromise({
        status: null,
        stdout: "",
        stderr: "",
        error: err instanceof Error ? err : new Error(String(err)),
      })
      return
    }

    const cleanup = () => {
      clearTimeout(timeoutTimer)
      cancelKillTimer?.()
      signal?.removeEventListener("abort", onAbort)
      closeDumpFd()
    }

    const finish = (result: CommandExecResult) => {
      if (settled) return
      settled = true
      cleanup()
      resolvePromise(result)
    }

    const onAbort = () => {
      aborted = true
      cancelKillTimer = terminateChildGracefully(child)
    }
    signal?.addEventListener("abort", onAbort, { once: true })

    const timeoutTimer = setTimeout(() => {
      timedOut = true
      cancelKillTimer = terminateChildGracefully(child)
    }, timeoutMs)
    timeoutTimer.unref?.()

    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += typeof chunk === "string" ? chunk : chunk.toString("utf-8")
    })

    child.on("error", (err) => {
      finish({ status: null, stdout: "", stderr, error: err, aborted })
    })

    child.on("close", (code) => {
      if (aborted) {
        finish({
          status: code,
          stdout: "",
          stderr,
          aborted: true,
          error: new MigrateError("ABORTED", "数据迁移已中止"),
        })
        return
      }
      if (timedOut) {
        finish({
          status: code,
          stdout: "",
          stderr,
          error: new Error(`${file} timed out after ${timeoutMs}ms`),
        })
        return
      }
      finish({ status: code, stdout: "", stderr })
    })
  })
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new MigrateError("ABORTED", "数据迁移已中止"))
  }
  return new Promise<void>((resolvePromise, rejectPromise) => {
    const onAbort = () => {
      clearTimeout(timer)
      rejectPromise(new MigrateError("ABORTED", "数据迁移已中止"))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolvePromise()
    }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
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

function extractResultDetail(res: CommandExecResult): { code?: string; message: string; stderr: string } {
  const errObj = res.error as (Error & { code?: string }) | undefined
  return {
    code: typeof errObj?.code === "string" ? errObj.code : undefined,
    message: errObj?.message ?? `exited with code ${res.status ?? "unknown"}`,
    stderr: res.stderr.trim(),
  }
}

async function inspectDockerContainerState(
  container: string,
  deps: MigrateFromDockerDeps,
  signal: AbortSignal,
): Promise<boolean> {
  const safeContainer = assertValidDockerContainerName(container)
  const res = await deps.execCommandFn("docker", ["inspect", "-f", "{{.State.Running}}", safeContainer], {
    timeoutMs: 10_000,
    signal,
  })
  if (res.aborted || signal.aborted) {
    throw new MigrateError("ABORTED", "数据迁移已中止")
  }
  if (!res.error && res.status === 0) {
    const out = res.stdout.trim()
    if (out === "true") return true
    if (out === "false") return false
    throw new MigrateError(
      "CONTAINER_START_FAILED",
      `Docker container "${safeContainer}" returned unexpected running state "${out || "unknown"}".`,
    )
  }

  const detail = extractResultDetail(res)
  if (isDockerDaemonError(detail)) {
    throw new MigrateError(
      "DOCKER_UNAVAILABLE",
      `Docker 不可用或未运行，请先启动 Docker Desktop 后重试。(${detail.stderr || detail.message})`,
      { cause: res.error },
    )
  }
  if (isContainerNotFoundError(detail)) {
    throw new MigrateError(
      "CONTAINER_NOT_FOUND",
      `未找到旧版 Docker 容器 "${safeContainer}"。请确认容器名称是否正确，或使用 --from-url 手动指定数据库地址。`,
      { cause: res.error },
    )
  }

  // Disambiguate unknown docker inspect errors by probing docker daemon health.
  const infoRes = await deps.execCommandFn("docker", ["info"], { timeoutMs: 5_000, signal })
  if (infoRes.aborted || signal.aborted) {
    throw new MigrateError("ABORTED", "数据迁移已中止")
  }
  if (infoRes.error || infoRes.status !== 0) {
    const infoDetail = extractResultDetail(infoRes)
    throw new MigrateError(
      "DOCKER_UNAVAILABLE",
      `Docker 不可用或未运行，请先启动 Docker Desktop 后重试。(${infoDetail.stderr || infoDetail.message})`,
      { cause: infoRes.error },
    )
  }

  throw new MigrateError(
    "CONTAINER_NOT_FOUND",
    `未找到旧版 Docker 容器 "${safeContainer}"：${detail.stderr || detail.message}`,
    { cause: res.error },
  )
}

export function resolveLegacyDockerVolumeFromList(volumes: string[]): string {
  const unique = Array.from(new Set(volumes.map((v) => v.trim()).filter(Boolean)))
  if (unique.includes(DEFAULT_DOCKER_VOLUME)) {
    return assertValidDockerVolumeName(DEFAULT_DOCKER_VOLUME)
  }
  const candidates = unique.filter((name) => LEGACY_DOCKER_VOLUME_RE.test(name)).sort()
  if (candidates.length === 1) {
    return assertValidDockerVolumeName(candidates[0])
  }
  if (candidates.length > 1) {
    throw new MigrateError(
      "CONTAINER_NOT_FOUND",
      `未找到旧版 Docker 容器 "${DEFAULT_DOCKER_CONTAINER}"，但检测到多个候选旧版数据卷：${candidates.join(", ")}。为避免误迁，请使用 --volume <卷名> 显式指定目标数据卷。`,
    )
  }
  throw new MigrateError(
    "CONTAINER_NOT_FOUND",
    `未找到旧版 Docker 容器 "${DEFAULT_DOCKER_CONTAINER}" 及数据卷 "${DEFAULT_DOCKER_VOLUME}"。请确认旧版容器或数据卷仍存在于本机 Docker 中，或使用 --volume <卷名> / --from-url 手动指定数据源。`,
  )
}

async function listDockerVolumes(deps: MigrateFromDockerDeps, signal: AbortSignal): Promise<string[]> {
  const res = await deps.execCommandFn("docker", ["volume", "ls", "--format", "{{.Name}}"], {
    timeoutMs: 10_000,
    signal,
  })
  if (res.aborted || signal.aborted) {
    throw new MigrateError("ABORTED", "数据迁移已中止")
  }
  if (res.error || res.status !== 0) {
    const detail = extractResultDetail(res)
    if (isDockerDaemonError(detail)) {
      throw new MigrateError(
        "DOCKER_UNAVAILABLE",
        `Docker 不可用或未运行，请先启动 Docker Desktop 后重试。(${detail.stderr || detail.message})`,
        { cause: res.error },
      )
    }
    // Disambiguate unknown docker volume ls errors by probing docker daemon health.
    const infoRes = await deps.execCommandFn("docker", ["info"], { timeoutMs: 5_000, signal })
    if (infoRes.aborted || signal.aborted) {
      throw new MigrateError("ABORTED", "数据迁移已中止")
    }
    if (infoRes.error || infoRes.status !== 0) {
      const infoDetail = extractResultDetail(infoRes)
      throw new MigrateError(
        "DOCKER_UNAVAILABLE",
        `Docker 不可用或未运行，请先启动 Docker Desktop 后重试。(${infoDetail.stderr || infoDetail.message})`,
        { cause: infoRes.error },
      )
    }
    throw new MigrateError("CONTAINER_NOT_FOUND", `无法扫描本机 Docker 数据卷：${detail.stderr || detail.message}`, {
      cause: res.error,
    })
  }
  return res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
}

async function waitForDockerPostgresReady(
  container: string,
  user: string,
  db: string,
  deps: MigrateFromDockerDeps,
  signal: AbortSignal,
  timeoutMs = DOCKER_READY_TIMEOUT_MS,
  contextLabel = `已临时启动 Docker 容器 "${container}"`,
): Promise<void> {
  const safeContainer = assertValidDockerContainerName(container)
  const safeUser = assertSafePgCliArg("--user", user)
  const safeDb = assertSafePgCliArg("--db", db)

  const deadline = deps.nowFn() + timeoutMs
  let lastDetail = ""
  while (true) {
    throwIfAborted(signal)
    const readyRes = await deps.execCommandFn(
      "docker",
      ["exec", safeContainer, "pg_isready", "-U", safeUser, "-d", safeDb],
      { timeoutMs: 5_000, signal },
    )
    if (readyRes.aborted || signal.aborted) {
      throw new MigrateError("ABORTED", "数据迁移已中止")
    }
    if (!readyRes.error && readyRes.status === 0) {
      return
    }
    const detail = extractResultDetail(readyRes)
    lastDetail = detail.stderr || detail.message

    if (deps.nowFn() >= deadline) {
      throw new MigrateError(
        "CONTAINER_START_FAILED",
        `${contextLabel}，但 PostgreSQL 在 ${Math.round(timeoutMs / 1000)} 秒内未就绪：${lastDetail || "pg_isready timeout"}`,
      )
    }
    await deps.sleepFn(DOCKER_READY_POLL_MS, signal)
  }
}

async function startStoppedDockerContainer(
  container: string,
  user: string,
  db: string,
  deps: MigrateFromDockerDeps,
  signal: AbortSignal,
  onStarted: () => void,
): Promise<void> {
  const safeContainer = assertValidDockerContainerName(container)
  const safeUser = assertSafePgCliArg("--user", user)
  const safeDb = assertSafePgCliArg("--db", db)

  const startRes = await deps.execCommandFn("docker", ["start", safeContainer], { timeoutMs: 30_000, signal })
  if (startRes.aborted || signal.aborted) {
    throw new MigrateError("ABORTED", "数据迁移已中止")
  }
  if (startRes.error || startRes.status !== 0) {
    const detail = extractResultDetail(startRes)
    throw new MigrateError(
      "CONTAINER_START_FAILED",
      `无法临时启动旧版 Docker 容器 "${safeContainer}"：${detail.stderr || detail.message}`,
      { cause: startRes.error },
    )
  }

  // Record immediately after docker start succeeded so finally ALWAYS restores container to stopped.
  onStarted()

  await waitForDockerPostgresReady(
    safeContainer,
    safeUser,
    safeDb,
    deps,
    signal,
    DOCKER_READY_TIMEOUT_MS,
    `已临时启动 Docker 容器 "${safeContainer}"`,
  )
}

async function startEphemeralVolumeContainer(
  ephemeralContainerName: string,
  volume: string,
  user: string,
  db: string,
  deps: MigrateFromDockerDeps,
  signal: AbortSignal,
  onBeforeRun: () => void,
): Promise<void> {
  const safeContainer = assertValidDockerContainerName(ephemeralContainerName)
  const safeVolume = assertValidDockerVolumeName(volume)
  const runArgs = buildEphemeralVolumeRunArgs({
    containerName: safeContainer,
    volume: safeVolume,
    user,
    db,
  })

  throwIfAborted(signal)
  // Record BEFORE spawning `docker run` so even an abort/timeout right after container creation
  // triggers guaranteed cleanup in finally.
  onBeforeRun()

  const runRes = await deps.execCommandFn("docker", runArgs, {
    timeoutMs: DOCKER_RUN_EPHEMERAL_TIMEOUT_MS,
    signal,
  })
  if (runRes.aborted || signal.aborted) {
    throw new MigrateError("ABORTED", "数据迁移已中止")
  }
  if (runRes.error || runRes.status !== 0) {
    const detail = extractResultDetail(runRes)
    if (isDockerDaemonError(detail)) {
      throw new MigrateError(
        "DOCKER_UNAVAILABLE",
        `Docker 不可用或未运行，请先启动 Docker Desktop 后重试。(${detail.stderr || detail.message})`,
        { cause: runRes.error },
      )
    }
    throw new MigrateError(
      "CONTAINER_START_FAILED",
      `无法使用旧版数据卷 "${safeVolume}" 启动临时 PostgreSQL 16 容器：${detail.stderr || detail.message}`,
      { cause: runRes.error },
    )
  }

  await waitForDockerPostgresReady(
    safeContainer,
    user,
    db,
    deps,
    signal,
    DOCKER_EPHEMERAL_READY_TIMEOUT_MS,
    `已使用数据卷 "${safeVolume}" 启动临时 PostgreSQL 16 容器 "${safeContainer}"`,
  )
}

async function cleanupEphemeralDockerContainer(
  containerName: string,
  jsonMode: boolean,
  deps: MigrateFromDockerDeps,
  emitProgress: (jsonMode: boolean, step: string, message: string) => void,
): Promise<void> {
  const safeContainer = assertValidDockerContainerName(containerName)
  emitProgress(
    jsonMode,
    "docker_ephemeral_cleanup",
    `正在优雅停止并清理临时 PostgreSQL 容器 "${safeContainer}"（保留原数据卷）...`,
  )

  // Step 1: Graceful fast shutdown (10s) so PostgreSQL writes a clean checkpoint to the volume.
  // Run WITHOUT the aborted signal so cleanup always completes even on interruption.
  const stopRes = await deps
    .execCommandFn("docker", ["stop", "-t", DOCKER_EPHEMERAL_STOP_GRACE_SECONDS, safeContainer], {
      timeoutMs: 25_000,
    })
    .catch((stopErr) => ({
      status: null,
      stdout: "",
      stderr: stopErr instanceof Error ? stopErr.message : String(stopErr),
      error: stopErr instanceof Error ? stopErr : new Error(String(stopErr)),
    }))
  if (stopRes.error || stopRes.status !== 0) {
    const detail = extractResultDetail(stopRes)
    if (!isContainerNotFoundError(detail)) {
      deps.stderrWrite(
        `Warning: failed to stop temporary Docker container "${safeContainer}": ${detail.stderr || detail.message}\n`,
      )
    }
  }

  // Step 2: Remove ONLY the temporary container shell (NEVER pass -v so the named volume stays intact!).
  const rmRes = await deps
    .execCommandFn("docker", ["rm", "-f", safeContainer], { timeoutMs: 15_000 })
    .catch((rmErr) => ({
      status: null,
      stdout: "",
      stderr: rmErr instanceof Error ? rmErr.message : String(rmErr),
      error: rmErr instanceof Error ? rmErr : new Error(String(rmErr)),
    }))
  if (rmRes.error || rmRes.status !== 0) {
    const detail = extractResultDetail(rmRes)
    if (!isContainerNotFoundError(detail)) {
      deps.stderrWrite(
        `Warning: failed to remove temporary Docker container "${safeContainer}": ${detail.stderr || detail.message}\n`,
      )
    }
  }
}

async function listDockerPublicTables(
  container: string,
  user: string,
  db: string,
  deps: MigrateFromDockerDeps,
  signal: AbortSignal,
): Promise<string[]> {
  const safeContainer = assertValidDockerContainerName(container)
  const safeUser = assertSafePgCliArg("--user", user)
  const safeDb = assertSafePgCliArg("--db", db)

  const res = await deps.execCommandFn(
    "docker",
    [
      "exec",
      safeContainer,
      "psql",
      "-U",
      safeUser,
      "-d",
      safeDb,
      "-tAc",
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
    ],
    { timeoutMs: 15_000, signal },
  )
  if (res.aborted || signal.aborted) {
    throw new MigrateError("ABORTED", "数据迁移已中止")
  }
  if (res.error || res.status !== 0) {
    const detail = extractResultDetail(res)
    throw new MigrateError(
      "DUMP_FAILED",
      `无法读取 Docker 容器 "${safeContainer}" 中的表列表：${detail.stderr || detail.message}`,
      { cause: res.error },
    )
  }
  const out = res.stdout.trim()
  return out ? out.split(/\r?\n/).filter(Boolean) : []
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

function buildDatabaseUrlForDb(baseConnectionUrl: string, dbName: string): string {
  const url = new URL(baseConnectionUrl)
  url.pathname = `/${dbName}`
  return url.toString()
}

function assertValidPgIdentifier(name: string, label: string): string {
  if (!VALID_PG_IDENTIFIER_RE.test(name)) {
    throw new MigrateError("RESTORE_FAILED", `Invalid ${label} PostgreSQL database identifier "${name}".`)
  }
  return name
}

async function prepareStagingDatabase(embeddedPg: EmbeddedPostgresHandle, stagingDb: string): Promise<string> {
  const safeStaging = assertValidPgIdentifier(stagingDb, "staging")
  const maintUrl = buildDatabaseUrlForDb(embeddedPg.connectionUrl, "postgres")
  const client = postgres(maintUrl, { max: 1, connect_timeout: 5 })
  try {
    await client`
      SELECT pg_terminate_backend(pid)
      FROM pg_stat_activity
      WHERE datname = ${safeStaging} AND pid <> pg_backend_pid()
    `
    await client.unsafe(`DROP DATABASE IF EXISTS "${safeStaging}"`)
    await client.unsafe(`CREATE DATABASE "${safeStaging}"`)
    return buildDatabaseUrlForDb(embeddedPg.connectionUrl, safeStaging)
  } finally {
    await client.end({ timeout: 2 }).catch(() => undefined)
  }
}

async function cleanupStagingDatabase(embeddedPg: EmbeddedPostgresHandle, stagingDb: string): Promise<void> {
  const safeStaging = assertValidPgIdentifier(stagingDb, "staging")
  const maintUrl = buildDatabaseUrlForDb(embeddedPg.connectionUrl, "postgres")
  const client = postgres(maintUrl, { max: 1, connect_timeout: 5 })
  try {
    await client`
      SELECT pg_terminate_backend(pid)
      FROM pg_stat_activity
      WHERE datname = ${safeStaging} AND pid <> pg_backend_pid()
    `
    await client.unsafe(`DROP DATABASE IF EXISTS "${safeStaging}"`)
  } finally {
    await client.end({ timeout: 2 }).catch(() => undefined)
  }
}

async function swapStagingDatabase(
  embeddedPg: EmbeddedPostgresHandle,
  stagingDb: string,
  swapOldDb: string,
): Promise<void> {
  const targetDb = assertValidPgIdentifier(embeddedPg.database || PG_DEFAULT_DB, "target")
  const safeStaging = assertValidPgIdentifier(stagingDb, "staging")
  const safeSwapOld = assertValidPgIdentifier(swapOldDb, "swap")

  const maintUrl = buildDatabaseUrlForDb(embeddedPg.connectionUrl, "postgres")
  const client = postgres(maintUrl, { max: 1, connect_timeout: 5 })
  try {
    await client`
      SELECT pg_terminate_backend(pid)
      FROM pg_stat_activity
      WHERE datname IN (${targetDb}, ${safeStaging}, ${safeSwapOld})
        AND pid <> pg_backend_pid()
    `
    await client.unsafe(`DROP DATABASE IF EXISTS "${safeSwapOld}"`)

    const existingTarget = await client<{ exists: number }[]>`
      SELECT 1 AS exists FROM pg_database WHERE datname = ${targetDb}
    `
    const hadTarget = existingTarget.length > 0

    if (hadTarget) {
      await client.unsafe(`ALTER DATABASE "${targetDb}" RENAME TO "${safeSwapOld}"`)
    }

    try {
      await client.unsafe(`ALTER DATABASE "${safeStaging}" RENAME TO "${targetDb}"`)
    } catch (renameErr) {
      if (hadTarget) {
        await client.unsafe(`ALTER DATABASE "${safeSwapOld}" RENAME TO "${targetDb}"`).catch(() => undefined)
      }
      throw renameErr
    }

    await client.unsafe(`DROP DATABASE IF EXISTS "${safeSwapOld}"`).catch(() => undefined)
  } finally {
    await client.end({ timeout: 2 }).catch(() => undefined)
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
    execCommandFn: defaultExecCommandAsync,
    spawnDumpToFileFn: defaultSpawnDumpToFileAsync,
    acquireLockFn: acquireInstanceLock,
    startEmbeddedPgFn: startEmbeddedPostgres,
    runMigrationsFn: runMigrations,
    listTablesByUrlFn: listTablesByUrl,
    prepareStagingDatabaseFn: prepareStagingDatabase,
    swapStagingDatabaseFn: swapStagingDatabase,
    cleanupStagingDatabaseFn: cleanupStagingDatabase,
    sleepFn: abortableSleep,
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
  if (err && typeof err === "object" && "code" in err && (err as { code?: unknown }).code === "START_ABORTED") {
    return "ABORTED"
  }
  return "MIGRATION_FAILED"
}

async function runDumpToFileOrThrow(
  file: string,
  args: string[],
  destPath: string,
  errorCode: MigrateErrorCode,
  label: string,
  deps: MigrateFromDockerDeps,
  signal: AbortSignal,
): Promise<void> {
  const dumpResult = await deps.spawnDumpToFileFn(file, args, destPath, { timeoutMs: 300_000, signal })
  if (dumpResult.aborted || signal.aborted) {
    rmSync(destPath, { force: true })
    throw new MigrateError("ABORTED", "数据迁移已中止")
  }
  if (dumpResult.error) {
    rmSync(destPath, { force: true })
    throw new MigrateError(
      errorCode,
      `Failed to execute ${label}: ${redactAnyUrlCredentials(dumpResult.error.message)}`,
      { cause: dumpResult.error },
    )
  }
  if (dumpResult.status !== 0) {
    rmSync(destPath, { force: true })
    const stderr = redactAnyUrlCredentials(dumpResult.stderr.trim())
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

  // P2-1: Prevent pino-pretty from ever writing to stdout when --json is enabled (even with LOG_PRETTY=1).
  const prevManagedEnv = process.env.FOURTH_SPARK_MANAGED_BY_DESKTOP
  let reconfiguredLoggerForJson = false
  if (requestedJson && process.env.FOURTH_SPARK_MANAGED_BY_DESKTOP !== "1") {
    process.env.FOURTH_SPARK_MANAGED_BY_DESKTOP = "1"
    reconfigureLogger()
    reconfiguredLoggerForJson = true
  }

  // P0-1: Unified AbortController triggered by external signal, SIGTERM/SIGINT, or desktop stdin EOF.
  const abortController = new AbortController()
  const onExternalAbort = () => {
    abortController.abort(new MigrateError("ABORTED", "数据迁移已中止"))
  }
  if (deps.signal) {
    if (deps.signal.aborted) {
      onExternalAbort()
    } else {
      deps.signal.addEventListener("abort", onExternalAbort, { once: true })
    }
  }

  let onSigTerm: (() => void) | null = null
  let onSigInt: (() => void) | null = null
  let stdinController: DesktopStdinController | null = null

  if (!deps.skipSignalHandlers) {
    onSigTerm = () => abortController.abort(new MigrateError("ABORTED", "收到 SIGTERM，正在中止数据迁移..."))
    onSigInt = () => abortController.abort(new MigrateError("ABORTED", "收到 SIGINT，正在中止数据迁移..."))
    process.on("SIGTERM", onSigTerm)
    process.on("SIGINT", onSigInt)
  }

  const managedByDesktop = requestedJson || deps.env.FOURTH_SPARK_MANAGED_BY_DESKTOP === "1"
  if (managedByDesktop && (deps.stdin || !deps.skipSignalHandlers)) {
    stdinController = attachDesktopStdinController({
      stdin: deps.stdin,
      onShutdown: () => {
        abortController.abort(new MigrateError("ABORTED", "宿主连接已断开，正在安全清理迁移现场..."))
      },
    })
  }

  const emitProgress = (jsonMode: boolean, step: string, message: string) => {
    if (jsonMode) {
      deps.stdoutWrite(formatMigrateEventLine({ type: "progress", step, message }))
    } else {
      deps.stdoutWrite(`→ ${message}\n`)
    }
  }

  let jsonMode = requestedJson
  let preMigrateBackupPath: string | null = null

  try {
    throwIfAborted(abortController.signal)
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
    let sourceVolume: string | undefined
    let activeDockerContainer = opts.container

    // Step 1 (Docker mode): Verify Docker availability & container/volume existence before acquiring lock
    if (!opts.fromUrl) {
      if (opts.volume) {
        const safeVolume = assertValidDockerVolumeName(opts.volume)
        emitProgress(jsonMode, "docker_check", `正在检查指定的 Docker 数据卷 "${safeVolume}"...`)
        const volumes = await listDockerVolumes(deps, abortController.signal)
        if (!volumes.includes(safeVolume)) {
          throw new MigrateError(
            "CONTAINER_NOT_FOUND",
            `未找到指定的 Docker 数据卷 "${safeVolume}"。请运行 "docker volume ls" 确认卷名后重试。`,
          )
        }
        sourceVolume = safeVolume
      } else {
        emitProgress(jsonMode, "docker_check", `正在检查旧版 Docker 容器 "${opts.container}"...`)
        try {
          containerWasRunning = await inspectDockerContainerState(opts.container, deps, abortController.signal)
        } catch (err) {
          const canFallbackToVolume =
            err instanceof MigrateError &&
            err.code === "CONTAINER_NOT_FOUND" &&
            !opts.containerExplicit &&
            opts.container === DEFAULT_DOCKER_CONTAINER
          if (!canFallbackToVolume) {
            throw err
          }
          emitProgress(jsonMode, "docker_volume_scan", `未找到容器 "${opts.container}"，正在扫描旧版 Docker 数据卷...`)
          const volumes = await listDockerVolumes(deps, abortController.signal)
          sourceVolume = resolveLegacyDockerVolumeFromList(volumes)
        }
      }
    }

    throwIfAborted(abortController.signal)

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
    let stagingDbCreated = false
    let swappedToTarget = false
    try {
      // Step 2 (Docker mode): Export from Docker (container or ephemeral volume fallback)
      if (!opts.fromUrl) {
        let ephemeralContainerToCleanup: string | null = null
        try {
          if (sourceVolume) {
            const ephemeralContainerName = assertValidDockerContainerName(
              `fourth-spark-migrate-tmp-${process.pid}-${deps.nowFn()}`,
            )
            emitProgress(
              jsonMode,
              "docker_volume_fallback",
              opts.volume
                ? `正在使用指定 Docker 数据卷 "${sourceVolume}" 启动临时 PostgreSQL 16 容器导出数据...`
                : `未找到容器 "${opts.container}"，检测到旧版 Docker 数据卷 "${sourceVolume}"，正在启动临时 PostgreSQL 16 容器导出数据...`,
            )
            await startEphemeralVolumeContainer(
              ephemeralContainerName,
              sourceVolume,
              opts.dockerUser,
              opts.dockerDb,
              deps,
              abortController.signal,
              () => {
                ephemeralContainerToCleanup = ephemeralContainerName
              },
            )
            activeDockerContainer = ephemeralContainerName
          } else if (!containerWasRunning) {
            emitProgress(
              jsonMode,
              "docker_start",
              `检测到旧版容器 "${opts.container}" 已停止，正在临时启动以导出数据...`,
            )
            await startStoppedDockerContainer(
              opts.container,
              opts.dockerUser,
              opts.dockerDb,
              deps,
              abortController.signal,
              () => {
                startedContainerByUs = true
              },
            )
          }

          sourceTables = await listDockerPublicTables(
            activeDockerContainer,
            opts.dockerUser,
            opts.dockerDb,
            deps,
            abortController.signal,
          )
          emitProgress(
            jsonMode,
            "docker_dump",
            sourceVolume
              ? `已发现 ${sourceTables.length} 张旧版数据表，正在从数据卷 "${sourceVolume}" 导出快照...`
              : `已发现 ${sourceTables.length} 张旧版数据表，正在从容器 "${activeDockerContainer}" 导出快照...`,
          )

          const dumpArgs = buildDockerDumpArgs(activeDockerContainer, opts.dockerUser, opts.dockerDb)
          await runDumpToFileOrThrow(
            "docker",
            dumpArgs,
            dumpPath,
            "DUMP_FAILED",
            "docker exec pg_dump",
            deps,
            abortController.signal,
          )
        } finally {
          if (ephemeralContainerToCleanup) {
            await cleanupEphemeralDockerContainer(ephemeralContainerToCleanup, jsonMode, deps, emitProgress)
          } else if (startedContainerByUs) {
            emitProgress(jsonMode, "docker_stop", `正在将临时启动的容器 "${opts.container}" 恢复为停止状态...`)
            // Run docker stop WITHOUT the aborted signal so cleanup always completes even on interruption!
            const stopRes = await deps
              .execCommandFn("docker", ["stop", opts.container], { timeoutMs: 30_000 })
              .catch((stopErr) => ({
                status: null,
                stdout: "",
                stderr: stopErr instanceof Error ? stopErr.message : String(stopErr),
                error: stopErr instanceof Error ? stopErr : new Error(String(stopErr)),
              }))
            if (stopRes.error || stopRes.status !== 0) {
              const detail = extractResultDetail(stopRes)
              deps.stderrWrite(
                `Warning: failed to stop temporarily started Docker container "${opts.container}": ${detail.stderr || detail.message}\n`,
              )
            }
          }
        }
      }

      throwIfAborted(abortController.signal)

      // Step 3: Start embedded PostgreSQL 16 (propagating abort signal!)
      emitProgress(jsonMode, "pg_start", "正在启动内置嵌入式 PostgreSQL 16...")
      embeddedPg = await deps.startEmbeddedPgFn({
        dataDir: opts.dataDir,
        env: deps.env,
        signal: abortController.signal,
        onProgress: (ev) => {
          if (ev.phase === "pg_download" && ev.progress !== undefined && ev.progress % 20 === 0) {
            emitProgress(jsonMode, "pg_download", `${ev.message} (${ev.progress}%)`)
          } else if (ev.phase !== "pg_download") {
            emitProgress(jsonMode, "pg_start", ev.message)
          }
        },
      })

      throwIfAborted(abortController.signal)

      // Step 2 (--from-url mode): Stream export from external URL using embedded pg_dump
      if (opts.fromUrl) {
        const redactedSource = redactAnyUrlCredentials(opts.fromUrl)
        emitProgress(jsonMode, "url_inspect", `正在连接源数据库 (${redactedSource}) 并读取表清单...`)
        try {
          sourceTables = await deps.listTablesByUrlFn(opts.fromUrl)
        } catch (err) {
          const msg = redactAnyUrlCredentials(err instanceof Error ? err.message : String(err))
          throw new MigrateError("DUMP_FAILED", `无法连接源数据库 (${redactedSource})：${msg}`, { cause: err })
        }

        emitProgress(jsonMode, "url_dump", `已发现 ${sourceTables.length} 张源数据表，正在导出快照...`)
        const pgDumpBin = join(embeddedPg.binDir, "pg_dump")
        await runDumpToFileOrThrow(
          pgDumpBin,
          ["-Fc", opts.fromUrl],
          dumpPath,
          "DUMP_FAILED",
          "pg_dump",
          deps,
          abortController.signal,
        )
      }

      throwIfAborted(abortController.signal)

      // Step 4: Backup current embedded database before staging & swap
      const existingTargetTables = await deps.listTablesByUrlFn(embeddedPg.connectionUrl)
      if (existingTargetTables.length > 0) {
        emitProgress(
          jsonMode,
          "backup_current",
          `检测到当前内置数据库已有 ${existingTargetTables.length} 张表，正在自动留底备份...`,
        )
        const backupPath = join(backupsDir, `pre-docker-migrate-${timestamp}.dump`)
        const pgDumpBin = join(embeddedPg.binDir, "pg_dump")
        await runDumpToFileOrThrow(
          pgDumpBin,
          ["-Fc", embeddedPg.connectionUrl],
          backupPath,
          "RESTORE_FAILED",
          "pre-migrate pg_dump",
          deps,
          abortController.signal,
        )
        preMigrateBackupPath = backupPath
      }

      throwIfAborted(abortController.signal)

      // Step 5 (P1-1): Prepare isolated staging database so existing fourth_spark is NEVER modified until verification passes!
      emitProgress(jsonMode, "prepare_staging", `正在创建隔离暂存库 "${STAGING_MIGRATE_DB}" 以安全还原旧版数据...`)
      let stagingUrl: string
      try {
        stagingUrl = await deps.prepareStagingDatabaseFn(embeddedPg, STAGING_MIGRATE_DB)
        stagingDbCreated = true
      } catch (err) {
        const msg = redactAnyUrlCredentials(err instanceof Error ? err.message : String(err))
        throw new MigrateError("RESTORE_FAILED", `创建隔离暂存库失败：${msg}`, { cause: err })
      }

      throwIfAborted(abortController.signal)

      // Step 6 (P0-2): Restore dump into staging database and enforce strict benign allowlist on pg_restore stderr
      emitProgress(jsonMode, "pg_restore", "正在将旧版数据快照导入暂存数据库...")
      const pgRestoreBin = join(embeddedPg.binDir, "pg_restore")
      const restoreArgs = buildPgRestoreArgs(stagingUrl, dumpPath)
      const restoreResult = await deps.execCommandFn(pgRestoreBin, restoreArgs, {
        timeoutMs: 300_000,
        signal: abortController.signal,
      })
      if (restoreResult.aborted || abortController.signal.aborted) {
        throw new MigrateError("ABORTED", "数据迁移已中止")
      }
      if (restoreResult.error) {
        throw new MigrateError(
          "RESTORE_FAILED",
          `Failed to execute pg_restore: ${redactAnyUrlCredentials(restoreResult.error.message)}`,
          { cause: restoreResult.error },
        )
      }

      const restoreStderr = redactAnyUrlCredentials(restoreResult.stderr.trim())
      const stderrAnalysis = analyzePgRestoreStderr(restoreStderr)
      if (restoreStderr) {
        deps.stderrWrite(`pg_restore output (exit ${restoreResult.status}):\n${restoreStderr}\n`)
      }

      if (stderrAnalysis.fatalErrors.length > 0) {
        throw new MigrateError(
          "RESTORE_FAILED",
          `pg_restore failed with ${stderrAnalysis.fatalErrors.length} fatal error(s):\n${stderrAnalysis.fatalErrors.slice(0, 5).join("\n")}`,
        )
      }
      if (restoreResult.status !== 0 && stderrAnalysis.benignErrors.length === 0) {
        throw new MigrateError(
          "RESTORE_FAILED",
          `pg_restore exited with code ${restoreResult.status}${restoreStderr ? `: ${restoreStderr}` : ""}`,
        )
      }

      throwIfAborted(abortController.signal)

      // Step 7: Automatically apply pending Drizzle schema migrations on the staging database
      emitProgress(jsonMode, "schema_migrate", "正在暂存库中自动升级数据库表结构至当前最新版本...")
      let migrationsApplied: boolean
      try {
        migrationsApplied = await deps.runMigrationsFn(stagingUrl, {
          pgBinDir: embeddedPg.binDir,
          dataDir: opts.dataDir,
          env: deps.env,
          skipBackup: true,
        })
      } catch (err) {
        if (err instanceof DatabaseDowngradeError) {
          throw err
        }
        const msg = redactAnyUrlCredentials(err instanceof Error ? err.message : String(err))
        throw new MigrateError("MIGRATION_FAILED", `自动升级数据库表结构失败：${msg}`, { cause: err })
      }

      throwIfAborted(abortController.signal)

      // Step 8: Per-table verification on staging DB BEFORE touching production fourth_spark DB
      emitProgress(jsonMode, "verify", "正在校验暂存库的数据表完整性...")
      const targetTables = await deps.listTablesByUrlFn(stagingUrl)
      const targetSet = new Set(targetTables)
      const missingTables = sourceTables.filter((t) => !targetSet.has(t))

      const report: MigrationVerificationReport = {
        container: opts.fromUrl ? redactAnyUrlCredentials(opts.fromUrl) : activeDockerContainer,
        dumpPath,
        sourceTables,
        targetTables,
        missingTables,
        preMigrateBackupPath,
        autoStartedContainer: startedContainerByUs,
        migrationsApplied,
        ...(sourceVolume ? { sourceVolume, usedEphemeralContainer: true } : {}),
      }

      if (missingTables.length > 0) {
        if (!jsonMode) {
          deps.stdoutWrite(`${formatMigrationVerificationReport(report)}\n`)
        }
        throw new MigrateError(
          "VERIFICATION_FAILED",
          `Migration verification failed: ${missingTables.length} table(s) missing in staging PostgreSQL (${missingTables.join(", ")}). Check pg_restore warnings above.`,
        )
      }

      throwIfAborted(abortController.signal)

      // Step 9 (P1-1): Atomically swap verified staging DB into target fourth_spark DB
      emitProgress(jsonMode, "swap_db", "校验全部通过，正在原子切换至新数据库...")
      try {
        await deps.swapStagingDatabaseFn(embeddedPg, STAGING_MIGRATE_DB, SWAP_OLD_DB)
        swappedToTarget = true
      } catch (err) {
        const msg = redactAnyUrlCredentials(err instanceof Error ? err.message : String(err))
        throw new MigrateError("RESTORE_FAILED", `原子切换目标数据库失败：${msg}`, { cause: err })
      }

      if (!jsonMode) {
        deps.stdoutWrite(`${formatMigrationVerificationReport(report)}\n`)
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
        if (stagingDbCreated && !swappedToTarget) {
          await deps.cleanupStagingDatabaseFn(embeddedPg, STAGING_MIGRATE_DB).catch((cleanErr) => {
            const msg = cleanErr instanceof Error ? cleanErr.message : String(cleanErr)
            deps.stderrWrite(`Warning: failed to cleanup staging database "${STAGING_MIGRATE_DB}": ${msg}\n`)
          })
        }
        await embeddedPg.stop().catch(() => undefined)
      }
      await lock.release().catch(() => undefined)
    }
  } catch (err) {
    const errorCode = classifyMigrateErrorCode(err)
    const rawMessage = err instanceof Error ? err.message : String(err)
    const backupNote = preMigrateBackupPath ? `（当前内置库未被覆盖，迁移前留底备份位置：${preMigrateBackupPath}）` : ""
    const enrichedMessage =
      backupNote && !rawMessage.includes(preMigrateBackupPath ?? "")
        ? `${redactAnyUrlCredentials(rawMessage)} ${backupNote}`
        : redactAnyUrlCredentials(rawMessage)

    if (jsonMode) {
      deps.stdoutWrite(
        formatMigrateEventLine({
          type: "error",
          errorCode,
          message: enrichedMessage,
          ...(preMigrateBackupPath ? { preMigrateBackupPath } : {}),
        }),
      )
    }

    if (err instanceof DatabaseDowngradeError) {
      throw err
    }
    if (err instanceof MigrateError) {
      if (enrichedMessage !== err.message) {
        throw new MigrateError(err.code, enrichedMessage, { cause: err })
      }
      throw err
    }
    throw err
  } finally {
    stdinController?.detach()
    if (onSigTerm) process.off("SIGTERM", onSigTerm)
    if (onSigInt) process.off("SIGINT", onSigInt)
    deps.signal?.removeEventListener("abort", onExternalAbort)
    if (reconfiguredLoggerForJson) {
      if (prevManagedEnv === undefined) {
        delete process.env.FOURTH_SPARK_MANAGED_BY_DESKTOP
      } else {
        process.env.FOURTH_SPARK_MANAGED_BY_DESKTOP = prevManagedEnv
      }
      reconfigureLogger()
    }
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
                         or preserved volume (fourth-spark_pgdata) into embedded
                         PostgreSQL 16 without removing Docker volumes
                         (auto-starts stopped containers or ephemeral postgres:16-alpine)

Options for migrate-from-docker:
  --container <name>     Docker container name (default: fourth-spark-db)
  --volume <name>        Docker named volume to export via temporary postgres:16-alpine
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
