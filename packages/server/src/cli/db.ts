import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, rmSync, statSync } from "node:fs"
import { join, resolve } from "node:path"
import postgres from "postgres"
import { PG_DEFAULT_DB, PG_DEFAULT_USER, startEmbeddedPostgres } from "../db/embedded-pg"
import { acquireInstanceLock, getDefaultLockPath } from "../lib/instance-lock"
import { getDataDir } from "./log-path"

const DEFAULT_DOCKER_CONTAINER = "fourth-spark-db"
const VALID_DOCKER_CONTAINER_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/

export interface MigrateFromDockerOptions {
  container: string
  dataDir: string
  dockerUser: string
  dockerDb: string
}

/**
 * Validate a Docker container name/ID to prevent CLI option injection (e.g. leading `-`).
 */
export function assertValidDockerContainerName(container: string): string {
  const trimmed = container.trim()
  if (!trimmed || trimmed.startsWith("-") || !VALID_DOCKER_CONTAINER_RE.test(trimmed)) {
    throw new Error(
      `Invalid Docker container name "${container}". Container names must start with an alphanumeric character and contain only [a-zA-Z0-9_.-].`,
    )
  }
  return trimmed
}

export function parseMigrateFromDockerArgs(
  args: string[],
  env: Record<string, string | undefined> = process.env,
): MigrateFromDockerOptions {
  let container = DEFAULT_DOCKER_CONTAINER
  let dataDir = getDataDir(env)
  let dockerUser = PG_DEFAULT_USER
  let dockerDb = PG_DEFAULT_DB

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === "--container" && i + 1 < args.length) {
      container = args[++i]
    } else if (arg === "--data-dir" && i + 1 < args.length) {
      dataDir = resolve(args[++i])
    } else if (arg === "--user" && i + 1 < args.length) {
      dockerUser = args[++i]
    } else if (arg === "--db" && i + 1 < args.length) {
      dockerDb = args[++i]
    }
  }

  return {
    container: assertValidDockerContainerName(container),
    dataDir,
    dockerUser,
    dockerDb,
  }
}

export function buildDockerDumpArgs(container: string, user: string, db: string): string[] {
  const safeContainer = assertValidDockerContainerName(container)
  return ["exec", safeContainer, "pg_dump", "-U", user, "-Fc", db]
}

export function buildPgRestoreArgs(connectionUrl: string, dumpPath: string): string[] {
  return ["--clean", "--if-exists", "--no-owner", "--no-privileges", "-d", connectionUrl, dumpPath]
}

export interface MigrationVerificationReport {
  container: string
  dumpPath: string
  sourceTables: string[]
  targetTables: string[]
  missingTables: string[]
}

export function formatMigrationVerificationReport(report: MigrationVerificationReport): string {
  const lines = [
    "",
    "=== Docker -> Embedded PostgreSQL Migration Report ===",
    `  Source container:  ${report.container}`,
    `  Snapshot archive:  ${report.dumpPath}`,
    `  Source tables:     ${report.sourceTables.length}`,
    `  Restored tables:   ${report.targetTables.length}`,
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

function assertDockerContainerRunning(container: string): void {
  const safeContainer = assertValidDockerContainerName(container)
  try {
    const out = execFileSync("docker", ["inspect", "-f", "{{.State.Running}}", safeContainer], {
      stdio: "pipe",
      timeout: 10_000,
    })
      .toString("utf-8")
      .trim()
    if (out !== "true") {
      throw new Error(`Docker container "${safeContainer}" is not running (state: ${out || "unknown"}).`)
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes("is not running")) throw err
    throw new Error(
      `Could not find running Docker container "${safeContainer}". Make sure Docker is running and container "${safeContainer}" is started before migrating.`,
      { cause: err },
    )
  }
}

function listDockerPublicTables(container: string, user: string, db: string): string[] {
  const safeContainer = assertValidDockerContainerName(container)
  const out = execFileSync(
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
    { stdio: "pipe", timeout: 15_000 },
  )
    .toString("utf-8")
    .trim()
  return out ? out.split(/\r?\n/).filter(Boolean) : []
}

async function listTargetPublicTables(connectionUrl: string): Promise<string[]> {
  const client = postgres(connectionUrl, { max: 1, connect_timeout: 5 })
  try {
    const rows = await client<{ tablename: string }[]>`
      SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename
    `
    return rows.map((r) => r.tablename)
  } finally {
    await client.end({ timeout: 2 }).catch(() => undefined)
  }
}

export async function migrateFromDockerCommand(args: string[]): Promise<void> {
  const opts = parseMigrateFromDockerArgs(args)

  console.log(`→ Checking Docker container "${opts.container}"...`)
  assertDockerContainerRunning(opts.container)

  const sourceTables = listDockerPublicTables(opts.container, opts.dockerUser, opts.dockerDb)
  console.log(`  Found ${sourceTables.length} public table(s) in Docker database "${opts.dockerDb}"`)

  const backupsDir = join(opts.dataDir, "backups")
  mkdirSync(backupsDir, { recursive: true, mode: 0o700 })
  chmodSync(backupsDir, 0o700)

  const timestamp = new Date().toISOString().replace(/[:.]/g, "-")
  const dumpPath = join(backupsDir, `docker-migrate-${timestamp}.dump`)

  console.log(`→ Exporting database from Docker container "${opts.container}"...`)
  const dumpArgs = buildDockerDumpArgs(opts.container, opts.dockerUser, opts.dockerDb)
  const dumpFd = openSync(dumpPath, "w", 0o600)
  let dumpResult: ReturnType<typeof spawnSync>
  try {
    // Stream pg_dump stdout directly to disk (no in-memory maxBuffer limit).
    dumpResult = spawnSync("docker", dumpArgs, {
      stdio: ["ignore", dumpFd, "pipe"],
      timeout: 300_000,
    })
  } finally {
    closeSync(dumpFd)
  }

  if (dumpResult.error) {
    rmSync(dumpPath, { force: true })
    throw new Error(`Failed to execute docker pg_dump: ${dumpResult.error.message}`)
  }
  if (dumpResult.status !== 0) {
    rmSync(dumpPath, { force: true })
    const stderr = dumpResult.stderr?.toString("utf-8").trim() ?? ""
    throw new Error(`docker exec pg_dump exited with code ${dumpResult.status}: ${stderr}`)
  }
  chmodSync(dumpPath, 0o600)
  if (!existsSync(dumpPath) || statSync(dumpPath).size === 0) {
    rmSync(dumpPath, { force: true })
    throw new Error(`Exported dump file "${dumpPath}" is empty`)
  }
  console.log(`  Exported snapshot to ${dumpPath} (${statSync(dumpPath).size} bytes)`)

  const lockPath = getDefaultLockPath({ ...process.env, FOURTH_SPARK_DATA_DIR: opts.dataDir })
  const lock = await acquireInstanceLock("serve", {
    path: lockPath,
    label: "fourth-spark server (stop it before running db migrate-from-docker)",
  })

  let embeddedPg: Awaited<ReturnType<typeof startEmbeddedPostgres>> | null = null
  try {
    console.log("→ Starting embedded PostgreSQL 16...")
    embeddedPg = await startEmbeddedPostgres({
      dataDir: opts.dataDir,
      onProgress: (ev) => {
        if (ev.phase === "pg_download" && ev.progress !== undefined && ev.progress % 20 === 0) {
          console.log(`  ${ev.message} (${ev.progress}%)`)
        } else if (ev.phase !== "pg_download") {
          console.log(`  ${ev.message}`)
        }
      },
    })

    console.log("→ Restoring snapshot into embedded PostgreSQL 16...")
    const pgRestoreBin = join(embeddedPg.binDir, "pg_restore")
    const restoreArgs = buildPgRestoreArgs(embeddedPg.connectionUrl, dumpPath)
    const restoreResult = spawnSync(pgRestoreBin, restoreArgs, {
      encoding: "utf-8",
      timeout: 300_000,
    })
    if (restoreResult.error) {
      throw new Error(`Failed to execute pg_restore: ${restoreResult.error.message}`)
    }
    const restoreStderr = (restoreResult.stderr ?? "").trim()
    if (restoreResult.status !== 0 && restoreStderr) {
      console.warn(`  pg_restore reported warnings (exit ${restoreResult.status}):\n${restoreStderr}`)
    }

    const targetTables = await listTargetPublicTables(embeddedPg.connectionUrl)
    const targetSet = new Set(targetTables)
    const missingTables = sourceTables.filter((t) => !targetSet.has(t))

    const report: MigrationVerificationReport = {
      container: opts.container,
      dumpPath,
      sourceTables,
      targetTables,
      missingTables,
    }
    console.log(formatMigrationVerificationReport(report))

    if (missingTables.length > 0) {
      throw new Error(
        `Migration verification failed: ${missingTables.length} table(s) missing in embedded PostgreSQL (${missingTables.join(", ")}). Check pg_restore warnings above.`,
      )
    }
  } finally {
    if (embeddedPg) {
      await embeddedPg.stop().catch(() => undefined)
    }
    await lock.release().catch(() => undefined)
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
  migrate-from-docker    Copy data from running Docker container (fourth-spark-db)
                         into embedded PostgreSQL 16 without removing Docker volumes

Options for migrate-from-docker:
  --container <name>     Docker container name (default: fourth-spark-db)
  --data-dir <path>      Target Fourth Spark data directory`)
      return
    default:
      console.error(`Unknown db subcommand: ${subcommand}`)
      console.error("Run 'fourth-spark db --help' for usage.")
      process.exit(1)
  }
}
