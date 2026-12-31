import type {
  EngineAdapter,
  EngineAdapterEvent,
  EngineCapabilities,
  EngineErrorInfo,
  EngineLogLocation,
  EngineReadyInfo,
  EngineStartOptions,
  EngineStatusSnapshot,
} from "../shared/engine-types"
import { normalizeRemoteServerUrl } from "./url-guard"

export const DEFAULT_REMOTE_PROBE_TIMEOUT_MS = 8_000
export const DEFAULT_REMOTE_HEARTBEAT_INTERVAL_MS = 30_000

export interface RemoteServerAdapterOptions {
  probeTimeoutMs?: number
  heartbeatIntervalMs?: number
  /** Maximum retries on initial probe failure (default: 1). */
  initialRetries?: number
  retryDelayMs?: number
  fetchFn?: typeof fetch
}

interface HealthResponse {
  status?: unknown
  version?: unknown
}

export class RemoteServerAdapter implements EngineAdapter {
  readonly mode = "remote" as const
  readonly capabilities: EngineCapabilities = {
    canRestart: true,
    canOpenLocalLogs: false,
    canInstallCli: false,
    canMigrateFromDocker: false,
    supportsPgProgress: false,
  }

  private readonly options: RemoteServerAdapterOptions
  private readonly listeners = new Set<(event: EngineAdapterEvent) => void>()
  private status: EngineStatusSnapshot

  private activeUrl: string | null = null
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private currentAbort: AbortController | null = null
  private sessionSeq = 0

  constructor(options: RemoteServerAdapterOptions = {}) {
    this.options = options
    this.status = {
      mode: "remote",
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
      ...(this.status.error ? { error: { ...this.status.error } } : {}),
    }
  }

  onEvent(listener: (event: EngineAdapterEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  async getLogLocation(): Promise<EngineLogLocation | null> {
    return null
  }

  async start(startOptions: EngineStartOptions = {}): Promise<EngineReadyInfo> {
    this.clearHeartbeat()
    const seq = ++this.sessionSeq

    let normalizedUrl: string
    try {
      normalizedUrl = normalizeRemoteServerUrl(startOptions.remoteUrl ?? "")
    } catch (err) {
      const error: EngineErrorInfo = {
        code: "REMOTE_URL_INVALID",
        message: err instanceof Error ? err.message : String(err),
        fatal: true,
      }
      this.updateStatus({ mode: "remote", state: "error", error })
      throw new Error(error.message)
    }

    this.activeUrl = normalizedUrl
    this.updateStatus({
      mode: "remote",
      state: "starting",
      phase: "connecting",
      message: `正在连接远程服务器 ${normalizedUrl}...`,
    })

    const maxAttempts = 1 + Math.max(0, this.options.initialRetries ?? 1)
    const retryDelayMs = this.options.retryDelayMs ?? 400
    let lastErr: Error | null = null

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (seq !== this.sessionSeq) {
        throw new Error("Remote connection cancelled")
      }
      try {
        const health = await this.probeHealth(normalizedUrl)
        if (seq !== this.sessionSeq) {
          throw new Error("Remote connection cancelled")
        }

        const parsed = new URL(normalizedUrl)
        const port = parsed.port ? Number.parseInt(parsed.port, 10) : parsed.protocol === "https:" ? 443 : 80
        const ready: EngineReadyInfo = {
          mode: "remote",
          url: normalizedUrl,
          version: health.version,
          host: parsed.hostname,
          port,
        }

        this.updateStatus({
          mode: "remote",
          state: "ready",
          ready,
          message: `已连接远程服务器 (${normalizedUrl})`,
        })

        this.startHeartbeat(seq, normalizedUrl, ready)
        return ready
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error(String(err))
        if (attempt < maxAttempts) {
          await sleep(retryDelayMs)
        }
      }
    }

    const error: EngineErrorInfo = {
      code: "REMOTE_UNREACHABLE",
      message: `无法连接远程服务器 ${normalizedUrl}：${lastErr?.message ?? "未知错误"}`,
      fatal: true,
    }
    if (seq === this.sessionSeq) {
      this.updateStatus({ mode: "remote", state: "error", error })
    }
    const thrown = new Error(error.message)
    ;(thrown as Error & { code?: string }).code = error.code
    throw thrown
  }

  /**
   * Disconnect cleanly from the remote server without affecting it.
   */
  async stop(_reason?: string): Promise<void> {
    this.sessionSeq++
    this.clearHeartbeat()
    this.currentAbort?.abort()
    this.currentAbort = null
    this.activeUrl = null
    this.updateStatus({
      mode: "remote",
      state: "stopped",
      message: "已断开远程服务器连接",
    })
  }

  private startHeartbeat(seq: number, url: string, ready: EngineReadyInfo): void {
    const intervalMs = this.options.heartbeatIntervalMs ?? DEFAULT_REMOTE_HEARTBEAT_INTERVAL_MS
    if (intervalMs <= 0) return

    this.heartbeatTimer = setInterval(() => {
      void this.runHeartbeatCheck(seq, url, ready)
    }, intervalMs)
    this.heartbeatTimer.unref?.()
  }

  private async runHeartbeatCheck(seq: number, url: string, ready: EngineReadyInfo): Promise<void> {
    if (seq !== this.sessionSeq || this.activeUrl !== url) return
    try {
      const health = await this.probeHealth(url)
      if (seq !== this.sessionSeq) return
      const updatedReady: EngineReadyInfo = { ...ready, version: health.version }
      if (this.status.state !== "ready") {
        this.updateStatus({
          mode: "remote",
          state: "ready",
          ready: updatedReady,
          message: `远程服务器连接已恢复 (${url})`,
        })
      }
    } catch (err) {
      if (seq !== this.sessionSeq) return
      const reason = err instanceof Error ? err.message : String(err)
      this.updateStatus({
        mode: "remote",
        state: "degraded",
        ready,
        message: `远程服务器心跳异常，正在自动重试：${reason}`,
      })
    }
  }

  private async probeHealth(baseUrl: string): Promise<{ version: string }> {
    const fetchFn = this.options.fetchFn ?? fetch
    const timeoutMs = this.options.probeTimeoutMs ?? DEFAULT_REMOTE_PROBE_TIMEOUT_MS
    const controller = new AbortController()
    this.currentAbort = controller
    const timer = setTimeout(() => controller.abort(), timeoutMs)

    try {
      const res = await fetchFn(`${baseUrl}/api/health?fast=1`, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      })

      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText}`.trim())
      }

      let body: HealthResponse
      try {
        body = (await res.json()) as HealthResponse
      } catch {
        throw new Error("目标地址未返回合法 JSON，可能不是 Fourth Spark 服务")
      }

      if (body?.status !== "ok") {
        throw new Error("目标服务健康检查未返回 status=ok，可能不是 Fourth Spark 服务")
      }

      return {
        version: typeof body.version === "string" && body.version ? body.version : "unknown",
      }
    } catch (err) {
      if (controller.signal.aborted) {
        throw new Error(`连接超时（>${timeoutMs}ms）`)
      }
      throw err
    } finally {
      clearTimeout(timer)
      if (this.currentAbort === controller) {
        this.currentAbort = null
      }
    }
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  private updateStatus(partial: Omit<EngineStatusSnapshot, "updatedAt" | "capabilities">): void {
    this.status = {
      ...partial,
      capabilities: { ...this.capabilities },
      updatedAt: Date.now(),
    }
    for (const listener of this.listeners) {
      try {
        listener({ type: "status", snapshot: this.getStatus() })
      } catch {
        // isolate listener failures
      }
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
