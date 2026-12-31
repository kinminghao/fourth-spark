import { execFileSync } from "node:child_process"
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs"
import { dirname, join, resolve } from "node:path"
import postgres from "postgres"
import { getDataDir, getLogDir } from "../cli/log-path"
import { EMBEDDED_MIGRATION_JOURNAL, EMBEDDED_MIGRATION_SQL } from "../generated/embedded-assets"
import { APP_VERSION } from "../lib/version"
import { resolveEmbeddedPgBinDir } from "./embedded-pg"

export const DEFAULT_DATABASE_URL = "postgresql://fourth_spark:fourth_spark@localhost:5460/fourth_spark"
export const DEFAULT_MAX_PRE_MIGRATE_BACKUPS = 5

const DRIZZLE_TAG_SEQUENCE_RE = /^(\d{4,})[_-][a-zA-Z0-9][a-zA-Z0-9_-]*$/
const PRE_MIGRATE_BACKUP_RE = /^pre-migrate-.*\.dump$/

export interface JournalEntry {
  idx: number
  tag: string
  when?: number
}

export interface AppliedMigrationRecord {
  id?: number | string | null
  hash: string
  created_at?: number | string | null
}

export interface LoadMigrationsOptions {
  env?: Record<string, string | undefined>
  execPath?: string
  cwd?: string
  embeddedJournal?: string | null
  embeddedSql?: Record<string, string>
}

export interface RunMigrationsOptions extends LoadMigrationsOptions {
  pgBinDir?: string
  dataDir?: string
  maxBackups?: number
  skipBackup?: boolean
}

export interface LoadedMigrations {
  source: "env-disk" | "embedded" | "fallback-disk" | "none"
  location?: string
  entries: JournalEntry[]
  readSql: (tag: string) => Promise<string | null>
}

export class DatabaseDowngradeError extends Error {
  readonly newerMigrations: string[]
  readonly maxSupportedTag: string | null

  constructor(newerMigrations: string[], maxSupportedTag: string | null) {
    const supportedDesc = maxSupportedTag ?? "(none)"
    super(
      `Database schema is newer than this Fourth Spark binary: found unrecognized newer migration(s) [${newerMigrations.join(", ")}] while this binary only supports up to "${supportedDesc}". Refusing to start to prevent schema corruption — please upgrade Fourth Spark or restore a matching database backup.`,
    )
    this.name = "DatabaseDowngradeError"
    this.newerMigrations = newerMigrations
    this.maxSupportedTag = maxSupportedTag
  }
}

export function resolveDatabaseUrl(
  databaseUrl?: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const explicit = databaseUrl?.trim()
  if (explicit) return explicit
  const fromEnv = env.DATABASE_URL?.trim()
  if (fromEnv) return fromEnv
  return DEFAULT_DATABASE_URL
}

/**
 * Extract the numeric sequence prefix from a standard Drizzle migration tag
 * (e.g. "0022_commander_profiles_and_config" -> 22).
 * Returns null for legacy SHA-256 hashes or non-standard/test records.
 */
export function parseMigrationSequence(tag: string): number | null {
  const match = DRIZZLE_TAG_SEQUENCE_RE.exec(tag.trim())
  if (!match) return null
  const seq = Number.parseInt(match[1], 10)
  return Number.isFinite(seq) ? seq : null
}

function toFiniteOrder(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined || value === "") return null
  const num = Number(value)
  return Number.isFinite(num) ? num : null
}

/**
 * Guard against accidentally starting an older Fourth Spark binary against a
 * database that has already been migrated by a newer version.
 *
 * Flags any applied Drizzle-formatted migration tag not present in the current
 * binary's journal when either:
 * 1. Its numeric prefix is strictly higher than the current journal's max sequence, or
 * 2. Its numeric prefix equals the current journal's max sequence and it was applied
 *    after the latest known migration (or no known migrations are recorded yet).
 *
 * Legacy non-standard hashes (e.g. SHA-256 from drizzle's built-in migrator) and
 * arbitrary test noise without a 4+ digit migration prefix are safely ignored.
 */
export function assertNoDatabaseDowngrade(
  journalEntries: JournalEntry[],
  appliedRecords: AppliedMigrationRecord[],
): void {
  if (journalEntries.length === 0 || appliedRecords.length === 0) return

  const knownTags = new Set(journalEntries.map((entry) => entry.tag))

  let maxKnownSeq: number | null = null
  let maxSupportedTag: string | null = null
  for (const entry of journalEntries) {
    const seq = parseMigrationSequence(entry.tag)
    if (seq !== null && (maxKnownSeq === null || seq >= maxKnownSeq)) {
      maxKnownSeq = seq
      maxSupportedTag = entry.tag
    }
  }
  if (maxSupportedTag === null) {
    maxSupportedTag = journalEntries[journalEntries.length - 1]?.tag ?? null
  }

  let maxKnownAppliedId: number | null = null
  for (const record of appliedRecords) {
    if (!knownTags.has(record.hash)) continue
    const id = toFiniteOrder(record.id)
    if (id !== null && (maxKnownAppliedId === null || id > maxKnownAppliedId)) {
      maxKnownAppliedId = id
    }
  }

  const newerMigrations: string[] = []
  for (const record of appliedRecords) {
    if (knownTags.has(record.hash)) continue
    const seq = parseMigrationSequence(record.hash)
    if (seq === null || maxKnownSeq === null) continue

    if (seq > maxKnownSeq) {
      newerMigrations.push(record.hash)
      continue
    }

    if (seq === maxKnownSeq) {
      const recordId = toFiniteOrder(record.id)
      if (maxKnownAppliedId === null || recordId === null || recordId > maxKnownAppliedId) {
        newerMigrations.push(record.hash)
      }
    }
  }

  if (newerMigrations.length > 0) {
    throw new DatabaseDowngradeError(newerMigrations, maxSupportedTag)
  }
}

// ---------------------------------------------------------------------------
// Pre-migration backup (`pg_dump -Fc`) with rolling retention
// ---------------------------------------------------------------------------

/**
 * Locate `pg_dump` in priority order:
 * 1. Explicit `pgBinDir`
 * 2. Managed embedded PG 16 runtime `bin/pg_dump`
 * 3. `pg_dump` on `PATH`
 */
export function resolvePgDumpBin(options?: {
  pgBinDir?: string
  dataDir?: string
  env?: Record<string, string | undefined>
  whichFn?: (cmd: string) => string | null
}): string | null {
  const env = options?.env ?? process.env
  const dataDir = options?.dataDir ?? getDataDir(env)

  if (options?.pgBinDir) {
    const candidate = join(resolve(options.pgBinDir), "pg_dump")
    if (existsSync(candidate)) return candidate
  }

  const embeddedBinDir = resolveEmbeddedPgBinDir(dataDir, env)
  if (embeddedBinDir) {
    const candidate = join(embeddedBinDir, "pg_dump")
    if (existsSync(candidate)) return candidate
  }

  const which = options?.whichFn ?? ((cmd: string) => Bun.which(cmd))
  return which("pg_dump") ?? null
}

/**
 * Keep only the most recent `maxBackups` pre-migration `.dump` files in `backupDir`.
 * Returns the list of pruned file paths.
 */
export function prunePreMigrateBackups(backupDir: string, maxBackups = DEFAULT_MAX_PRE_MIGRATE_BACKUPS): string[] {
  if (!existsSync(backupDir)) return []
  const entries = readdirSync(backupDir)
    .filter((name) => PRE_MIGRATE_BACKUP_RE.test(name))
    .map((name) => {
      const fullPath = join(backupDir, name)
      let mtimeMs = 0
      try {
        mtimeMs = statSync(fullPath).mtimeMs
      } catch {
        mtimeMs = 0
      }
      return { name, fullPath, mtimeMs }
    })

  // Newest first (mtime desc, tie-break by filename desc)
  entries.sort((a, b) => {
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs
    return b.name.localeCompare(a.name)
  })

  const keepCount = Math.max(0, maxBackups)
  const pruned: string[] = []
  for (const old of entries.slice(keepCount)) {
    try {
      rmSync(old.fullPath, { force: true })
      pruned.push(old.fullPath)
    } catch {
      // best-effort cleanup
    }
  }
  return pruned
}

export interface CreatePreMigrateBackupOptions {
  pgBinDir?: string
  dataDir?: string
  env?: Record<string, string | undefined>
  version?: string
  maxBackups?: number
  timestamp?: string
  whichFn?: (cmd: string) => string | null
  execFileSyncFn?: (file: string, args: string[]) => void
}

export interface PreMigrateBackupResult {
  backupPath: string | null
  pruned: string[]
  warning?: string
}

/**
 * Redact PostgreSQL connection URL passwords (`postgresql://user:secret@host`)
 * and `password=...` connection parameters before logging errors or warnings.
 */
export function redactDatabaseUrlCredentials(input: string): string {
  return input
    .replace(/(postgres(?:ql)?:\/\/[^:/@\s]+:)([^@\s]+)(@)/gi, "$1***$3")
    .replace(/(\bpassword\s*=\s*)('(?:\\'|[^'])*'|"(?:\\"|[^"])*"|[^\s;]+)/gi, "$1***")
}

/**
 * Create a PostgreSQL custom-format (`-Fc`) snapshot prior to applying pending
 * migrations, then prune old snapshots to keep the latest `maxBackups` (default 5).
 * Never throws when `pg_dump` is missing (returns a warning instead).
 */
export function createPreMigrateBackup(
  databaseUrl: string,
  options: CreatePreMigrateBackupOptions = {},
): PreMigrateBackupResult {
  const env = options.env ?? process.env
  const dataDir = options.dataDir ? resolve(options.dataDir) : getDataDir(env)
  const pgDumpBin = resolvePgDumpBin({
    pgBinDir: options.pgBinDir,
    dataDir,
    env,
    whichFn: options.whichFn,
  })

  if (!pgDumpBin) {
    return {
      backupPath: null,
      pruned: [],
      warning: "pg_dump not found in embedded runtime or PATH — skipping pre-migration backup",
    }
  }

  const backupDir = join(dataDir, "backups")
  mkdirSync(backupDir, { recursive: true, mode: 0o700 })
  chmodSync(backupDir, 0o700)

  const safeVersion = (options.version ?? APP_VERSION).replace(/[^a-zA-Z0-9._-]/g, "_") || "unknown"
  const timestamp = options.timestamp ?? new Date().toISOString().replace(/[:.]/g, "-")
  const backupPath = join(backupDir, `pre-migrate-${safeVersion}-${timestamp}.dump`)

  // Pre-create with 0o600 so dump contents are never world-readable even briefly.
  closeSync(openSync(backupPath, "w", 0o600))

  const runDump =
    options.execFileSyncFn ??
    ((file: string, args: string[]) => {
      execFileSync(file, args, { stdio: "pipe", timeout: 120_000 })
    })

  try {
    runDump(pgDumpBin, ["-Fc", "-f", backupPath, databaseUrl])
    chmodSync(backupPath, 0o600)
  } catch (err) {
    rmSync(backupPath, { force: true })
    const rawDetail =
      err && typeof err === "object" && "stderr" in err && err.stderr
        ? `${err instanceof Error ? err.message : String(err)}: ${String((err as { stderr: Buffer | string }).stderr).trim()}`
        : err instanceof Error
          ? err.message
          : String(err)
    const sanitized = redactDatabaseUrlCredentials(rawDetail)
    return {
      backupPath: null,
      pruned: [],
      warning: `pre-migration pg_dump failed (${sanitized}) — continuing without backup`,
    }
  }

  const pruned = prunePreMigrateBackups(backupDir, options.maxBackups ?? DEFAULT_MAX_PRE_MIGRATE_BACKUPS)
  return { backupPath, pruned }
}

// ---------------------------------------------------------------------------
// Migration loading & idempotent DDL rewriting
// ---------------------------------------------------------------------------

function resolveAssetsDir(
  env: Record<string, string | undefined>,
  execPath = process.execPath,
  cwd = process.cwd(),
): string {
  const fromEnv = env.FOURTH_SPARK_ASSETS_DIR?.trim()
  if (fromEnv) return resolve(fromEnv)
  try {
    return dirname(realpathSync(execPath))
  } catch {
    return cwd
  }
}

function loadDiskMigrations(folder: string, source: "env-disk" | "fallback-disk"): LoadedMigrations {
  const journalPath = join(folder, "meta", "_journal.json")
  if (!existsSync(journalPath)) {
    return {
      source: "none",
      location: journalPath,
      entries: [],
      readSql: async () => null,
    }
  }

  const journal = JSON.parse(readFileSync(journalPath, "utf-8")) as { entries: JournalEntry[] }
  return {
    source,
    location: folder,
    entries: journal.entries ?? [],
    readSql: async (tag: string) => {
      const sqlPath = join(folder, `${tag}.sql`)
      if (!existsSync(sqlPath)) return null
      return readFileSync(sqlPath, "utf-8")
    },
  }
}

/**
 * Load Drizzle migration journal & SQL reader in strict priority order:
 * 1. Explicit MIGRATIONS_DIR env var -> disk
 * 2. Embedded $bunfs migration assets -> Bun.file()
 * 3. External fallback directory join(assetsDir, "drizzle") -> disk
 */
export async function loadMigrations(options: LoadMigrationsOptions = {}): Promise<LoadedMigrations> {
  const env = options.env ?? process.env
  const explicitDir = env.MIGRATIONS_DIR?.trim()
  if (explicitDir) {
    return loadDiskMigrations(resolve(explicitDir), "env-disk")
  }

  const embeddedJournal = options.embeddedJournal !== undefined ? options.embeddedJournal : EMBEDDED_MIGRATION_JOURNAL
  const embeddedSql = options.embeddedSql ?? EMBEDDED_MIGRATION_SQL
  if (embeddedJournal) {
    const journalText = await Bun.file(embeddedJournal).text()
    const journal = JSON.parse(journalText) as { entries: JournalEntry[] }
    return {
      source: "embedded",
      location: embeddedJournal,
      entries: journal.entries ?? [],
      readSql: async (tag: string) => {
        if (!Object.hasOwn(embeddedSql, tag)) return null
        return Bun.file(embeddedSql[tag]).text()
      },
    }
  }

  const assetsDir = resolveAssetsDir(env, options.execPath, options.cwd)
  return loadDiskMigrations(resolve(join(assetsDir, "drizzle")), "fallback-disk")
}

/**
 * Make a single SQL statement idempotent so it won't fail if the target
 * object already exists (handles the push→migrate transition).
 */
export function makeIdempotent(sql: string): string {
  let s = sql.trim()
  if (!s) return s

  // CREATE TABLE → CREATE TABLE IF NOT EXISTS
  s = s.replace(/^CREATE\s+TABLE\s+(?!IF\s+NOT\s+EXISTS\b)/i, "CREATE TABLE IF NOT EXISTS ")

  // ALTER TABLE ... ADD COLUMN → ADD COLUMN IF NOT EXISTS  (PG 9.6+)
  s = s.replace(/\bADD\s+COLUMN\s+(?!IF\s+NOT\s+EXISTS\b)/gi, "ADD COLUMN IF NOT EXISTS ")

  // CREATE [UNIQUE] INDEX → CREATE ... INDEX IF NOT EXISTS  (PG 9.5+)
  s = s.replace(
    /^CREATE\s+(UNIQUE\s+)?INDEX\s+(?!IF\s+NOT\s+EXISTS\b|CONCURRENTLY\b)/i,
    (_, unique) => `CREATE ${unique ?? ""}INDEX IF NOT EXISTS `,
  )

  // DROP TABLE → DROP TABLE IF EXISTS
  s = s.replace(/^DROP\s+TABLE\s+(?!IF\s+EXISTS\b)/i, "DROP TABLE IF EXISTS ")

  // DROP INDEX → DROP INDEX IF EXISTS
  s = s.replace(/^DROP\s+INDEX\s+(?!IF\s+EXISTS\b|CONCURRENTLY\b)/i, "DROP INDEX IF EXISTS ")

  // ALTER TABLE ... ADD CONSTRAINT → wrap in DO block to swallow duplicate_object
  if (/^ALTER\s+TABLE\b.*\bADD\s+CONSTRAINT\b/i.test(s)) {
    const escaped = s.replace(/'/g, "''")
    s = `DO $$ BEGIN EXECUTE '${escaped}'; EXCEPTION WHEN duplicate_object THEN NULL; END $$`
  }

  // ALTER TABLE ... DISABLE/ENABLE ROW LEVEL SECURITY on possibly-dropped tables
  // → swallow undefined_table (42P01)
  if (/^ALTER\s+TABLE\b.*\b(DISABLE|ENABLE)\s+ROW\s+LEVEL\s+SECURITY\b/i.test(s)) {
    const escaped = s.replace(/'/g, "''")
    s = `DO $$ BEGIN EXECUTE '${escaped}'; EXCEPTION WHEN undefined_table THEN NULL; END $$`
  }

  return s
}

/**
 * Idempotent migration runner.
 *
 * Unlike drizzle's built-in `migrate()`, this runner makes every SQL
 * statement safe to re-execute.  This is critical when the database was
 * originally created with `drizzle-kit push` (no journal table) and we
 * later switch to file-based migrations — the standard migrator would
 * fail on "relation already exists".
 *
 * Before applying pending migrations to a database that already has user tables,
 * creates an automatic `pg_dump -Fc` snapshot under `<dataDir>/backups/` (keeping
 * the latest 5 snapshots).
 *
 * Returns true if any migrations were applied.
 */
export async function runMigrations(databaseUrl?: string, options?: RunMigrationsOptions): Promise<boolean> {
  const loaded = await loadMigrations(options)
  if (loaded.source === "none") {
    console.warn(`[migrate] migration journal not found at ${loaded.location ?? "(unknown)"} — skipping migrations`)
    return false
  }
  if (loaded.entries.length === 0) return false

  const env = options?.env ?? process.env
  const effectiveDatabaseUrl = resolveDatabaseUrl(databaseUrl, env)

  const dataDir = options?.dataDir ? resolve(options.dataDir) : getDataDir(env)
  const logDir = getLogDir({ ...env, FOURTH_SPARK_DATA_DIR: dataDir })
  mkdirSync(logDir, { recursive: true })
  const logFile = join(logDir, "migration.log")

  const client = postgres(effectiveDatabaseUrl, {
    max: 1,
    onnotice: (notice) => {
      const line = `[${new Date().toISOString()}] ${notice.severity}: ${notice.message}\n`
      appendFileSync(logFile, line)
    },
  })
  try {
    await client`
      CREATE TABLE IF NOT EXISTS "__drizzle_migrations" (
        id SERIAL PRIMARY KEY,
        hash text NOT NULL,
        created_at bigint
      )
    `

    const applied = await client<AppliedMigrationRecord[]>`
      SELECT id, hash, created_at FROM "__drizzle_migrations"
    `
    assertNoDatabaseDowngrade(loaded.entries, applied)

    const appliedSet = new Set(applied.map((r) => r.hash))
    const pendingEntries = loaded.entries.filter((entry) => !appliedSet.has(entry.tag))
    if (pendingEntries.length === 0) return false

    if (!options?.skipBackup) {
      const existingTables = await client<{ tablename: string }[]>`
        SELECT tablename
        FROM pg_tables
        WHERE schemaname = 'public' AND tablename <> '__drizzle_migrations'
        LIMIT 1
      `
      if (existingTables.length > 0) {
        const backupResult = createPreMigrateBackup(effectiveDatabaseUrl, {
          pgBinDir: options?.pgBinDir,
          dataDir,
          env,
          maxBackups: options?.maxBackups,
        })
        if (backupResult.warning) {
          console.warn(`[migrate] ${backupResult.warning}`)
          appendFileSync(logFile, `[${new Date().toISOString()}] WARNING: ${backupResult.warning}\n`)
        } else if (backupResult.backupPath) {
          appendFileSync(
            logFile,
            `[${new Date().toISOString()}] INFO: Pre-migration backup created at ${backupResult.backupPath}\n`,
          )
        }
      }
    }

    let count = 0
    for (const entry of pendingEntries) {
      const sql = await loaded.readSql(entry.tag)
      if (sql === null) continue

      const statements = sql
        .split("--> statement-breakpoint")
        .map((s) => s.trim())
        .filter(Boolean)

      for (const stmt of statements) {
        await client.unsafe(makeIdempotent(stmt))
      }

      await client`
        INSERT INTO "__drizzle_migrations" (hash, created_at)
        VALUES (${entry.tag}, ${Date.now()})
      `
      count++
    }

    return count > 0
  } finally {
    await client.end()
  }
}
