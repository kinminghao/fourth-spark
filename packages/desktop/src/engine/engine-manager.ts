import type {
  DesktopPublicConfig,
  EngineAdapter,
  EngineAdapterEvent,
  EngineLogLocation,
  EngineMode,
  EngineReadyInfo,
  EngineStatusSnapshot,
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
            return new WslBridgeAdapter()
        }
      })

    this.config = options.initialConfig ? { ...options.initialConfig } : loadDesktopConfig(this.env)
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
    return this.enqueue(async () => {
      return this.startCurrentAdapter(options)
    })
  }

  restart(options?: { attachIfRunning?: boolean }): Promise<EngineReadyInfo> {
    return this.enqueue(async () => {
      await this.adapter.stop("RESTART")
      return this.startCurrentAdapter(options)
    })
  }

  switchToLocal(options?: { attachIfRunning?: boolean; preferredPort?: number }): Promise<EngineReadyInfo> {
    return this.enqueue(async () => {
      await this.adapter.stop("SWITCH_MODE")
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

  switchToRemote(remoteUrl: string): Promise<EngineReadyInfo> {
    const normalized = normalizeRemoteServerUrl(remoteUrl)
    return this.enqueue(async () => {
      await this.adapter.stop("SWITCH_MODE")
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
    return this.enqueue(async () => {
      await this.adapter.stop(reason)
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
      ...(status.ready
        ? [
            `Ready URL: ${status.ready.url}`,
            `Server Version: ${status.ready.version}`,
            ...(status.ready.pid ? [`Server PID: ${status.ready.pid}`] : []),
            ...(status.ready.attachedExisting ? ["Attached Existing Instance: true"] : []),
            ...(status.ready.db ? [`DB Mode: ${status.ready.db.mode} (port: ${status.ready.db.port ?? "n/a"})`] : []),
          ]
        : []),
      ...(status.error
        ? [
            `Error Code: ${status.error.code}`,
            `Error Fatal: ${status.error.fatal}`,
            `Error Message: ${status.error.message}`,
            ...(status.error.existingInstanceUrl ? [`Existing Instance URL: ${status.error.existingInstanceUrl}`] : []),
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

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.opQueue.then(fn, fn)
    this.opQueue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }
}
