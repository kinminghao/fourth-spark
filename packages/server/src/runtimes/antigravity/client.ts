import type { CreateSessionOpts, RuntimeClient } from "../../core/runtime-client"
import {
  type Agent,
  type Message,
  type PendingQuestion,
  type PromptOpts,
  type ProviderListResponse,
  RuntimeError,
  type Session,
  type SessionStatus,
  type Todo,
} from "../../core/runtime-types"
import { APP_VERSION } from "../../lib/config"
import { logger } from "../../middleware/logger"
import { AcpError, AcpProcess } from "./acp-process"

// P1 only wires initialize/session/new/prompt framing. Event mapping,
// permission UI, model/mode, cancel, and session/load stay BLOCKED until the
// authenticated ACP spike is completed.
const RUNTIME_ID = "antigravity"
const MAX_EVENT_BUFFER = 1000
const INITIALIZE_TIMEOUT_MS = 30_000
const SESSION_NEW_TIMEOUT_MS = 60_000

type TurnOutcome = "completed" | "truncated" | "cancelled" | "failed" | "permission_denied" | "unknown"

type SessionState = {
  id: string
  externalId: string
  title?: string
  createdAt: number
  updatedAt: number
  cwd: string
  process?: AcpProcess
  status: "idle" | "busy" | "error"
  messages: Message[]
  assistantMessageId?: string
}

export class AntigravityClient implements RuntimeClient {
  readonly directory: string
  readonly automationAllowed = false
  private readonly sessions = new Map<string, SessionState>()
  private readonly listeners = new Set<(block: string) => void>()
  private readonly eventBuffer: string[] = []
  private activeSessionId: string | undefined

  constructor(directory: string) {
    this.directory = directory
  }

  withDirectory(_directory: string): RuntimeClient {
    return this
  }

  async listSessions(): Promise<Session[]> {
    return Array.from(this.sessions.values()).map((state) => this.toSession(state))
  }

  async createSession(opts: CreateSessionOpts): Promise<Session> {
    const id = crypto.randomUUID()
    const cwd = opts.cwd ?? this.directory
    const process = new AcpProcess({
      cwd,
      onNotification: (method, params) => this.handleNotification(id, method, params),
      onRequest: (method, params) => this.handleRequest(id, method, params),
      onExit: (code) => this.handleProcessExit(id, code),
    })

    try {
      await process.start()
      await process.request(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: { name: "fourth-spark", version: APP_VERSION },
        },
        INITIALIZE_TIMEOUT_MS,
      )
      const result = await process.request("session/new", { cwd, mcpServers: [] }, SESSION_NEW_TIMEOUT_MS)
      const externalId = readSessionId(result)
      if (!externalId) {
        throw new RuntimeError(RUNTIME_ID, "Antigravity ACP did not return a session id", 500, JSON.stringify(result))
      }

      const now = Date.now()
      const state: SessionState = {
        id,
        externalId,
        title: opts.title,
        createdAt: now,
        updatedAt: now,
        cwd,
        process,
        status: "idle",
        messages: [],
      }
      this.sessions.set(id, state)
      return this.toSession(state)
    } catch (err) {
      process.kill()
      if (err instanceof AcpError && err.message.startsWith("Failed to start Antigravity CLI")) {
        throw new RuntimeError(RUNTIME_ID, err.message, 503, "")
      }
      if (err instanceof AcpError && /authentication required/i.test(err.message)) {
        throw new RuntimeError(
          RUNTIME_ID,
          "Antigravity CLI is not signed in. Sign in with the official `agy` CLI and retry.",
          401,
          err.message,
        )
      }
      if (err instanceof RuntimeError) throw err
      throw new RuntimeError(RUNTIME_ID, `Failed to create Antigravity session: ${errorMessage(err)}`, 500, "")
    }
  }

  async getSession(sessionId: string): Promise<Session> {
    const state = this.sessions.get(sessionId)
    if (!state) throw new RuntimeError(RUNTIME_ID, `Session ${sessionId} not found`, 404, "")
    return this.toSession(state)
  }

  async deleteSession(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId)
    if (!state) return
    if (state.process?.alive) {
      try {
        await state.process.request("session/close", { sessionId: state.externalId }, 5_000)
      } catch {}
    }
    state.process?.close()
    if (this.activeSessionId === sessionId) this.activeSessionId = undefined
    this.sessions.delete(sessionId)
  }

  async getMessages(sessionId: string): Promise<Message[]> {
    return this.sessions.get(sessionId)?.messages ?? []
  }

  async prompt(sessionId: string, content: string, _opts?: PromptOpts): Promise<void> {
    const state = this.sessions.get(sessionId)
    if (!state) throw new RuntimeError(RUNTIME_ID, `Session ${sessionId} is not loaded`, 404, "")
    if (!state.process?.alive) {
      throw new RuntimeError(RUNTIME_ID, `Session ${sessionId} has no running ACP process`, 409, "")
    }
    if (state.status === "busy") {
      throw new RuntimeError(RUNTIME_ID, "Antigravity session is already running a turn", 409, "")
    }
    if (this.activeSessionId && this.activeSessionId !== sessionId) {
      throw new RuntimeError(RUNTIME_ID, "Another Antigravity session is already running a turn", 409, "")
    }

    this.activeSessionId = sessionId
    const messageId = `msg_${crypto.randomUUID()}`
    state.messages.push({ id: messageId, role: "user", parts: [{ type: "text", content }] })
    state.assistantMessageId = undefined
    state.status = "busy"
    state.updatedAt = Date.now()

    this.emit("message.updated", {
      sessionID: sessionId,
      info: { id: messageId, role: "user", providerID: RUNTIME_ID },
    })
    this.emit("session.status", { sessionID: sessionId, status: { type: "busy" } })

    state.process
      .request("session/prompt", { sessionId: state.externalId, prompt: [{ type: "text", text: content }] }, 0)
      .then((result) => this.finishTurn(state, result))
      .catch((err) => this.failTurn(state, err))
  }

  async abort(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId)
    if (!state) return
    state.process?.kill()
    state.process = undefined
    state.status = "idle"
    state.updatedAt = Date.now()
    if (this.activeSessionId === sessionId) this.activeSessionId = undefined
    this.emit("session.idle", { sessionID: sessionId, outcome: "cancelled" })
    this.emit("session.status", { sessionID: sessionId, status: { type: "idle" } })
  }

  async getTodos(_sessionId: string): Promise<Todo[]> {
    return []
  }

  async getSessionStatus(): Promise<Record<string, SessionStatus>> {
    const statuses: Record<string, SessionStatus> = {}
    for (const state of this.sessions.values()) {
      statuses[state.id] = { type: state.status === "busy" ? "busy" : "idle" }
    }
    return statuses
  }

  async eventStream(signal?: AbortSignal): Promise<Response> {
    const encoder = new TextEncoder()
    const listeners = this.listeners
    const buffered = this.eventBuffer.slice()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false
        const push = (block: string) => {
          if (closed) return
          try {
            controller.enqueue(encoder.encode(block))
          } catch {
            closed = true
          }
        }
        for (const block of buffered) push(block)
        const listener = (block: string) => push(block)
        listeners.add(listener)
        const cleanup = () => {
          if (closed) return
          closed = true
          listeners.delete(listener)
          try {
            controller.close()
          } catch {}
        }
        signal?.addEventListener("abort", cleanup, { once: true })
        if (signal?.aborted) cleanup()
      },
    })
    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    })
  }

  async listQuestions(): Promise<PendingQuestion[]> {
    return []
  }

  async replyQuestion(_requestID: string, _answers: string[][]): Promise<void> {}

  async rejectQuestion(_requestID: string): Promise<void> {}

  async listAgents(): Promise<Agent[]> {
    return []
  }

  async getProviders(): Promise<ProviderListResponse> {
    return { all: [] }
  }

  async revert(_sessionId: string, _messageID: string, _partID?: string): Promise<Session> {
    throw new RuntimeError(RUNTIME_ID, "Antigravity does not support session revert", 501, "")
  }

  killAllSync(): void {
    for (const state of this.sessions.values()) {
      state.process?.kill()
    }
    this.activeSessionId = undefined
    this.sessions.clear()
  }

  private toSession(state: SessionState): Session {
    return {
      id: state.id,
      title: state.title,
      createdAt: new Date(state.createdAt).toISOString(),
      updatedAt: new Date(state.updatedAt).toISOString(),
      runtimeSessionId: state.externalId,
    }
  }

  private handleNotification(sessionId: string, method: string, params: unknown): void {
    const state = this.sessions.get(sessionId)
    if (!state) return

    if (method === "session/update") {
      const payload = isRecord(params) ? params : {}
      const update = payload.update
      if (isRecord(update) && typeof update.sessionUpdate === "string") {
        this.applyUpdate(state, update)
      }
      this.emit("session.update", { sessionID: sessionId, update })
      return
    }

    if (method === "session/request_permission") {
      this.emit("session.permission", { sessionID: sessionId, permission: params })
      return
    }

    this.emit("session.update", { sessionID: sessionId, method, params })
  }

  private handleRequest(sessionId: string, method: string, params: unknown): unknown {
    if (method === "session/request_permission") {
      this.emit("session.permission", { sessionID: sessionId, permission: params })
      const optionId = denyOptionId(params)
      return optionId ? { outcome: { outcome: "selected", optionId } } : { outcome: { outcome: "cancelled" } }
    }
    return undefined
  }

  private handleProcessExit(sessionId: string, code: number | null): void {
    const state = this.sessions.get(sessionId)
    if (!state) return
    state.process = undefined
    state.status = "idle"
    state.updatedAt = Date.now()
    if (this.activeSessionId === sessionId) this.activeSessionId = undefined
    this.emit("session.error", {
      sessionID: sessionId,
      error: `Antigravity ACP process exited (code ${code ?? "unknown"})`,
    })
    this.emit("session.status", { sessionID: sessionId, status: { type: "idle" } })
  }

  private applyUpdate(state: SessionState, update: Record<string, unknown>): void {
    const kind = update.sessionUpdate
    if (kind !== "agent_message_chunk" && kind !== "agent_thought_chunk") return
    const content = isRecord(update.content) ? update.content : undefined
    const text = typeof content?.text === "string" ? content.text : undefined
    if (!text) return

    if (!state.assistantMessageId) {
      const messageId = `msg_${crypto.randomUUID()}`
      state.assistantMessageId = messageId
      state.messages.push({
        id: messageId,
        role: "assistant",
        parts: [{ type: kind === "agent_thought_chunk" ? "thinking" : "text", content: "" }],
      })
    }
    const message = state.messages.find((item) => item.id === state.assistantMessageId)
    const part = message?.parts?.[0]
    if (part) part.content = `${part.content ?? ""}${text}`
    state.updatedAt = Date.now()
  }

  private finishTurn(state: SessionState, result: unknown): void {
    state.status = "idle"
    state.updatedAt = Date.now()
    if (this.activeSessionId === state.id) this.activeSessionId = undefined
    const stopReason = readStopReason(result)
    const outcome = mapStopReason(stopReason)
    this.emit("session.status", { sessionID: state.id, status: { type: "idle" } })
    this.emit("session.idle", { sessionID: state.id, outcome, stopReason })
  }

  private failTurn(state: SessionState, err: unknown): void {
    state.status = "idle"
    state.updatedAt = Date.now()
    if (this.activeSessionId === state.id) this.activeSessionId = undefined
    logger.warn({ err, sessionId: state.id }, "Antigravity prompt failed")
    this.emit("session.error", { sessionID: state.id, error: errorMessage(err) })
    this.emit("session.status", { sessionID: state.id, status: { type: "idle" } })
  }

  private emit(type: string, properties: Record<string, unknown>): void {
    const block = `event: ${type}\ndata: ${JSON.stringify({ type, properties })}\n\n`
    this.eventBuffer.push(block)
    if (this.eventBuffer.length > MAX_EVENT_BUFFER) {
      this.eventBuffer.splice(0, this.eventBuffer.length - MAX_EVENT_BUFFER)
    }
    for (const listener of this.listeners) listener(block)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function readSessionId(result: unknown): string | undefined {
  if (!isRecord(result)) return undefined
  if (typeof result.sessionId === "string") return result.sessionId
  if (typeof result.session_id === "string") return result.session_id
  return undefined
}

function readStopReason(result: unknown): string | undefined {
  if (!isRecord(result)) return undefined
  const value = result.stopReason ?? result.stop_reason
  return typeof value === "string" ? value : undefined
}

function denyOptionId(params: unknown): string | undefined {
  if (!isRecord(params)) return undefined
  const options = Array.isArray(params.options) ? params.options : []
  const option = options.find((item) => {
    if (!isRecord(item)) return false
    const kind = String(item.kind ?? "")
    const id = String(item.optionId ?? item.id ?? "")
    return kind.includes("reject") || kind.includes("deny") || id.includes("deny")
  })
  if (!isRecord(option)) return undefined
  if (typeof option.optionId === "string") return option.optionId
  if (typeof option.id === "string") return option.id
  return undefined
}

function mapStopReason(reason: string | undefined): TurnOutcome {
  switch (reason) {
    case "end_turn":
      return "completed"
    case "max_tokens":
      return "truncated"
    case "cancelled":
      return "cancelled"
    case "refusal":
      return "permission_denied"
    default:
      return "unknown"
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
