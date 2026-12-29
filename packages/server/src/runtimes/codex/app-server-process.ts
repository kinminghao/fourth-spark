import type { Subprocess } from "bun"
import { childEnv } from "../../lib/child-env"
import { logger } from "../../middleware/logger"

type PendingRequest = {
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
  timer?: ReturnType<typeof setTimeout>
}

export type JsonRpcId = string | number

export type CodexNotificationHandler = (method: string, params: unknown) => void
export type CodexRequestHandler = (method: string, params: unknown, id: JsonRpcId) => unknown | Promise<unknown>

export type CodexAppServerProcessOptions = {
  cwd: string
  binary?: string
  args?: string[]
  env?: Record<string, string | undefined>
  onNotification?: CodexNotificationHandler
  onRequest?: CodexRequestHandler
  onExit?: (code: number | null) => void
}

export class CodexRpcError extends Error {
  readonly code: number
  readonly data: unknown

  constructor(code: number, message: string, data?: unknown) {
    super(message)
    this.name = "CodexRpcError"
    this.code = code
    this.data = data
  }
}

const MAX_STDERR_LINES = 30

export class CodexAppServerProcess {
  private proc: Subprocess<"pipe", "pipe", "pipe"> | undefined
  private readonly pending = new Map<JsonRpcId, PendingRequest>()
  private nextId = 1
  private closed = false
  private stopping = false
  private readonly stderrLines: string[] = []
  private readonly binary: string
  private readonly args: string[]
  private readonly options: CodexAppServerProcessOptions

  constructor(options: CodexAppServerProcessOptions) {
    this.options = options
    this.binary = options.binary ?? process.env.FOURTH_SPARK_CODEX_BIN ?? "codex"
    this.args = options.args ?? ["app-server", "--stdio"]
  }

  get cwd(): string {
    return this.options.cwd
  }

  get alive(): boolean {
    return !this.closed && this.proc !== undefined
  }

  get pid(): number | undefined {
    return this.proc?.pid
  }

  stderrTail(): string {
    return this.stderrLines.join("\n")
  }

  async start(): Promise<void> {
    if (this.proc) return
    let proc: Subprocess<"pipe", "pipe", "pipe">
    try {
      proc = Bun.spawn([this.binary, ...this.args], {
        cwd: this.options.cwd,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env: { ...childEnv(), ...(this.options.env ?? {}) },
        // Spawn in its own POSIX process group so close()/kill() terminates
        // the entire process tree (including shell/tool subprocesses) cleanly.
        detached: process.platform !== "win32",
      }) as Subprocess<"pipe", "pipe", "pipe">
    } catch (err) {
      throw new CodexRpcError(-32000, `Failed to start Codex CLI (${this.binary}): ${errorMessage(err)}`)
    }
    this.proc = proc
    void this.readStdout(proc.stdout)
    void this.readStderr(proc.stderr)
    void proc.exited.then((code) => this.handleExit(code)).catch(() => this.handleExit(null))
  }

  request<T = unknown>(method: string, params?: unknown, timeoutMs = 30_000): Promise<T> {
    if (!this.proc || this.closed) {
      return Promise.reject(new CodexRpcError(-32000, "Codex app-server process is not running"))
    }
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id)
              reject(new CodexRpcError(-32001, `Codex app-server request timed out: ${method}`))
            }, timeoutMs)
          : undefined
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer })
      try {
        this.send({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) })
      } catch (err) {
        this.pending.delete(id)
        if (timer) clearTimeout(timer)
        reject(err instanceof Error ? err : new CodexRpcError(-32000, String(err)))
      }
    })
  }

  notify(method: string, params?: unknown): void {
    if (!this.proc || this.closed) {
      throw new CodexRpcError(-32000, "Codex app-server process is not running")
    }
    this.send({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) })
  }

  close(): void {
    if (this.stopping) return
    this.stopping = true
    this.closed = true
    this.rejectAll(new CodexRpcError(-32000, "Codex app-server process closed"))
    this.signalProcessTree("SIGTERM")
  }

  kill(): void {
    if (this.stopping) return
    this.stopping = true
    this.closed = true
    this.rejectAll(new CodexRpcError(-32000, "Codex app-server process was terminated"))
    this.signalProcessTree("SIGKILL")
  }

  private signalProcessTree(signal: "SIGTERM" | "SIGKILL"): void {
    const proc = this.proc
    if (!proc) return
    if (process.platform !== "win32" && typeof proc.pid === "number" && proc.pid > 0) {
      try {
        process.kill(-proc.pid, signal)
        return
      } catch {
        // Fallback to direct child signal if process group no longer exists
      }
    }
    try {
      proc.kill(signal)
    } catch {}
  }

  private send(payload: Record<string, unknown>): void {
    const proc = this.proc
    if (!proc || this.closed) {
      throw new CodexRpcError(-32000, "Codex app-server process is not running")
    }
    try {
      proc.stdin.write(`${JSON.stringify(payload)}\n`)
      proc.stdin.flush()
    } catch (err) {
      throw new CodexRpcError(-32000, `Failed to write to Codex app-server process: ${errorMessage(err)}`)
    }
  }

  private respond(id: JsonRpcId, result: unknown): void {
    try {
      this.send({ jsonrpc: "2.0", id, result })
    } catch (err) {
      logger.warn({ err, id }, "failed to respond to Codex app-server request")
    }
  }

  private respondError(id: JsonRpcId, code: number, message: string): void {
    try {
      this.send({ jsonrpc: "2.0", id, error: { code, message } })
    } catch (err) {
      logger.warn({ err, id }, "failed to send Codex app-server error response")
    }
  }

  private async readStdout(stream: ReadableStream<Uint8Array>): Promise<void> {
    const reader = stream.getReader()
    const decoder = new TextDecoder()
    let buffer = ""
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let boundary = buffer.indexOf("\n")
        while (boundary >= 0) {
          const line = buffer.slice(0, boundary).trim()
          buffer = buffer.slice(boundary + 1)
          if (line) this.handleLine(line)
          boundary = buffer.indexOf("\n")
        }
      }
      const rest = buffer.trim()
      if (rest) this.handleLine(rest)
    } catch (err) {
      if (!this.closed) logger.warn({ err }, "Codex app-server stdout read failed")
    }
  }

  private async readStderr(stream: ReadableStream<Uint8Array>): Promise<void> {
    const reader = stream.getReader()
    const decoder = new TextDecoder()
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        const text = decoder.decode(value, { stream: true })
        for (const line of text.split("\n")) {
          if (!line.trim()) continue
          this.stderrLines.push(line.trim())
          if (this.stderrLines.length > MAX_STDERR_LINES) this.stderrLines.shift()
          logger.debug({ line: line.trim() }, "Codex app-server stderr")
        }
      }
    } catch (err) {
      if (!this.closed) logger.warn({ err }, "Codex app-server stderr read failed")
    }
  }

  private handleLine(line: string): void {
    let message: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(line)
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return
      message = parsed as Record<string, unknown>
    } catch {
      logger.debug({ line }, "ignoring non-JSON Codex app-server stdout line")
      return
    }

    const id = isJsonRpcId(message.id) ? message.id : undefined
    const method = typeof message.method === "string" ? message.method : undefined

    // Response to one of our outgoing requests (Codex omits "jsonrpc": "2.0" on wire)
    if (id !== undefined && method === undefined && (message.result !== undefined || message.error !== undefined)) {
      const pending = this.pending.get(id)
      if (!pending) return
      this.pending.delete(id)
      if (pending.timer) clearTimeout(pending.timer)
      if (message.error) {
        const error = message.error as { code?: unknown; message?: unknown; data?: unknown }
        pending.reject(
          new CodexRpcError(
            typeof error.code === "number" ? error.code : -32000,
            typeof error.message === "string" ? error.message : "Unknown Codex app-server error",
            error.data,
          ),
        )
      } else {
        pending.resolve(message.result)
      }
      return
    }

    // Server-initiated RPC request (approvals, user input, etc.)
    if (id !== undefined && method) {
      void this.handleServerRequest(id, method, message.params)
      return
    }

    // Server notification
    if (method) {
      this.options.onNotification?.(method, message.params)
    }
  }

  private async handleServerRequest(id: JsonRpcId, method: string, params: unknown): Promise<void> {
    try {
      const result = await this.options.onRequest?.(method, params, id)
      if (result === undefined) {
        this.respondError(id, -32601, `Unsupported Codex client method: ${method}`)
        return
      }
      this.respond(id, result)
    } catch (err) {
      this.respondError(id, -32000, errorMessage(err))
    }
  }

  private handleExit(code: number | null): void {
    if (this.closed) return
    this.closed = true
    this.rejectAll(new CodexRpcError(-32000, `Codex app-server process exited (code ${code ?? "unknown"})`))
    this.options.onExit?.(code)
  }

  private rejectAll(error: Error): void {
    for (const [id, pending] of this.pending) {
      if (pending.timer) clearTimeout(pending.timer)
      pending.reject(error)
      this.pending.delete(id)
    }
  }
}

function isJsonRpcId(value: unknown): value is JsonRpcId {
  return typeof value === "string" || typeof value === "number"
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
