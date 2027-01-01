import { type ChildProcess, spawn } from "node:child_process"
import { existsSync, mkdirSync } from "node:fs"
import { join, resolve } from "node:path"
import {
  type DesktopEventEnvelope,
  DesktopProtocolLineParser,
  formatDesktopShutdownCommand,
  MigrateProtocolLineParser,
} from "../shared/desktop-protocol"
import type {
  DockerMigrationProgress,
  DockerMigrationResult,
  EngineAdapter,
  EngineAdapterEvent,
  EngineCapabilities,
  EngineErrorInfo,
  EngineLogLocation,
  EngineReadyInfo,
  EngineStartOptions,
  EngineStatusSnapshot,
} from "../shared/engine-types"
import { DEFAULT_PREFERRED_PORT, getDesktopDataDir } from "./desktop-config"
import { pickLocalPort } from "./port-picker"
import { type ProbedLocalInstance, probeExistingLocalInstance } from "./runtime-probe"
import { appendDockerBinaryPaths, type ResolvedShellEnv, resolveShellEnv } from "./shell-path"

export const MAX_STDERR_TAIL_LINES = 80
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 12_000
export const DEFAULT_MIGRATION_SHUTDOWN_TIMEOUT_MS = 10_000
export const DEFAULT_SIGTERM_TIMEOUT_MS = 5_000
export const DEFAULT_SIGKILL_TIMEOUT_MS = 2_000

export interface ResolvedSidecarCommand {
  command: string
  argsPrefix: string[]
  binaryPath: string | null
  source: "env" | "packaged" | "dev-binary" | "dev-source"
}

export interface LocalSidecarAdapterOptions {
  /** Override path to the compiled `fourth-spark` binary. */
  binaryPath?: string
  /** Electron `process.resourcesPath` when packaged. */
  resourcesPath?: string
  /** Monorepo root directory for dev fallback (`dist/fourth-spark` or `packages/server/src/cli.ts`). */
  devRepoRoot?: string
  env?: Record<string, string | undefined>
  platform?: NodeJS.Platform
  shutdownTimeoutMs?: number
  migrationShutdownTimeoutMs?: number
  sigtermTimeoutMs?: number
  sigkillTimeoutMs?: number
  /** Dependency injection hooks for headless unit tests. */
  resolvePathFn?: () => Promise<string>
  resolveShellEnvFn?: () => Promise<ResolvedShellEnv>
  pickPortFn?: (preferredPort: number) => Promise<number>
  probeExistingFn?: (dataDir: string) => Promise<ProbedLocalInstance | null>
  spawnFn?: typeof spawn
}

export function resolveSidecarCommand(options: {
  binaryPath?: string
  resourcesPath?: string
  devRepoRoot?: string
  env?: Record<string, string | undefined>
  platform?: NodeJS.Platform
}): ResolvedSidecarCommand | null {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const exeName = platform === "win32" ? "fourth-spark.exe" : "fourth-spark"

  // 1. Explicit option or FOURTH_SPARK_SIDECAR_BIN env override
  const envBin = options.binaryPath?.trim() || env.FOURTH_SPARK_SIDECAR_BIN?.trim()
  if (envBin) {
    const resolved = resolve(envBin)
    return {
      command: resolved,
      argsPrefix: [],
      binaryPath: resolved,
      source: "env",
    }
  }

  // 2. Packaged app resource: <resourcesPath>/bin/fourth-spark
  if (options.resourcesPath) {
    const packagedBin = join(options.resourcesPath, "bin", exeName)
    if (existsSync(packagedBin)) {
      return {
        command: packagedBin,
        argsPrefix: [],
        binaryPath: packagedBin,
        source: "packaged",
      }
    }
  }

  // 3. Development compiled binary: <repoRoot>/dist/fourth-spark
  if (options.devRepoRoot) {
    const devCompiled = join(options.devRepoRoot, "dist", exeName)
    if (existsSync(devCompiled)) {
      return {
        command: devCompiled,
        argsPrefix: [],
        binaryPath: devCompiled,
        source: "dev-binary",
      }
    }

    // 4. Development source fallback: bun run packages/server/src/cli.ts
    const devCliTs = join(options.devRepoRoot, "packages", "server", "src", "cli.ts")
    if (existsSync(devCliTs)) {
      return {
        command: "bun",
        argsPrefix: ["run", devCliTs],
        binaryPath: null,
        source: "dev-source",
      }
    }
  }

  return null
}

export class LocalSidecarAdapter implements EngineAdapter {
  readonly mode = "local" as const
  readonly capabilities: EngineCapabilities = {
    canRestart: true,
    canOpenLocalLogs: true,
    canInstallCli: true,
    canMigrateFromDocker: true,
    supportsPgProgress: true,
  }

  private readonly options: LocalSidecarAdapterOptions
  private readonly listeners = new Set<(event: EngineAdapterEvent) => void>()
  private status: EngineStatusSnapshot

  private child: ChildProcess | null = null
  private childExitPromise: Promise<void> | null = null
  private stopInFlight: Promise<void> | null = null
  private migrationChild: ChildProcess | null = null
  private migrationExitPromise: Promise<void> | null = null
  private migrationStopInFlight: Promise<void> | null = null
  private migrationAborted = false
  private stoppingIntentionally = false
  private attachedExisting = false
  private startSeq = 0
  private activeDataDir: string
  private stderrTail: string[] = []
  private stderrBuffer = ""
  private lastProtocolError: EngineErrorInfo | null = null

  constructor(options: LocalSidecarAdapterOptions = {}) {
    this.options = options
    this.activeDataDir = getDesktopDataDir(options.env ?? process.env)
    this.status = {
      mode: "local",
      state: "idle",
      capabilities: { ...this.capabilities },
      updatedAt: Date.now(),
    }
  }

  getStatus(): EngineStatusSnapshot {
    return {
      ...this.status,
      capabilities: { ...this.capabilities },
      ...(this.status.ready ? { ready: { ...this.status.ready } } : {}),
      ...(this.status.error
        ? {
            error: {
              ...this.status.error,
              ...(this.status.error.stderrTail ? { stderrTail: [...this.status.error.stderrTail] } : {}),
            },
          }
        : {}),
    }
  }

  onEvent(listener: (event: EngineAdapterEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  async getLogLocation(): Promise<EngineLogLocation | null> {
    const dir = join(this.activeDataDir, "logs")
    return {
      dir,
      file: join(dir, "server.log"),
    }
  }

  getResolvedBinaryPath(): string | null {
    const resolved = resolveSidecarCommand({
      binaryPath: this.options.binaryPath,
      resourcesPath: this.options.resourcesPath,
      devRepoRoot: this.options.devRepoRoot,
      env: this.options.env,
      platform: this.options.platform,
    })
    return resolved?.binaryPath ?? null
  }

  async start(startOptions: EngineStartOptions = {}): Promise<EngineReadyInfo> {
    if (this.status.state === "ready" && this.status.ready) {
      return { ...this.status.ready }
    }
    if (this.child || this.stopInFlight) {
      await this.stop("RESTART")
    }

    const seq = ++this.startSeq
    const assertNotAborted = () => {
      if (seq !== this.startSeq) {
        const err = new Error("本地引擎启动已取消")
        ;(err as Error & { code?: string }).code = "START_ABORTED"
        throw err
      }
    }

    const baseEnv = this.options.env ?? process.env
    const dataDir = startOptions.dataDir ? resolve(startOptions.dataDir) : getDesktopDataDir(baseEnv)
    this.activeDataDir = dataDir
    this.stderrTail = []
    this.stderrBuffer = ""
    this.lastProtocolError = null
    this.stoppingIntentionally = false
    this.attachedExisting = false

    this.updateStatus({
      mode: "local",
      state: "starting",
      message: "正在启动本地引擎...",
    })

    // Optional attach-if-running mode: connect directly to a healthy external CLI instance
    if (startOptions.attachIfRunning) {
      const existing = await this.probeExisting(dataDir)
      assertNotAborted()
      if (existing) {
        this.attachedExisting = true
        const ready: EngineReadyInfo = {
          mode: "local",
          url: existing.url,
          version: existing.version,
          host: existing.host,
          port: existing.port,
          pid: existing.pid,
          attachedExisting: true,
          db: {
            mode: existing.dbMode,
            host: existing.pgPort ? "127.0.0.1" : null,
            port: existing.pgPort,
            version: null,
          },
        }
        this.updateStatus({
          mode: "local",
          state: "ready",
          message: `已连接到本地运行中的实例 (${existing.url})`,
          ready,
        })
        return ready
      }
    }

    const sidecar = resolveSidecarCommand({
      binaryPath: this.options.binaryPath,
      resourcesPath: this.options.resourcesPath,
      devRepoRoot: this.options.devRepoRoot,
      env: baseEnv,
      platform: this.options.platform,
    })

    if (!sidecar) {
      const error: EngineErrorInfo = {
        code: "SIDECAR_NOT_FOUND",
        message: "未找到内置 fourth-spark 引擎二进制文件，请重新安装 Fourth Spark 桌面版。",
        fatal: true,
      }
      this.updateStatus({ mode: "local", state: "error", error })
      throw new Error(error.message)
    }

    const preferredPort = startOptions.preferredPort ?? DEFAULT_PREFERRED_PORT
    const [shellEnv, chosenPort] = await Promise.all([
      this.resolveSidecarShellEnv(baseEnv),
      this.options.pickPortFn ? this.options.pickPortFn(preferredPort) : pickLocalPort({ preferredPort }),
    ])
    // P1-2: Never spawn an orphan sidecar if stop() or a newer start() preempted us during async setup
    assertNotAborted()

    const args = [
      ...sidecar.argsPrefix,
      "serve",
      "--host",
      "127.0.0.1",
      "--port",
      String(chosenPort),
      "--managed-by-desktop",
      "--no-update-check",
      "--data-dir",
      dataDir,
    ]

    const spawnEnv: NodeJS.ProcessEnv = {
      ...baseEnv,
      ...shellEnv.env,
      PATH: shellEnv.path,
      FOURTH_SPARK_DATA_DIR: dataDir,
      FOURTH_SPARK_MANAGED_BY_DESKTOP: "1",
      FOURTH_SPARK_NO_UPDATE_CHECK: "1",
    }

    try {
      mkdirSync(dataDir, { recursive: true })
    } catch {
      // Allow custom spawnFn tests with virtual paths to proceed; real spawn surfaces ENOENT if invalid
    }

    const spawnFn = this.options.spawnFn ?? spawn

    return new Promise<EngineReadyInfo>((resolveStart, rejectStart) => {
      let settled = false
      const settleReady = (ready: EngineReadyInfo) => {
        if (settled) return
        settled = true
        resolveStart(ready)
      }
      const settleError = (error: EngineErrorInfo) => {
        if (settled) return
        settled = true
        const err = new Error(error.message)
        ;(err as Error & { code?: string; engineError?: EngineErrorInfo }).code = error.code
        ;(err as Error & { code?: string; engineError?: EngineErrorInfo }).engineError = error
        rejectStart(err)
      }

      let child: ChildProcess
      try {
        child = spawnFn(sidecar.command, args, {
          cwd: dataDir,
          stdio: ["pipe", "pipe", "pipe"],
          env: spawnEnv,
          windowsHide: true,
        })
      } catch (err) {
        const error: EngineErrorInfo = {
          code: "SIDECAR_SPAWN_FAILED",
          message: err instanceof Error ? err.message : String(err),
          fatal: true,
        }
        this.updateStatus({ mode: "local", state: "error", error })
        settleError(error)
        return
      }

      this.child = child

      let resolveExit!: () => void
      this.childExitPromise = new Promise<void>((r) => {
        resolveExit = r
      })

      const parser = new DesktopProtocolLineParser({
        onEvent: (event) => {
          void this.handleProtocolEvent(event, dataDir, settleReady, settleError)
        },
        onNoiseLine: (line) => {
          this.emit({ type: "log", stream: "stdout", line })
        },
      })

      child.stdout?.on("data", (chunk: Buffer | string) => {
        parser.feed(typeof chunk === "string" ? chunk : chunk.toString("utf-8"))
      })

      child.stderr?.on("data", (chunk: Buffer | string) => {
        this.appendStderr(typeof chunk === "string" ? chunk : chunk.toString("utf-8"))
      })

      child.on("error", (err) => {
        if (this.child === child) {
          this.child = null
        }
        resolveExit()
        if (this.stoppingIntentionally) return
        const error: EngineErrorInfo = {
          code: "SIDECAR_SPAWN_FAILED",
          message: err.message,
          fatal: true,
          stderrTail: this.getStderrTail(),
        }
        this.updateStatus({ mode: "local", state: "error", error })
        settleError(error)
      })

      child.on("close", (code, signal) => {
        parser.flush()
        this.flushStderr()

        if (this.child === child) {
          this.child = null
        }
        resolveExit()

        if (this.stoppingIntentionally) {
          this.updateStatus({
            mode: "local",
            state: "stopped",
            message: "本地引擎已停止",
          })
          if (!settled) {
            settleError({
              code: "START_ABORTED",
              message: "本地引擎启动已取消",
              fatal: false,
            })
          }
          return
        }

        // Preserve structured protocol error (e.g. INSTANCE_LOCKED, MISSING_DEPENDENCY)
        if (this.lastProtocolError) {
          void this.finalizeProtocolError(this.lastProtocolError, dataDir).then((enriched) => {
            this.updateStatus({ mode: "local", state: "error", error: enriched })
            settleError(enriched)
          })
          return
        }

        const detail = signal ? `信号 ${signal}` : `退出码 ${code ?? "unknown"}`
        const error: EngineErrorInfo = {
          code: "SIDECAR_EXITED_UNEXPECTEDLY",
          message: `本地引擎异常退出（${detail}）`,
          fatal: true,
          stderrTail: this.getStderrTail(),
        }
        this.updateStatus({ mode: "local", state: "error", error })
        settleError(error)
      })
    })
  }

  async stop(reason = "DESKTOP_SHUTDOWN"): Promise<void> {
    // P1-2: Invalidate any in-flight pre-spawn start() or migration immediately
    this.startSeq++

    if (this.migrationStopInFlight) {
      await this.migrationStopInFlight
    } else if (this.migrationChild && this.migrationExitPromise) {
      await this.stopMigrationChild(reason)
    }

    if (this.stopInFlight) {
      return this.stopInFlight
    }

    // Never touch an externally-started CLI instance when in attached mode!
    if (this.attachedExisting && !this.child) {
      this.attachedExisting = false
      this.updateStatus({
        mode: "local",
        state: "stopped",
        message: "已断开与本地实例的连接",
      })
      return
    }

    const child = this.child
    const exitPromise = this.childExitPromise
    if (!child || !exitPromise) {
      this.updateStatus({
        mode: "local",
        state: "stopped",
        message: "本地引擎已停止",
      })
      return
    }

    this.stoppingIntentionally = true
    this.updateStatus({
      mode: "local",
      state: "stopping",
      message: `正在优雅停止本地引擎 (${reason})...`,
    })

    const shutdownTimeoutMs = this.options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS
    const sigtermTimeoutMs = this.options.sigtermTimeoutMs ?? DEFAULT_SIGTERM_TIMEOUT_MS
    const sigkillTimeoutMs = this.options.sigkillTimeoutMs ?? DEFAULT_SIGKILL_TIMEOUT_MS

    this.stopInFlight = (async () => {
      try {
        // Step 1: Protocol graceful shutdown via stdin + EOF
        try {
          if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
            child.stdin.write(formatDesktopShutdownCommand())
            child.stdin.end()
          }
        } catch {
          // stdin might already be closed; fall through to wait/escalation
        }

        if (await waitWithTimeout(exitPromise, shutdownTimeoutMs)) {
          return
        }

        // Step 2: Escalate to SIGTERM
        try {
          child.kill("SIGTERM")
        } catch {
          // process may have exited right before signal
        }

        if (await waitWithTimeout(exitPromise, sigtermTimeoutMs)) {
          return
        }

        // Step 3: Final SIGKILL fallback so Electron quit never hangs
        try {
          child.kill("SIGKILL")
        } catch {
          // ignore
        }

        await waitWithTimeout(exitPromise, sigkillTimeoutMs)
      } finally {
        this.child = null
        this.childExitPromise = null
        this.stopInFlight = null
        this.updateStatus({
          mode: "local",
          state: "stopped",
          message: "本地引擎已停止",
        })
      }
    })()

    return this.stopInFlight
  }

  private async stopMigrationChild(reason: string): Promise<void> {
    if (this.migrationStopInFlight) {
      return this.migrationStopInFlight
    }
    const child = this.migrationChild
    const exitPromise = this.migrationExitPromise
    if (!child || !exitPromise) {
      return
    }

    this.migrationAborted = true
    this.updateStatus({
      mode: "local",
      state: "stopping",
      message: `正在中止数据迁移并等待清理完成 (${reason})...`,
    })

    const shutdownTimeoutMs = this.options.migrationShutdownTimeoutMs ?? DEFAULT_MIGRATION_SHUTDOWN_TIMEOUT_MS
    const sigkillTimeoutMs = this.options.sigkillTimeoutMs ?? DEFAULT_SIGKILL_TIMEOUT_MS

    this.migrationStopInFlight = (async () => {
      try {
        // Close stdin (triggers EOF watchdog) and send SIGTERM so child executes full cleanup in finally
        try {
          if (child.stdin && !child.stdin.destroyed) {
            child.stdin.end()
          }
        } catch {
          // ignore
        }
        try {
          child.kill("SIGTERM")
        } catch {
          // process may have exited already
        }

        if (await waitWithTimeout(exitPromise, shutdownTimeoutMs)) {
          return
        }

        // Escalate to SIGKILL if migration child refuses to exit within timeout
        try {
          child.kill("SIGKILL")
        } catch {
          // ignore
        }

        await waitWithTimeout(exitPromise, sigkillTimeoutMs)
      } finally {
        if (this.migrationChild === child) {
          this.migrationChild = null
          this.migrationExitPromise = null
        }
        this.migrationStopInFlight = null
      }
    })()

    return this.migrationStopInFlight
  }

  async migrateFromDocker(
    onProgress?: (event: DockerMigrationProgress) => void,
    options?: { dataDir?: string },
  ): Promise<DockerMigrationResult> {
    if (this.migrationChild || this.migrationStopInFlight) {
      await this.stopMigrationChild("RESTART")
    }

    const seq = ++this.startSeq
    const assertNotAborted = () => {
      if (seq !== this.startSeq) {
        const err = new Error("数据迁移已取消")
        ;(err as Error & { code?: string }).code = "START_ABORTED"
        throw err
      }
    }

    const baseEnv = this.options.env ?? process.env
    const dataDir = options?.dataDir ? resolve(options.dataDir) : getDesktopDataDir(baseEnv)
    this.activeDataDir = dataDir
    this.stderrTail = []
    this.stderrBuffer = ""
    this.migrationAborted = false

    this.updateStatus({
      mode: "local",
      state: "starting",
      phase: "db_migrating",
      message: "正在准备从旧版 Docker 容器迁移数据...",
    })

    const sidecar = resolveSidecarCommand({
      binaryPath: this.options.binaryPath,
      resourcesPath: this.options.resourcesPath,
      devRepoRoot: this.options.devRepoRoot,
      env: baseEnv,
      platform: this.options.platform,
    })

    if (!sidecar) {
      const error: EngineErrorInfo = {
        code: "SIDECAR_NOT_FOUND",
        message: "未找到内置 fourth-spark 引擎二进制文件，请重新安装 Fourth Spark 桌面版。",
        fatal: true,
      }
      this.updateStatus({ mode: "local", state: "error", phase: "db_migrating", error })
      throw createLocalEngineError(error)
    }

    const shellEnv = await this.resolveSidecarShellEnv(baseEnv)
    assertNotAborted()

    const dockerPath = appendDockerBinaryPaths(shellEnv.path, {
      homeDir: baseEnv.HOME,
      platform: this.options.platform,
    })

    const args = [...sidecar.argsPrefix, "db", "migrate-from-docker", "--json", "--data-dir", dataDir]
    const spawnEnv: NodeJS.ProcessEnv = {
      ...baseEnv,
      ...shellEnv.env,
      PATH: dockerPath,
      FOURTH_SPARK_DATA_DIR: dataDir,
      FOURTH_SPARK_MANAGED_BY_DESKTOP: "1",
      FOURTH_SPARK_NO_UPDATE_CHECK: "1",
    }

    try {
      mkdirSync(dataDir, { recursive: true })
    } catch {
      // ignore for virtual paths in tests
    }

    const spawnFn = this.options.spawnFn ?? spawn

    return new Promise<DockerMigrationResult>((resolveMigrate, rejectMigrate) => {
      let settled = false
      let doneResult: DockerMigrationResult | null = null
      let lastMigrateError: EngineErrorInfo | null = null

      const fail = (error: EngineErrorInfo) => {
        if (settled) return
        settled = true
        if (error.code !== "START_ABORTED") {
          this.updateStatus({ mode: "local", state: "error", phase: "db_migrating", error })
        }
        rejectMigrate(createLocalEngineError(error))
      }

      const succeed = (result: DockerMigrationResult) => {
        if (settled) return
        settled = true
        resolveMigrate(result)
      }

      let child: ChildProcess
      try {
        // Keep stdin open ("pipe") so the sidecar's desktop EOF watchdog only fires on stop()/crash
        child = spawnFn(sidecar.command, args, {
          cwd: dataDir,
          stdio: ["pipe", "pipe", "pipe"],
          env: spawnEnv,
          windowsHide: true,
        })
      } catch (err) {
        fail({
          code: "MIGRATION_FAILED",
          message: err instanceof Error ? err.message : String(err),
          fatal: true,
        })
        return
      }

      this.migrationChild = child
      let resolveExit!: () => void
      this.migrationExitPromise = new Promise<void>((r) => {
        resolveExit = r
      })

      child.stdin?.on("error", () => {
        // ignore EPIPE if child exits before stdin closes
      })

      const parser = new MigrateProtocolLineParser({
        onEvent: (event) => {
          if (event.type === "progress") {
            this.updateStatus({
              mode: "local",
              state: "starting",
              phase: "db_migrating",
              message: event.message,
            })
            onProgress?.({ step: event.step, message: event.message })
          } else if (event.type === "done" && event.report) {
            doneResult = { report: event.report, message: event.message }
            this.updateStatus({
              mode: "local",
              state: "starting",
              phase: "db_migrating",
              message: event.message,
            })
            onProgress?.({ step: "done", message: event.message })
          } else if (event.type === "error") {
            lastMigrateError = {
              code: event.errorCode ?? "MIGRATION_FAILED",
              message: event.message,
              fatal: true,
            }
          }
        },
        onNoiseLine: (line) => {
          this.emit({ type: "log", stream: "stdout", line })
        },
      })

      child.stdout?.on("data", (chunk: Buffer | string) => {
        parser.feed(typeof chunk === "string" ? chunk : chunk.toString("utf-8"))
      })

      child.stderr?.on("data", (chunk: Buffer | string) => {
        this.appendStderr(typeof chunk === "string" ? chunk : chunk.toString("utf-8"))
      })

      child.on("error", (err) => {
        if (this.migrationChild === child) {
          this.migrationChild = null
          this.migrationExitPromise = null
        }
        resolveExit()
        if (this.migrationAborted || seq !== this.startSeq) {
          fail({
            code: "START_ABORTED",
            message: "数据迁移已取消",
            fatal: false,
          })
          return
        }
        fail({
          code: "MIGRATION_FAILED",
          message: err.message,
          fatal: true,
          stderrTail: this.getStderrTail(),
        })
      })

      child.on("close", (code, signal) => {
        parser.flush()
        this.flushStderr()

        if (this.migrationChild === child) {
          this.migrationChild = null
          this.migrationExitPromise = null
        }
        resolveExit()

        if (this.migrationAborted || seq !== this.startSeq) {
          fail({
            code: "START_ABORTED",
            message: "数据迁移已取消",
            fatal: false,
          })
          return
        }

        const tail = this.getStderrTail()
        if (code === 0 && doneResult) {
          succeed(doneResult)
          return
        }

        if (lastMigrateError) {
          fail({
            ...lastMigrateError,
            ...(tail.length > 0 ? { stderrTail: tail } : {}),
          })
          return
        }

        const detail = signal ? `信号 ${signal}` : `退出码 ${code ?? "unknown"}`
        fail({
          code: "MIGRATION_FAILED",
          message: `从旧版 Docker 迁移数据失败（${detail}）`,
          fatal: true,
          ...(tail.length > 0 ? { stderrTail: tail } : {}),
        })
      })
    })
  }

  private async handleProtocolEvent(
    event: DesktopEventEnvelope,
    dataDir: string,
    settleReady: (ready: EngineReadyInfo) => void,
    settleError: (error: EngineErrorInfo) => void,
  ): Promise<void> {
    switch (event.type) {
      case "phase": {
        this.updateStatus({
          mode: "local",
          state: "starting",
          phase: event.phase,
          progress: event.progress,
          message: event.message,
        })
        return
      }
      case "ready": {
        const ready: EngineReadyInfo = {
          mode: "local",
          url: event.url,
          version: event.version,
          host: event.host,
          port: event.port,
          pid: event.pid,
          attachedExisting: false,
          db: event.db,
        }
        this.updateStatus({
          mode: "local",
          state: "ready",
          ready,
          message: `本地引擎已就绪 (${event.url})`,
        })
        settleReady(ready)
        return
      }
      case "error": {
        const baseError: EngineErrorInfo = {
          code: event.code,
          message: event.message,
          fatal: event.fatal,
          stderrTail: this.getStderrTail(),
        }
        this.lastProtocolError = baseError
        const enriched = await this.finalizeProtocolError(baseError, dataDir)
        this.lastProtocolError = enriched
        this.updateStatus({
          mode: "local",
          state: "error",
          error: enriched,
        })
        if (event.fatal) {
          settleError(enriched)
        }
        return
      }
      case "stopping": {
        if (this.status.state !== "stopping" && this.status.state !== "stopped") {
          this.updateStatus({
            mode: "local",
            state: "stopping",
            message: `正在停止本地引擎 (${event.reason})...`,
          })
        }
        return
      }
    }
  }

  private async finalizeProtocolError(error: EngineErrorInfo, dataDir: string): Promise<EngineErrorInfo> {
    const tail = this.getStderrTail()
    let existingInstanceUrl = error.existingInstanceUrl
    if (error.code === "INSTANCE_LOCKED" && !existingInstanceUrl) {
      const existing = await this.probeExisting(dataDir)
      if (existing) {
        existingInstanceUrl = existing.url
      }
    }
    return {
      ...error,
      ...(tail.length > 0 ? { stderrTail: tail } : {}),
      ...(existingInstanceUrl ? { existingInstanceUrl } : {}),
    }
  }

  private async resolveSidecarShellEnv(baseEnv: Record<string, string | undefined>): Promise<ResolvedShellEnv> {
    if (this.options.resolveShellEnvFn) {
      return this.options.resolveShellEnvFn()
    }
    if (this.options.resolvePathFn) {
      return {
        path: await this.options.resolvePathFn(),
        env: {},
      }
    }
    return resolveShellEnv({ env: baseEnv, platform: this.options.platform })
  }

  private async probeExisting(dataDir: string): Promise<ProbedLocalInstance | null> {
    if (this.options.probeExistingFn) {
      return this.options.probeExistingFn(dataDir)
    }
    return probeExistingLocalInstance({ dataDir, env: this.options.env })
  }

  private appendStderr(chunk: string): void {
    this.stderrBuffer += chunk
    let idx = this.stderrBuffer.indexOf("\n")
    while (idx !== -1) {
      const line = this.stderrBuffer.slice(0, idx).replace(/\r$/, "")
      this.stderrBuffer = this.stderrBuffer.slice(idx + 1)
      this.pushStderrLine(line)
      idx = this.stderrBuffer.indexOf("\n")
    }
  }

  private flushStderr(): void {
    if (this.stderrBuffer.length > 0) {
      const remaining = this.stderrBuffer.replace(/\r$/, "")
      this.stderrBuffer = ""
      this.pushStderrLine(remaining)
    }
  }

  private pushStderrLine(line: string): void {
    if (!line) return
    this.stderrTail.push(line)
    if (this.stderrTail.length > MAX_STDERR_TAIL_LINES) {
      this.stderrTail.splice(0, this.stderrTail.length - MAX_STDERR_TAIL_LINES)
    }
    this.emit({ type: "log", stream: "stderr", line })
  }

  private getStderrTail(): string[] {
    return [...this.stderrTail]
  }

  private updateStatus(partial: Omit<EngineStatusSnapshot, "updatedAt" | "capabilities">): void {
    this.status = {
      ...partial,
      capabilities: { ...this.capabilities },
      updatedAt: Date.now(),
    }
    this.emit({ type: "status", snapshot: this.getStatus() })
  }

  private emit(event: EngineAdapterEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        // isolate listener failures
      }
    }
  }
}

function createLocalEngineError(error: EngineErrorInfo): Error {
  const err = new Error(error.message)
  ;(err as Error & { code?: string; engineError?: EngineErrorInfo }).code = error.code
  ;(err as Error & { code?: string; engineError?: EngineErrorInfo }).engineError = error
  return err
}

function waitWithTimeout(promise: Promise<void>, timeoutMs: number): Promise<boolean> {
  if (timeoutMs <= 0) return Promise.resolve(false)
  return new Promise<boolean>((resolve) => {
    let done = false
    const timer = setTimeout(() => {
      if (!done) {
        done = true
        resolve(false)
      }
    }, timeoutMs)

    promise.then(
      () => {
        if (!done) {
          done = true
          clearTimeout(timer)
          resolve(true)
        }
      },
      () => {
        if (!done) {
          done = true
          clearTimeout(timer)
          resolve(true)
        }
      },
    )
  })
}
