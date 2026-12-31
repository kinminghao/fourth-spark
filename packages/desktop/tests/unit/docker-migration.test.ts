import { afterEach, describe, expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { PassThrough } from "node:stream"
import { fileURLToPath } from "node:url"
import { RemoteServerAdapter } from "../../src/engine/remote-server-adapter"
import { appendDockerBinaryPaths } from "../../src/engine/shell-path"
import { STATIC_WSL_MIGRATE_SCRIPT, WslBridgeAdapter } from "../../src/engine/wsl-bridge-adapter"
import { MIGRATE_EVENT_PREFIX } from "../../src/shared/desktop-protocol"

const testDir = dirname(fileURLToPath(import.meta.url))
const desktopDir = resolve(testDir, "../..")
const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "fs-docker-migrate-test-"))
  tempDirs.push(dir)
  return dir
}

function createFakeSpawnChild(stdoutLines: string[], exitCode: number, stderrText = "") {
  const child = new EventEmitter() as EventEmitter & {
    stdout: PassThrough
    stderr: PassThrough
    stdin: PassThrough
    kill: () => boolean
  }
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.stdin = new PassThrough()
  child.kill = () => true

  queueMicrotask(() => {
    for (const line of stdoutLines) {
      child.stdout.write(line)
    }
    child.stdout.end()
    if (stderrText) {
      child.stderr.write(stderrText)
    }
    child.stderr.end()
    child.emit("close", exitCode, null)
  })
  return child
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("Desktop one-click Docker migration helpers", () => {
  test("appendDockerBinaryPaths appends macOS and Linux Docker binary directories without duplicates", () => {
    const macPath = appendDockerBinaryPaths("/usr/bin:/usr/local/bin", {
      homeDir: "/Users/alice",
      platform: "darwin",
      sep: ":",
    })
    const macParts = macPath.split(":")
    expect(macParts).toContain("/Applications/Docker.app/Contents/Resources/bin")
    expect(macParts).toContain("/opt/homebrew/bin")
    expect(macParts).toContain("/usr/local/bin")
    expect(macParts).toContain("/Users/alice/.docker/bin")
    expect(macParts.filter((p) => p === "/usr/local/bin")).toHaveLength(1)

    const linuxPath = appendDockerBinaryPaths("/home/bob/.local/bin", {
      homeDir: "/home/bob",
      platform: "linux",
      sep: ":",
    })
    expect(linuxPath.split(":")).toEqual(["/home/bob/.local/bin", "/usr/local/bin", "/usr/bin"])
  })

  test("RemoteServerAdapter disables canMigrateFromDocker capability", () => {
    const remote = new RemoteServerAdapter()
    expect(remote.capabilities.canMigrateFromDocker).toBe(false)
  })

  test("boot.html has zero duplicate element IDs and includes migration error action buttons", () => {
    const html = readFileSync(join(desktopDir, "src", "boot", "boot.html"), "utf-8")
    const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1])
    const uniqueIds = new Set(ids)
    expect(ids.length).toBeGreaterThan(10)
    expect(uniqueIds.size).toBe(ids.length)
    expect(uniqueIds.has("retry-migrate-btn")).toBe(true)
    expect(uniqueIds.has("retry-btn")).toBe(true)
  })
})

describe("WslBridgeAdapter.migrateFromDocker", () => {
  test("strictly validates WSL distro name via assertValidWslDistroName before spawning wsl.exe", async () => {
    let spawnCalled = false
    const adapter = new WslBridgeAdapter({
      platform: "win32",
      spawnFn: (() => {
        spawnCalled = true
        throw new Error("should never spawn with invalid distro name")
      }) as unknown as typeof import("node:child_process").spawn,
    })

    expect(adapter.capabilities.canMigrateFromDocker).toBe(true)
    await expect(adapter.migrateFromDocker(undefined, { wslDistro: "-invalid" })).rejects.toThrow(
      /Invalid or unsafe WSL distribution name/,
    )
    await expect(adapter.migrateFromDocker(undefined, { wslDistro: "Ubuntu;rm -rf /" })).rejects.toThrow(
      /Invalid or unsafe WSL distribution name/,
    )
    expect(spawnCalled).toBe(false)
  })

  test("reuses already-synced WSL binary and streams db migrate-from-docker --json progress", async () => {
    const dir = makeTempDir()
    const fakeLinuxBin = join(dir, "fourth-spark-linux-x64")
    writeFileSync(fakeLinuxBin, "fake-linux-elf")
    const fakeSha = "a".repeat(64)

    const spawnedArgs: string[][] = []
    const adapter = new WslBridgeAdapter({
      platform: "win32",
      binaryPath: fakeLinuxBin,
      env: { SYSTEMROOT: "C:\\Windows" },
      computeSha256Fn: async () => ({ sha256: fakeSha, size: 14 }),
      detectWslFn: async () => ({
        code: "WSL_READY",
        selectedDistro: "Ubuntu-24.04",
        allDistros: [{ name: "Ubuntu-24.04", state: "Running", version: 2, isDefault: true, isSystem: false }],
        userDistros: [{ name: "Ubuntu-24.04", state: "Running", version: 2, isDefault: true, isSystem: false }],
        wsl2Distros: [{ name: "Ubuntu-24.04", state: "Running", version: 2, isDefault: true, isSystem: false }],
        wsl1Distros: [],
      }),
      execWslFn: async () => ({
        exitCode: 0,
        stdout: `__FS_WSL_PROBE__\tx86_64\t1000\t${fakeSha}\n`,
        stderr: "",
        timedOut: false,
      }),
      spawnFn: ((_cmd: string, args: string[]) => {
        spawnedArgs.push(args)
        return createFakeSpawnChild(
          [
            `${MIGRATE_EVENT_PREFIX}${JSON.stringify({ protocol: 1, type: "progress", step: "docker_check", message: "正在检查 Docker..." })}\n`,
            `${MIGRATE_EVENT_PREFIX}${JSON.stringify({
              protocol: 1,
              type: "done",
              step: "done",
              message: "WSL 迁移完成",
              report: {
                container: "fourth-spark-db",
                dumpPath: "/home/u/.fourth-spark/backups/docker-migrate.dump",
                sourceTables: ["repos", "sessions"],
                targetTables: ["repos", "sessions"],
                missingTables: [],
                autoStartedContainer: false,
                migrationsApplied: true,
              },
            })}\n`,
          ],
          0,
        )
      }) as unknown as typeof import("node:child_process").spawn,
    })

    const progress: string[] = []
    const res = await adapter.migrateFromDocker((ev) => progress.push(ev.message))

    expect(res.report.sourceTables).toEqual(["repos", "sessions"])
    expect(progress).toEqual(["正在检查 Docker...", "WSL 迁移完成"])
    // Only one spawn (migrate directly — skipped sync because sha256 matched!)
    expect(spawnedArgs).toHaveLength(1)
    expect(spawnedArgs[0]).toEqual([
      "-d",
      "Ubuntu-24.04",
      "--",
      "sh",
      "-c",
      STATIC_WSL_MIGRATE_SCRIPT,
      "fs-wsl-migrate",
      "db",
      "migrate-from-docker",
      "--json",
    ])
  })

  test("syncs WSL binary first when sha256 mismatches, then runs migration", async () => {
    const dir = makeTempDir()
    const fakeLinuxBin = join(dir, "fourth-spark-linux-x64")
    writeFileSync(fakeLinuxBin, "fake-linux-elf-v2")
    const newSha = "b".repeat(64)

    const spawnedArgs: string[][] = []
    const adapter = new WslBridgeAdapter({
      platform: "win32",
      binaryPath: fakeLinuxBin,
      env: { SYSTEMROOT: "C:\\Windows" },
      computeSha256Fn: async () => ({ sha256: newSha, size: 17 }),
      execWslFn: async () => ({
        exitCode: 0,
        stdout: "__FS_WSL_PROBE__\tx86_64\t1000\t\n",
        stderr: "",
        timedOut: false,
      }),
      spawnFn: ((_cmd: string, args: string[]) => {
        spawnedArgs.push(args)
        if (args.includes("fs-wsl-sync")) {
          return createFakeSpawnChild([], 0)
        }
        return createFakeSpawnChild(
          [
            `${MIGRATE_EVENT_PREFIX}${JSON.stringify({
              protocol: 1,
              type: "error",
              errorCode: "CONTAINER_NOT_FOUND",
              message: '未找到旧版 Docker 容器 "fourth-spark-db"',
            })}\n`,
          ],
          1,
          "No such object: fourth-spark-db",
        )
      }) as unknown as typeof import("node:child_process").spawn,
    })

    await expect(adapter.migrateFromDocker(undefined, { wslDistro: "Debian" })).rejects.toThrow(
      /未找到旧版 Docker 容器/,
    )
    expect(spawnedArgs).toHaveLength(2)
    expect(spawnedArgs[0]).toContain("fs-wsl-sync")
    expect(spawnedArgs[1]).toContain("fs-wsl-migrate")
    expect(adapter.getStatus().state).toBe("error")
    expect(adapter.getStatus().error?.code).toBe("CONTAINER_NOT_FOUND")
  })

  test("P0-1: stop() during in-flight WSL migration closes stdin first to trigger Linux EOF watchdog and awaits exit", async () => {
    const dir = makeTempDir()
    const fakeLinuxBin = join(dir, "fourth-spark-linux-x64")
    writeFileSync(fakeLinuxBin, "fake-linux-elf")
    const fakeSha = "c".repeat(64)

    let stdinEnded = false
    let killCalled = false
    let spawnedStdio: unknown

    const adapter = new WslBridgeAdapter({
      platform: "win32",
      binaryPath: fakeLinuxBin,
      env: { SYSTEMROOT: "C:\\Windows" },
      migrationShutdownTimeoutMs: 2_000,
      computeSha256Fn: async () => ({ sha256: fakeSha, size: 14 }),
      execWslFn: async () => ({
        exitCode: 0,
        stdout: `__FS_WSL_PROBE__\tx86_64\t1000\t${fakeSha}\n`,
        stderr: "",
        timedOut: false,
      }),
      spawnFn: ((_cmd: string, _args: string[], opts?: { stdio?: unknown }) => {
        spawnedStdio = opts?.stdio
        const child = new EventEmitter() as EventEmitter & {
          stdout: PassThrough
          stderr: PassThrough
          stdin: PassThrough
          kill: () => boolean
        }
        child.stdout = new PassThrough()
        child.stderr = new PassThrough()
        child.stdin = new PassThrough()
        child.kill = () => {
          killCalled = true
          return true
        }
        child.stdin.on("finish", () => {
          stdinEnded = true
          // Simulate WSL Linux-side EOF Watchdog performing cleanup and exiting after 80ms
          setTimeout(() => {
            child.stdout.end()
            child.stderr.end()
            child.emit("close", 0, null)
          }, 80)
        })
        queueMicrotask(() => {
          child.stdout.write(
            `${MIGRATE_EVENT_PREFIX}${JSON.stringify({ protocol: 1, type: "progress", step: "pg_restore", message: "Restoring..." })}\n`,
          )
        })
        return child
      }) as unknown as typeof import("node:child_process").spawn,
    })

    let started!: () => void
    const startedGate = new Promise<void>((r) => {
      started = r
    })

    const migOutcome = adapter
      .migrateFromDocker(
        () => {
          started()
        },
        { wslDistro: "Ubuntu-24.04" },
      )
      .then(
        () => null,
        (err: unknown) => (err instanceof Error ? err : new Error(String(err))),
      )
    await startedGate

    expect(spawnedStdio).toEqual(["pipe", "pipe", "pipe"])
    const t0 = Date.now()
    await adapter.stop("DESKTOP_SHUTDOWN")
    const elapsed = Date.now() - t0

    expect(stdinEnded).toBe(true)
    expect(killCalled).toBe(false)
    expect(elapsed).toBeGreaterThanOrEqual(60)
    const migErr = await migOutcome
    expect(migErr?.message).toMatch(/取消/)
    expect(adapter.getStatus().state).toBe("stopped")
  })

  test("P2-2: bounds WSL migration stderrTail to 80 lines via ring buffer", async () => {
    const dir = makeTempDir()
    const fakeLinuxBin = join(dir, "fourth-spark-linux-x64")
    writeFileSync(fakeLinuxBin, "fake-linux-elf")
    const fakeSha = "d".repeat(64)

    const manyStderrLines = `${Array.from({ length: 120 }, (_, i) => `wsl-stderr-${i + 1}`).join("\n")}\n`

    const adapter = new WslBridgeAdapter({
      platform: "win32",
      binaryPath: fakeLinuxBin,
      env: { SYSTEMROOT: "C:\\Windows" },
      computeSha256Fn: async () => ({ sha256: fakeSha, size: 14 }),
      execWslFn: async () => ({
        exitCode: 0,
        stdout: `__FS_WSL_PROBE__\tx86_64\t1000\t${fakeSha}\n`,
        stderr: "",
        timedOut: false,
      }),
      spawnFn: (() =>
        createFakeSpawnChild(
          [
            `${MIGRATE_EVENT_PREFIX}${JSON.stringify({
              protocol: 1,
              type: "error",
              errorCode: "RESTORE_FAILED",
              message: "pg_restore failed",
            })}\n`,
          ],
          1,
          manyStderrLines,
        )) as unknown as typeof import("node:child_process").spawn,
    })

    await expect(adapter.migrateFromDocker(undefined, { wslDistro: "Ubuntu-24.04" })).rejects.toThrow(
      /pg_restore failed/,
    )
    const tail = adapter.getStatus().error?.stderrTail ?? []
    expect(tail).toHaveLength(80)
    expect(tail[0]).toBe("wsl-stderr-41")
    expect(tail[79]).toBe("wsl-stderr-120")
  })
})
