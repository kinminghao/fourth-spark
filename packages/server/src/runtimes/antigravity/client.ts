import type { CreateSessionOpts, LoadSessionOpts, RuntimeClient } from "../../core/runtime-client"
import {
  type Agent,
  type Message,
  type PendingQuestion,
  type PromptOpts,
  type ProviderListResponse,
  RuntimeError,
  type Session,
  type SessionConfig,
  type SessionStatus,
  type Todo,
} from "../../core/runtime-types"
import { APP_VERSION } from "../../lib/config"
import { logger } from "../../middleware/logger"
import { AcpError, AcpProcess, type JsonRpcId } from "./acp-process"
import {
  type AntigravitySessionState,
  failTurn as adapterFailTurn,
  finishTurn as adapterFinishTurn,
  getMessages as adapterMessages,
  applySessionConfig,
  beginTurn,
  createSessionState,
  finishPermission,
  type PermissionOption,
  type PermissionResolution,
  resetForReplay,
  startPermission,
  updateToSseBlocks,
} from "./event-adapter"

const RUNTIME_ID = "antigravity"
const MAX_EVENT_BUFFER = 1000
const INITIALIZE_TIMEOUT_MS = 30_000
const SESSION_NEW_TIMEOUT_MS = 60_000
const SESSION_LOAD_TIMEOUT_MS = 60_000
const CANCEL_SETTLE_MS = 2_000
const INTERACTIVE_PERMISSION_TIMEOUT_MS = 10 * 60 * 1000

type PendingPermission = {
  key: string
  requestId: JsonRpcId
  requestIdString: string
  sessionId: string
  options: PermissionOption[]
  question: {
    question: string
    header: string
    options: Array<{ id: string; label: string; description?: string; kind?: string }>
    multiple: boolean
  }
  messageId: string
  partId: string
  toolCallId?: string
  resolve: (result: unknown) => void
  timer: ReturnType<typeof setTimeout>
}

type SessionState = {
  id: string
  externalId: string
  title?: string
  createdAt: number
  updatedAt: number
  cwd: string
  process?: AcpProcess
  generation: number
  status: "idle" | "busy" | "error"
  adapter: AntigravitySessionState
  configOptions: unknown[]
  models?: unknown
  modes?: unknown
  cancelTimer?: ReturnType<typeof setTimeout>
  configSwitching?: boolean
}

export class AntigravityClient implements RuntimeClient {
  readonly directory: string
  readonly automationAllowed = false
  private readonly sessions = new Map<string, SessionState>()
  private readonly pendingPermissions = new Map<string, PendingPermission>()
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
    const now = Date.now()
    const adapter = createSessionState(id)
    const state: SessionState = {
      id,
      externalId: "",
      title: opts.title,
      createdAt: now,
      updatedAt: now,
      cwd,
      generation: 1,
      status: "idle",
      adapter,
      configOptions: [],
    }
    const process = this.createAcpProcess(state, 1, cwd)
    state.process = process

    try {
      await this.initializeProcess(process)
      const result = await process.request("session/new", { cwd, mcpServers: [] }, SESSION_NEW_TIMEOUT_MS)
      const externalId = readSessionId(result)
      if (!externalId) {
        throw new RuntimeError(RUNTIME_ID, "Antigravity ACP did not return a session id", 500, JSON.stringify(result))
      }
      state.externalId = externalId
      state.updatedAt = Date.now()
      state.configOptions = isRecord(result) && Array.isArray(result.configOptions) ? result.configOptions : []
      state.models = isRecord(result) ? result.models : undefined
      state.modes = isRecord(result) ? result.modes : undefined
      this.sessions.set(id, state)
      applySessionConfig(adapter, result)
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

  async loadSession(sessionId: string, opts: LoadSessionOpts): Promise<Session> {
    const existing = this.sessions.get(sessionId)
    if (existing?.process?.alive) return this.toSession(existing)
    const externalId = opts.runtimeSessionId ?? existing?.externalId
    if (!externalId) {
      throw new RuntimeError(RUNTIME_ID, `Session ${sessionId} has no runtime session id`, 404, "")
    }
    const cwd = opts.cwd ?? existing?.cwd ?? this.directory
    let state = existing
    let created = false
    if (!state) {
      created = true
      state = {
        id: sessionId,
        externalId,
        title: undefined,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        cwd,
        generation: 0,
        status: "idle",
        adapter: createSessionState(sessionId),
        configOptions: [],
      }
      this.sessions.set(sessionId, state)
    }
    try {
      await this.restoreSession(state, externalId, cwd)
      return this.toSession(state)
    } catch (err) {
      if (created) this.sessions.delete(sessionId)
      throw err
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
    this.cancelPendingPermissions(sessionId, "deleted")
    this.clearCancelTimer(state)
    if (state.process?.alive) {
      try {
        await state.process.request("session/close", { sessionId: state.externalId }, 5_000)
      } catch {}
    }
    state.generation += 1
    state.process?.close()
    state.process = undefined
    if (this.activeSessionId === sessionId) this.activeSessionId = undefined
    this.sessions.delete(sessionId)
  }

  async getMessages(sessionId: string): Promise<Message[]> {
    const state = this.sessions.get(sessionId)
    return state ? adapterMessages(state.adapter) : []
  }

  async prompt(sessionId: string, content: string, _opts?: PromptOpts): Promise<void> {
    const state = this.sessions.get(sessionId)
    if (!state) throw new RuntimeError(RUNTIME_ID, `Session ${sessionId} is not loaded`, 404, "")
    if (!state.process?.alive) {
      await this.restoreSession(state)
    }
    if (!state.process?.alive) {
      throw new RuntimeError(RUNTIME_ID, `Session ${sessionId} has no running ACP process`, 409, "")
    }
    if (state.status === "busy") {
      throw new RuntimeError(RUNTIME_ID, "Antigravity session is already running a turn", 409, "")
    }
    if (this.hasPendingPermissions(sessionId)) {
      throw new RuntimeError(
        RUNTIME_ID,
        "Antigravity session has a pending permission request; answer or dismiss it first",
        409,
        "",
      )
    }
    if (this.activeSessionId && this.activeSessionId !== sessionId) {
      throw new RuntimeError(RUNTIME_ID, "Another Antigravity session is already running a turn", 409, "")
    }
    if (state.configSwitching) {
      throw new RuntimeError(RUNTIME_ID, "A config change is already in progress", 409, "")
    }

    this.activeSessionId = sessionId
    state.status = "busy"
    state.updatedAt = Date.now()
    this.emitBlocks(beginTurn(state.adapter, content))
    this.emit("session.status", { sessionID: sessionId, status: { type: "busy" } })

    const generation = state.generation
    const process = state.process
    process
      .request("session/prompt", { sessionId: state.externalId, prompt: [{ type: "text", text: content }] }, 0)
      .then((result) => this.finishTurn(state, result, generation))
      .catch((err) => this.failTurn(state, err, generation))
  }

  async abort(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId)
    if (!state) return
    this.cancelPendingPermissions(sessionId, "aborted")
    const process = state.process
    if (!process?.alive) {
      state.status = "idle"
      state.updatedAt = Date.now()
      if (this.activeSessionId === sessionId) this.activeSessionId = undefined
      return
    }
    try {
      process.notify("session/cancel", { sessionId: state.externalId })
    } catch {
      process.kill()
      state.process = undefined
    }
    if (state.cancelTimer) clearTimeout(state.cancelTimer)
    const generation = state.generation
    state.cancelTimer = setTimeout(() => {
      state.cancelTimer = undefined
      if (state.generation !== generation || state.status !== "busy") return
      process.kill()
      state.process = undefined
      state.status = "idle"
      state.updatedAt = Date.now()
      if (this.activeSessionId === sessionId) this.activeSessionId = undefined
      this.emit("session.idle", { sessionID: sessionId, outcome: "cancelled" })
    }, CANCEL_SETTLE_MS)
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
    return Array.from(this.pendingPermissions.values()).map((pending) => ({
      id: pending.key,
      requestId: pending.requestIdString,
      sessionID: pending.sessionId,
      kind: "permission",
      questions: [pending.question],
      tool: { messageID: pending.messageId, callID: pending.toolCallId ?? pending.requestIdString },
    }))
  }

  async replyQuestion(requestID: string, answers: string[][]): Promise<void> {
    const pending = this.pendingPermissions.get(requestID)
    if (!pending) throw new Error("No pending permission for this session")
    const answer = answers[0]?.[0]
    this.resolvePermission(requestID, selectPermissionResult(pending.options, answer))
  }

  async rejectQuestion(requestID: string): Promise<void> {
    const pending = this.pendingPermissions.get(requestID)
    if (!pending) return
    this.resolvePermission(requestID, denyPermissionResult(pending.options))
  }

  async getSessionConfig(sessionId: string): Promise<SessionConfig> {
    const state = this.sessions.get(sessionId)
    if (!state) throw new RuntimeError(RUNTIME_ID, `Session ${sessionId} is not loaded`, 404, "")
    return { configOptions: state.configOptions, models: state.models, modes: state.modes }
  }

  async setConfigOption(sessionId: string, configId: string, value: string): Promise<unknown> {
    const state = this.sessions.get(sessionId)
    if (!state) throw new RuntimeError(RUNTIME_ID, `Session ${sessionId} is not loaded`, 404, "")
    if (!state.process?.alive) {
      throw new RuntimeError(RUNTIME_ID, `Session ${sessionId} has no running ACP process`, 409, "")
    }
    if (this.activeSessionId === sessionId) {
      throw new RuntimeError(RUNTIME_ID, "Cannot change config while a turn is running", 409, "")
    }
    state.configSwitching = true
    try {
      const result = await state.process.request(
        "session/set_config_option",
        { sessionId: state.externalId, configId, value },
        30_000,
      )
      if (isRecord(result) && Array.isArray(result.configOptions)) {
        state.configOptions = result.configOptions
        this.emitBlocks(applySessionConfig(state.adapter, { configOptions: result.configOptions }))
      }
      return result
    } finally {
      state.configSwitching = false
    }
  }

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
      this.clearCancelTimer(state)
      state.process?.kill()
    }
    for (const [key, pending] of this.pendingPermissions) {
      clearTimeout(pending.timer)
      const state = this.sessions.get(pending.sessionId)
      if (state) {
        this.emitBlocks(finishPermission(state.adapter, key, denyPermissionResult(pending.options), "process_exit"))
      }
      pending.resolve(denyPermissionResult(pending.options))
    }
    this.pendingPermissions.clear()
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

  private createAcpProcess(state: SessionState, generation: number, cwd: string): AcpProcess {
    return new AcpProcess({
      cwd,
      onNotification: (method, params) => this.handleNotification(state.id, generation, method, params),
      onRequest: (method, params, requestId) => this.handleRequest(state.id, generation, requestId, method, params),
      onExit: (code) => this.handleProcessExit(state.id, generation, code),
    })
  }

  private async initializeProcess(process: AcpProcess): Promise<void> {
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
  }

  private async restoreSession(state: SessionState, runtimeSessionId?: string, cwd?: string): Promise<void> {
    const externalId = runtimeSessionId ?? state.externalId
    if (!externalId) {
      throw new RuntimeError(RUNTIME_ID, `Session ${state.id} has no runtime session id`, 404, "")
    }
    const targetCwd = cwd ?? state.cwd
    this.clearCancelTimer(state)
    this.cancelPendingPermissions(state.id, "restored")
    state.generation += 1
    const generation = state.generation
    if (state.process) {
      state.process.close()
      state.process = undefined
    }
    state.externalId = externalId
    state.cwd = targetCwd
    state.status = "idle"
    resetForReplay(state.adapter)
    state.configOptions = []
    state.models = undefined
    state.modes = undefined

    const process = this.createAcpProcess(state, generation, targetCwd)
    state.process = process
    try {
      await this.initializeProcess(process)
      let result: unknown
      try {
        result = await process.request(
          "session/load",
          { sessionId: externalId, cwd: targetCwd, mcpServers: [] },
          SESSION_LOAD_TIMEOUT_MS,
        )
      } catch (loadErr) {
        try {
          result = await process.request(
            "session/resume",
            { sessionId: externalId, cwd: targetCwd, mcpServers: [] },
            SESSION_LOAD_TIMEOUT_MS,
          )
        } catch {
          throw loadErr
        }
      }
      if (state.generation !== generation) {
        throw new Error("Session generation changed while loading")
      }
      state.status = "idle"
      state.updatedAt = Date.now()
      state.configOptions = isRecord(result) && Array.isArray(result.configOptions) ? result.configOptions : []
      state.models = isRecord(result) ? result.models : undefined
      state.modes = isRecord(result) ? result.modes : undefined
      const title = isRecord(result) && typeof result.title === "string" ? result.title : undefined
      if (title) state.title = title
      this.emitBlocks(applySessionConfig(state.adapter, result))
    } catch (err) {
      if (state.generation === generation) {
        process.kill()
        state.process = undefined
        state.status = "idle"
      }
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
      throw new RuntimeError(RUNTIME_ID, `Failed to restore Antigravity session: ${errorMessage(err)}`, 409, "")
    }
  }

  private handleNotification(sessionId: string, generation: number, method: string, params: unknown): void {
    const state = this.sessions.get(sessionId)
    if (!state || state.generation !== generation) return

    if (method === "session/update") {
      const payload = isRecord(params) ? params : {}
      const update = payload.update
      if (isRecord(update) && typeof update.sessionUpdate === "string") {
        this.emitBlocks(updateToSseBlocks(state.adapter, update))
      }
      return
    }

    if (method === "session/request_permission") {
      this.emit("session.permission", { sessionID: sessionId, permission: params })
      return
    }

    this.emit("session.update", { sessionID: sessionId, method, params })
  }

  private handleRequest(
    sessionId: string,
    generation: number,
    requestId: JsonRpcId,
    method: string,
    params: unknown,
  ): unknown {
    if (method !== "session/request_permission") return undefined
    const state = this.sessions.get(sessionId)
    if (!state || state.generation !== generation) return { outcome: { outcome: "cancelled" } }
    const record = isRecord(params) ? params : {}
    const options = readPermissionOptions(record.options)
    const toolCall = isRecord(record.toolCall) ? record.toolCall : undefined
    const key = permissionKey(sessionId, String(requestId))
    const started = startPermission(state.adapter, key, toolCall, options)
    this.emitBlocks(started.blocks)
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.resolvePermission(key, denyPermissionResult(options), "timeout")
      }, permissionTimeoutMs())
      this.pendingPermissions.set(key, {
        key,
        requestId,
        requestIdString: String(requestId),
        sessionId,
        options,
        question: started.question,
        messageId: started.messageId,
        partId: started.partId,
        toolCallId: asString(toolCall?.toolCallId),
        resolve,
        timer,
      })
    })
  }

  private handleProcessExit(sessionId: string, generation: number, code: number | null): void {
    const state = this.sessions.get(sessionId)
    if (!state || state.generation !== generation) return
    this.cancelPendingPermissions(sessionId, "process_exit")
    this.clearCancelTimer(state)
    state.process = undefined
    state.status = "idle"
    state.updatedAt = Date.now()
    if (this.activeSessionId === sessionId) this.activeSessionId = undefined
    this.emit("session.error", {
      sessionID: sessionId,
      message: `Antigravity ACP process exited (code ${code ?? "unknown"})`,
    })
  }

  private finishTurn(state: SessionState, result: unknown, generation: number): void {
    if (state.generation !== generation) return
    this.clearCancelTimer(state)
    state.status = "idle"
    state.updatedAt = Date.now()
    if (this.activeSessionId === state.id) this.activeSessionId = undefined
    this.emitBlocks(adapterFinishTurn(state.adapter, result))
  }

  private failTurn(state: SessionState, err: unknown, generation: number): void {
    if (state.generation !== generation) return
    this.clearCancelTimer(state)
    state.status = "idle"
    state.updatedAt = Date.now()
    if (this.activeSessionId === state.id) this.activeSessionId = undefined
    logger.warn({ err, sessionId: state.id }, "Antigravity prompt failed")
    this.emitBlocks(adapterFailTurn(state.adapter, errorMessage(err)))
  }

  private resolvePermission(
    key: string,
    result: Record<string, unknown>,
    resolution: PermissionResolution = "user",
  ): void {
    const pending = this.pendingPermissions.get(key)
    if (!pending) return
    clearTimeout(pending.timer)
    this.pendingPermissions.delete(key)
    const state = this.sessions.get(pending.sessionId)
    if (state) this.emitBlocks(finishPermission(state.adapter, key, result, resolution))
    pending.resolve(result)
  }

  private cancelPendingPermissions(sessionId: string, resolution: PermissionResolution = "aborted"): void {
    for (const [key, pending] of this.pendingPermissions) {
      if (pending.sessionId !== sessionId) continue
      this.resolvePermission(key, denyPermissionResult(pending.options), resolution)
    }
  }

  private hasPendingPermissions(sessionId: string): boolean {
    for (const pending of this.pendingPermissions.values()) {
      if (pending.sessionId === sessionId) return true
    }
    return false
  }

  private clearCancelTimer(state: SessionState): void {
    if (!state.cancelTimer) return
    clearTimeout(state.cancelTimer)
    state.cancelTimer = undefined
  }

  private emit(type: string, properties: Record<string, unknown>): void {
    this.emitBlock(`event: ${type}\ndata: ${JSON.stringify({ type, properties })}\n\n`)
  }

  private emitBlocks(blocks: string[]): void {
    for (const block of blocks) this.emitBlock(block)
  }

  private emitBlock(block: string): void {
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

function permissionTimeoutMs(): number {
  const value = Number(process.env.FOURTH_SPARK_AGY_PERMISSION_TIMEOUT_MS)
  return Number.isFinite(value) && value > 0 ? value : INTERACTIVE_PERMISSION_TIMEOUT_MS
}

function permissionKey(sessionId: string, requestId: string): string {
  return `${sessionId}:${requestId}`
}

function readPermissionOptions(value: unknown): PermissionOption[] {
  if (!Array.isArray(value)) return []
  const options: PermissionOption[] = []
  for (const item of value) {
    if (!isRecord(item)) continue
    const optionId = asString(item.optionId) ?? asString(item.id)
    if (!optionId) continue
    options.push({
      optionId,
      name: asString(item.name),
      description: asString(item.description),
      kind: asString(item.kind),
    })
  }
  return options
}

function denyPermissionResult(options: PermissionOption[]): Record<string, unknown> {
  const deny = options.find((option) => {
    const kind = option.kind ?? ""
    return kind.includes("reject") || kind.includes("deny") || option.optionId.includes("deny")
  })
  return deny ? { outcome: { outcome: "selected", optionId: deny.optionId } } : { outcome: { outcome: "cancelled" } }
}

function selectPermissionResult(options: PermissionOption[], answer: string | undefined): Record<string, unknown> {
  if (!answer) return denyPermissionResult(options)
  const match = options.find((option) => option.optionId === answer || option.name === answer || option.kind === answer)
  return match ? { outcome: { outcome: "selected", optionId: match.optionId } } : denyPermissionResult(options)
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
