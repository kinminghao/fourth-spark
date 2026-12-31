import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  assertValidDockerContainerName,
  buildDockerDumpArgs,
  buildPgRestoreArgs,
  formatMigrateEventLine,
  MIGRATE_EVENT_PREFIX,
  MigrateError,
  type MigrateEventFrame,
  type MigrateFromDockerDeps,
  migrateFromDockerCommand,
  parseMigrateEventLine,
  parseMigrateFromDockerArgs,
} from "../../../src/cli/db"
import type { EmbeddedPostgresHandle } from "../../../src/db/embedded-pg"
import { DatabaseDowngradeError } from "../../../src/db/migrate"
import { InstanceLockError } from "../../../src/lib/instance-lock"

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

describe("cli/db argument parsing & NDJSON protocol helpers", () => {
  test("parses flags including --json and --from-url and rejects option injection", () => {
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
      dataDir: "/tmp/custom-fs",
      dockerUser: "pgadmin",
      dockerDb: "appdb",
      json: true,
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
    expect(() => parseMigrateFromDockerArgs(["--unknown-flag"])).toThrow(MigrateError)
    expect(() => parseMigrateFromDockerArgs(["--container"])).toThrow(MigrateError)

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

  test("formats and parses __FOURTH_SPARK_MIGRATE__ NDJSON frames", () => {
    const line = formatMigrateEventLine({
      type: "progress",
      step: "docker_start",
      message: "Starting stopped container",
    })
    expect(line.startsWith(MIGRATE_EVENT_PREFIX)).toBe(true)
    expect(parseMigrateEventLine(line)).toEqual({
      protocol: 1,
      type: "progress",
      step: "docker_start",
      message: "Starting stopped container",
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
    expect(buildPgRestoreArgs("postgresql://fourth_spark@127.0.0.1:55432/fourth_spark", "/tmp/snap.dump")).toEqual([
      "--no-owner",
      "--no-privileges",
      "-d",
      "postgresql://fourth_spark@127.0.0.1:55432/fourth_spark",
      "/tmp/snap.dump",
    ])
  })
})

describe("cli/db migrateFromDockerCommand", () => {
  test("auto-starts stopped Docker container, polls pg_isready, dumps, stops it in finally, backs up current DB, recreates DB, restores, and runs runMigrations in order", async () => {
    const dataDir = makeTempDir()
    const callOrder: string[] = []
    const stdoutLines: string[] = []
    const stderrLines: string[] = []
    let readyAttempts = 0
    let targetListCalls = 0
    let currentTime = 1_700_000_000_000

    const deps: Partial<MigrateFromDockerDeps> = {
      env: { FOURTH_SPARK_DATA_DIR: dataDir },
      stdoutWrite: (chunk) => stdoutLines.push(chunk),
      stderrWrite: (chunk) => stderrLines.push(chunk),
      nowFn: () => currentTime,
      sleepFn: async (ms) => {
        currentTime += ms
      },
      acquireLockFn: createFakeLock(callOrder),
      execFileSyncFn: (file, args) => {
        callOrder.push(`${file}:${args.slice(0, 3).join(" ")}`)
        if (file === "docker" && args[0] === "inspect") {
          return "false\n"
        }
        if (file === "docker" && args[0] === "start") {
          return "fourth-spark-db\n"
        }
        if (file === "docker" && args[0] === "exec" && args[2] === "pg_isready") {
          readyAttempts++
          if (readyAttempts < 2) {
            throw new Error("accepting connections: not yet")
          }
          return "accepting connections\n"
        }
        if (file === "docker" && args[0] === "exec" && args[2] === "psql") {
          return "projects\nsessions\nusers\n"
        }
        if (file === "docker" && args[0] === "stop") {
          return "fourth-spark-db\n"
        }
        throw new Error(`unexpected execFileSync: ${file} ${args.join(" ")}`)
      },
      spawnDumpToFileFn: (file, args, destPath) => {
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
      startEmbeddedPgFn: async () => {
        callOrder.push("pg.start")
        return createFakeEmbeddedPg(dataDir, callOrder)
      },
      listTablesByUrlFn: async () => {
        targetListCalls++
        if (targetListCalls === 1) {
          // Existing tables in current embedded DB -> triggers pre-migrate backup
          return ["existing_table"]
        }
        if (targetListCalls === 2) {
          // Restored tables before runMigrations
          return ["projects", "sessions", "users"]
        }
        // Final verification after runMigrations adds a new v0.22 table
        return ["new_feature_table", "projects", "sessions", "users"]
      },
      recreateTargetDatabaseFn: async () => {
        callOrder.push("db.recreate")
      },
      spawnSyncFn: (file, args) => {
        callOrder.push("pg_restore")
        expect(file).toEndWith("pg_restore")
        expect(args.slice(0, 2)).toEqual(["--no-owner", "--no-privileges"])
        return { status: 0, stdout: "", stderr: "" }
      },
      runMigrationsFn: async (dbUrl, opts) => {
        callOrder.push("runMigrations")
        expect(dbUrl).toBe("postgresql://fourth_spark@127.0.0.1:55432/fourth_spark")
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

    // Verify exact order: inspect -> start -> pg_isready x2 -> psql -> dump -> stop -> pg.start -> backup -> recreate -> pg_restore -> runMigrations -> pg.stop -> lock.release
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
      "db.recreate",
      "pg_restore",
      "runMigrations",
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
    expect(stderrLines).toEqual([])
  })

  test("stops temporarily-started container in finally even when dump fails", async () => {
    const dataDir = makeTempDir()
    const dockerCmds: string[] = []
    const stdoutLines: string[] = []

    const deps: Partial<MigrateFromDockerDeps> = {
      env: { FOURTH_SPARK_DATA_DIR: dataDir },
      stdoutWrite: (chunk) => stdoutLines.push(chunk),
      stderrWrite: () => {},
      acquireLockFn: createFakeLock(),
      execFileSyncFn: (_file, args) => {
        dockerCmds.push(args[0])
        if (args[0] === "inspect") return "false\n"
        if (args[0] === "start") return "fourth-spark-db\n"
        if (args[0] === "exec" && args[2] === "pg_isready") return "accepting\n"
        if (args[0] === "exec" && args[2] === "psql") return "users\n"
        if (args[0] === "stop") return "fourth-spark-db\n"
        return ""
      },
      spawnDumpToFileFn: () => ({ status: 1, stdout: "", stderr: "pg_dump: connection refused" }),
    }

    await expect(migrateFromDockerCommand(["--data-dir", dataDir, "--json"], deps)).rejects.toThrow(MigrateError)
    expect(dockerCmds).toContain("start")
    expect(dockerCmds).toContain("stop")

    const lastFrame = parseMigrateEventLine(stdoutLines.at(-1) ?? "")
    expect(lastFrame?.type).toBe("error")
    expect(lastFrame?.errorCode).toBe("DUMP_FAILED")
  })

  test("does NOT stop an already-running Docker container", async () => {
    const dataDir = makeTempDir()
    const dockerCmds: string[] = []

    const deps: Partial<MigrateFromDockerDeps> = {
      env: { FOURTH_SPARK_DATA_DIR: dataDir },
      stdoutWrite: () => {},
      stderrWrite: () => {},
      acquireLockFn: createFakeLock(),
      execFileSyncFn: (_file, args) => {
        dockerCmds.push(args[0])
        if (args[0] === "inspect") return "true\n"
        if (args[0] === "exec" && args[2] === "psql") return "users\n"
        throw new Error(`unexpected docker command: ${args.join(" ")}`)
      },
      spawnDumpToFileFn: (_file, _args, destPath) => {
        writeFileSync(destPath, "DUMP_BYTES")
        return { status: 0, stdout: "", stderr: "" }
      },
      startEmbeddedPgFn: async () => createFakeEmbeddedPg(dataDir),
      listTablesByUrlFn: async () => ["users"],
      recreateTargetDatabaseFn: async () => {},
      spawnSyncFn: () => ({ status: 0, stdout: "", stderr: "" }),
      runMigrationsFn: async () => false,
    }

    const report = await migrateFromDockerCommand(["--data-dir", dataDir], deps)
    expect(report.autoStartedContainer).toBe(false)
    expect(report.migrationsApplied).toBe(false)
    expect(dockerCmds).not.toContain("start")
    expect(dockerCmds).not.toContain("stop")
  })

  test("fails with VERIFICATION_FAILED when restored database is missing source tables", async () => {
    const dataDir = makeTempDir()
    const stdoutLines: string[] = []
    let targetCalls = 0

    const deps: Partial<MigrateFromDockerDeps> = {
      env: { FOURTH_SPARK_DATA_DIR: dataDir },
      stdoutWrite: (chunk) => stdoutLines.push(chunk),
      stderrWrite: () => {},
      acquireLockFn: createFakeLock(),
      execFileSyncFn: (_file, args) => {
        if (args[0] === "inspect") return "true\n"
        if (args[0] === "exec" && args[2] === "psql") return "projects\nsessions\nusers\n"
        return ""
      },
      spawnDumpToFileFn: (_file, _args, destPath) => {
        writeFileSync(destPath, "DUMP_BYTES")
        return { status: 0, stdout: "", stderr: "" }
      },
      startEmbeddedPgFn: async () => createFakeEmbeddedPg(dataDir),
      listTablesByUrlFn: async () => {
        targetCalls++
        if (targetCalls === 1) return []
        return ["users"] // missing projects & sessions
      },
      recreateTargetDatabaseFn: async () => {},
      spawnSyncFn: () => ({ status: 0, stdout: "", stderr: "" }),
      runMigrationsFn: async () => false,
    }

    try {
      await migrateFromDockerCommand(["--data-dir", dataDir, "--json"], deps)
      expect.unreachable("should have failed verification")
    } catch (err) {
      expect(err).toBeInstanceOf(MigrateError)
      expect((err as MigrateError).code).toBe("VERIFICATION_FAILED")
      expect((err as Error).message).toContain("projects, sessions")
    }

    const lastFrame = parseMigrateEventLine(stdoutLines.at(-1) ?? "")
    expect(lastFrame?.type).toBe("error")
    expect(lastFrame?.errorCode).toBe("VERIFICATION_FAILED")
  })

  test("--from-url skips Docker and redacts credentials in reports, errors, and --json frames", async () => {
    const dataDir = makeTempDir()
    const secretUrl = "postgresql://admin:MySuperSecretPwd99@db.internal:5432/fourth_spark"
    const stdoutLines: string[] = []
    let dockerCalled = false

    const deps: Partial<MigrateFromDockerDeps> = {
      env: { FOURTH_SPARK_DATA_DIR: dataDir },
      stdoutWrite: (chunk) => stdoutLines.push(chunk),
      stderrWrite: () => {},
      acquireLockFn: createFakeLock(),
      execFileSyncFn: () => {
        dockerCalled = true
        throw new Error("docker must not be called in --from-url mode")
      },
      startEmbeddedPgFn: async () => createFakeEmbeddedPg(dataDir),
      listTablesByUrlFn: async () => ["users"],
      spawnDumpToFileFn: () => ({
        status: 1,
        stdout: "",
        stderr: `pg_dump: error: connection to ${secretUrl} failed (password=MySuperSecretPwd99)`,
      }),
    }

    try {
      await migrateFromDockerCommand(["--data-dir", dataDir, "--from-url", secretUrl, "--json"], deps)
      expect.unreachable("should have thrown DUMP_FAILED")
    } catch (err) {
      expect(err).toBeInstanceOf(MigrateError)
      expect((err as MigrateError).code).toBe("DUMP_FAILED")
      expect((err as Error).message).not.toContain("MySuperSecretPwd99")
      expect((err as Error).message).toContain("***")
    }

    expect(dockerCalled).toBe(false)
    const allStdout = stdoutLines.join("")
    expect(allStdout).not.toContain("MySuperSecretPwd99")
    const lastFrame = parseMigrateEventLine(stdoutLines.at(-1) ?? "")
    expect(lastFrame?.type).toBe("error")
    expect(lastFrame?.errorCode).toBe("DUMP_FAILED")
  })

  test("classifies DOCKER_UNAVAILABLE, CONTAINER_NOT_FOUND, INSTANCE_LOCKED, and DatabaseDowngradeError", async () => {
    const dataDir = makeTempDir()

    // 1. DOCKER_UNAVAILABLE (ENOENT)
    const enoentErr = Object.assign(new Error("spawn docker ENOENT"), { code: "ENOENT" })
    try {
      await migrateFromDockerCommand(["--data-dir", dataDir], {
        stdoutWrite: () => {},
        stderrWrite: () => {},
        execFileSyncFn: () => {
          throw enoentErr
        },
      })
      expect.unreachable("should throw DOCKER_UNAVAILABLE")
    } catch (err) {
      expect((err as MigrateError).code).toBe("DOCKER_UNAVAILABLE")
    }

    // 2. CONTAINER_NOT_FOUND
    const notFoundErr = Object.assign(new Error("Command failed"), {
      stderr: "Error: No such object: fourth-spark-db",
    })
    try {
      await migrateFromDockerCommand(["--data-dir", dataDir], {
        stdoutWrite: () => {},
        stderrWrite: () => {},
        execFileSyncFn: () => {
          throw notFoundErr
        },
      })
      expect.unreachable("should throw CONTAINER_NOT_FOUND")
    } catch (err) {
      expect((err as MigrateError).code).toBe("CONTAINER_NOT_FOUND")
    }

    // 3. INSTANCE_LOCKED
    try {
      await migrateFromDockerCommand(["--data-dir", dataDir], {
        stdoutWrite: () => {},
        stderrWrite: () => {},
        execFileSyncFn: () => "true\n",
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

    // 4. DatabaseDowngradeError propagated and emitted as MIGRATION_FAILED in --json mode
    const downgradeStdout: string[] = []
    let listCalls = 0
    try {
      await migrateFromDockerCommand(["--data-dir", dataDir, "--json"], {
        env: { FOURTH_SPARK_DATA_DIR: dataDir },
        stdoutWrite: (c) => downgradeStdout.push(c),
        stderrWrite: () => {},
        acquireLockFn: createFakeLock(),
        execFileSyncFn: (_f, args) => (args[0] === "inspect" ? "true\n" : "users\n"),
        spawnDumpToFileFn: (_f, _a, destPath) => {
          writeFileSync(destPath, "DUMP")
          return { status: 0, stdout: "", stderr: "" }
        },
        startEmbeddedPgFn: async () => createFakeEmbeddedPg(dataDir),
        listTablesByUrlFn: async () => (++listCalls === 1 ? [] : ["users"]),
        recreateTargetDatabaseFn: async () => {},
        spawnSyncFn: () => ({ status: 0, stdout: "", stderr: "" }),
        runMigrationsFn: async () => {
          throw new DatabaseDowngradeError(["0099_future"], "0025_current")
        },
      })
      expect.unreachable("should throw DatabaseDowngradeError")
    } catch (err) {
      expect(err).toBeInstanceOf(DatabaseDowngradeError)
    }
    const lastDowngradeFrame = parseMigrateEventLine(downgradeStdout.at(-1) ?? "")
    expect(lastDowngradeFrame?.type).toBe("error")
    expect(lastDowngradeFrame?.errorCode).toBe("MIGRATION_FAILED")
  })
})
