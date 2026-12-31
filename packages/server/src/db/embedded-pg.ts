import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs"
import { createServer } from "node:net"
import { dirname, join, resolve } from "node:path"
import postgres from "postgres"
import { getDataDir, getLogDir } from "../cli/log-path"
import { logger } from "../middleware/logger"

export const EMBEDDED_PG_VERSION = "16.16.0"
export const DEFAULT_PG_MIRROR = "https://github.com/theseus-rs/postgresql-binaries/releases/download"
export const PG_DEFAULT_USER = "fourth_spark"
export const PG_DEFAULT_DB = "fourth_spark"

const MIN_GLIBC_MAJOR = 2
const MIN_GLIBC_MINOR = 36
const DEFAULT_READY_TIMEOUT_MS = 30_000
const DEFAULT_FAST_SHUTDOWN_TIMEOUT_MS = 15_000
const DEFAULT_IMMEDIATE_SHUTDOWN_TIMEOUT_MS = 5_000

export type EmbeddedPgTarget =
  | "aarch64-apple-darwin"
  | "x86_64-apple-darwin"
  | "x86_64-unknown-linux-gnu"
  | "aarch64-unknown-linux-gnu"
  | "x86_64-unknown-linux-musl"
  | "aarch64-unknown-linux-musl"

/**
 * Verified official SHA-256 checksums for theseus-rs/postgresql-binaries@16.16.0.
 */
export const EMBEDDED_PG_CHECKSUMS: Record<EmbeddedPgTarget, string> = {
  "aarch64-apple-darwin": "b7f002d554cd8a916d189e24b8f885d088b7909bb6d2de092f82c10274cb8251",
  "x86_64-apple-darwin": "6bcc3f98c76fdb4b52bf4e59781308ea996058941566579a0961b3a25626b6bb",
  "x86_64-unknown-linux-gnu": "f668fbc685cdcb71d6a82f57035bed7d97b059e2d8a1d3adf317ec36c5e861d2",
  "aarch64-unknown-linux-gnu": "05f13472e1da9df11e801fc7b1ad92408ba02fb6af7f7cbaffd346934a5e5b0a",
  "x86_64-unknown-linux-musl": "013aa34f51d305392a645c5ae0d8c0dfd5a3aef028d29faa01ee6825b503c57d",
  "aarch64-unknown-linux-musl": "597ace415c919ddd32af353b9f8e0391bb1d7e0e0fba244dcdfe72b1c842d484",
}

export type EmbeddedPgErrorCode =
  | "ROOT_NOT_ALLOWED"
  | "UNSUPPORTED_PLATFORM"
  | "DOWNLOAD_FAILED"
  | "CHECKSUM_MISMATCH"
  | "BINARY_INCOMPATIBLE"
  | "INVALID_BIN_DIR"
  | "INITDB_FAILED"
  | "PGDATA_LOCKED"
  | "START_TIMEOUT"
  | "START_FAILED"
  | "START_ABORTED"

export class EmbeddedPgError extends Error {
  readonly code: EmbeddedPgErrorCode

  constructor(code: EmbeddedPgErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "EmbeddedPgError"
    this.code = code
  }
}

export interface LinuxAbiInfo {
  isMusl: boolean
  glibcVersion: { major: number; minor: number } | null
}

export interface EmbeddedPgProgressEvent {
  phase: "pg_download" | "pg_extract" | "pg_initdb" | "pg_start" | "pg_ready"
  message: string
  progress?: number
  downloadedBytes?: number
  totalBytes?: number
}

export interface StartEmbeddedPostgresOptions {
  dataDir?: string
  env?: Record<string, string | undefined>
  port?: number
  readyTimeoutMs?: number
  fastShutdownTimeoutMs?: number
  immediateShutdownTimeoutMs?: number
  onProgress?: (event: EmbeddedPgProgressEvent) => void
  signal?: AbortSignal
}

export interface EmbeddedPostgresHandle {
  pid: number
  port: number
  host: string
  user: string
  database: string
  version: string
  binDir: string
  pgDataDir: string
  logFile: string
  connectionUrl: string
  stop: () => Promise<void>
}

export interface ManagedPgProcess {
  pid: number
  exited: Promise<number>
  kill: (signal?: NodeJS.Signals | number) => void
}

// ---------------------------------------------------------------------------
// Non-root guard
// ---------------------------------------------------------------------------

/**
 * PostgreSQL refuses to run `initdb` or `postgres` as uid 0 (root).
 * Catch this upfront with an actionable message instead of opaque stderr.
 */
export function assertNotRoot(getuid: (() => number) | undefined = process.getuid): void {
  if (typeof getuid === "function" && getuid() === 0) {
    throw new EmbeddedPgError(
      "ROOT_NOT_ALLOWED",
      "Embedded PostgreSQL cannot run as root (uid 0). Please run Fourth Spark as a non-root user, or set DATABASE_URL to connect to an external PostgreSQL instance.",
    )
  }
}

// ---------------------------------------------------------------------------
// Platform & Linux ABI detection
// ---------------------------------------------------------------------------

export function parseGlibcVersion(output: string): { major: number; minor: number } | null {
  const getconfMatch = /glibc\s+(\d+)\.(\d+)/i.exec(output)
  if (getconfMatch) {
    return { major: Number(getconfMatch[1]), minor: Number(getconfMatch[2]) }
  }
  // e.g. "ldd (Debian GLIBC 2.36-9+deb12u4) 2.36" or "ldd (Ubuntu GLIBC 2.35-0ubuntu3.8) 2.35"
  const lddMatch = /GLIBC[^\n]*?\)\s+(\d+)\.(\d+)/i.exec(output) ?? /GLIBC\s+(\d+)\.(\d+)/i.exec(output)
  if (lddMatch) {
    return { major: Number(lddMatch[1]), minor: Number(lddMatch[2]) }
  }
  const firstLine = output.split("\n")[0] ?? ""
  const fallbackMatch = /\b(\d+)\.(\d+)\b/.exec(firstLine)
  if (fallbackMatch && !/musl/i.test(output)) {
    return { major: Number(fallbackMatch[1]), minor: Number(fallbackMatch[2]) }
  }
  return null
}

export function isGlibcBelowMinimum(
  version: { major: number; minor: number } | null,
  minMajor = MIN_GLIBC_MAJOR,
  minMinor = MIN_GLIBC_MINOR,
): boolean {
  if (!version) return false
  if (version.major !== minMajor) return version.major < minMajor
  return version.minor < minMinor
}

export function detectLinuxAbi(deps?: {
  readdirSync?: (path: string) => string[]
  execFileSync?: (file: string, args: string[]) => string
}): LinuxAbiInfo {
  const readDir = deps?.readdirSync ?? ((p: string) => readdirSync(p))
  const runCmd =
    deps?.execFileSync ??
    ((file: string, args: string[]) => execFileSync(file, args, { stdio: "pipe", timeout: 3_000 }).toString("utf-8"))

  for (const libDir of ["/lib", "/usr/lib"]) {
    try {
      const entries = readDir(libDir)
      if (entries.some((name) => name.startsWith("ld-musl-"))) {
        return { isMusl: true, glibcVersion: null }
      }
    } catch {
      // Directory missing or unreadable — continue
    }
  }

  try {
    const out = runCmd("getconf", ["GNU_LIBC_VERSION"])
    const parsed = parseGlibcVersion(out)
    if (parsed) return { isMusl: false, glibcVersion: parsed }
  } catch {
    // Fall back to ldd --version
  }

  try {
    const out = runCmd("ldd", ["--version"])
    if (/musl/i.test(out)) {
      return { isMusl: true, glibcVersion: null }
    }
    return { isMusl: false, glibcVersion: parseGlibcVersion(out) }
  } catch (err) {
    // On musl/Alpine, `ldd --version` prints "musl libc (...)" to stderr and exits 1.
    const parts: string[] = []
    if (err instanceof Error && err.message) parts.push(err.message)
    if (err && typeof err === "object") {
      if ("stderr" in err && err.stderr) parts.push(String((err as { stderr: Buffer | string }).stderr))
      if ("stdout" in err && err.stdout) parts.push(String((err as { stdout: Buffer | string }).stdout))
    }
    const combined = parts.join("\n")
    if (/musl/i.test(combined)) {
      return { isMusl: true, glibcVersion: null }
    }
    return { isMusl: false, glibcVersion: parseGlibcVersion(combined) }
  }
}

export function resolveEmbeddedPgTarget(options?: {
  platform?: string
  arch?: string
  linuxAbi?: LinuxAbiInfo
}): EmbeddedPgTarget {
  const platform = options?.platform ?? process.platform
  const arch = options?.arch ?? process.arch

  if (platform === "darwin" && arch === "arm64") return "aarch64-apple-darwin"
  if (platform === "darwin" && arch === "x64") return "x86_64-apple-darwin"

  if (platform === "linux" && (arch === "x64" || arch === "arm64")) {
    const abi = options?.linuxAbi ?? detectLinuxAbi()
    const useMusl = abi.isMusl || isGlibcBelowMinimum(abi.glibcVersion)
    if (arch === "x64") {
      return useMusl ? "x86_64-unknown-linux-musl" : "x86_64-unknown-linux-gnu"
    }
    return useMusl ? "aarch64-unknown-linux-musl" : "aarch64-unknown-linux-gnu"
  }

  throw new EmbeddedPgError(
    "UNSUPPORTED_PLATFORM",
    `Embedded PostgreSQL ${EMBEDDED_PG_VERSION} is not supported on ${platform}-${arch}. Please install PostgreSQL 16 and set FOURTH_SPARK_PG_BIN_DIR, or set DATABASE_URL to use an external PostgreSQL instance.`,
  )
}

export function buildDownloadUrl(
  target: EmbeddedPgTarget,
  options?: { version?: string; mirror?: string; env?: Record<string, string | undefined> },
): string {
  const version = options?.version ?? EMBEDDED_PG_VERSION
  const env = options?.env ?? process.env
  const rawMirror = options?.mirror?.trim() || env.FOURTH_SPARK_PG_MIRROR?.trim() || DEFAULT_PG_MIRROR
  const base = rawMirror.replace(/\/+$/, "")
  return `${base}/${version}/postgresql-${version}-${target}.tar.gz`
}

// ---------------------------------------------------------------------------
// SHA-256 verification
// ---------------------------------------------------------------------------

export async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const hash = createHash("sha256")
    const stream = createReadStream(filePath)
    stream.on("data", (chunk) => hash.update(chunk))
    stream.on("end", () => resolvePromise(hash.digest("hex")))
    stream.on("error", reject)
  })
}

export async function verifyFileSha256(filePath: string, expectedSha256: string): Promise<void> {
  const actual = (await computeFileSha256(filePath)).toLowerCase()
  const expected = expectedSha256.trim().toLowerCase()
  if (actual !== expected) {
    throw new EmbeddedPgError(
      "CHECKSUM_MISMATCH",
      `SHA-256 verification failed for ${filePath}: expected ${expected}, got ${actual}.`,
    )
  }
}

// ---------------------------------------------------------------------------
// Binary directory resolution & verification
// ---------------------------------------------------------------------------

function findBinDirInsideRuntime(runtimeDir: string): string | null {
  const directBin = join(runtimeDir, "bin")
  if (existsSync(join(directBin, "postgres"))) return directBin

  if (!existsSync(runtimeDir)) return null
  try {
    const entries = readdirSync(runtimeDir)
    for (const entry of entries) {
      const nestedBin = join(runtimeDir, entry, "bin")
      if (existsSync(join(nestedBin, "postgres"))) return nestedBin
    }
  } catch {
    // ignore
  }
  return null
}

/**
 * Resolve the PostgreSQL `bin/` directory if configured via `FOURTH_SPARK_PG_BIN_DIR`
 * or already cached under `<dataDir>/pg/runtime/<version>/`.
 */
export function resolveEmbeddedPgBinDir(
  dataDir = getDataDir(),
  env: Record<string, string | undefined> = process.env,
): string | null {
  const explicit = env.FOURTH_SPARK_PG_BIN_DIR?.trim()
  if (explicit) {
    const resolved = resolve(explicit)
    return existsSync(join(resolved, "postgres")) ? resolved : null
  }
  const runtimeDir = join(dataDir, "pg", "runtime", EMBEDDED_PG_VERSION)
  return findBinDirInsideRuntime(runtimeDir)
}

export function verifyPostgresBinary(
  binDir: string,
  execFn: (file: string, args: string[]) => string = (file, args) =>
    execFileSync(file, args, { stdio: "pipe", timeout: 5_000 }).toString("utf-8"),
): string {
  const postgresBin = join(binDir, "postgres")
  const initdbBin = join(binDir, "initdb")
  if (!existsSync(postgresBin) || !existsSync(initdbBin)) {
    throw new EmbeddedPgError(
      "INVALID_BIN_DIR",
      `PostgreSQL binary directory "${binDir}" is missing required executables (postgres / initdb).`,
    )
  }

  try {
    const versionOut = execFn(postgresBin, ["--version"]).trim()
    return versionOut
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new EmbeddedPgError(
      "BINARY_INCOMPATIBLE",
      `Embedded PostgreSQL binary "${postgresBin}" failed to execute on this host (${detail}). ` +
        `This can happen on older macOS (< 15) or Linux systems with an incompatible libc. ` +
        `Install system PostgreSQL 16 and set FOURTH_SPARK_PG_BIN_DIR=<pg16-bin-dir>, or set DATABASE_URL to use an external PostgreSQL server.`,
      { cause: err },
    )
  }
}

async function downloadFileWithProgress(
  url: string,
  destPath: string,
  onProgress?: (event: EmbeddedPgProgressEvent) => void,
  fetchFn: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    throw new EmbeddedPgError("START_ABORTED", "Embedded PostgreSQL download aborted during shutdown")
  }
  const res = await fetchFn(url, {
    headers: { "User-Agent": "fourth-spark-embedded-pg" },
    redirect: "follow",
    ...(signal ? { signal } : {}),
  })
  if (!res.ok || !res.body) {
    throw new EmbeddedPgError(
      "DOWNLOAD_FAILED",
      `Failed to download PostgreSQL ${EMBEDDED_PG_VERSION} from ${url} (HTTP ${res.status}). ` +
        `You can configure FOURTH_SPARK_PG_MIRROR for a mirror, FOURTH_SPARK_PG_BIN_DIR for a local PostgreSQL 16 install, or DATABASE_URL for an external database.`,
    )
  }

  const contentLengthHeader = res.headers.get("content-length")
  const totalBytes = contentLengthHeader ? Number.parseInt(contentLengthHeader, 10) : undefined
  let downloadedBytes = 0
  let lastReportedPercent = -1

  const fileStream = createWriteStream(destPath)
  const reader = res.body.getReader()

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        downloadedBytes += value.byteLength
        if (!fileStream.write(value)) {
          await new Promise<void>((resolveWrite, rejectWrite) => {
            fileStream.once("drain", resolveWrite)
            fileStream.once("error", rejectWrite)
          })
        }
        if (onProgress) {
          const progress =
            totalBytes && Number.isFinite(totalBytes) && totalBytes > 0
              ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100))
              : undefined
          if (progress === undefined || progress !== lastReportedPercent) {
            if (progress !== undefined) lastReportedPercent = progress
            onProgress({
              phase: "pg_download",
              message: `Downloading PostgreSQL ${EMBEDDED_PG_VERSION}...`,
              progress,
              downloadedBytes,
              totalBytes: totalBytes && Number.isFinite(totalBytes) ? totalBytes : undefined,
            })
          }
        }
      }
    }
    await new Promise<void>((resolveEnd, rejectEnd) => {
      fileStream.end(() => resolveEnd())
      fileStream.once("error", rejectEnd)
    })
  } catch (err) {
    fileStream.destroy()
    rmSync(destPath, { force: true })
    throw err
  }
}

function flattenSingleRootDirIfNeeded(extractDir: string): void {
  if (existsSync(join(extractDir, "bin", "postgres"))) return
  const entries = readdirSync(extractDir).filter((name) => !name.startsWith("."))
  if (entries.length !== 1) return
  const sole = join(extractDir, entries[0])
  if (!statSync(sole).isDirectory() || !existsSync(join(sole, "bin", "postgres"))) return

  for (const child of readdirSync(sole)) {
    renameSync(join(sole, child), join(extractDir, child))
  }
  rmSync(sole, { recursive: true, force: true })
}

export interface EnsureRuntimeOptions {
  dataDir?: string
  env?: Record<string, string | undefined>
  platform?: string
  arch?: string
  linuxAbi?: LinuxAbiInfo
  onProgress?: (event: EmbeddedPgProgressEvent) => void
  fetchFn?: typeof fetch
  signal?: AbortSignal
}

/**
 * Ensure PostgreSQL 16.16.0 binaries are available locally.
 * - If `FOURTH_SPARK_PG_BIN_DIR` is set, validates and returns it directly.
 * - Otherwise reuses cached `<dataDir>/pg/runtime/16.16.0/bin`, or downloads,
 *   verifies SHA-256, extracts atomically, and probes `bin/postgres --version`.
 */
export async function ensureEmbeddedPgRuntime(options: EnsureRuntimeOptions = {}): Promise<{
  binDir: string
  versionString: string
  source: "env-bin-dir" | "cached" | "downloaded"
}> {
  const env = options.env ?? process.env
  const explicitBinDir = env.FOURTH_SPARK_PG_BIN_DIR?.trim()
  if (explicitBinDir) {
    const resolvedBin = resolve(explicitBinDir)
    const versionString = verifyPostgresBinary(resolvedBin)
    return { binDir: resolvedBin, versionString, source: "env-bin-dir" }
  }

  const dataDir = options.dataDir ?? getDataDir(env)
  const runtimeBaseDir = join(dataDir, "pg", "runtime")
  const runtimeDir = join(runtimeBaseDir, EMBEDDED_PG_VERSION)

  const cachedBinDir = findBinDirInsideRuntime(runtimeDir)
  if (cachedBinDir) {
    const versionString = verifyPostgresBinary(cachedBinDir)
    return { binDir: cachedBinDir, versionString, source: "cached" }
  }

  const target = resolveEmbeddedPgTarget({
    platform: options.platform,
    arch: options.arch,
    linuxAbi: options.linuxAbi,
  })
  const expectedSha256 = EMBEDDED_PG_CHECKSUMS[target]
  const downloadUrl = buildDownloadUrl(target, { env })

  mkdirSync(runtimeBaseDir, { recursive: true })
  const downloadingArchive = join(runtimeBaseDir, `${EMBEDDED_PG_VERSION}-${process.pid}-${Date.now()}.downloading`)
  const extractingDir = join(runtimeBaseDir, `${EMBEDDED_PG_VERSION}-${process.pid}-${Date.now()}.extracting`)

  try {
    logger.info({ target, version: EMBEDDED_PG_VERSION, url: downloadUrl }, "downloading embedded PostgreSQL runtime")
    await downloadFileWithProgress(downloadUrl, downloadingArchive, options.onProgress, options.fetchFn, options.signal)

    if (options.signal?.aborted) {
      throw new EmbeddedPgError("START_ABORTED", "Embedded PostgreSQL setup aborted during shutdown")
    }

    await verifyFileSha256(downloadingArchive, expectedSha256)

    options.onProgress?.({
      phase: "pg_extract",
      message: `Extracting PostgreSQL ${EMBEDDED_PG_VERSION}...`,
    })
    mkdirSync(extractingDir, { recursive: true })
    execFileSync("tar", ["xzf", downloadingArchive, "-C", extractingDir], { stdio: "pipe", timeout: 120_000 })
    flattenSingleRootDirIfNeeded(extractingDir)

    const extractedBinDir = findBinDirInsideRuntime(extractingDir)
    if (!extractedBinDir) {
      throw new EmbeddedPgError(
        "INVALID_BIN_DIR",
        `Extracted archive from ${downloadUrl} does not contain bin/postgres.`,
      )
    }

    const versionString = verifyPostgresBinary(extractedBinDir)

    if (existsSync(runtimeDir)) {
      // Another process may have completed installation concurrently; verify and use it.
      const existingBin = findBinDirInsideRuntime(runtimeDir)
      if (existingBin) {
        rmSync(extractingDir, { recursive: true, force: true })
        return { binDir: existingBin, versionString: verifyPostgresBinary(existingBin), source: "cached" }
      }
      rmSync(runtimeDir, { recursive: true, force: true })
    }
    renameSync(extractingDir, runtimeDir)

    const finalBinDir = findBinDirInsideRuntime(runtimeDir)
    if (!finalBinDir) {
      throw new EmbeddedPgError("INVALID_BIN_DIR", `Missing bin/postgres after installing runtime to ${runtimeDir}`)
    }
    logger.info({ binDir: finalBinDir, versionString }, "embedded PostgreSQL runtime installed")
    return { binDir: finalBinDir, versionString, source: "downloaded" }
  } catch (err) {
    rmSync(extractingDir, { recursive: true, force: true })
    throw err
  } finally {
    rmSync(downloadingArchive, { force: true })
  }
}

// ---------------------------------------------------------------------------
// postmaster.pid inspection & stale cleanup
// ---------------------------------------------------------------------------

function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === "EPERM") return true // Process exists under another user
    return false // ESRCH
  }
}

/**
 * Check `<pgDataDir>/postmaster.pid` before launching `postgres`.
 * - If the recorded PID is dead (`ESRCH`), safely removes the stale pid file.
 * - If the recorded PID is alive, throws `EmbeddedPgError("PGDATA_LOCKED")`.
 */
export function inspectAndCleanPostmasterPid(
  pgDataDir: string,
  options?: {
    isPidAlive?: (pid: number) => boolean
    onWarn?: (msg: string) => void
  },
): { cleaned: boolean; stalePid?: number } {
  const pidFile = join(pgDataDir, "postmaster.pid")
  if (!existsSync(pidFile)) return { cleaned: false }

  const raw = readFileSync(pidFile, "utf-8")
  const lines = raw.split(/\r?\n/)
  const pid = Number.parseInt((lines[0] ?? "").trim(), 10)
  const portLine = (lines[3] ?? "").trim()
  const port = /^\d+$/.test(portLine) ? Number.parseInt(portLine, 10) : undefined

  const checkAlive = options?.isPidAlive ?? defaultIsPidAlive

  if (!Number.isInteger(pid) || pid <= 0) {
    const msg = `Removing malformed postmaster.pid in ${pgDataDir}`
    options?.onWarn ? options.onWarn(msg) : logger.warn({ pgDataDir }, msg)
    unlinkSync(pidFile)
    return { cleaned: true }
  }

  if (checkAlive(pid)) {
    throw new EmbeddedPgError(
      "PGDATA_LOCKED",
      `Embedded PostgreSQL data directory "${pgDataDir}" is already locked by live process PID ${pid}${port ? ` (port ${port})` : ""}. Stop the existing instance before starting another.`,
    )
  }

  const msg = `Removing stale postmaster.pid (dead PID ${pid}) in ${pgDataDir}`
  options?.onWarn ? options.onWarn(msg) : logger.warn({ pgDataDir, stalePid: pid }, msg)
  unlinkSync(pidFile)
  return { cleaned: true, stalePid: pid }
}

// ---------------------------------------------------------------------------
// Port allocation & database bootstrap
// ---------------------------------------------------------------------------

export function allocateFreeLocalPort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createServer()
    srv.unref()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address()
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Failed to determine ephemeral local port")))
        return
      }
      const { port } = addr
      srv.close((closeErr) => {
        if (closeErr) reject(closeErr)
        else resolvePort(port)
      })
    })
  })
}

export function initPgDataDirIfNeeded(
  binDir: string,
  pgDataDir: string,
  onProgress?: (event: EmbeddedPgProgressEvent) => void,
): boolean {
  if (existsSync(join(pgDataDir, "PG_VERSION"))) {
    chmodSync(pgDataDir, 0o700)
    return false
  }

  onProgress?.({
    phase: "pg_initdb",
    message: "Initializing embedded PostgreSQL data directory...",
  })

  // Initialize atomically in a sibling temp dir and rename into place on success
  // so an interrupted/failed initdb never leaves a half-initialized pgDataDir.
  const parentDir = dirname(pgDataDir)
  mkdirSync(parentDir, { recursive: true })
  const tmpDataDir = `${pgDataDir}.init-${process.pid}-${Date.now()}`
  mkdirSync(tmpDataDir, { recursive: true, mode: 0o700 })
  chmodSync(tmpDataDir, 0o700)

  const initdbBin = join(binDir, "initdb")
  try {
    execFileSync(
      initdbBin,
      [
        "-D",
        tmpDataDir,
        "--encoding=UTF8",
        "--locale=C",
        `--username=${PG_DEFAULT_USER}`,
        "--auth=trust",
        "--no-instructions",
      ],
      { stdio: "pipe", timeout: 60_000 },
    )
    chmodSync(tmpDataDir, 0o700)
    if (existsSync(pgDataDir) && !existsSync(join(pgDataDir, "PG_VERSION"))) {
      rmSync(pgDataDir, { recursive: true, force: true })
    }
    renameSync(tmpDataDir, pgDataDir)
    chmodSync(pgDataDir, 0o700)
    logger.info({ pgDataDir }, "initialized embedded PostgreSQL data directory")
    return true
  } catch (err) {
    rmSync(tmpDataDir, { recursive: true, force: true })
    const stderr =
      err && typeof err === "object" && "stderr" in err && err.stderr
        ? String((err as { stderr: Buffer | string }).stderr).trim()
        : err instanceof Error
          ? err.message
          : String(err)
    throw new EmbeddedPgError("INITDB_FAILED", `initdb failed for "${pgDataDir}": ${stderr}`, { cause: err })
  }
}

export function buildPostgresLaunchArgs(pgDataDir: string, port: number): string[] {
  return [
    "-D",
    pgDataDir,
    "-h",
    "127.0.0.1",
    "-p",
    String(port),
    "-k",
    "/tmp",
    "-c",
    "unix_socket_directories=/tmp",
    "-c",
    "max_connections=50",
    "-c",
    "shared_buffers=64MB",
    "-c",
    "synchronous_commit=on",
    "-c",
    "logging_collector=off",
  ]
}

function readLogTail(logFile: string, maxChars = 2000): string {
  try {
    if (!existsSync(logFile)) return ""
    const content = readFileSync(logFile, "utf-8")
    return content.length <= maxChars ? content.trim() : content.slice(-maxChars).trim()
  } catch {
    return ""
  }
}

async function waitForPostgresReady(opts: {
  binDir: string
  port: number
  proc: ManagedPgProcess
  logFile: string
  timeoutMs: number
  signal?: AbortSignal
}): Promise<void> {
  const { binDir, port, proc, logFile, timeoutMs, signal } = opts
  const pgIsReadyBin = join(binDir, "pg_isready")
  const hasPgIsReady = existsSync(pgIsReadyBin)
  const adminUrl = `postgresql://${PG_DEFAULT_USER}@127.0.0.1:${port}/postgres`

  let exitedEarly = false
  let exitCode: number | null = null
  void proc.exited.then((code) => {
    exitedEarly = true
    exitCode = code
  })

  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (signal?.aborted) {
      throw new EmbeddedPgError("START_ABORTED", "Embedded PostgreSQL startup aborted during shutdown")
    }
    if (exitedEarly) {
      const tail = readLogTail(logFile)
      throw new EmbeddedPgError(
        "START_FAILED",
        `Embedded PostgreSQL exited prematurely (code ${exitCode}).${tail ? `\n${tail}` : ""}`,
      )
    }

    let tcpAccepting = !hasPgIsReady
    if (hasPgIsReady) {
      try {
        execFileSync(
          pgIsReadyBin,
          ["-h", "127.0.0.1", "-p", String(port), "-U", PG_DEFAULT_USER, "-d", "postgres", "-t", "1"],
          { stdio: "pipe", timeout: 2_000 },
        )
        tcpAccepting = true
      } catch {
        tcpAccepting = false
      }
    }

    if (tcpAccepting) {
      const client = postgres(adminUrl, { max: 1, connect_timeout: 2, idle_timeout: 1 })
      try {
        await client`SELECT 1`
        return
      } catch {
        // Not accepting SQL yet — keep polling
      } finally {
        await client.end({ timeout: 1 }).catch(() => undefined)
      }
    }

    await new Promise((r) => setTimeout(r, 150))
  }

  const tail = readLogTail(logFile)
  throw new EmbeddedPgError(
    "START_TIMEOUT",
    `Embedded PostgreSQL did not become ready on 127.0.0.1:${port} within ${timeoutMs}ms.${tail ? `\n${tail}` : ""}`,
  )
}

async function ensureDefaultDatabaseExists(port: number): Promise<void> {
  const adminUrl = `postgresql://${PG_DEFAULT_USER}@127.0.0.1:${port}/postgres`
  const client = postgres(adminUrl, { max: 1, connect_timeout: 5, idle_timeout: 2 })
  try {
    const existing = await client<{ exists: number }[]>`
      SELECT 1 AS exists FROM pg_database WHERE datname = ${PG_DEFAULT_DB}
    `
    if (existing.length === 0) {
      await client.unsafe(`CREATE DATABASE "${PG_DEFAULT_DB}"`)
      logger.info({ database: PG_DEFAULT_DB }, "created default database in embedded PostgreSQL")
    }
  } finally {
    await client.end({ timeout: 2 }).catch(() => undefined)
  }

  // Verify the target database accepts queries.
  const dbUrl = `postgresql://${PG_DEFAULT_USER}@127.0.0.1:${port}/${PG_DEFAULT_DB}`
  const verifyClient = postgres(dbUrl, { max: 1, connect_timeout: 5, idle_timeout: 2 })
  try {
    await verifyClient`SELECT 1`
  } finally {
    await verifyClient.end({ timeout: 2 }).catch(() => undefined)
  }
}

// ---------------------------------------------------------------------------
// Graceful shutdown (SIGINT Fast Shutdown -> SIGQUIT -> SIGKILL)
// ---------------------------------------------------------------------------

async function waitForExit(exited: Promise<number>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      exited.then(() => true),
      new Promise<boolean>((resolveTimeout) => {
        timer = setTimeout(() => resolveTimeout(false), timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Stop a managed PostgreSQL process cleanly:
 * 1. `SIGINT` (PostgreSQL Fast Shutdown — aborts active transactions & checkpoints cleanly)
 * 2. `SIGQUIT` (Immediate Shutdown) if fast timeout expires
 * 3. `SIGKILL` last-resort fallback
 */
export async function stopPostgresProcess(
  proc: ManagedPgProcess,
  options?: {
    fastTimeoutMs?: number
    immediateTimeoutMs?: number
    onSignal?: (signal: NodeJS.Signals) => void
  },
): Promise<void> {
  const fastTimeoutMs = options?.fastTimeoutMs ?? DEFAULT_FAST_SHUTDOWN_TIMEOUT_MS
  const immediateTimeoutMs = options?.immediateTimeoutMs ?? DEFAULT_IMMEDIATE_SHUTDOWN_TIMEOUT_MS

  // Check if already exited
  if (await waitForExit(proc.exited, 0)) return

  const sendSignal = (sig: NodeJS.Signals) => {
    options?.onSignal?.(sig)
    try {
      proc.kill(sig)
    } catch {
      // Process may have already exited
    }
  }

  // Step 1: SIGINT = PostgreSQL Fast Shutdown
  sendSignal("SIGINT")
  if (await waitForExit(proc.exited, fastTimeoutMs)) return

  // Step 2: SIGQUIT = Immediate Shutdown
  logger.warn({ pid: proc.pid }, "embedded PostgreSQL did not exit after SIGINT; escalating to SIGQUIT")
  sendSignal("SIGQUIT")
  if (await waitForExit(proc.exited, immediateTimeoutMs)) return

  // Step 3: SIGKILL fallback
  logger.error({ pid: proc.pid }, "embedded PostgreSQL did not exit after SIGQUIT; sending SIGKILL")
  sendSignal("SIGKILL")
  await waitForExit(proc.exited, 5_000)
}

// ---------------------------------------------------------------------------
// Top-level entrypoint
// ---------------------------------------------------------------------------

/**
 * Start a managed foreground embedded PostgreSQL 16 instance bound to 127.0.0.1.
 */
export async function startEmbeddedPostgres(
  options: StartEmbeddedPostgresOptions = {},
): Promise<EmbeddedPostgresHandle> {
  assertNotRoot()

  const env = options.env ?? process.env
  const dataDir = options.dataDir ? resolve(options.dataDir) : getDataDir(env)
  const pgDataDir = join(dataDir, "pg", "data", "16")
  const logDir = getLogDir({ ...env, FOURTH_SPARK_DATA_DIR: dataDir })
  const logFile = join(logDir, "postgres.log")

  const checkAborted = () => {
    if (options.signal?.aborted) {
      throw new EmbeddedPgError("START_ABORTED", "Embedded PostgreSQL startup aborted during shutdown")
    }
  }

  checkAborted()
  const { binDir } = await ensureEmbeddedPgRuntime({
    dataDir,
    env,
    onProgress: options.onProgress,
    signal: options.signal,
  })

  checkAborted()
  initPgDataDirIfNeeded(binDir, pgDataDir, options.onProgress)
  checkAborted()
  inspectAndCleanPostmasterPid(pgDataDir)

  const port = options.port ?? (await allocateFreeLocalPort())
  checkAborted()
  mkdirSync(logDir, { recursive: true })
  const logFd = openSync(logFile, "a")

  options.onProgress?.({
    phase: "pg_start",
    message: `Starting embedded PostgreSQL ${EMBEDDED_PG_VERSION} on 127.0.0.1:${port}...`,
  })

  const postgresBin = join(binDir, "postgres")
  const launchArgs = buildPostgresLaunchArgs(pgDataDir, port)

  let proc: ReturnType<typeof Bun.spawn>
  try {
    proc = Bun.spawn([postgresBin, ...launchArgs], {
      stdout: logFd,
      stderr: logFd,
      stdin: "ignore",
    })
  } catch (err) {
    closeSync(logFd)
    throw new EmbeddedPgError(
      "START_FAILED",
      `Failed to spawn embedded PostgreSQL (${postgresBin}): ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    )
  }

  let logFdClosed = false
  const closeLogFd = () => {
    if (!logFdClosed) {
      logFdClosed = true
      try {
        closeSync(logFd)
      } catch {
        // best-effort
      }
    }
  }

  const managedProc: ManagedPgProcess = {
    pid: proc.pid,
    exited: proc.exited,
    kill: (signal) => proc.kill(signal),
  }

  let stopPromise: Promise<void> | null = null
  const stop = (): Promise<void> => {
    if (stopPromise) return stopPromise
    stopPromise = (async () => {
      try {
        await stopPostgresProcess(managedProc, {
          fastTimeoutMs: options.fastShutdownTimeoutMs,
          immediateTimeoutMs: options.immediateShutdownTimeoutMs,
        })
      } finally {
        closeLogFd()
      }
    })()
    return stopPromise
  }

  try {
    await waitForPostgresReady({
      binDir,
      port,
      proc: managedProc,
      logFile,
      timeoutMs: options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS,
      signal: options.signal,
    })
    checkAborted()
    await ensureDefaultDatabaseExists(port)
    checkAborted()
  } catch (err) {
    await stop().catch(() => undefined)
    throw err
  }

  const connectionUrl = `postgresql://${PG_DEFAULT_USER}@127.0.0.1:${port}/${PG_DEFAULT_DB}`
  options.onProgress?.({
    phase: "pg_ready",
    message: `Embedded PostgreSQL ready on 127.0.0.1:${port}`,
  })
  logger.info({ pid: proc.pid, port, pgDataDir, version: EMBEDDED_PG_VERSION }, "embedded PostgreSQL ready")

  return {
    pid: proc.pid,
    port,
    host: "127.0.0.1",
    user: PG_DEFAULT_USER,
    database: PG_DEFAULT_DB,
    version: EMBEDDED_PG_VERSION,
    binDir,
    pgDataDir,
    logFile,
    connectionUrl,
    stop,
  }
}
