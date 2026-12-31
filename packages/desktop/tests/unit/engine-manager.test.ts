import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadDesktopConfig } from "../../src/engine/desktop-config"
import { EngineManager } from "../../src/engine/engine-manager"
import type {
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
  readonly capabilities = {
    canRestart: true,
    canOpenLocalLogs: true,
    canInstallCli: true,
    supportsPgProgress: true,
  }
  stopCalls: string[] = []
  startCalls: EngineStartOptions[] = []

  private listeners = new Set<(event: EngineAdapterEvent) => void>()
  private status: EngineStatusSnapshot

  constructor(mode: EngineMode) {
    this.mode = mode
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
      url: options.remoteUrl ?? "http://127.0.0.1:3000",
      version: "0.21.0",
      host: "127.0.0.1",
      port: 3000,
    }
    this.setStatus({ mode: this.mode, state: "ready", ready })
    return ready
  }

  async stop(reason = "STOP"): Promise<void> {
    this.stopCalls.push(reason)
    this.setStatus({ mode: this.mode, state: "stopped" })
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

  test("supports Phase 3 wsl adapter registration slot without throwing on construction", async () => {
    const dataDir = makeTempDir()
    const manager = new EngineManager({
      env: { FOURTH_SPARK_DATA_DIR: dataDir },
      initialConfig: { mode: "wsl", remoteUrl: null, preferredPort: 3000, wslDistro: "Ubuntu" },
      persistConfig: false,
    })

    expect(manager.getConfig().mode).toBe("wsl")
    await expect(manager.start()).rejects.toThrow(/Phase 3/)
    expect(manager.getStatus().error?.code).toBe("WSL_NOT_IMPLEMENTED")
    expect(manager.getStatus().capabilities.canOpenLocalLogs).toBe(true)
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
      capabilities: { canRestart: true, canOpenLocalLogs: true, canInstallCli: true, supportsPgProgress: true },
      getStatus: () => ({
        mode: "local",
        state: slowStartStopped ? "stopped" : "starting",
        capabilities: { canRestart: true, canOpenLocalLogs: true, canInstallCli: true, supportsPgProgress: true },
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
})
