import type {
  CliInstallResult,
  DesktopPublicConfig,
  EngineAdapter,
  EngineAdapterEvent,
  EngineLogLocation,
  EngineMode,
  EngineReadyInfo,
  EngineStatusSnapshot,
  WslPreflightResult,
} from "../shared/engine-types"
import {
  type DesktopConfig,
  loadDesktopConfig,
  saveDesktopConfig,
  toPublicConfig,
  type WindowBoundsConfig,
} from "./desktop-config"
import { LocalSidecarAdapter } from "./local-sidecar-adapter"
import { RemoteServerAdapter } from "./remote-server-adapter"
import { normalizeRemoteServerUrl } from "./url-guard"
import { WslBridgeAdapter } from "./wsl-bridge-adapter"
import { detectWslEnvironment } from "./wsl-detector"

export type AdapterFactory = (mode: EngineMode) => EngineAdapter

export interface EngineManagerOptions {
  env?: Record<string, string | undefined>
  initialConfig?: DesktopConfig
  persistConfig?: boolean
  createAdapter?: AdapterFactory
  appVersion?: string
  platform?: NodeJS.Platform
}

/**
 * Unified desktop engine orchestrator.
 * Manages adapter creation, mode switching, config persistence, status
 * snapshots, and serialized graceful shutdown.
 */
export class EngineManager {
  private readonly env: Record<string, string | undefined>
  private readonly persistConfig: boolean
  private readonly createAdapter: AdapterFactory
  private readonly appVersion: string
  private readonly platform: NodeJS.Platform

  private config: DesktopConfig
  private adapter: EngineAdapter
  private unsubscribeAdapter: (() => void) | null = null
  private readonly statusListeners = new Set<(snapshot: EngineStatusSnapshot) => void>()
  private readonly logListeners = new Set<(event: { stream: "stderr" | "stdout"; line: string }) => void>()
  private opQueue: Promise<unknown> = Promise.resolve()
  private generation = 0

  constructor(options: EngineManagerOptions = {}) {
    this.env = options.env ?? process.env
    this.persistConfig = options.persistConfig ?? true
    this.appVersion = options.appVersion ?? "0.0.0"
    this.platform = options.platform ?? process.platform
    this.createAdapter =
      options.createAdapter ??
      ((mode) => {
        switch (mode) {
          case "local":
            return new LocalSidecarAdapter({ env: this.env, platform: this.platform })
          case "remote":
            return new RemoteServerAdapter()
          case "wsl":
            return new WslBridgeAdapter({ env: this.env, platform: this.platform })
        }
      })

    this.config = options.initialConfig ? { ...options.initialConfig } : loadDesktopConfig(this.env, this.platform)
    this.adapter = this.mountAdapter(this.config.mode)
  }

  getConfig(): DesktopPublicConfig {
    return toPublicConfig(this.config)
  }

  getWindowBounds(): WindowBoundsConfig | undefined {
    return this.config.windowBounds ? { ...this.config.windowBounds } : undefined
  }

  updateWindowBounds(bounds: WindowBoundsConfig): void {
    this.config = { ...this.config, windowBounds: { ...bounds } }
    if (this.persistConfig) {
      try {
        saveDesktopConfig(this.config, this.env)
      } catch {
        // non-fatal persistence failure
      }
    }
  }

  getStatus(): EngineStatusSnapshot {
    return this.adapter.getStatus()
  }

  getActiveAdapter(): EngineAdapter {
    return this.adapter
  }

  onStatus(listener: (snapshot: EngineStatusSnapshot) => void): () => void {
    this.statusListeners.add(listener)
    return () => {
      this.statusListeners.delete(listener)
    }
  }

  onLog(listener: (event: { stream: "stderr" | "stdout"; line: string }) => void): () => void {
    this.logListeners.add(listener)
    return () => {
      this.logListeners.delete(listener)
    }
  }

  async getLogLocation(): Promise<EngineLogLocation | null> {
    return this.adapter.getLogLocation()
  }

  start(options?: { attachIfRunning?: boolean }): Promise<EngineReadyInfo> {
    const gen = ++this.generation
    return this.enqueue(async () => {
      if (gen !== this.generation) {
        throw createAbortedError()
      }
      return this.startCurrentAdapter(options)
    })
  }

  restart(options?: { attachIfRunning?: boolean }): Promise<EngineReadyInfo> {
    const gen = ++this.generation
    // P1-2: Preempt any in-flight start() immediately before queueing the restart
    const preempted = this.adapter
    const preemptPromise = this.preemptAdapter(preempted, "RESTART")
    return this.enqueue(async () => {
      await preemptPromise
      if (this.adapter !== preempted) {
        await this.adapter.stop("RESTART")
      }
      if (gen !== this.generation) {
        throw createAbortedError()
      }
      return this.startCurrentAdapter(options)
    })
  }

  switchToLocal(options?: { attachIfRunning?: boolean; preferredPort?: number }): Promise<EngineReadyInfo> {
    const gen = ++this.generation
    // P1-2: Preempt any in-flight start() (e.g. remote connect or slow boot) immediately
    const preempted = this.adapter
    const preemptPromise = this.preemptAdapter(preempted, "SWITCH_MODE")
    return this.enqueue(async () => {
      await preemptPromise
      if (this.adapter !== preempted) {
        await this.adapter.stop("SWITCH_MODE")
      }
      if (gen !== this.generation) {
        throw createAbortedError()
      }
      this.config = {
        ...this.config,
        mode: "local",
        ...(options?.preferredPort !== undefined ? { preferredPort: options.preferredPort } : {}),
      }
      this.saveConfigBestEffort()
      this.adapter = this.mountAdapter("local")
      return this.startCurrentAdapter({ attachIfRunning: options?.attachIfRunning })
    })
  }

  switchToWsl(options?: {
    distro?: string | null
    attachIfRunning?: boolean
    preferredPort?: number
  }): Promise<EngineReadyInfo> {
    const gen = ++this.generation
    const preempted = this.adapter
    const preemptPromise = this.preemptAdapter(preempted, "SWITCH_MODE")
    return this.enqueue(async () => {
      await preemptPromise
      if (this.adapter !== preempted) {
        await this.adapter.stop("SWITCH_MODE")
      }
      if (gen !== this.generation) {
        throw createAbortedError()
      }
      const nextDistro = options?.distro !== undefined ? options.distro?.trim() || null : this.config.wslDistro
      this.config = {
        ...this.config,
        mode: "wsl",
        wslDistro: nextDistro,
        ...(options?.preferredPort !== undefined ? { preferredPort: options.preferredPort } : {}),
      }
      this.saveConfigBestEffort()
      this.adapter = this.mountAdapter("wsl")
      return this.startCurrentAdapter({ attachIfRunning: options?.attachIfRunning })
    })
  }

  switchToDefaultManagedMode(options?: {
    attachIfRunning?: boolean
    preferredPort?: number
  }): Promise<EngineReadyInfo> {
    if (this.platform === "win32") {
      return this.switchToWsl(options)
    }
    return this.switchToLocal(options)
  }

  async detectWsl(configuredDistro?: string | null): Promise<WslPreflightResult> {
    const target = configuredDistro !== undefined ? configuredDistro : this.config.wslDistro
    if (this.adapter instanceof WslBridgeAdapter) {
      return this.adapter.detectEnvironment(target)
    }
    return detectWslEnvironment({
      configuredDistro: target,
      env: this.env,
      platform: this.platform,
    })
  }

  async installWslCli(distro?: string | null): Promise<CliInstallResult> {
    const target = distro !== undefined ? distro : this.config.wslDistro
    if (this.adapter instanceof WslBridgeAdapter) {
      return this.adapter.installCliToWslPath(target)
    }
    const wslAdapter = this.createAdapter("wsl")
    if (wslAdapter instanceof WslBridgeAdapter) {
      return wslAdapter.installCliToWslPath(target)
    }
    return {
      ok: false,
      binaryPath: "",
      symlinks: [],
      inPath: false,
      error: "当前适配器不支持 WSL CLI 安装",
    }
  }

  switchToRemote(remoteUrl: string): Promise<EngineReadyInfo> {
    const normalized = normalizeRemoteServerUrl(remoteUrl)
    const gen = ++this.generation
    // P1-2: Preempt any in-flight local pg_download / start() immediately
    const preempted = this.adapter
    const preemptPromise = this.preemptAdapter(preempted, "SWITCH_MODE")
    return this.enqueue(async () => {
      await preemptPromise
      if (this.adapter !== preempted) {
        await this.adapter.stop("SWITCH_MODE")
      }
      if (gen !== this.generation) {
        throw createAbortedError()
      }
      this.config = {
        ...this.config,
        mode: "remote",
        remoteUrl: normalized,
      }
      this.saveConfigBestEffort()
      this.adapter = this.mountAdapter("remote")
      return this.startCurrentAdapter()
    })
  }

  stop(reason = "DESKTOP_SHUTDOWN"): Promise<void> {
    ++this.generation
    // P1-2: Interrupt an in-flight start() immediately so app quit never blocks on pg_download
    const preempted = this.adapter
    const preemptPromise = this.preemptAdapter(preempted, reason)
    return this.enqueue(async () => {
      await preemptPromise
      if (this.adapter !== preempted) {
        await this.adapter.stop(reason)
      }
    })
  }

  buildDiagnosticsReport(): string {
    const status = this.getStatus()
    const lines = [
      "Fourth Spark Desktop Diagnostics",
      `Timestamp: ${new Date().toISOString()}`,
      `App Version: ${this.appVersion}`,
      `Platform: ${this.platform} (${process.arch})`,
      `Mode: ${status.mode}`,
      `State: ${status.state}`,
      ...(status.phase ? [`Phase: ${status.phase}`] : []),
      ...(status.progress !== undefined ? [`Progress: ${status.progress}%`] : []),
      ...(status.message ? [`Message: ${status.message}`] : []),
      ...(this.config.remoteUrl ? [`Configured Remote URL: ${this.config.remoteUrl}`] : []),
      ...(this.config.wslDistro ? [`Configured WSL Distro: ${this.config.wslDistro}`] : []),
      ...(status.ready
        ? [
            `Ready URL: ${status.ready.url}`,
            `Server Version: ${status.ready.version}`,
            ...(status.ready.pid ? [`Server PID: ${status.ready.pid}`] : []),
            ...(status.ready.attachedExisting ? ["Attached Existing Instance: true"] : []),
            ...(status.ready.wslDistro ? [`WSL Distro: ${status.ready.wslDistro}`] : []),
            ...(status.ready.networkMode ? [`WSL Network Mode: ${status.ready.networkMode}`] : []),
            ...(status.ready.networkMode === "wsl-eth0-fallback"
              ? [
                  "WSL Network Hint: localhostForwarding unreachable; using eth0 IP fallback. Configure localhostForwarding=true or networkingMode=mirrored in %USERPROFILE%\\.wslconfig for stable localhost origin.",
                ]
              : []),
            ...(status.ready.db ? [`DB Mode: ${status.ready.db.mode} (port: ${status.ready.db.port ?? "n/a"})`] : []),
          ]
        : []),
      ...(status.error
        ? [
            `Error Code: ${status.error.code}`,
            `Error Fatal: ${status.error.fatal}`,
            `Error Message: ${status.error.message}`,
            ...(status.error.existingInstanceUrl ? [`Existing Instance URL: ${status.error.existingInstanceUrl}`] : []),
            ...(status.error.wslPreflight
              ? [
                  `WSL Preflight Code: ${status.error.wslPreflight.code}`,
                  ...(status.error.wslPreflight.reason
                    ? [`WSL Preflight Reason: ${status.error.wslPreflight.reason}`]
                    : []),
                  ...(status.error.wslPreflight.recommendedCommand
                    ? [`WSL Recommended Command: ${status.error.wslPreflight.recommendedCommand}`]
                    : []),
                ]
              : []),
          ]
        : []),
    ]

    if (status.error?.stderrTail && status.error.stderrTail.length > 0) {
      lines.push("", "--- Stderr Tail ---", ...status.error.stderrTail)
    }

    return `${lines.join("\n")}\n`
  }

  private async startCurrentAdapter(options?: { attachIfRunning?: boolean }): Promise<EngineReadyInfo> {
    if (this.config.mode === "remote") {
      if (!this.config.remoteUrl) {
        throw new Error("Remote mode requires a configured remoteUrl")
      }
      return this.adapter.start({ remoteUrl: this.config.remoteUrl })
    }

    if (this.config.mode === "wsl") {
      return this.adapter.start({
        preferredPort: this.config.preferredPort,
        wslDistro: this.config.wslDistro ?? undefined,
        attachIfRunning: options?.attachIfRunning,
      })
    }

    return this.adapter.start({
      preferredPort: this.config.preferredPort,
      attachIfRunning: options?.attachIfRunning,
    })
  }

  private mountAdapter(mode: EngineMode): EngineAdapter {
    this.unsubscribeAdapter?.()
    const next = this.createAdapter(mode)
    this.unsubscribeAdapter = next.onEvent((event: EngineAdapterEvent) => {
      if (event.type === "status") {
        this.broadcastStatus(event.snapshot)
      } else if (event.type === "log") {
        for (const listener of this.logListeners) {
          try {
            listener({ stream: event.stream, line: event.line })
          } catch {
            // isolate listener failures
          }
        }
      }
    })
    this.broadcastStatus(next.getStatus())
    return next
  }

  private broadcastStatus(snapshot: EngineStatusSnapshot): void {
    for (const listener of this.statusListeners) {
      try {
        listener(snapshot)
      } catch {
        // isolate listener failures
      }
    }
  }

  private saveConfigBestEffort(): void {
    if (!this.persistConfig) return
    try {
      saveDesktopConfig(this.config, this.env)
    } catch {
      // non-fatal persistence failure
    }
  }

  private preemptAdapter(target: EngineAdapter, reason: string): Promise<void> {
    return target.stop(reason).catch(() => undefined)
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.opQueue.then(fn, fn)
    this.opQueue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }
}

function createAbortedError(): Error {
  const err = new Error("Engine operation superseded or cancelled")
  ;(err as Error & { code?: string }).code = "START_ABORTED"
  return err
}
