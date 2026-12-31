import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadDesktopConfig } from "../../src/engine/desktop-config"
import { EngineManager } from "../../src/engine/engine-manager"
import type {
  DockerMigrationProgress,
  DockerMigrationResult,
  EngineAdapter,
  EngineAdapterEvent,
  EngineLogLocation,
  EngineMode,
  EngineReadyInfo,
  EngineStartOptions,
  EngineStatusSnapshot,
} from "../../src/shared/engine-types"

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "fs-engine-manager-test-"))
  tempDirs.push(dir)
  return dir
}

class StubAdapter implements EngineAdapter {
  readonly mode: EngineMode
  readonly capabilities: {
    canRestart: boolean
    canOpenLocalLogs: boolean
    canInstallCli: boolean
    canMigrateFromDocker: boolean
    supportsPgProgress: boolean
  }
  stopCalls: string[] = []
  startCalls: EngineStartOptions[] = []
  migrateCalls = 0
  migrateImpl?: (onProgress?: (ev: DockerMigrationProgress) => void) => Promise<DockerMigrationResult>

  private listeners = new Set<(event: EngineAdapterEvent) => void>()
  private status: EngineStatusSnapshot

  constructor(mode: EngineMode) {
    this.mode = mode
    this.capabilities = {
      canRestart: true,
      canOpenLocalLogs: mode !== "remote",
      canInstallCli: mode !== "remote",
      canMigrateFromDocker: mode !== "remote",
      supportsPgProgress: mode !== "remote",
    }
    this.status = { mode, state: "idle", capabilities: { ...this.capabilities }, updatedAt: Date.now() }
  }

  getStatus(): EngineStatusSnapshot {
    return { ...this.status, capabilities: { ...this.capabilities } }
  }

  onEvent(listener: (event: EngineAdapterEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  async getLogLocation(): Promise<EngineLogLocation | null> {
    return this.mode === "local" ? { dir: "/tmp/logs", file: "/tmp/logs/server.log" } : null
  }

  async start(options: EngineStartOptions = {}): Promise<EngineReadyInfo> {
    this.startCalls.push(options)
    const ready: EngineReadyInfo = {
      mode: this.mode,
      url: options.remoteUrl ?? (this.mode === "wsl" ? "http://172.24.160.15:3000" : "http://127.0.0.1:3000"),
      version: "0.21.0",
      host: this.mode === "wsl" ? "172.24.160.15" : "127.0.0.1",
      port: 3000,
      ...(options.attachIfRunning ? { attachedExisting: true } : {}),
      ...(this.mode === "wsl"
        ? {
            wslDistro: options.wslDistro ?? "Ubuntu-24.04",
            networkMode: "wsl-eth0-fallback" as const,
          }
        : {}),
    }
    this.setStatus({ mode: this.mode, state: "ready", ready })
    return ready
  }

  async stop(reason = "STOP"): Promise<void> {
    this.stopCalls.push(reason)
    this.setStatus({ mode: this.mode, state: "stopped" })
  }

  async migrateFromDocker(onProgress?: (ev: DockerMigrationProgress) => void): Promise<DockerMigrationResult> {
    this.migrateCalls++
    if (this.migrateImpl) {
      return this.migrateImpl(onProgress)
    }
    onProgress?.({ step: "docker_dump", message: "正在导出旧版 Docker 快照..." })
    return {
      message: "迁移完成",
      report: {
        container: "fourth-spark-db",
        dumpPath: "/tmp/docker-migrate.dump",
        sourceTables: ["projects", "users"],
        targetTables: ["projects", "users"],
        missingTables: [],
        autoStartedContainer: true,
        migrationsApplied: true,
      },
    }
  }

  private setStatus(partial: Omit<EngineStatusSnapshot, "updatedAt" | "capabilities">): void {
    this.status = { ...partial, capabilities: { ...this.capabilities }, updatedAt: Date.now() }
    for (const listener of this.listeners) {
      listener({ type: "status", snapshot: this.getStatus() })
    }
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("EngineManager", () => {
  test("persists mode switches to desktop.json and broadcasts snapshots", async () => {
    const dataDir = makeTempDir()
    const env = { FOURTH_SPARK_DATA_DIR: dataDir }
    const created: StubAdapter[] = []

    const manager = new EngineManager({
      env,
      appVersion: "0.21.0",
      createAdapter: (mode) => {
        const stub = new StubAdapter(mode)
        created.push(stub)
        return stub
      },
    })

    const snapshots: EngineStatusSnapshot[] = []
    manager.onStatus((snap) => snapshots.push(snap))

    const localReady = await manager.start()
    expect(localReady.mode).toBe("local")
    expect(localReady.url).toBe("http://127.0.0.1:3000")

    const remoteReady = await manager.switchToRemote("https://spark.internal:8443/")
    expect(remoteReady.mode).toBe("remote")
    expect(remoteReady.url).toBe("https://spark.internal:8443")
    expect(created[0].stopCalls).toEqual(["SWITCH_MODE"])

    // Config persisted cleanly to desktop.json
    const persisted = loadDesktopConfig(env)
    expect(persisted.mode).toBe("remote")
    expect(persisted.remoteUrl).toBe("https://spark.internal:8443")

    // Diagnostics report contains structured details
    const diag = manager.buildDiagnosticsReport()
    expect(diag).toContain("App Version: 0.21.0")
    expect(diag).toContain("Mode: remote")
    expect(diag).toContain("Ready URL: https://spark.internal:8443")

    // Switch back to local
    await manager.switchToLocal({ preferredPort: 3005 })
    expect(loadDesktopConfig(env).mode).toBe("local")
    expect(loadDesktopConfig(env).preferredPort).toBe(3005)
    expect(snapshots.some((s) => s.mode === "remote" && s.state === "ready")).toBe(true)

    await manager.stop("DESKTOP_SHUTDOWN")
    expect(manager.getStatus().state).toBe("stopped")
  })

  test("supports win32 default wsl mode, switchToWsl persistence, attachIfRunning passthrough, and WSL diagnostics", async () => {
    const dataDir = makeTempDir()
    const env = { FOURTH_SPARK_DATA_DIR: dataDir }
    const created: StubAdapter[] = []

    const manager = new EngineManager({
      env,
      platform: "win32",
      appVersion: "0.21.0",
      createAdapter: (mode) => {
        const stub = new StubAdapter(mode)
        created.push(stub)
        return stub
      },
    })

    // win32 defaults to wsl mode
    expect(manager.getConfig().mode).toBe("wsl")

    const ready = await manager.switchToWsl({ distro: "Debian", attachIfRunning: true, preferredPort: 3010 })
    expect(ready.mode).toBe("wsl")
    expect(ready.wslDistro).toBe("Debian")
    expect(ready.networkMode).toBe("wsl-eth0-fallback")

    const wslAdapter = created[created.length - 1]
    expect(wslAdapter.startCalls[0]).toEqual({
      preferredPort: 3010,
      wslDistro: "Debian",
      attachIfRunning: true,
    })

    // Config persisted to desktop.json
    const persisted = loadDesktopConfig(env, "win32")
    expect(persisted.mode).toBe("wsl")
    expect(persisted.wslDistro).toBe("Debian")
    expect(persisted.preferredPort).toBe(3010)

    // Diagnostics report includes WSL distro, networkMode, and eth0 fallback hint
    const diag = manager.buildDiagnosticsReport()
    expect(diag).toContain("Configured WSL Distro: Debian")
    expect(diag).toContain("WSL Distro: Debian")
    expect(diag).toContain("WSL Network Mode: wsl-eth0-fallback")
    expect(diag).toContain("localhostForwarding=true")

    await manager.stop("DESKTOP_SHUTDOWN")
    expect(manager.getStatus().state).toBe("stopped")
  })

  test("P1-2: switchToRemote and stop() preempt an in-flight slow start() immediately without deadlocking opQueue", async () => {
    const dataDir = makeTempDir()
    const env = { FOURTH_SPARK_DATA_DIR: dataDir }

    let rejectSlowStart!: (err: Error) => void
    let slowStartStopped = false
    let slowStartEntered!: () => void
    const slowStartReadyGate = new Promise<void>((r) => {
      slowStartEntered = r
    })

    const slowLocalAdapter: EngineAdapter = {
      mode: "local",
      capabilities: {
        canRestart: true,
        canOpenLocalLogs: true,
        canInstallCli: true,
        canMigrateFromDocker: true,
        supportsPgProgress: true,
      },
      getStatus: () => ({
        mode: "local",
        state: slowStartStopped ? "stopped" : "starting",
        capabilities: {
          canRestart: true,
          canOpenLocalLogs: true,
          canInstallCli: true,
          canMigrateFromDocker: true,
          supportsPgProgress: true,
        },
        phase: "pg_download",
        progress: 12,
        updatedAt: Date.now(),
      }),
      onEvent: () => () => {},
      getLogLocation: async () => null,
      start: () => {
        slowStartEntered()
        return new Promise<EngineReadyInfo>((_resolve, reject) => {
          rejectSlowStart = reject
        })
      },
      stop: async () => {
        slowStartStopped = true
        rejectSlowStart?.(new Error("aborted by preemption"))
      },
    }

    const remoteStub = new StubAdapter("remote")
    const manager = new EngineManager({
      env,
      createAdapter: (mode) => (mode === "local" ? slowLocalAdapter : remoteStub),
    })

    // Start slow local pg_download that would otherwise never resolve on its own
    const pendingLocalStart = manager.start()
    await slowStartReadyGate

    // Preempt immediately with switchToRemote
    const remoteReady = await manager.switchToRemote("https://remote.example.com")
    expect(slowStartStopped).toBe(true)
    expect(remoteReady.mode).toBe("remote")
    expect(remoteReady.url).toBe("https://remote.example.com")
    await expect(pendingLocalStart).rejects.toThrow(/aborted by preemption/)

    await manager.stop("DESKTOP_SHUTDOWN")
    expect(manager.getStatus().state).toBe("stopped")
  })

  test("migrateFromDocker stops server, runs migration with db_migrating progress, and auto-restarts", async () => {
    const dataDir = makeTempDir()
    const env = { FOURTH_SPARK_DATA_DIR: dataDir }
    const stub = new StubAdapter("local")

    const manager = new EngineManager({
      env,
      appVersion: "0.21.0",
      createAdapter: () => stub,
    })

    await manager.start()
    expect(stub.startCalls).toHaveLength(1)

    const snapshots: EngineStatusSnapshot[] = []
    manager.onStatus((snap) => snapshots.push(snap))

    const { ready, migration } = await manager.migrateFromDocker()
    expect(stub.stopCalls).toEqual(["DOCKER_MIGRATION"])
    expect(stub.migrateCalls).toBe(1)
    expect(stub.startCalls).toHaveLength(2)
    expect(ready.url).toBe("http://127.0.0.1:3000")
    expect(migration.report.sourceTables).toEqual(["projects", "users"])
    expect(snapshots.some((s) => s.phase === "db_migrating" && s.message?.includes("正在停止当前服务"))).toBe(true)
    expect(snapshots.some((s) => s.phase === "db_migrating" && s.message?.includes("正在导出旧版 Docker 快照"))).toBe(
      true,
    )
    expect(manager.getStatus().state).toBe("ready")
  })

  test("migrateFromDocker exposes structured error state on failure and recovers cleanly via restart()", async () => {
    const dataDir = makeTempDir()
    const env = { FOURTH_SPARK_DATA_DIR: dataDir }
    const stub = new StubAdapter("local")
    stub.migrateImpl = async () => {
      const err = new Error("Docker Desktop 未启动")
      ;(err as Error & { code?: string }).code = "DOCKER_UNAVAILABLE"
      throw err
    }

    const manager = new EngineManager({
      env,
      createAdapter: () => stub,
    })

    await manager.start()
    await expect(manager.migrateFromDocker()).rejects.toThrow(/Docker Desktop 未启动/)

    const errStatus = manager.getStatus()
    expect(errStatus.state).toBe("error")
    expect(errStatus.phase).toBe("db_migrating")
    expect(errStatus.error?.code).toBe("DOCKER_UNAVAILABLE")

    // Clicking "直接启动应用" calls restart() and restores normal ready state
    const recovered = await manager.restart()
    expect(recovered.url).toBe("http://127.0.0.1:3000")
    expect(manager.getStatus().state).toBe("ready")
  })

  test("migrateFromDocker refuses when attached to external CLI or in remote mode", async () => {
    const dataDir = makeTempDir()
    const env = { FOURTH_SPARK_DATA_DIR: dataDir }

    const manager = new EngineManager({
      env,
      createAdapter: (mode) => new StubAdapter(mode),
    })

    await manager.start({ attachIfRunning: true })
    await expect(manager.migrateFromDocker()).rejects.toThrow(/外部运行中的 CLI/)

    await manager.switchToRemote("https://spark.example.com")
    expect(manager.getStatus().capabilities.canMigrateFromDocker).toBe(false)
    await expect(manager.migrateFromDocker()).rejects.toThrow(/不支持从旧版 Docker 迁移/)
  })

  test("P2-2: does not duplicate error status broadcast when adapter already emitted error snapshot", async () => {
    const dataDir = makeTempDir()
    const env = { FOURTH_SPARK_DATA_DIR: dataDir }
    const stub = new StubAdapter("local")
    stub.migrateImpl = async () => {
      // Simulate real LocalSidecarAdapter/WslBridgeAdapter emitting error snapshot before rejecting
      const errInfo = { code: "CONTAINER_NOT_FOUND", message: "未找到旧版容器", fatal: true }
      ;(stub as unknown as { setStatus: (p: Record<string, unknown>) => void }).setStatus({
        mode: "local",
        state: "error",
        phase: "db_migrating",
        error: errInfo,
      })
      const err = new Error(errInfo.message)
      ;(err as Error & { code?: string; engineError?: typeof errInfo }).code = errInfo.code
      ;(err as Error & { code?: string; engineError?: typeof errInfo }).engineError = errInfo
      throw err
    }

    const manager = new EngineManager({
      env,
      createAdapter: () => stub,
    })

    const errorBroadcasts: EngineStatusSnapshot[] = []
    manager.onStatus((snap) => {
      if (snap.state === "error") {
        errorBroadcasts.push(snap)
      }
    })

    await expect(manager.migrateFromDocker()).rejects.toThrow(/未找到旧版容器/)
    expect(errorBroadcasts).toHaveLength(1)
    expect(errorBroadcasts[0].error?.code).toBe("CONTAINER_NOT_FOUND")
  })
})
