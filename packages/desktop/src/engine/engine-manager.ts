import type {
  CliInstallResult,
  DesktopPublicConfig,
  DockerMigrationResult,
  EngineAdapter,
  EngineAdapterEvent,
  EngineErrorInfo,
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
  private statusOverride: EngineStatusSnapshot | null = null
  private adapterEmittedErrorDuringMigration = false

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
    if (this.statusOverride) {
      return {
        ...this.statusOverride,
        capabilities: { ...this.statusOverride.capabilities },
        ...(this.statusOverride.error ? { error: { ...this.statusOverride.error } } : {}),
      }
    }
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
    this.statusOverride = null
    return this.enqueue(async () => {
      if (gen !== this.generation) {
        throw createAbortedError()
      }
      return this.startCurrentAdapter(options)
    })
  }

  restart(options?: { attachIfRunning?: boolean }): Promise<EngineReadyInfo> {
    const gen = ++this.generation
    this.statusOverride = null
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

  migrateFromDocker(): Promise<{ ready: EngineReadyInfo; migration: DockerMigrationResult }> {
    const currentStatus = this.getStatus()
    if (!this.adapter.capabilities.canMigrateFromDocker || typeof this.adapter.migrateFromDocker !== "function") {
      const err = new Error("当前运行模式不支持从旧版 Docker 迁移数据")
      ;(err as Error & { code?: string }).code = "MIGRATION_UNSUPPORTED"
      return Promise.reject(err)
    }
    if (currentStatus.ready?.attachedExisting) {
      const err = new Error("当前连接着外部运行中的 CLI 实例，请先停止该 CLI（fourth-spark stop）后再迁移")
      ;(err as Error & { code?: string }).code = "INSTANCE_LOCKED"
      return Promise.reject(err)
    }

    const gen = ++this.generation
    const preempted = this.adapter
    this.setMigrationStatusOverride("starting", "正在停止当前服务以准备迁移...")
    const preemptPromise = this.preemptAdapter(preempted, "DOCKER_MIGRATION")

    return this.enqueue(async () => {
      await preemptPromise
      if (this.adapter !== preempted) {
        await this.adapter.stop("DOCKER_MIGRATION")
      }
      if (gen !== this.generation) {
        throw createAbortedError()
      }

      const activeAdapter = this.adapter
      if (!activeAdapter.capabilities.canMigrateFromDocker || typeof activeAdapter.migrateFromDocker !== "function") {
        const error: EngineErrorInfo = {
          code: "MIGRATION_UNSUPPORTED",
          message: "当前运行模式不支持从旧版 Docker 迁移数据",
          fatal: true,
        }
        this.setMigrationStatusOverride("error", error.message, error)
        const err = new Error(error.message)
        ;(err as Error & { code?: string; engineError?: EngineErrorInfo }).code = error.code
        ;(err as Error & { code?: string; engineError?: EngineErrorInfo }).engineError = error
        throw err
      }

      this.setMigrationStatusOverride("starting", "当前服务已停止，正在连接旧版 Docker 容器...")
      this.adapterEmittedErrorDuringMigration = false

      let migration: DockerMigrationResult
      try {
        migration = await activeAdapter.migrateFromDocker(
          (ev) => {
            if (gen === this.generation) {
              this.setMigrationStatusOverride("starting", ev.message)
            }
          },
          {
            ...(this.config.mode === "wsl" && this.config.wslDistro ? { wslDistro: this.config.wslDistro } : {}),
          },
        )
      } catch (err) {
        if (gen !== this.generation) {
          this.statusOverride = null
          throw createAbortedError()
        }
        const adapterSnap = activeAdapter.getStatus()
        if (adapterSnap.state === "error" && adapterSnap.error) {
          this.statusOverride = null
          // P2-2: Avoid duplicate error broadcast if adapter already emitted this error snapshot via mountAdapter
          if (!this.adapterEmittedErrorDuringMigration) {
            this.broadcastStatus(adapterSnap)
          }
        } else {
          const errObj = err as Error & { code?: string; engineError?: EngineErrorInfo }
          const errorInfo: EngineErrorInfo = errObj.engineError ?? {
            code: errObj.code ?? "MIGRATION_FAILED",
            message: err instanceof Error ? err.message : String(err),
            fatal: true,
          }
          this.setMigrationStatusOverride("error", errorInfo.message, errorInfo)
        }
        throw err
      }

      if (gen !== this.generation) {
        this.statusOverride = null
        throw createAbortedError()
      }

      this.setMigrationStatusOverride("starting", "数据迁移完成，正在重新启动服务...")
      this.statusOverride = null
      const ready = await this.startCurrentAdapter()
      return { ready, migration }
    })
  }

  switchToLocal(options?: { attachIfRunning?: boolean; preferredPort?: number }): Promise<EngineReadyInfo> {
    const gen = ++this.generation
    this.statusOverride = null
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
    this.statusOverride = null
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
    this.statusOverride = null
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
    this.statusOverride = null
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
        // Keep synthetic db_migrating status while stop() transitions through "stopped"
        if (
          this.statusOverride?.phase === "db_migrating" &&
          this.statusOverride.state === "starting" &&
          (event.snapshot.state === "stopping" || event.snapshot.state === "stopped")
        ) {
          return
        }
        if (event.snapshot.state === "error") {
          this.adapterEmittedErrorDuringMigration = true
        }
        if (this.statusOverride && event.snapshot.phase !== "db_migrating") {
          this.statusOverride = null
        }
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

  private setMigrationStatusOverride(state: "starting" | "error", message: string, error?: EngineErrorInfo): void {
    const snapshot: EngineStatusSnapshot = {
      mode: this.adapter.mode,
      state,
      phase: "db_migrating",
      capabilities: { ...this.adapter.capabilities },
      message,
      ...(error ? { error } : {}),
      updatedAt: Date.now(),
    }
    this.statusOverride = snapshot
    this.broadcastStatus(snapshot)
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
