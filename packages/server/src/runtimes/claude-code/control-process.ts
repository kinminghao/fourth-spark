import type { Subprocess } from "bun"
import { childEnv } from "../../lib/child-env"
import { logger } from "../../middleware/logger"

type PendingControlRequest = {
  resolve: (value: Record<string, unknown>) => void
  reject: (reason: Error) => void
  timer?: ReturnType<typeof setTimeout>
}

export type ClaudeControlRequestHandler = (
  requestId: string,
  request: Record<string, unknown>,
) => Record<string, unknown> | Promise<Record<string, unknown> | undefined> | undefined

export type ClaudeEventHandler = (event: Record<string, unknown>) => void

export type ClaudeControlProcessOptions = {
  cwd: string
  binary?: string
  args: string[]
  env?: Record<string, string | undefined>
  onEvent?: ClaudeEventHandler
  onControlRequest?: ClaudeControlRequestHandler
  onExit?: (code: number | null) => void
}

export class ClaudeProcessError extends Error {
  readonly code: number

  constructor(code: number, message: string) {
    super(message)
    this.name = "ClaudeProcessError"
    this.code = code
  }
}

const MAX_STDERR_LINES = 30

export class ClaudeControlProcess {
  private proc: Subprocess<"pipe", "pipe", "pipe"> | undefined
  private readonly pending = new Map<string, PendingControlRequest>()
  private nextRequestSeq = 1
  private closed = false
  private closing = false
  private killed = false
  private readonly stderrLines: string[] = []
  private readonly binary: string
  private readonly args: string[]
  private readonly options: ClaudeControlProcessOptions

  constructor(options: ClaudeControlProcessOptions) {
    this.options = options
    this.binary = options.binary ?? process.env.FOURTH_SPARK_CLAUDE_BIN ?? "claude"
    this.args = options.args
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
        detached: process.platform !== "win32",
      }) as Subprocess<"pipe", "pipe", "pipe">
    } catch (err) {
      throw new ClaudeProcessError(-32000, `Failed to start Claude Code CLI (${this.binary}): ${errorMessage(err)}`)
    }
    this.proc = proc
    void this.readStdout(proc.stdout)
    void this.readStderr(proc.stderr)
    void proc.exited.then((code) => this.handleExit(code)).catch(() => this.handleExit(null))
  }

  controlRequest(request: Record<string, unknown>, timeoutMs = 30_000): Promise<Record<string, unknown>> {
    if (!this.proc || this.closed) {
      return Promise.reject(new ClaudeProcessError(-32000, "Claude Code process is not running"))
    }
    const requestId = `fs-ctrl-${this.nextRequestSeq++}`
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(requestId)
              reject(
                new ClaudeProcessError(
                  -32001,
                  `Claude Code control request timed out: ${String(request.subtype ?? "unknown")}`,
                ),
              )
            }, timeoutMs)
          : undefined
      this.pending.set(requestId, { resolve, reject, timer })
      try {
        this.send({ type: "control_request", request_id: requestId, request })
      } catch (err) {
        this.pending.delete(requestId)
        if (timer) clearTimeout(timer)
        reject(err instanceof Error ? err : new ClaudeProcessError(-32000, String(err)))
      }
    })
  }

  sendUserMessage(message: Record<string, unknown>): void {
    this.send({ type: "user", message })
  }

  close(): void {
    if (this.closing || this.killed) return
    this.closing = true
    this.closed = true
    this.rejectAll(new ClaudeProcessError(-32000, "Claude Code process closed"))
    try {
      this.proc?.stdin.end()
    } catch {}
    this.signalProcessTree("SIGTERM")
  }

  kill(): void {
    if (this.killed) return
    this.killed = true
    this.closed = true
    this.rejectAll(new ClaudeProcessError(-32000, "Claude Code process was terminated"))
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
        // Fallback to direct child signal
      }
    }
    try {
      proc.kill(signal)
    } catch {}
  }

  private send(payload: Record<string, unknown>): void {
    const proc = this.proc
    if (!proc || this.closed) {
      throw new ClaudeProcessError(-32000, "Claude Code process is not running")
    }
    try {
      proc.stdin.write(`${JSON.stringify(payload)}\n`)
      proc.stdin.flush()
    } catch (err) {
      throw new ClaudeProcessError(-32000, `Failed to write to Claude Code process: ${errorMessage(err)}`)
    }
  }

  private respondControl(requestId: string, response: Record<string, unknown>): void {
    try {
      this.send({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: requestId,
          response,
        },
      })
    } catch (err) {
      logger.warn({ err, requestId }, "failed to send Claude Code control_response")
    }
  }

  private respondControlError(requestId: string, error: string): void {
    try {
      this.send({
        type: "control_response",
        response: {
          subtype: "error",
          request_id: requestId,
          error,
        },
      })
    } catch (err) {
      logger.warn({ err, requestId }, "failed to send Claude Code control_response error")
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
      if (!this.closed) logger.warn({ err }, "Claude Code stdout read failed")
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
          logger.debug({ line: line.trim() }, "Claude Code stderr")
        }
      }
    } catch (err) {
      if (!this.closed) logger.warn({ err }, "Claude Code stderr read failed")
    }
  }

  private handleLine(line: string): void {
    let msg: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(line)
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return
      msg = parsed as Record<string, unknown>
    } catch {
      logger.debug({ line }, "ignoring non-JSON Claude Code stdout line")
      return
    }

    if (msg.type === "control_response" && isRecord(msg.response)) {
      const reqId = typeof msg.response.request_id === "string" ? msg.response.request_id : undefined
      if (!reqId) return
      const pending = this.pending.get(reqId)
      if (!pending) return
      this.pending.delete(reqId)
      if (pending.timer) clearTimeout(pending.timer)
      if (msg.response.subtype === "error") {
        const errMsg = typeof msg.response.error === "string" ? msg.response.error : "Claude Code control error"
        pending.reject(new ClaudeProcessError(-32000, errMsg))
      } else {
        const payload = isRecord(msg.response.response) ? msg.response.response : {}
        pending.resolve(payload)
      }
      return
    }

    if (msg.type === "control_request" && typeof msg.request_id === "string" && isRecord(msg.request)) {
      void this.handleIncomingControlRequest(msg.request_id, msg.request)
      return
    }

    this.options.onEvent?.(msg)
  }

  private async handleIncomingControlRequest(requestId: string, request: Record<string, unknown>): Promise<void> {
    try {
      const res = await this.options.onControlRequest?.(requestId, request)
      if (res === undefined) {
        this.respondControlError(requestId, `Unsupported Claude control request: ${String(request.subtype ?? "")}`)
        return
      }
      this.respondControl(requestId, res)
    } catch (err) {
      this.respondControlError(requestId, errorMessage(err))
    }
  }

  private handleExit(code: number | null): void {
    if (this.closed) return
    this.closed = true
    this.rejectAll(new ClaudeProcessError(-32000, `Claude Code process exited (code ${code ?? "unknown"})`))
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
