import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import {
  analyzePgRestoreStderr,
  assertSafePgCliArg,
  assertValidDockerContainerName,
  assertValidDockerVolumeName,
  buildDockerDumpArgs,
  buildEphemeralVolumeRunArgs,
  buildPgRestoreArgs,
  DEFAULT_DOCKER_PG_IMAGE,
  DEFAULT_DOCKER_VOLUME,
  formatMigrateEventLine,
  formatMigrationVerificationReport,
  MAX_DOCKER_VOLUME_NAME_LENGTH,
  MIGRATE_EVENT_PREFIX,
  MigrateError,
  type MigrateEventFrame,
  type MigrateFromDockerDeps,
  migrateFromDockerCommand,
  parseMigrateEventLine,
  parseMigrateFromDockerArgs,
  resolveLegacyDockerVolumeFromList,
  STAGING_MIGRATE_DB,
  SWAP_OLD_DB,
} from "../../../src/cli/db"
import type { EmbeddedPostgresHandle } from "../../../src/db/embedded-pg"
import { DatabaseDowngradeError } from "../../../src/db/migrate"
import { InstanceLockError } from "../../../src/lib/instance-lock"
import { logger } from "../../../src/middleware/logger"

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "fs-cli-db-test-"))
  tempDirs.push(dir)
  return dir
}

function createFakeEmbeddedPg(dataDir: string, stopLog?: string[]): EmbeddedPostgresHandle {
  return {
    pid: 4242,
    port: 55432,
    host: "127.0.0.1",
    user: "fourth_spark",
    database: "fourth_spark",
    version: "16.16.0",
    binDir: join(dataDir, "pg-bin"),
    pgDataDir: join(dataDir, "pgdata"),
    logFile: join(dataDir, "logs", "pg.log"),
    connectionUrl: "postgresql://fourth_spark@127.0.0.1:55432/fourth_spark",
    stop: async () => {
      stopLog?.push("pg.stop")
    },
  }
}

function createFakeLock(releaseLog?: string[]) {
  return async () => ({
    info: {
      pid: process.pid,
      token: "test-token",
      startedAt: Date.now(),
      role: "serve" as const,
      at: Date.now(),
    },
    updateInfo: async () => {},
    release: async () => {
      releaseLog?.push("lock.release")
    },
  })
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("cli/db argument parsing, allowlist & NDJSON protocol helpers", () => {
  test("parses flags including --json and --from-url, blocks option injection on container/user/db, and redacts unknown args", () => {
    const parsed = parseMigrateFromDockerArgs([
      "--container=legacy-db",
      "--data-dir",
      "/tmp/custom-fs",
      "--user",
      "pgadmin",
      "--db=appdb",
      "--json",
    ])
    expect(parsed).toEqual({
      container: "legacy-db",
      containerExplicit: true,
      dataDir: "/tmp/custom-fs",
      dockerUser: "pgadmin",
      dockerDb: "appdb",
      json: true,
    })

    const withVolume = parseMigrateFromDockerArgs(["--volume", "fourth-spark_pgdata", "--data-dir", "/tmp/custom-fs"])
    expect(withVolume).toEqual({
      container: "fourth-spark-db",
      volume: "fourth-spark_pgdata",
      dataDir: "/tmp/custom-fs",
      dockerUser: "fourth_spark",
      dockerDb: "fourth_spark",
      json: false,
    })

    const withUrl = parseMigrateFromDockerArgs([
      "--from-url",
      "postgresql://u:supersecret@127.0.0.1:5432/legacy",
      "--data-dir",
      "/tmp/custom-fs",
    ])
    expect(withUrl.fromUrl).toBe("postgresql://u:supersecret@127.0.0.1:5432/legacy")

    expect(() => assertValidDockerContainerName("--privileged")).toThrow(MigrateError)
    expect(() => parseMigrateFromDockerArgs(["--container", "-rm"])).toThrow(MigrateError)
    expect(() => assertValidDockerVolumeName("")).toThrow(MigrateError)
    expect(() => assertValidDockerVolumeName("-foo")).toThrow(MigrateError)
    expect(() => assertValidDockerVolumeName("vol:ro")).toThrow(MigrateError)
    expect(() => assertValidDockerVolumeName("../x")).toThrow(MigrateError)
    expect(() => assertValidDockerVolumeName("/var/lib/pg")).toThrow(MigrateError)
    expect(() => assertValidDockerVolumeName("bad vol")).toThrow(MigrateError)
    expect(() => assertValidDockerVolumeName("vol\n")).toThrow(MigrateError)
    const maxLenVolume = "a".repeat(MAX_DOCKER_VOLUME_NAME_LENGTH)
    expect(assertValidDockerVolumeName(maxLenVolume)).toBe(maxLenVolume)
    const overMaxLenVolume = "a".repeat(MAX_DOCKER_VOLUME_NAME_LENGTH + 1)
    try {
      assertValidDockerVolumeName(overMaxLenVolume)
      expect.unreachable("expected INVALID_ARGS for oversized volume name")
    } catch (err) {
      expect(err).toBeInstanceOf(MigrateError)
      expect((err as MigrateError).code).toBe("INVALID_ARGS")
    }
    for (const badVol of ["-foo", "vol:ro", "../x", overMaxLenVolume]) {
      try {
        parseMigrateFromDockerArgs(["--volume", badVol])
        expect.unreachable(`expected INVALID_ARGS for ${badVol}`)
      } catch (err) {
        expect(err).toBeInstanceOf(MigrateError)
        expect((err as MigrateError).code).toBe("INVALID_ARGS")
      }
    }
    // Mutually exclusive option combinations with --volume
    for (const conflictArgs of [
      ["--volume", "fourth-spark_pgdata", "--from-url", "postgresql://u:p@127.0.0.1:5432/db"],
      ["--volume", "fourth-spark_pgdata", "--container", "fourth-spark-db"],
      ["--container", "custom-db", "--volume", "fourth-spark_pgdata"],
    ]) {
      try {
        parseMigrateFromDockerArgs(conflictArgs)
        expect.unreachable(`expected INVALID_ARGS for conflicting args: ${conflictArgs.join(" ")}`)
      } catch (err) {
        expect(err).toBeInstanceOf(MigrateError)
        expect((err as MigrateError).code).toBe("INVALID_ARGS")
      }
    }
    expect(() => parseMigrateFromDockerArgs(["--volume"])).toThrow(MigrateError)
    expect(() => parseMigrateFromDockerArgs(["--user", "-evil"])).toThrow(MigrateError)
    expect(() => parseMigrateFromDockerArgs(["--db", "--drop"])).toThrow(MigrateError)
    expect(() => assertSafePgCliArg("--user", "bad user")).toThrow(MigrateError)
    expect(() => parseMigrateFromDockerArgs(["--unknown-flag"])).toThrow(MigrateError)
    expect(() => parseMigrateFromDockerArgs(["--container"])).toThrow(MigrateError)

    // P2-2: Unknown arg containing URL credentials MUST be redacted even without --json
    try {
      parseMigrateFromDockerArgs(["--weird=postgresql://admin:LeakSecret88@db.host/app"])
      expect.unreachable("should have thrown")
    } catch (err) {
      expect(err).toBeInstanceOf(MigrateError)
      expect((err as MigrateError).code).toBe("INVALID_ARGS")
      expect((err as Error).message).not.toContain("LeakSecret88")
      expect((err as Error).message).toContain("***")
    }

    // Invalid --from-url must redact credentials in error message
    try {
      parseMigrateFromDockerArgs(["--from-url", "mysql://u:topsecretpass@host/db"])
      expect.unreachable("should have thrown")
    } catch (err) {
      expect(err).toBeInstanceOf(MigrateError)
      expect((err as MigrateError).code).toBe("INVALID_ARGS")
      expect((err as Error).message).not.toContain("topsecretpass")
    }
  })

  test("P0-2: analyzePgRestoreStderr enforces strict benign allowlist and flags COPY failed or DDL errors as fatal", () => {
    const benignOnly = analyzePgRestoreStderr(`
pg_restore: error: could not execute query: ERROR:  unrecognized configuration parameter "transaction_timeout"
Command was: SET transaction_timeout = 0;
pg_restore: error: could not execute query: ERROR:  must be owner of extension plpgsql
Command was: COMMENT ON EXTENSION plpgsql IS 'PL/pgSQL procedural language';
pg_restore: warning: errors ignored on restore: 2
`)
    expect(benignOnly.fatalErrors).toEqual([])
    expect(benignOnly.benignErrors).toHaveLength(2)
    expect(benignOnly.summaryIgnoredCount).toBe(2)

    const mixedWithCopyFailure = analyzePgRestoreStderr(`
pg_restore: error: could not execute query: ERROR:  unrecognized configuration parameter "transaction_timeout"
Command was: SET transaction_timeout = 0;
pg_restore: error: COPY failed for table "messages": ERROR:  invalid input syntax for type json
CONTEXT:  COPY messages, line 42, column content: "{bad"
pg_restore: warning: errors ignored on restore: 2
`)
    expect(mixedWithCopyFailure.benignErrors).toHaveLength(1)
    expect(mixedWithCopyFailure.fatalErrors).toHaveLength(1)
    expect(mixedWithCopyFailure.fatalErrors[0]).toContain('COPY failed for table "messages"')

    const indexFailure = analyzePgRestoreStderr(`
pg_restore: error: could not execute query: ERROR:  could not create unique index "users_email_idx"
DETAIL:  Key (email)=(a@b.com) is duplicated.
pg_restore: warning: errors ignored on restore: 1
`)
    expect(indexFailure.fatalErrors).toHaveLength(1)
    expect(indexFailure.benignErrors).toEqual([])
  })

  test("formats and parses __FOURTH_SPARK_MIGRATE__ NDJSON frames including preMigrateBackupPath", () => {
    const line = formatMigrateEventLine({
      type: "error",
      errorCode: "RESTORE_FAILED",
      message: "restore failed",
      preMigrateBackupPath: "/tmp/pre-docker-migrate.dump",
    })
    expect(line.startsWith(MIGRATE_EVENT_PREFIX)).toBe(true)
    expect(parseMigrateEventLine(line)).toEqual({
      protocol: 1,
      type: "error",
      errorCode: "RESTORE_FAILED",
      message: "restore failed",
      preMigrateBackupPath: "/tmp/pre-docker-migrate.dump",
    })

    expect(parseMigrateEventLine("plain stdout line")).toBeNull()
    expect(parseMigrateEventLine(`${MIGRATE_EVENT_PREFIX}{invalid`)).toBeNull()
    expect(
      parseMigrateEventLine(
        `${MIGRATE_EVENT_PREFIX}${JSON.stringify({ protocol: 2, type: "progress", message: "x" })}`,
      ),
    ).toBeNull()
  })

  test("builds clean pg_restore and docker dump argument lists", () => {
    expect(buildDockerDumpArgs("fourth-spark-db", "fourth_spark", "fourth_spark")).toEqual([
      "exec",
      "fourth-spark-db",
      "pg_dump",
      "-U",
      "fourth_spark",
      "-Fc",
      "fourth_spark",
    ])
    expect(
      buildPgRestoreArgs("postgresql://fourth_spark@127.0.0.1:55432/fourth_spark_migrate_tmp", "/tmp/snap.dump"),
    ).toEqual([
      "--no-owner",
      "--no-privileges",
      "-d",
      "postgresql://fourth_spark@127.0.0.1:55432/fourth_spark_migrate_tmp",
      "/tmp/snap.dump",
    ])
  })
})

describe("cli/db migrateFromDockerCommand", () => {
  test("auto-starts stopped Docker container, polls pg_isready, dumps, stops it in finally, backs up current DB, restores into staging DB, runs runMigrations, verifies, and atomically swaps", async () => {
    const dataDir = makeTempDir()
    const callOrder: string[] = []
    const stdoutLines: string[] = []
    const stderrLines: string[] = []
    let readyAttempts = 0
    let currentTime = 1_700_000_000_000
    const stagingUrl = `postgresql://fourth_spark@127.0.0.1:55432/${STAGING_MIGRATE_DB}`

    const deps: Partial<MigrateFromDockerDeps> = {
      env: { FOURTH_SPARK_DATA_DIR: dataDir },
      skipSignalHandlers: true,
      stdoutWrite: (chunk) => stdoutLines.push(chunk),
      stderrWrite: (chunk) => stderrLines.push(chunk),
      nowFn: () => currentTime,
      sleepFn: async (ms) => {
        currentTime += ms
      },
      acquireLockFn: createFakeLock(callOrder),
      execCommandFn: async (file, args) => {
        if (file === "docker") {
          callOrder.push(`${file}:${args.slice(0, 3).join(" ")}`)
          if (args[0] === "inspect") return { status: 0, stdout: "false\n", stderr: "" }
          if (args[0] === "start") return { status: 0, stdout: "fourth-spark-db\n", stderr: "" }
          if (args[0] === "exec" && args[2] === "pg_isready") {
            readyAttempts++
            if (readyAttempts < 2) {
              return { status: 1, stdout: "", stderr: "not ready yet" }
            }
            return { status: 0, stdout: "accepting connections\n", stderr: "" }
          }
          if (args[0] === "exec" && args[2] === "psql") {
            return { status: 0, stdout: "projects\nsessions\nusers\n", stderr: "" }
          }
          if (args[0] === "stop") return { status: 0, stdout: "fourth-spark-db\n", stderr: "" }
        }
        if (file.endsWith("pg_restore")) {
          callOrder.push("pg_restore")
          expect(args).toContain(stagingUrl)
          // P0-2: Benign PG17 transaction_timeout warning with exit 1 should be allowed
          return {
            status: 1,
            stdout: "",
            stderr:
              'pg_restore: error: could not execute query: ERROR:  unrecognized configuration parameter "transaction_timeout"\nCommand was: SET transaction_timeout = 0;\npg_restore: warning: errors ignored on restore: 1\n',
          }
        }
        throw new Error(`unexpected execCommandFn: ${file} ${args.join(" ")}`)
      },
      spawnDumpToFileFn: async (file, args, destPath) => {
        if (file === "docker") {
          callOrder.push("docker:dump")
          writeFileSync(destPath, "FAKE_DOCKER_DUMP_DATA")
        } else {
          callOrder.push("embedded:pre-migrate-backup")
          expect(args[0]).toBe("-Fc")
          writeFileSync(destPath, "FAKE_CURRENT_DB_BACKUP")
        }
        return { status: 0, stdout: "", stderr: "" }
      },
      startEmbeddedPgFn: async (opts) => {
        callOrder.push("pg.start")
        expect(opts?.signal).toBeDefined()
        return createFakeEmbeddedPg(dataDir, callOrder)
      },
      listTablesByUrlFn: async (url) => {
        if (url === "postgresql://fourth_spark@127.0.0.1:55432/fourth_spark") {
          return ["existing_table"]
        }
        expect(url).toBe(stagingUrl)
        return ["new_feature_table", "projects", "sessions", "users"]
      },
      prepareStagingDatabaseFn: async (_pg, stagingDb) => {
        callOrder.push(`db.prepare:${stagingDb}`)
        return stagingUrl
      },
      swapStagingDatabaseFn: async (_pg, stagingDb, swapOldDb) => {
        callOrder.push(`db.swap:${stagingDb}->${swapOldDb}`)
      },
      cleanupStagingDatabaseFn: async () => {
        callOrder.push("db.cleanup-staging")
      },
      runMigrationsFn: async (dbUrl, opts) => {
        callOrder.push("runMigrations")
        expect(dbUrl).toBe(stagingUrl)
        expect(opts?.pgBinDir).toBe(join(dataDir, "pg-bin"))
        expect(opts?.dataDir).toBe(dataDir)
        return true
      },
    }

    const report = await migrateFromDockerCommand(["--data-dir", dataDir, "--json"], deps)

    expect(report.autoStartedContainer).toBe(true)
    expect(report.migrationsApplied).toBe(true)
    expect(report.sourceTables).toEqual(["projects", "sessions", "users"])
    expect(report.targetTables).toEqual(["new_feature_table", "projects", "sessions", "users"])
    expect(report.missingTables).toEqual([])
    expect(report.preMigrateBackupPath).toBeTruthy()
    expect(report.preMigrateBackupPath ? existsSync(report.preMigrateBackupPath) : false).toBe(true)
    expect(existsSync(report.dumpPath)).toBe(true)

    expect(callOrder).toEqual([
      "docker:inspect -f {{.State.Running}}",
      "docker:start fourth-spark-db",
      "docker:exec fourth-spark-db pg_isready",
      "docker:exec fourth-spark-db pg_isready",
      "docker:exec fourth-spark-db psql",
      "docker:dump",
      "docker:stop fourth-spark-db",
      "pg.start",
      "embedded:pre-migrate-backup",
      `db.prepare:${STAGING_MIGRATE_DB}`,
      "pg_restore",
      "runMigrations",
      `db.swap:${STAGING_MIGRATE_DB}->${SWAP_OLD_DB}`,
      "pg.stop",
      "lock.release",
    ])

    // Every stdout line in --json mode MUST be a valid NDJSON protocol frame
    expect(stdoutLines.length).toBeGreaterThan(0)
    const frames: MigrateEventFrame[] = []
    for (const line of stdoutLines) {
      const parsed = parseMigrateEventLine(line)
      expect(parsed).not.toBeNull()
      if (parsed) frames.push(parsed)
    }
    expect(frames.some((f) => f.type === "progress" && f.step === "docker_start")).toBe(true)
    expect(frames.at(-1)?.type).toBe("done")
    expect(frames.at(-1)?.report?.migrationsApplied).toBe(true)
    // Benign pg_restore warning went to stderr (never polluted stdout)
    expect(stderrLines.join("")).toContain("transaction_timeout")
  })

  test("P0-2: pg_restore COPY failed MUST throw RESTORE_FAILED without swapping target DB", async () => {
    const dataDir = makeTempDir()
    const events: string[] = []
    const stdoutLines: string[] = []
    const stagingUrl = `postgresql://fourth_spark@127.0.0.1:55432/${STAGING_MIGRATE_DB}`

    const deps: Partial<MigrateFromDockerDeps> = {
      env: { FOURTH_SPARK_DATA_DIR: dataDir },
      skipSignalHandlers: true,
      stdoutWrite: (c) => stdoutLines.push(c),
      stderrWrite: () => {},
      acquireLockFn: createFakeLock(events),
      execCommandFn: async (file, args) => {
        if (file === "docker" && args[0] === "inspect") return { status: 0, stdout: "true\n", stderr: "" }
        if (file === "docker" && args[0] === "exec") return { status: 0, stdout: "messages\n", stderr: "" }
        if (file.endsWith("pg_restore")) {
          return {
            status: 1,
            stdout: "",
            stderr:
              'pg_restore: error: COPY failed for table "messages": ERROR:  invalid input syntax for type json\npg_restore: warning: errors ignored on restore: 1\n',
          }
        }
        return { status: 0, stdout: "", stderr: "" }
      },
      spawnDumpToFileFn: async (_file, _args, destPath) => {
        writeFileSync(destPath, "DUMP_BYTES")
        return { status: 0, stdout: "", stderr: "" }
      },
      startEmbeddedPgFn: async () => createFakeEmbeddedPg(dataDir, events),
      listTablesByUrlFn: async () => ["existing_table"],
      prepareStagingDatabaseFn: async () => stagingUrl,
      swapStagingDatabaseFn: async () => {
        events.push("db.swap")
      },
      cleanupStagingDatabaseFn: async () => {
        events.push("db.cleanup-staging")
      },
      runMigrationsFn: async () => {
        events.push("runMigrations")
        return true
      },
    }

    try {
      await migrateFromDockerCommand(["--data-dir", dataDir, "--json"], deps)
      expect.unreachable("should throw RESTORE_FAILED")
    } catch (err) {
      expect(err).toBeInstanceOf(MigrateError)
      expect((err as MigrateError).code).toBe("RESTORE_FAILED")
      expect((err as Error).message).toContain("COPY failed")
      expect((err as Error).message).toContain("pre-docker-migrate-")
    }

    // Target DB was NEVER swapped, staging DB cleaned up before PG stopped
    expect(events).not.toContain("db.swap")
    expect(events).not.toContain("runMigrations")
    expect(events).toEqual(["db.cleanup-staging", "pg.stop", "lock.release"])

    const lastFrame = parseMigrateEventLine(stdoutLines.at(-1) ?? "")
    expect(lastFrame?.type).toBe("error")
    expect(lastFrame?.errorCode).toBe("RESTORE_FAILED")
    expect(lastFrame?.preMigrateBackupPath).toContain("pre-docker-migrate-")
  })

  test("P1-1: runMigrations failure leaves original fourth_spark untouched, cleans staging DB, and surfaces preMigrateBackupPath", async () => {
    const dataDir = makeTempDir()
    const events: string[] = []
    const stdoutLines: string[] = []
    const stagingUrl = `postgresql://fourth_spark@127.0.0.1:55432/${STAGING_MIGRATE_DB}`

    const deps: Partial<MigrateFromDockerDeps> = {
      env: { FOURTH_SPARK_DATA_DIR: dataDir },
      skipSignalHandlers: true,
      stdoutWrite: (c) => stdoutLines.push(c),
      stderrWrite: () => {},
      acquireLockFn: createFakeLock(events),
      execCommandFn: async (file, args) => {
        if (file === "docker" && args[0] === "inspect") return { status: 0, stdout: "true\n", stderr: "" }
        if (file === "docker" && args[0] === "exec") return { status: 0, stdout: "users\n", stderr: "" }
        return { status: 0, stdout: "", stderr: "" }
      },
      spawnDumpToFileFn: async (_file, _args, destPath) => {
        writeFileSync(destPath, "DUMP_BYTES")
        return { status: 0, stdout: "", stderr: "" }
      },
      startEmbeddedPgFn: async () => createFakeEmbeddedPg(dataDir, events),
      listTablesByUrlFn: async () => ["existing_table"],
      prepareStagingDatabaseFn: async () => stagingUrl,
      swapStagingDatabaseFn: async () => {
        events.push("db.swap")
      },
      cleanupStagingDatabaseFn: async () => {
        events.push("db.cleanup-staging")
      },
      runMigrationsFn: async () => {
        throw new DatabaseDowngradeError(["0099_future"], "0025_current")
      },
    }

    await expect(migrateFromDockerCommand(["--data-dir", dataDir, "--json"], deps)).rejects.toThrow(
      DatabaseDowngradeError,
    )
    expect(events).not.toContain("db.swap")
    expect(events).toEqual(["db.cleanup-staging", "pg.stop", "lock.release"])

    const lastFrame = parseMigrateEventLine(stdoutLines.at(-1) ?? "")
    expect(lastFrame?.type).toBe("error")
    expect(lastFrame?.errorCode).toBe("MIGRATION_FAILED")
    expect(lastFrame?.preMigrateBackupPath).toContain("pre-docker-migrate-")
    expect(lastFrame?.message).toContain("pre-docker-migrate-")
  })

  test("P0-1: mid-migration AbortSignal and stdin EOF watchdog cleanly run docker stop, staging DB cleanup, pg.stop, and lock.release", async () => {
    const dataDir = makeTempDir()
    const abortController = new AbortController()
    const cleanupEvents: string[] = []
    const stagingUrl = `postgresql://fourth_spark@127.0.0.1:55432/${STAGING_MIGRATE_DB}`

    // Case 1: External AbortSignal fires during pg_restore after stopped container was auto-started
    const depsAbort: Partial<MigrateFromDockerDeps> = {
      env: { FOURTH_SPARK_DATA_DIR: dataDir },
      skipSignalHandlers: true,
      signal: abortController.signal,
      stdoutWrite: () => {},
      stderrWrite: () => {},
      acquireLockFn: createFakeLock(cleanupEvents),
      execCommandFn: async (file, args, opts) => {
        if (file === "docker" && args[0] === "inspect") return { status: 0, stdout: "false\n", stderr: "" }
        if (file === "docker" && args[0] === "start") return { status: 0, stdout: "ok\n", stderr: "" }
        if (file === "docker" && args[0] === "exec" && args[2] === "pg_isready") {
          return { status: 0, stdout: "ok\n", stderr: "" }
        }
        if (file === "docker" && args[0] === "exec" && args[2] === "psql") {
          return { status: 0, stdout: "users\n", stderr: "" }
        }
        if (file === "docker" && args[0] === "stop") {
          cleanupEvents.push("docker.stop")
          return { status: 0, stdout: "stopped\n", stderr: "" }
        }
        if (file.endsWith("pg_restore")) {
          // Trigger abort mid-restore
          abortController.abort()
          expect(opts?.signal?.aborted).toBe(true)
          return { status: null, stdout: "", stderr: "", aborted: true }
        }
        return { status: 0, stdout: "", stderr: "" }
      },
      spawnDumpToFileFn: async (_f, _a, destPath) => {
        writeFileSync(destPath, "DUMP")
        return { status: 0, stdout: "", stderr: "" }
      },
      startEmbeddedPgFn: async () => createFakeEmbeddedPg(dataDir, cleanupEvents),
      listTablesByUrlFn: async () => [],
      prepareStagingDatabaseFn: async () => stagingUrl,
      swapStagingDatabaseFn: async () => {
        cleanupEvents.push("db.swap")
      },
      cleanupStagingDatabaseFn: async () => {
        cleanupEvents.push("db.cleanup-staging")
      },
    }

    try {
      await migrateFromDockerCommand(["--data-dir", dataDir, "--json"], depsAbort)
      expect.unreachable("should have aborted")
    } catch (err) {
      expect(err).toBeInstanceOf(MigrateError)
      expect((err as MigrateError).code).toBe("ABORTED")
    }
    expect(cleanupEvents).not.toContain("db.swap")
    expect(cleanupEvents).toEqual(["docker.stop", "db.cleanup-staging", "pg.stop", "lock.release"])

    // Case 2: Desktop stdin EOF watchdog aborts an in-flight pg_restore and cleans up completely
    const eofCleanup: string[] = []
    const fakeStdin = new PassThrough()
    const depsEof: Partial<MigrateFromDockerDeps> = {
      env: { FOURTH_SPARK_DATA_DIR: dataDir },
      skipSignalHandlers: true,
      stdin: fakeStdin,
      stdoutWrite: () => {},
      stderrWrite: () => {},
      acquireLockFn: createFakeLock(eofCleanup),
      execCommandFn: async (file, args, opts) => {
        if (file === "docker" && args[0] === "inspect") return { status: 0, stdout: "true\n", stderr: "" }
        if (file === "docker" && args[0] === "exec") return { status: 0, stdout: "users\n", stderr: "" }
        if (file.endsWith("pg_restore")) {
          return await new Promise((resolve) => {
            opts?.signal?.addEventListener(
              "abort",
              () => {
                resolve({ status: null, stdout: "", stderr: "", aborted: true })
              },
              { once: true },
            )
            // Simulate parent Electron/WSL closing stdin pipe
            queueMicrotask(() => fakeStdin.end())
          })
        }
        return { status: 0, stdout: "", stderr: "" }
      },
      spawnDumpToFileFn: async (_f, _a, destPath) => {
        writeFileSync(destPath, "DUMP")
        return { status: 0, stdout: "", stderr: "" }
      },
      startEmbeddedPgFn: async () => createFakeEmbeddedPg(dataDir, eofCleanup),
      listTablesByUrlFn: async () => [],
      prepareStagingDatabaseFn: async () => stagingUrl,
      swapStagingDatabaseFn: async () => {
        eofCleanup.push("db.swap")
      },
      cleanupStagingDatabaseFn: async () => {
        eofCleanup.push("db.cleanup-staging")
      },
    }

    await expect(migrateFromDockerCommand(["--data-dir", dataDir, "--json"], depsEof)).rejects.toThrow(MigrateError)
    expect(eofCleanup).not.toContain("db.swap")
    expect(eofCleanup).toEqual(["db.cleanup-staging", "pg.stop", "lock.release"])
  })

  test("P2-1: standalone CLI with LOG_PRETTY=1 + --json sets desktop mode for logger and keeps stdout 100% protocol frames", async () => {
    const dataDir = makeTempDir()
    const stdoutLines: string[] = []
    const prevPretty = process.env.LOG_PRETTY
    const prevManaged = process.env.FOURTH_SPARK_MANAGED_BY_DESKTOP
    process.env.LOG_PRETTY = "1"
    delete process.env.FOURTH_SPARK_MANAGED_BY_DESKTOP

    let managedDuringRun: string | undefined
    const stagingUrl = `postgresql://fourth_spark@127.0.0.1:55432/${STAGING_MIGRATE_DB}`

    try {
      await migrateFromDockerCommand(["--data-dir", dataDir, "--json"], {
        env: { FOURTH_SPARK_DATA_DIR: dataDir, LOG_PRETTY: "1" },
        skipSignalHandlers: true,
        stdoutWrite: (c) => stdoutLines.push(c),
        stderrWrite: () => {},
        acquireLockFn: createFakeLock(),
        execCommandFn: async (file, args) => {
          if (file === "docker" && args[0] === "inspect") {
            managedDuringRun = process.env.FOURTH_SPARK_MANAGED_BY_DESKTOP
            logger.info({ test: true }, "should never pollute stdout in --json mode")
            return { status: 0, stdout: "true\n", stderr: "" }
          }
          if (file === "docker" && args[0] === "exec") return { status: 0, stdout: "users\n", stderr: "" }
          return { status: 0, stdout: "", stderr: "" }
        },
        spawnDumpToFileFn: async (_f, _a, destPath) => {
          writeFileSync(destPath, "DUMP")
          return { status: 0, stdout: "", stderr: "" }
        },
        startEmbeddedPgFn: async () => createFakeEmbeddedPg(dataDir),
        listTablesByUrlFn: async (url) => (url === stagingUrl ? ["users"] : []),
        prepareStagingDatabaseFn: async () => stagingUrl,
        swapStagingDatabaseFn: async () => {},
        cleanupStagingDatabaseFn: async () => {},
        runMigrationsFn: async () => false,
      })
    } finally {
      if (prevPretty === undefined) delete process.env.LOG_PRETTY
      else process.env.LOG_PRETTY = prevPretty
      if (prevManaged === undefined) delete process.env.FOURTH_SPARK_MANAGED_BY_DESKTOP
      else process.env.FOURTH_SPARK_MANAGED_BY_DESKTOP = prevManaged
    }

    expect(managedDuringRun).toBe("1")
    expect(stdoutLines.length).toBeGreaterThan(0)
    for (const line of stdoutLines) {
      expect(parseMigrateEventLine(line)).not.toBeNull()
    }
  })

  test("stops temporarily-started container in finally even when dump fails and does NOT stop already-running container", async () => {
    const dataDir = makeTempDir()
    const dockerCmds: string[] = []
    const stdoutLines: string[] = []

    const depsFail: Partial<MigrateFromDockerDeps> = {
      env: { FOURTH_SPARK_DATA_DIR: dataDir },
      skipSignalHandlers: true,
      stdoutWrite: (chunk) => stdoutLines.push(chunk),
      stderrWrite: () => {},
      acquireLockFn: createFakeLock(),
      execCommandFn: async (_file, args) => {
        dockerCmds.push(args[0])
        if (args[0] === "inspect") return { status: 0, stdout: "false\n", stderr: "" }
        if (args[0] === "start") return { status: 0, stdout: "fourth-spark-db\n", stderr: "" }
        if (args[0] === "exec" && args[2] === "pg_isready") return { status: 0, stdout: "ok\n", stderr: "" }
        if (args[0] === "exec" && args[2] === "psql") return { status: 0, stdout: "users\n", stderr: "" }
        if (args[0] === "stop") return { status: 0, stdout: "fourth-spark-db\n", stderr: "" }
        return { status: 0, stdout: "", stderr: "" }
      },
      spawnDumpToFileFn: async () => ({ status: 1, stdout: "", stderr: "pg_dump: connection refused" }),
    }

    await expect(migrateFromDockerCommand(["--data-dir", dataDir, "--json"], depsFail)).rejects.toThrow(MigrateError)
    expect(dockerCmds).toContain("start")
    expect(dockerCmds).toContain("stop")
    expect(parseMigrateEventLine(stdoutLines.at(-1) ?? "")?.errorCode).toBe("DUMP_FAILED")

    // Already-running container must never be started or stopped
    const runningCmds: string[] = []
    const stagingUrl = `postgresql://fourth_spark@127.0.0.1:55432/${STAGING_MIGRATE_DB}`
    const report = await migrateFromDockerCommand(["--data-dir", dataDir], {
      env: { FOURTH_SPARK_DATA_DIR: dataDir },
      skipSignalHandlers: true,
      stdoutWrite: () => {},
      stderrWrite: () => {},
      acquireLockFn: createFakeLock(),
      execCommandFn: async (file, args) => {
        if (file === "docker") {
          runningCmds.push(args[0])
          if (args[0] === "inspect") return { status: 0, stdout: "true\n", stderr: "" }
          if (args[0] === "exec") return { status: 0, stdout: "users\n", stderr: "" }
        }
        return { status: 0, stdout: "", stderr: "" }
      },
      spawnDumpToFileFn: async (_f, _a, destPath) => {
        writeFileSync(destPath, "DUMP")
        return { status: 0, stdout: "", stderr: "" }
      },
      startEmbeddedPgFn: async () => createFakeEmbeddedPg(dataDir),
      listTablesByUrlFn: async (url) => (url === stagingUrl ? ["users"] : []),
      prepareStagingDatabaseFn: async () => stagingUrl,
      swapStagingDatabaseFn: async () => {},
      cleanupStagingDatabaseFn: async () => {},
      runMigrationsFn: async () => false,
    })
    expect(report.autoStartedContainer).toBe(false)
    expect(runningCmds).not.toContain("start")
    expect(runningCmds).not.toContain("stop")
  })

  test("fails with VERIFICATION_FAILED when staging DB is missing source tables, and --from-url skips Docker with credential redaction", async () => {
    const dataDir = makeTempDir()
    const stagingUrl = `postgresql://fourth_spark@127.0.0.1:55432/${STAGING_MIGRATE_DB}`
    let swapped = false

    try {
      await migrateFromDockerCommand(["--data-dir", dataDir, "--json"], {
        env: { FOURTH_SPARK_DATA_DIR: dataDir },
        skipSignalHandlers: true,
        stdoutWrite: () => {},
        stderrWrite: () => {},
        acquireLockFn: createFakeLock(),
        execCommandFn: async (file, args) => {
          if (file === "docker" && args[0] === "inspect") return { status: 0, stdout: "true\n", stderr: "" }
          if (file === "docker" && args[0] === "exec")
            return { status: 0, stdout: "projects\nsessions\nusers\n", stderr: "" }
          return { status: 0, stdout: "", stderr: "" }
        },
        spawnDumpToFileFn: async (_f, _a, destPath) => {
          writeFileSync(destPath, "DUMP")
          return { status: 0, stdout: "", stderr: "" }
        },
        startEmbeddedPgFn: async () => createFakeEmbeddedPg(dataDir),
        listTablesByUrlFn: async (url) => (url === stagingUrl ? ["users"] : []),
        prepareStagingDatabaseFn: async () => stagingUrl,
        swapStagingDatabaseFn: async () => {
          swapped = true
        },
        cleanupStagingDatabaseFn: async () => {},
        runMigrationsFn: async () => false,
      })
      expect.unreachable("should have failed verification")
    } catch (err) {
      expect(err).toBeInstanceOf(MigrateError)
      expect((err as MigrateError).code).toBe("VERIFICATION_FAILED")
      expect((err as Error).message).toContain("projects, sessions")
    }
    expect(swapped).toBe(false)

    // --from-url skips Docker and redacts credentials
    const secretUrl = "postgresql://admin:MySuperSecretPwd99@db.internal:5432/fourth_spark"
    const stdoutLines: string[] = []
    let dockerCalled = false

    try {
      await migrateFromDockerCommand(["--data-dir", dataDir, "--from-url", secretUrl, "--json"], {
        env: { FOURTH_SPARK_DATA_DIR: dataDir },
        skipSignalHandlers: true,
        stdoutWrite: (c) => stdoutLines.push(c),
        stderrWrite: () => {},
        acquireLockFn: createFakeLock(),
        execCommandFn: async () => {
          dockerCalled = true
          throw new Error("docker must not be called")
        },
        startEmbeddedPgFn: async () => createFakeEmbeddedPg(dataDir),
        listTablesByUrlFn: async () => ["users"],
        spawnDumpToFileFn: async () => ({
          status: 1,
          stdout: "",
          stderr: `pg_dump: error: connection to ${secretUrl} failed (password=MySuperSecretPwd99)`,
        }),
      })
      expect.unreachable("should throw DUMP_FAILED")
    } catch (err) {
      expect((err as MigrateError).code).toBe("DUMP_FAILED")
      expect((err as Error).message).not.toContain("MySuperSecretPwd99")
      expect((err as Error).message).toContain("***")
    }
    expect(dockerCalled).toBe(false)
    expect(stdoutLines.join("")).not.toContain("MySuperSecretPwd99")
  })

  test("classifies DOCKER_UNAVAILABLE, CONTAINER_NOT_FOUND, and INSTANCE_LOCKED", async () => {
    const dataDir = makeTempDir()

    // 1. DOCKER_UNAVAILABLE (ENOENT) must NOT fall back to `docker volume ls`
    const unavailableDockerSubcmds: string[] = []
    try {
      await migrateFromDockerCommand(["--data-dir", dataDir], {
        skipSignalHandlers: true,
        stdoutWrite: () => {},
        stderrWrite: () => {},
        execCommandFn: async (_file, args) => {
          unavailableDockerSubcmds.push(args[0])
          return {
            status: null,
            stdout: "",
            stderr: "",
            error: Object.assign(new Error("spawn docker ENOENT"), { code: "ENOENT" }),
          }
        },
      })
      expect.unreachable("should throw DOCKER_UNAVAILABLE")
    } catch (err) {
      expect((err as MigrateError).code).toBe("DOCKER_UNAVAILABLE")
    }
    expect(unavailableDockerSubcmds).toEqual(["inspect"])
    expect(unavailableDockerSubcmds).not.toContain("volume")

    // 2. CONTAINER_NOT_FOUND (missing container and zero matching volumes)
    try {
      await migrateFromDockerCommand(["--data-dir", dataDir], {
        skipSignalHandlers: true,
        stdoutWrite: () => {},
        stderrWrite: () => {},
        execCommandFn: async (_file, args) => {
          if (args[0] === "inspect") {
            return { status: 1, stdout: "", stderr: "Error: No such object: fourth-spark-db" }
          }
          if (args[0] === "volume") {
            return { status: 0, stdout: "", stderr: "" }
          }
          throw new Error(`unexpected docker args: ${args.join(" ")}`)
        },
      })
      expect.unreachable("should throw CONTAINER_NOT_FOUND")
    } catch (err) {
      expect((err as MigrateError).code).toBe("CONTAINER_NOT_FOUND")
    }

    // 3. listDockerVolumes unknown error disambiguated via `docker info`
    const disambigFailCmds: string[] = []
    try {
      await migrateFromDockerCommand(["--data-dir", dataDir, "--volume", "fourth-spark_pgdata"], {
        skipSignalHandlers: true,
        stdoutWrite: () => {},
        stderrWrite: () => {},
        execCommandFn: async (_file, args) => {
          disambigFailCmds.push(args[0])
          if (args[0] === "volume") return { status: 1, stdout: "", stderr: "unexpected volume ls failure" }
          if (args[0] === "info") return { status: 1, stdout: "", stderr: "daemon unreachable" }
          throw new Error(`unexpected: ${args.join(" ")}`)
        },
      })
      expect.unreachable("should throw DOCKER_UNAVAILABLE when docker info fails")
    } catch (err) {
      expect((err as MigrateError).code).toBe("DOCKER_UNAVAILABLE")
    }
    expect(disambigFailCmds).toEqual(["volume", "info"])

    const disambigHealthyCmds: string[] = []
    try {
      await migrateFromDockerCommand(["--data-dir", dataDir, "--volume", "fourth-spark_pgdata"], {
        skipSignalHandlers: true,
        stdoutWrite: () => {},
        stderrWrite: () => {},
        execCommandFn: async (_file, args) => {
          disambigHealthyCmds.push(args[0])
          if (args[0] === "volume") return { status: 1, stdout: "", stderr: "unexpected volume ls failure" }
          if (args[0] === "info") return { status: 0, stdout: "Server Version: 27.0.0\n", stderr: "" }
          throw new Error(`unexpected: ${args.join(" ")}`)
        },
      })
      expect.unreachable("should throw CONTAINER_NOT_FOUND when docker info succeeds")
    } catch (err) {
      expect((err as MigrateError).code).toBe("CONTAINER_NOT_FOUND")
    }
    expect(disambigHealthyCmds).toEqual(["volume", "info"])

    // 4. INSTANCE_LOCKED
    try {
      await migrateFromDockerCommand(["--data-dir", dataDir], {
        skipSignalHandlers: true,
        stdoutWrite: () => {},
        stderrWrite: () => {},
        execCommandFn: async () => ({ status: 0, stdout: "true\n", stderr: "" }),
        acquireLockFn: async () => {
          throw new InstanceLockError({
            pid: 999,
            token: "tok",
            startedAt: Date.now(),
            role: "serve",
            at: Date.now(),
          })
        },
      })
      expect.unreachable("should throw INSTANCE_LOCKED")
    } catch (err) {
      expect((err as MigrateError).code).toBe("INSTANCE_LOCKED")
    }
  })

  test("falls back to fourth-spark_pgdata named volume when fourth-spark-db container is missing, uses ephemeral postgres:16-alpine without port mapping, and gracefully stops then removes container without -v", async () => {
    const dataDir = makeTempDir()
    const callOrder: string[] = []
    const dockerInvocations: Array<{ args: string[]; hasSignal: boolean }> = []
    const stdoutLines: string[] = []
    const stderrLines: string[] = []
    let currentTime = 1_700_000_000_000
    let readyAttempts = 0
    const expectedEphemeralName = `fourth-spark-migrate-tmp-${process.pid}-${currentTime}`
    const stagingUrl = `postgresql://fourth_spark@127.0.0.1:55432/${STAGING_MIGRATE_DB}`

    const report = await migrateFromDockerCommand(["--data-dir", dataDir, "--json"], {
      env: { FOURTH_SPARK_DATA_DIR: dataDir },
      skipSignalHandlers: true,
      stdoutWrite: (c) => stdoutLines.push(c),
      stderrWrite: (c) => stderrLines.push(c),
      nowFn: () => currentTime,
      sleepFn: async (ms) => {
        currentTime += ms
      },
      acquireLockFn: createFakeLock(callOrder),
      execCommandFn: async (file, args, opts) => {
        if (file === "docker") {
          dockerInvocations.push({ args: [...args], hasSignal: Boolean(opts?.signal) })
          if (args[0] === "inspect") {
            callOrder.push("docker:inspect")
            return { status: 1, stdout: "", stderr: "Error: No such object: fourth-spark-db" }
          }
          if (args[0] === "volume" && args[1] === "ls") {
            callOrder.push("docker:volume-ls")
            return { status: 0, stdout: "other_vol\nfourth-spark_pgdata\n", stderr: "" }
          }
          if (args[0] === "run") {
            callOrder.push("docker:run")
            expect(args).toEqual(
              buildEphemeralVolumeRunArgs({
                containerName: expectedEphemeralName,
                volume: DEFAULT_DOCKER_VOLUME,
                user: "fourth_spark",
                db: "fourth_spark",
              }),
            )
            expect(args).not.toContain("-p")
            expect(args).not.toContain("--publish")
            expect(args).not.toContain("--rm")
            expect(args).toContain(`${DEFAULT_DOCKER_VOLUME}:/var/lib/postgresql/data`)
            expect(args.at(-1)).toBe(DEFAULT_DOCKER_PG_IMAGE)
            return { status: 0, stdout: "fake-ephemeral-id\n", stderr: "" }
          }
          if (args[0] === "exec" && args[1] === expectedEphemeralName && args[2] === "pg_isready") {
            callOrder.push("docker:pg_isready")
            readyAttempts++
            return readyAttempts < 2
              ? { status: 1, stdout: "", stderr: "starting up" }
              : { status: 0, stdout: "accepting connections\n", stderr: "" }
          }
          if (args[0] === "exec" && args[1] === expectedEphemeralName && args[2] === "psql") {
            callOrder.push("docker:psql")
            return { status: 0, stdout: "projects\nsessions\nusers\n", stderr: "" }
          }
          if (args[0] === "stop") {
            callOrder.push("docker:stop-t10")
            expect(args).toEqual(["stop", "-t", "10", expectedEphemeralName])
            expect(opts?.signal).toBeUndefined()
            return { status: 0, stdout: `${expectedEphemeralName}\n`, stderr: "" }
          }
          if (args[0] === "rm") {
            callOrder.push("docker:rm")
            expect(args).toEqual(["rm", "-f", expectedEphemeralName])
            expect(args).not.toContain("-v")
            expect(args).not.toContain("--volumes")
            expect(opts?.signal).toBeUndefined()
            return { status: 0, stdout: `${expectedEphemeralName}\n`, stderr: "" }
          }
        }
        if (file.endsWith("pg_restore")) {
          callOrder.push("pg_restore")
          return { status: 0, stdout: "", stderr: "" }
        }
        throw new Error(`unexpected execCommandFn: ${file} ${args.join(" ")}`)
      },
      spawnDumpToFileFn: async (file, args, destPath) => {
        if (file === "docker") {
          callOrder.push("docker:dump")
          expect(args).toEqual(["exec", expectedEphemeralName, "pg_dump", "-U", "fourth_spark", "-Fc", "fourth_spark"])
          writeFileSync(destPath, "EPHEMERAL_VOLUME_DUMP_DATA")
        } else {
          callOrder.push("embedded:backup")
          writeFileSync(destPath, "CURRENT_BACKUP")
        }
        return { status: 0, stdout: "", stderr: "" }
      },
      startEmbeddedPgFn: async () => {
        callOrder.push("pg.start")
        return createFakeEmbeddedPg(dataDir, callOrder)
      },
      listTablesByUrlFn: async (url) => (url === stagingUrl ? ["projects", "sessions", "users"] : []),
      prepareStagingDatabaseFn: async () => {
        callOrder.push("db.prepare")
        return stagingUrl
      },
      swapStagingDatabaseFn: async () => {
        callOrder.push("db.swap")
      },
      cleanupStagingDatabaseFn: async () => {
        callOrder.push("db.cleanup-staging")
      },
      runMigrationsFn: async () => {
        callOrder.push("runMigrations")
        return true
      },
    })

    expect(report.sourceVolume).toBe("fourth-spark_pgdata")
    expect(report.usedEphemeralContainer).toBe(true)
    expect(report.container).toBe(expectedEphemeralName)
    expect(report.sourceTables).toEqual(["projects", "sessions", "users"])
    expect(report.missingTables).toEqual([])
    expect(stderrLines).toEqual([])

    expect(callOrder).toEqual([
      "docker:inspect",
      "docker:volume-ls",
      "docker:run",
      "docker:pg_isready",
      "docker:pg_isready",
      "docker:psql",
      "docker:dump",
      "docker:stop-t10",
      "docker:rm",
      "pg.start",
      "db.prepare",
      "pg_restore",
      "runMigrations",
      "db.swap",
      "pg.stop",
      "lock.release",
    ])

    // Verify no docker rm ever passed -v
    const rmCalls = dockerInvocations.filter((c) => c.args[0] === "rm")
    expect(rmCalls).toHaveLength(1)
    expect(rmCalls[0].args).not.toContain("-v")
    expect(rmCalls[0].args).not.toContain("--volumes")

    // Verify NDJSON frames include docker_volume_fallback and done with volume metadata
    const frames = stdoutLines.map((l) => parseMigrateEventLine(l)).filter(Boolean) as MigrateEventFrame[]
    expect(frames.some((f) => f.type === "progress" && f.step === "docker_volume_fallback")).toBe(true)
    const doneFrame = frames.at(-1)
    expect(doneFrame?.type).toBe("done")
    expect(doneFrame?.report?.sourceVolume).toBe("fourth-spark_pgdata")
    expect(doneFrame?.report?.usedEphemeralContainer).toBe(true)

    const formatted = formatMigrationVerificationReport(report)
    expect(formatted).toContain("Source volume:     fourth-spark_pgdata")
    expect(formatted).toContain("temporary postgres:16-alpine container")
  })

  test("volume fallback rejects ambiguous multiple fourth-spark*_pgdata volumes, handles missing volumes, and supports unique variant & explicit --volume", async () => {
    // Helper unit checks for deterministic matching
    expect(resolveLegacyDockerVolumeFromList(["fourth-spark-dev_pgdata", "fourth-spark_pgdata"])).toBe(
      "fourth-spark_pgdata",
    )
    expect(resolveLegacyDockerVolumeFromList(["other", "fourth-spark-darwin-arm64_pgdata"])).toBe(
      "fourth-spark-darwin-arm64_pgdata",
    )

    const dataDir = makeTempDir()

    // 1. Multiple non-exact candidate volumes -> refuse to guess and list candidates
    try {
      await migrateFromDockerCommand(["--data-dir", dataDir, "--json"], {
        skipSignalHandlers: true,
        stdoutWrite: () => {},
        stderrWrite: () => {},
        execCommandFn: async (_file, args) => {
          if (args[0] === "inspect") return { status: 1, stdout: "", stderr: "Error: No such object: fourth-spark-db" }
          if (args[0] === "volume") {
            return {
              status: 0,
              stdout: "fourth-spark-a_pgdata\nfourth-spark-b_pgdata\nunrelated_vol\n",
              stderr: "",
            }
          }
          throw new Error(`unexpected docker command: ${args.join(" ")}`)
        },
      })
      expect.unreachable("should throw CONTAINER_NOT_FOUND on multiple candidate volumes")
    } catch (err) {
      expect(err).toBeInstanceOf(MigrateError)
      expect((err as MigrateError).code).toBe("CONTAINER_NOT_FOUND")
      expect((err as Error).message).toContain("fourth-spark-a_pgdata")
      expect((err as Error).message).toContain("fourth-spark-b_pgdata")
      expect((err as Error).message).toContain("--volume")
    }

    // 2. Neither container nor matching volume exists -> CONTAINER_NOT_FOUND
    try {
      await migrateFromDockerCommand(["--data-dir", dataDir], {
        skipSignalHandlers: true,
        stdoutWrite: () => {},
        stderrWrite: () => {},
        execCommandFn: async (_file, args) => {
          if (args[0] === "inspect") return { status: 1, stdout: "", stderr: "Error: No such object: fourth-spark-db" }
          if (args[0] === "volume") return { status: 0, stdout: "postgres_other\nredis_data\n", stderr: "" }
          throw new Error(`unexpected docker command: ${args.join(" ")}`)
        },
      })
      expect.unreachable("should throw CONTAINER_NOT_FOUND when zero volumes match")
    } catch (err) {
      expect(err).toBeInstanceOf(MigrateError)
      expect((err as MigrateError).code).toBe("CONTAINER_NOT_FOUND")
      expect((err as Error).message).toContain("fourth-spark-db")
      expect((err as Error).message).toContain("fourth-spark_pgdata")
    }

    // 3. Explicit --volume succeeds without calling docker inspect
    const stagingUrl = `postgresql://fourth_spark@127.0.0.1:55432/${STAGING_MIGRATE_DB}`
    const explicitCmds: string[] = []
    const report = await migrateFromDockerCommand(["--data-dir", dataDir, "--volume", "custom_pg_vol"], {
      env: { FOURTH_SPARK_DATA_DIR: dataDir },
      skipSignalHandlers: true,
      stdoutWrite: () => {},
      stderrWrite: () => {},
      nowFn: () => 1_700_000_001_000,
      acquireLockFn: createFakeLock(),
      execCommandFn: async (file, args) => {
        if (file === "docker") {
          explicitCmds.push(args[0])
          if (args[0] === "volume") return { status: 0, stdout: "custom_pg_vol\n", stderr: "" }
          if (args[0] === "run") {
            expect(args).toContain("custom_pg_vol:/var/lib/postgresql/data")
            return { status: 0, stdout: "cid\n", stderr: "" }
          }
          if (args[0] === "exec" && args[2] === "pg_isready") return { status: 0, stdout: "ok\n", stderr: "" }
          if (args[0] === "exec" && args[2] === "psql") return { status: 0, stdout: "users\n", stderr: "" }
          if (args[0] === "stop" || args[0] === "rm") return { status: 0, stdout: "ok\n", stderr: "" }
        }
        return { status: 0, stdout: "", stderr: "" }
      },
      spawnDumpToFileFn: async (_f, _a, destPath) => {
        writeFileSync(destPath, "EXPLICIT_VOL_DUMP")
        return { status: 0, stdout: "", stderr: "" }
      },
      startEmbeddedPgFn: async () => createFakeEmbeddedPg(dataDir),
      listTablesByUrlFn: async (url) => (url === stagingUrl ? ["users"] : []),
      prepareStagingDatabaseFn: async () => stagingUrl,
      swapStagingDatabaseFn: async () => {},
      cleanupStagingDatabaseFn: async () => {},
      runMigrationsFn: async () => false,
    })
    expect(explicitCmds).not.toContain("inspect")
    expect(report.sourceVolume).toBe("custom_pg_vol")
    expect(report.usedEphemeralContainer).toBe(true)

    // 4. Explicit --volume that does not exist -> CONTAINER_NOT_FOUND
    try {
      await migrateFromDockerCommand(["--data-dir", dataDir, "--volume", "missing_vol"], {
        skipSignalHandlers: true,
        stdoutWrite: () => {},
        stderrWrite: () => {},
        execCommandFn: async (_f, args) => {
          if (args[0] === "volume") return { status: 0, stdout: "fourth-spark_pgdata\n", stderr: "" }
          throw new Error(`unexpected: ${args.join(" ")}`)
        },
      })
      expect.unreachable("should throw CONTAINER_NOT_FOUND for missing explicit volume")
    } catch (err) {
      expect(err).toBeInstanceOf(MigrateError)
      expect((err as MigrateError).code).toBe("CONTAINER_NOT_FOUND")
      expect((err as Error).message).toContain("missing_vol")
    }
  })

  test("AbortSignal during ephemeral container pg_dump still runs docker stop -t 10 then docker rm -f without -v and releases lock, and docker run failure throws CONTAINER_START_FAILED", async () => {
    const dataDir = makeTempDir()
    const abortController = new AbortController()
    const cleanupSequence: string[] = []
    const nowTs = 1_700_000_002_000
    const ephemeralName = `fourth-spark-migrate-tmp-${process.pid}-${nowTs}`

    try {
      await migrateFromDockerCommand(["--data-dir", dataDir, "--json"], {
        env: { FOURTH_SPARK_DATA_DIR: dataDir },
        skipSignalHandlers: true,
        signal: abortController.signal,
        stdoutWrite: () => {},
        stderrWrite: () => {},
        nowFn: () => nowTs,
        acquireLockFn: createFakeLock(cleanupSequence),
        execCommandFn: async (file, args, opts) => {
          if (file === "docker") {
            if (args[0] === "inspect")
              return { status: 1, stdout: "", stderr: "Error: No such object: fourth-spark-db" }
            if (args[0] === "volume") return { status: 0, stdout: "fourth-spark_pgdata\n", stderr: "" }
            if (args[0] === "run") return { status: 0, stdout: "cid\n", stderr: "" }
            if (args[0] === "exec" && args[2] === "pg_isready") return { status: 0, stdout: "ok\n", stderr: "" }
            if (args[0] === "exec" && args[2] === "psql") return { status: 0, stdout: "users\n", stderr: "" }
            if (args[0] === "stop") {
              expect(args).toEqual(["stop", "-t", "10", ephemeralName])
              expect(opts?.signal).toBeUndefined()
              cleanupSequence.push("docker.stop-t10")
              return { status: 0, stdout: `${ephemeralName}\n`, stderr: "" }
            }
            if (args[0] === "rm") {
              expect(args).toEqual(["rm", "-f", ephemeralName])
              expect(args).not.toContain("-v")
              expect(args).not.toContain("--volumes")
              expect(opts?.signal).toBeUndefined()
              cleanupSequence.push("docker.rm-f")
              return { status: 0, stdout: `${ephemeralName}\n`, stderr: "" }
            }
          }
          throw new Error(`unexpected exec: ${file} ${args.join(" ")}`)
        },
        spawnDumpToFileFn: async (_file, _args, _destPath, opts) => {
          abortController.abort()
          expect(opts?.signal?.aborted).toBe(true)
          return { status: null, stdout: "", stderr: "", aborted: true }
        },
        startEmbeddedPgFn: async () => createFakeEmbeddedPg(dataDir, cleanupSequence),
      })
      expect.unreachable("should have thrown ABORTED")
    } catch (err) {
      expect(err).toBeInstanceOf(MigrateError)
      expect((err as MigrateError).code).toBe("ABORTED")
    }

    expect(cleanupSequence).toEqual(["docker.stop-t10", "docker.rm-f", "lock.release"])

    // Also verify AbortSignal during pg_restore after volume fallback runs docker stop -t 10, docker rm -f, staging cleanup, pg.stop, and lock.release
    const restoreAbortController = new AbortController()
    const restoreAbortEvents: string[] = []
    const stagingUrl = `postgresql://fourth_spark@127.0.0.1:55432/${STAGING_MIGRATE_DB}`
    try {
      await migrateFromDockerCommand(["--data-dir", dataDir, "--json"], {
        env: { FOURTH_SPARK_DATA_DIR: dataDir },
        skipSignalHandlers: true,
        signal: restoreAbortController.signal,
        stdoutWrite: () => {},
        stderrWrite: () => {},
        nowFn: () => nowTs,
        acquireLockFn: createFakeLock(restoreAbortEvents),
        execCommandFn: async (file, args, opts) => {
          if (file === "docker") {
            if (args[0] === "inspect")
              return { status: 1, stdout: "", stderr: "Error: No such object: fourth-spark-db" }
            if (args[0] === "volume") return { status: 0, stdout: "fourth-spark_pgdata\n", stderr: "" }
            if (args[0] === "run") return { status: 0, stdout: "cid\n", stderr: "" }
            if (args[0] === "exec" && args[2] === "pg_isready") return { status: 0, stdout: "ok\n", stderr: "" }
            if (args[0] === "exec" && args[2] === "psql") return { status: 0, stdout: "users\n", stderr: "" }
            if (args[0] === "stop") {
              expect(args).toEqual(["stop", "-t", "10", ephemeralName])
              restoreAbortEvents.push("docker.stop-t10")
              return { status: 0, stdout: "ok\n", stderr: "" }
            }
            if (args[0] === "rm") {
              expect(args).toEqual(["rm", "-f", ephemeralName])
              expect(args).not.toContain("-v")
              restoreAbortEvents.push("docker.rm-f")
              return { status: 0, stdout: "ok\n", stderr: "" }
            }
          }
          if (file.endsWith("pg_restore")) {
            restoreAbortController.abort()
            expect(opts?.signal?.aborted).toBe(true)
            return { status: null, stdout: "", stderr: "", aborted: true }
          }
          throw new Error(`unexpected exec: ${file} ${args.join(" ")}`)
        },
        spawnDumpToFileFn: async (_file, _args, destPath) => {
          writeFileSync(destPath, "DUMP_BYTES")
          return { status: 0, stdout: "", stderr: "" }
        },
        startEmbeddedPgFn: async () => createFakeEmbeddedPg(dataDir, restoreAbortEvents),
        listTablesByUrlFn: async () => [],
        prepareStagingDatabaseFn: async () => stagingUrl,
        swapStagingDatabaseFn: async () => {
          restoreAbortEvents.push("db.swap")
        },
        cleanupStagingDatabaseFn: async () => {
          restoreAbortEvents.push("db.cleanup-staging")
        },
      })
      expect.unreachable("should have thrown ABORTED during pg_restore")
    } catch (err) {
      expect(err).toBeInstanceOf(MigrateError)
      expect((err as MigrateError).code).toBe("ABORTED")
    }
    expect(restoreAbortEvents).not.toContain("db.swap")
    expect(restoreAbortEvents).toEqual([
      "docker.stop-t10",
      "docker.rm-f",
      "db.cleanup-staging",
      "pg.stop",
      "lock.release",
    ])

    // Also verify docker run failure -> CONTAINER_START_FAILED + silent cleanup when container was never created
    const failStderr: string[] = []
    const failCleanup: string[] = []
    try {
      await migrateFromDockerCommand(["--data-dir", dataDir, "--json"], {
        env: { FOURTH_SPARK_DATA_DIR: dataDir },
        skipSignalHandlers: true,
        stdoutWrite: () => {},
        stderrWrite: (c) => failStderr.push(c),
        nowFn: () => nowTs,
        acquireLockFn: createFakeLock(failCleanup),
        execCommandFn: async (_file, args) => {
          if (args[0] === "inspect") return { status: 1, stdout: "", stderr: "Error: No such object: fourth-spark-db" }
          if (args[0] === "volume") return { status: 0, stdout: "fourth-spark_pgdata\n", stderr: "" }
          if (args[0] === "run") {
            return {
              status: 125,
              stdout: "",
              stderr: "Unable to find image 'postgres:16-alpine' locally: network unreachable",
            }
          }
          if (args[0] === "stop") {
            failCleanup.push("docker.stop-t10")
            return { status: 1, stdout: "", stderr: `Error response from daemon: No such container: ${ephemeralName}` }
          }
          if (args[0] === "rm") {
            failCleanup.push("docker.rm-f")
            return { status: 1, stdout: "", stderr: `Error response from daemon: No such container: ${ephemeralName}` }
          }
          throw new Error(`unexpected: ${args.join(" ")}`)
        },
      })
      expect.unreachable("should throw CONTAINER_START_FAILED")
    } catch (err) {
      expect(err).toBeInstanceOf(MigrateError)
      expect((err as MigrateError).code).toBe("CONTAINER_START_FAILED")
      expect((err as Error).message).toContain("postgres:16-alpine")
    }
    expect(failCleanup).toEqual(["docker.stop-t10", "docker.rm-f", "lock.release"])
    expect(failStderr).toEqual([])
  })

  test("explicit custom --container that does not exist does NOT fall back to fourth-spark_pgdata", async () => {
    const dataDir = makeTempDir()
    const dockerSubcommands: string[] = []

    try {
      await migrateFromDockerCommand(["--data-dir", dataDir, "--container", "my-custom-db"], {
        skipSignalHandlers: true,
        stdoutWrite: () => {},
        stderrWrite: () => {},
        execCommandFn: async (_file, args) => {
          dockerSubcommands.push(args[0])
          if (args[0] === "inspect") {
            return { status: 1, stdout: "", stderr: "Error: No such object: my-custom-db" }
          }
          throw new Error(`volume fallback must not run for explicit --container: ${args.join(" ")}`)
        },
      })
      expect.unreachable("should throw CONTAINER_NOT_FOUND")
    } catch (err) {
      expect(err).toBeInstanceOf(MigrateError)
      expect((err as MigrateError).code).toBe("CONTAINER_NOT_FOUND")
      expect((err as Error).message).toContain("my-custom-db")
    }

    expect(dockerSubcommands).toEqual(["inspect"])
  })
})
