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
      url: options.remoteUrl ?? (this.mode === "wsl" ? "http://172.24.160.15:3000" : "http://127.0.0.1:3000"),
      version: "0.21.0",
      host: this.mode === "wsl" ? "172.24.160.15" : "127.0.0.1",
      port: 3000,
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
