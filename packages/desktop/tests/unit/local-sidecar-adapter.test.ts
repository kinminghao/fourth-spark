import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  LocalSidecarAdapter,
  MAX_STDERR_TAIL_LINES,
  resolveSidecarCommand,
} from "../../src/engine/local-sidecar-adapter"
import type { EngineStatusSnapshot } from "../../src/shared/engine-types"

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "fs-sidecar-test-"))
  tempDirs.push(dir)
  return dir
}

function writeFakeSidecar(dir: string, filename: string, body: string): string {
  const filePath = join(dir, filename)
  writeFileSync(filePath, `#!/usr/bin/env bun\n${body}\n`, { mode: 0o755 })
  chmodSync(filePath, 0o755)
  return filePath
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("LocalSidecarAdapter", () => {
  test("resolveSidecarCommand respects priority: env > packaged > dev-binary > dev-source", () => {
    const root = makeTempDir()
    const resourcesPath = join(root, "Resources")
    const devRepoRoot = join(root, "repo")
    mkdirSync(join(resourcesPath, "bin"), { recursive: true })
    mkdirSync(join(devRepoRoot, "dist"), { recursive: true })
    mkdirSync(join(devRepoRoot, "packages", "server", "src"), { recursive: true })

    const packagedBin = join(resourcesPath, "bin", "fourth-spark")
    const devBin = join(devRepoRoot, "dist", "fourth-spark")
    const devCli = join(devRepoRoot, "packages", "server", "src", "cli.ts")
    writeFileSync(packagedBin, "bin")
    writeFileSync(devBin, "bin")
    writeFileSync(devCli, "// cli")

    expect(
      resolveSidecarCommand({
        env: { FOURTH_SPARK_SIDECAR_BIN: "/custom/fourth-spark" },
        resourcesPath,
        devRepoRoot,
      })?.source,
    ).toBe("env")

    expect(resolveSidecarCommand({ env: {}, resourcesPath, devRepoRoot })?.source).toBe("packaged")
    expect(resolveSidecarCommand({ env: {}, devRepoRoot })?.source).toBe("dev-binary")

    rmSync(devBin)
    const devSrc = resolveSidecarCommand({ env: {}, devRepoRoot })
    expect(devSrc?.source).toBe("dev-source")
    expect(devSrc?.command).toBe("bun")
  })

  test("streams phase events -> ready and gracefully stops via stdin shutdown command", async () => {
    const root = makeTempDir()
    const shutdownLog = join(root, "shutdown.txt")
    const script = writeFakeSidecar(
      root,
      "fake-sidecar.ts",
      `
import { writeFileSync } from "node:fs"
const emit = (ev: unknown) => process.stdout.write("__FOURTH_SPARK_EVENT__ " + JSON.stringify({ protocol: 1, ...ev }) + "\\n")
emit({ type: "phase", phase: "pg_download", progress: 40, message: "Downloading PG" })
emit({ type: "phase", phase: "pg_init", message: "Init PG" })
emit({ type: "phase", phase: "pg_start", message: "Start PG" })
emit({ type: "phase", phase: "migrate", message: "Migrate" })
emit({ type: "phase", phase: "http_start", message: "HTTP" })
emit({
  type: "ready",
  version: "0.21.0",
  pid: process.pid,
  host: "127.0.0.1",
  port: 3456,
  url: "http://127.0.0.1:3456",
  db: { mode: "embedded", host: "127.0.0.1", port: 55432, version: "16.16.0" },
})
process.stdin.setEncoding("utf-8")
process.stdin.on("data", (chunk) => {
  if (chunk.includes('"shutdown"')) {
    writeFileSync(${JSON.stringify(shutdownLog)}, "graceful-stdin")
    emit({ type: "stopping", reason: "DESKTOP_SHUTDOWN" })
    process.exit(0)
  }
})
`,
    )

    const adapter = new LocalSidecarAdapter({
      binaryPath: script,
      resolvePathFn: async () => process.env.PATH ?? "",
      pickPortFn: async () => 3456,
    })

    const phases: string[] = []
    adapter.onEvent((ev) => {
      if (ev.type === "status" && ev.snapshot.phase) {
        phases.push(ev.snapshot.phase)
      }
    })

    const ready = await adapter.start({ dataDir: join(root, "data") })
    expect(ready.url).toBe("http://127.0.0.1:3456")
    expect(ready.version).toBe("0.21.0")
    expect(phases).toEqual(["pg_download", "pg_init", "pg_start", "migrate", "http_start"])

    await adapter.stop("DESKTOP_SHUTDOWN")
    expect(adapter.getStatus().state).toBe("stopped")
    expect(await Bun.file(shutdownLog).text()).toBe("graceful-stdin")
  })

  test("escalates stdin shutdown -> SIGTERM -> SIGKILL when sidecar refuses to exit", async () => {
    const root = makeTempDir()
    const script = writeFakeSidecar(
      root,
      "stubborn-sidecar.ts",
      `
process.on("SIGTERM", () => {
  // Intentionally ignore SIGTERM to verify SIGKILL escalation
})
process.stdout.write("__FOURTH_SPARK_EVENT__ " + JSON.stringify({
  protocol: 1,
  type: "ready",
  version: "0.21.0",
  pid: process.pid,
  host: "127.0.0.1",
  port: 3457,
  url: "http://127.0.0.1:3457",
  db: { mode: "embedded", host: "127.0.0.1", port: 55432, version: "16.16.0" },
}) + "\\n")
setInterval(() => {}, 1000)
`,
    )

    const adapter = new LocalSidecarAdapter({
      binaryPath: script,
      resolvePathFn: async () => process.env.PATH ?? "",
      pickPortFn: async () => 3457,
      shutdownTimeoutMs: 60,
      sigtermTimeoutMs: 60,
      sigkillTimeoutMs: 1000,
    })

    const ready = await adapter.start({ dataDir: join(root, "data") })
    expect(ready.pid).toBeGreaterThan(0)

    const t0 = Date.now()
    await adapter.stop("DESKTOP_SHUTDOWN")
    const elapsed = Date.now() - t0
    expect(adapter.getStatus().state).toBe("stopped")
    expect(elapsed).toBeGreaterThanOrEqual(100)
    expect(elapsed).toBeLessThan(2000)
  })

  test("captures last 80 lines of stderr on unexpected crash", async () => {
    const root = makeTempDir()
    const script = writeFakeSidecar(
      root,
      "crashing-sidecar.ts",
      `
for (let i = 1; i <= 110; i++) {
  process.stderr.write("stderr-line-" + i + "\\n")
}
process.exit(2)
`,
    )

    const adapter = new LocalSidecarAdapter({
      binaryPath: script,
      resolvePathFn: async () => process.env.PATH ?? "",
      pickPortFn: async () => 3458,
    })

    await expect(adapter.start({ dataDir: join(root, "data") })).rejects.toThrow()
    const status = adapter.getStatus()
    expect(status.state).toBe("error")
    expect(status.error?.code).toBe("SIDECAR_EXITED_UNEXPECTEDLY")
    expect(status.error?.stderrTail).toHaveLength(MAX_STDERR_TAIL_LINES)
    expect(status.error?.stderrTail?.[0]).toBe("stderr-line-31")
    expect(status.error?.stderrTail?.[MAX_STDERR_TAIL_LINES - 1]).toBe("stderr-line-110")
  })

  test("enriches INSTANCE_LOCKED with existingInstanceUrl and supports attachIfRunning without killing external CLI", async () => {
    const root = makeTempDir()
    const script = writeFakeSidecar(
      root,
      "locked-sidecar.ts",
      `
process.stdout.write("__FOURTH_SPARK_EVENT__ " + JSON.stringify({
  protocol: 1,
  type: "error",
  code: "INSTANCE_LOCKED",
  fatal: true,
  message: "Another fourth-spark instance holds server.lock",
}) + "\\n")
process.exit(1)
`,
    )

    const adapter = new LocalSidecarAdapter({
      binaryPath: script,
      resolvePathFn: async () => process.env.PATH ?? "",
      pickPortFn: async () => 3000,
      probeExistingFn: async () => ({
        url: "http://127.0.0.1:3000",
        host: "127.0.0.1",
        port: 3000,
        pid: 99999,
        version: "0.21.0",
        dbMode: "embedded",
        pgPort: 55432,
      }),
    })

    await expect(adapter.start({ dataDir: join(root, "data") })).rejects.toThrow()
    const errStatus: EngineStatusSnapshot = adapter.getStatus()
    expect(errStatus.error?.code).toBe("INSTANCE_LOCKED")
    expect(errStatus.error?.existingInstanceUrl).toBe("http://127.0.0.1:3000")

    // Now attach to the existing healthy local instance
    const attached = await adapter.start({ dataDir: join(root, "data"), attachIfRunning: true })
    expect(attached.attachedExisting).toBe(true)
    expect(attached.url).toBe("http://127.0.0.1:3000")

    // Stopping in attached mode simply disconnects and never touches external PID 99999
    await adapter.stop("DESKTOP_SHUTDOWN")
    expect(adapter.getStatus().state).toBe("stopped")
  })

  test("P1-2: stop() during pre-spawn async setup aborts start() without spawning an orphan sidecar", async () => {
    const root = makeTempDir()
    const fakeBin = writeFakeSidecar(root, "never-spawned.ts", "process.exit(0)")
    let releasePathProbe!: () => void
    const pathProbeGate = new Promise<string>((resolve) => {
      releasePathProbe = () => resolve(process.env.PATH ?? "")
    })

    let spawnCalls = 0
    const adapter = new LocalSidecarAdapter({
      binaryPath: fakeBin,
      resolvePathFn: () => pathProbeGate,
      pickPortFn: async () => 3459,
      spawnFn: ((..._args: unknown[]) => {
        spawnCalls++
        throw new Error("spawnFn must never be called after stop()")
      }) as unknown as typeof import("node:child_process").spawn,
    })

    expect(adapter.getStatus().capabilities).toEqual({
      canRestart: true,
      canOpenLocalLogs: true,
      canInstallCli: true,
      canMigrateFromDocker: true,
      supportsPgProgress: true,
    })

    const startPromise = adapter.start({ dataDir: join(root, "data") })
    // Stop while start() is still blocked inside resolvePathFn()
    await adapter.stop("DESKTOP_SHUTDOWN")
    releasePathProbe()

    await expect(startPromise).rejects.toThrow(/取消/)
    expect(spawnCalls).toBe(0)
    expect(adapter.getStatus().state).toBe("stopped")
  })

  test("migrateFromDocker injects macOS Docker PATH, streams NDJSON progress, and handles error frames", async () => {
    const root = makeTempDir()
    const capturedPathFile = join(root, "captured-path.txt")
    const capturedArgsFile = join(root, "captured-args.txt")
    const script = writeFakeSidecar(
      root,
      "migrate-sidecar.ts",
      `
import { writeFileSync } from "node:fs"
writeFileSync(${JSON.stringify(capturedPathFile)}, process.env.PATH ?? "")
writeFileSync(${JSON.stringify(capturedArgsFile)}, JSON.stringify(process.argv.slice(2)))
const emit = (ev: unknown) => process.stdout.write("__FOURTH_SPARK_MIGRATE__ " + JSON.stringify({ protocol: 1, ...ev }) + "\\n")
emit({ type: "progress", step: "docker_start", message: "正在临时启动容器..." })
emit({ type: "progress", step: "pg_restore", message: "正在还原数据..." })
emit({
  type: "done",
  step: "done",
  message: "迁移完成",
  report: {
    container: "fourth-spark-db",
    dumpPath: "/tmp/docker-migrate.dump",
    sourceTables: ["projects", "users"],
    targetTables: ["projects", "users", "new_table"],
    missingTables: [],
    autoStartedContainer: true,
    migrationsApplied: true,
  },
})
`,
    )

    const adapter = new LocalSidecarAdapter({
      binaryPath: script,
      platform: "darwin",
      env: { ...process.env, HOME: "/Users/tester" },
      resolvePathFn: async () => `${dirname(process.execPath)}:/usr/bin:/bin`,
    })

    const progressMessages: string[] = []
    const result = await adapter.migrateFromDocker((ev) => progressMessages.push(ev.message), {
      dataDir: join(root, "data"),
    })

    expect(result.report.sourceTables).toEqual(["projects", "users"])
    expect(result.report.autoStartedContainer).toBe(true)
    expect(progressMessages).toEqual(["正在临时启动容器...", "正在还原数据...", "迁移完成"])

    const capturedPath = await Bun.file(capturedPathFile).text()
    expect(capturedPath).toContain("/Applications/Docker.app/Contents/Resources/bin")
    expect(capturedPath).toContain("/opt/homebrew/bin")
    expect(capturedPath).toContain("/usr/local/bin")
    expect(capturedPath).toContain("/Users/tester/.docker/bin")

    const capturedArgs = JSON.parse(await Bun.file(capturedArgsFile).text()) as string[]
    expect(capturedArgs.slice(0, 3)).toEqual(["db", "migrate-from-docker", "--json"])

    // Now test structured error frame propagation
    const failScript = writeFakeSidecar(
      root,
      "migrate-fail-sidecar.ts",
      `
process.stderr.write("Cannot connect to Docker daemon\\n")
process.stdout.write("__FOURTH_SPARK_MIGRATE__ " + JSON.stringify({
  protocol: 1,
  type: "error",
  errorCode: "DOCKER_UNAVAILABLE",
  message: "Docker 未运行，请先打开 Docker Desktop",
}) + "\\n")
process.exit(1)
`,
    )

    const failAdapter = new LocalSidecarAdapter({
      binaryPath: failScript,
      resolvePathFn: async () => process.env.PATH ?? "",
    })

    await expect(failAdapter.migrateFromDocker(undefined, { dataDir: join(root, "data") })).rejects.toThrow(
      /Docker 未运行/,
    )
    const errSnap = failAdapter.getStatus()
    expect(errSnap.state).toBe("error")
    expect(errSnap.phase).toBe("db_migrating")
    expect(errSnap.error?.code).toBe("DOCKER_UNAVAILABLE")
    expect(errSnap.error?.stderrTail).toContain("Cannot connect to Docker daemon")
  })

  test("P0-1: stop() during in-flight migration sends SIGTERM and truly awaits child exit before resolving", async () => {
    const root = makeTempDir()
    const cleanupMarker = join(root, "migration-cleaned.txt")
    const script = writeFakeSidecar(
      root,
      "slow-cleanup-migrate.ts",
      `
import { writeFileSync } from "node:fs"
process.stdout.write("__FOURTH_SPARK_MIGRATE__ " + JSON.stringify({
  protocol: 1,
  type: "progress",
  step: "pg_restore",
  message: "Restoring...",
}) + "\\n")
let exiting = false
const finish = () => {
  if (exiting) return
  exiting = true
  setTimeout(() => {
    writeFileSync(${JSON.stringify(cleanupMarker)}, "cleaned-before-exit")
    process.exit(0)
  }, 140)
}
process.on("SIGTERM", finish)
process.stdin.on("end", finish)
process.stdin.resume()
setInterval(() => {}, 1000)
`,
    )

    const adapter = new LocalSidecarAdapter({
      binaryPath: script,
      resolvePathFn: async () => process.env.PATH ?? "",
      migrationShutdownTimeoutMs: 5_000,
    })

    let progressSeen!: () => void
    const progressGate = new Promise<void>((r) => {
      progressSeen = r
    })

    const migrationOutcome = adapter
      .migrateFromDocker(
        () => {
          progressSeen()
        },
        { dataDir: join(root, "data") },
      )
      .then(
        () => null,
        (err: unknown) => (err instanceof Error ? err : new Error(String(err))),
      )

    await progressGate
    const t0 = Date.now()
    await adapter.stop("DESKTOP_SHUTDOWN")
    const elapsed = Date.now() - t0

    // stop() MUST have awaited the 140ms cleanup window and child exit (not returned in 0ms!)
    expect(elapsed).toBeGreaterThanOrEqual(110)
    expect(await Bun.file(cleanupMarker).text()).toBe("cleaned-before-exit")
    const migrationErr = await migrationOutcome
    expect(migrationErr?.message).toMatch(/取消/)
    expect(adapter.getStatus().state).toBe("stopped")
  })

  test("passes cwd === dataDir and merges probed proxy/TLS shell env into spawnFn", async () => {
    const root = makeTempDir()
    const dataDir = join(root, "sidecar-data")
    const script = writeFakeSidecar(
      root,
      "env-checking-sidecar.ts",
      `
process.stdout.write("__FOURTH_SPARK_EVENT__ " + JSON.stringify({
  protocol: 1,
  type: "ready",
  version: "0.21.0",
  pid: process.pid,
  host: "127.0.0.1",
  port: 3460,
  url: "http://127.0.0.1:3460",
  db: { mode: "embedded", host: "127.0.0.1", port: 55432, version: "16.16.0" },
}) + "\\n")
process.stdin.on("data", () => process.exit(0))
`,
    )

    const { spawn: realSpawn } = await import("node:child_process")
    let capturedCwd: string | URL | undefined
    let capturedEnv: NodeJS.ProcessEnv | undefined

    const adapter = new LocalSidecarAdapter({
      binaryPath: script,
      env: {
        ...process.env,
        HTTP_PROXY: "http://explicit-http:9000",
      },
      resolveShellEnvFn: async () => ({
        path: process.env.PATH ?? "",
        env: {
          HTTP_PROXY: "http://explicit-http:9000",
          HTTPS_PROXY: "http://shell-https:7890",
          NO_PROXY: "localhost,127.0.0.1",
          NODE_EXTRA_CA_CERTS: "/etc/ssl/corp-ca.pem",
        },
      }),
      pickPortFn: async () => 3460,
      spawnFn: ((command: string, args: readonly string[], options: import("node:child_process").SpawnOptions) => {
        capturedCwd = options.cwd
        capturedEnv = options.env
        return realSpawn(command, args, options)
      }) as unknown as typeof realSpawn,
    })

    const ready = await adapter.start({ dataDir })
    expect(ready.port).toBe(3460)
    expect(capturedCwd).toBe(dataDir)
    expect(capturedEnv?.HTTP_PROXY).toBe("http://explicit-http:9000")
    expect(capturedEnv?.HTTPS_PROXY).toBe("http://shell-https:7890")
    expect(capturedEnv?.NO_PROXY).toBe("localhost,127.0.0.1")
    expect(capturedEnv?.NODE_EXTRA_CA_CERTS).toBe("/etc/ssl/corp-ca.pem")

    await adapter.stop("DESKTOP_SHUTDOWN")
  })
})
