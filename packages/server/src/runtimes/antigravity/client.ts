import type { CreateSessionOpts, LoadSessionOpts, RuntimeClient, SessionConfigTarget } from "../../core/runtime-client"
import {
  type Agent,
  type ConfigRestoreWarning,
  type Message,
  type PendingQuestion,
  type PromptFile,
  type PromptOpts,
  type ProviderListResponse,
  RuntimeError,
  type Session,
  type SessionConfig,
  type SessionStatus,
  type Todo,
  type TurnOutcome,
} from "../../core/runtime-types"
import { APP_VERSION } from "../../lib/config"
import { logger } from "../../middleware/logger"
import { AcpError, AcpProcess, type JsonRpcId } from "./acp-process"
import { DEFAULT_ANTIGRAVITY_COMMAND_BLACKLIST, matchCommandBlacklist } from "./blacklist"
import {
  AUTO_APPROVE_MODE_ID,
  augmentModeConfigOptions,
  readAntigravityConfigCache,
  writeAntigravityConfigCache,
} from "./config-cache"
import {
  type AntigravitySessionState,
  failTurn as adapterFailTurn,
  finishTurn as adapterFinishTurn,
  getMessages as adapterMessages,
  applySessionConfig,
  beginQueuedTurn,
  beginTurn,
  computeMaxTurnIndex,
  computeTurnOutcome,
  createSessionState,
  enqueueUserMessage,
  finishPermission,
  hydrateMessages,
  mergeReplayedMessages,
  messageToSseBlocks,
  type PermissionOption,
  type PermissionResolution,
  startPermission,
  updateToSseBlocks,
} from "./event-adapter"
import {
  ALLOW_AND_PERSIST_OPTION_ID,
  ALLOW_AND_PERSIST_OPTION_LABEL,
  type DerivedPermissionRules,
  deriveAntigravityPermissionRules,
  persistAntigravityAllowRules,
} from "./permissions"

const RUNTIME_ID = "antigravity"
const INITIALIZE_TIMEOUT_MS = 30_000
const SESSION_NEW_TIMEOUT_MS = 60_000
const SESSION_LOAD_TIMEOUT_MS = 60_000
const CANCEL_SETTLE_MS = 2_000
const INTERACTIVE_PERMISSION_TIMEOUT_MS = 10 * 60 * 1000
const SESSION_TOUCH_THROTTLE_MS = 15_000
const PERSISTABLE_SSE_EVENTS = new Set([
  "session.updated",
  "session.status",
  "session.idle",
  "session.error",
  "message.updated",
  "message.part.updated",
  "todo.updated",
])

export type AntigravitySseSink = (sessionId: string, eventType: string, raw: string) => Promise<void> | void
export type AntigravityMessageLoader = (sessionId: string) => Promise<Message[]>
export type AntigravityConfigLoader = (sessionId: string) => Promise<SessionConfigTarget | null>

const DEFAULT_MAX_LIVE_PROCESSES = 20
const DEFAULT_MAX_CONCURRENT_TURNS = 10
const DEFAULT_MAX_QUEUED_PROMPTS = 20
const IDLE_REAP_INTERVAL_MIN_MS = 1_000
const IDLE_REAP_INTERVAL_MAX_MS = 30_000
const CONFIG_RESTORE_ORDER: ReadonlyArray<keyof SessionConfigTarget> = ["model", "thought_level", "mode"]

export type AntigravityClientOptions = {
  onSseBlock?: AntigravitySseSink
  loadMessages?: AntigravityMessageLoader
  loadSessionConfig?: AntigravityConfigLoader
  /** Maximum number of live ACP subprocesses per repo client (default: 20). */
  maxLiveProcesses?: number
  /** Maximum number of simultaneously executing turns per repo client (default: 10). */
  maxConcurrentTurns?: number
  /** Maximum number of queued prompts per busy session (default: 20). */
  maxQueuedPrompts?: number
  /** Idle TTL in ms before closing idle ACP processes. Disabled (0) by default
   *  until session/load or session/resume context restoration is verified on
   *  real agy; enable explicitly via option or FOURTH_SPARK_AGY_IDLE_TTL_MS. */
  idleTtlMs?: number
  /** Allow automatic LRU eviction of idle ACP processes when maxLiveProcesses
   *  is reached. Disabled by default while idleTtlMs === 0 so existing session
   *  processes are never silently terminated before real context restoration is
   *  verified; enable explicitly via option, FOURTH_SPARK_AGY_ALLOW_LRU_EVICTION=1,
   *  or by enabling idleTtlMs > 0. */
  allowLruEviction?: boolean
  /** Override settings.json allow-rule persistence (used in tests). */
  persistAllowRules?: (rules: readonly string[]) => Promise<unknown>
  /** Override disk path for caching discovered default config options. */
  configCachePath?: string
  /** Provide global high-risk command blacklist rules for bypass mode. */
  loadCommandBlacklist?: () => Promise<readonly string[]> | readonly string[]
  /** Optional HTTP MCP server descriptor injected into ACP session/new and session/load. */
  mcpServer?: {
    name: string
    urlForSession: (sessionId: string, opts?: { isCommander?: boolean }) => string
  }
  /** Resolve persisted Commander session identity when restoring a session after restart. */
  resolveIsCommander?: (sessionId: string) => Promise<boolean> | boolean
  /** Override ACP initialize timeout in ms (primarily for unit tests). */
  initializeTimeoutMs?: number
  /** Override ACP session/new timeout in ms (primarily for unit tests). */
  sessionNewTimeoutMs?: number
  /** Override ACP session/load & session/resume timeout in ms (primarily for unit tests). */
  sessionLoadTimeoutMs?: number
}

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
  toolCall?: Record<string, unknown>
  allowRules?: DerivedPermissionRules
  resolve: (result: unknown) => void
  timer: ReturnType<typeof setTimeout>
}

type QueuedPrompt = {
  content: string
  files?: PromptFile[]
  promptBlocks: Array<Record<string, unknown>>
  turnIndex: number
  userMessageId: string
}

type SessionState = {
  id: string
  externalId: string
  title?: string
  agent?: string
  createdAt: number
  updatedAt: number
  lastActivityAt: number
  lastSessionTouchAt?: number
  cwd: string
  process?: AcpProcess
  generation: number
  isCommander?: boolean
  isDelegatedTask?: boolean
  status: "idle" | "busy" | "error"
  lastOutcome?: TurnOutcome
  lastError?: string
  turnActive: boolean
  turnErrorEmitted: boolean
  restoring: boolean
  autoApprovePermissions: boolean
  promptQueue: QueuedPrompt[]
  adapter: AntigravitySessionState
  replayingAdapter?: AntigravitySessionState
  restoreMethod?: "live" | "load" | "resume"
  historySource?: "live" | "replayed" | "persisted" | "merged"
  configOptions: unknown[]
  models?: unknown
  modes?: unknown
  desiredConfig?: SessionConfigTarget
  configRestoreWarnings?: ConfigRestoreWarning[]
  cancelTimer?: ReturnType<typeof setTimeout>
  configSwitching?: boolean
  persistChain: Promise<void>
  pendingPersistCount: number
}

export class AntigravityClient implements RuntimeClient {
  readonly directory: string
  readonly automationAllowed = false
  private readonly options: AntigravityClientOptions
  private readonly maxLiveProcesses: number
  private readonly maxConcurrentTurns: number
  private readonly maxQueuedPrompts: number
  private readonly idleTtlMs: number
  private readonly allowLruEviction: boolean
  private readonly sessions = new Map<string, SessionState>()
  private readonly restoringPromises = new Map<string, Promise<void>>()
  private readonly pendingPermissions = new Map<string, PendingPermission>()
  private readonly listeners = new Set<(block: string) => void>()
  private idleReapTimer?: ReturnType<typeof setInterval>
  private cachedConfig: SessionConfig | null = null
  private discoveringConfig: Promise<SessionConfig | null> | null = null

  constructor(directory: string, options: AntigravityClientOptions = {}) {
    this.directory = directory
    this.options = options
    this.maxLiveProcesses = resolvePositiveInt(
      options.maxLiveProcesses,
      process.env.FOURTH_SPARK_AGY_MAX_PROCESSES,
      DEFAULT_MAX_LIVE_PROCESSES,
    )
    this.maxConcurrentTurns = resolvePositiveInt(
      options.maxConcurrentTurns,
      process.env.FOURTH_SPARK_AGY_MAX_CONCURRENT_TURNS,
      DEFAULT_MAX_CONCURRENT_TURNS,
    )
    this.maxQueuedPrompts = resolvePositiveInt(
      options.maxQueuedPrompts,
      process.env.FOURTH_SPARK_AGY_MAX_QUEUED_PROMPTS,
      DEFAULT_MAX_QUEUED_PROMPTS,
    )
    this.idleTtlMs = resolveNonNegInt(options.idleTtlMs, process.env.FOURTH_SPARK_AGY_IDLE_TTL_MS, 0)
    this.allowLruEviction =
      options.allowLruEviction ?? (process.env.FOURTH_SPARK_AGY_ALLOW_LRU_EVICTION === "1" || this.idleTtlMs > 0)
    if (this.idleTtlMs > 0) {
      const intervalMs = Math.min(
        Math.max(Math.floor(this.idleTtlMs / 2), IDLE_REAP_INTERVAL_MIN_MS),
        IDLE_REAP_INTERVAL_MAX_MS,
      )
      this.idleReapTimer = setInterval(() => {
        void this.reapIdleSessions()
      }, intervalMs)
      this.idleReapTimer.unref?.()
    }
  }

  get selfPersistsEvents(): boolean {
    return Boolean(this.options.onSseBlock)
  }

  get liveProcessCount(): number {
    let count = 0
    for (const state of this.sessions.values()) {
      if (state.process?.alive) count += 1
    }
    return count
  }

  get activeTurnCount(): number {
    let count = 0
    for (const state of this.sessions.values()) {
      if (state.status === "busy") count += 1
    }
    return count
  }

  hasLoadedSession(sessionId: string): boolean {
    const state = this.sessions.get(sessionId)
    if (!state) return false
    return Boolean(
      state.process?.alive ||
        state.restoring ||
        state.pendingPersistCount > 0 ||
        state.status === "busy" ||
        state.status === "error" ||
        this.hasPendingPermissions(sessionId),
    )
  }

  async flushPersistence(sessionId?: string): Promise<void> {
    if (sessionId) {
      await this.sessions.get(sessionId)?.persistChain
      return
    }
    await Promise.all(Array.from(this.sessions.values(), (state) => state.persistChain))
  }

  async reapIdleSessions(now = Date.now()): Promise<string[]> {
    if (this.idleTtlMs <= 0) return []
    const reaped: string[] = []
    for (const state of this.sessions.values()) {
      if (!state.process?.alive) continue
      if (!this.isEvictable(state)) continue
      if (now - state.lastActivityAt < this.idleTtlMs) continue
      await this.evictProcess(state)
      reaped.push(state.id)
    }
    return reaped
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
    await this.ensureProcessCapacity(id)
    const now = Date.now()
    const adapter = createSessionState(id)
    const state: SessionState = {
      id,
      externalId: "",
      title: opts.title,
      agent: opts.agent?.trim() || undefined,
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,
      cwd,
      generation: 1,
      isCommander: opts.isCommander,
      isDelegatedTask: opts.isDelegatedTask,
      status: "idle",
      turnActive: false,
      turnErrorEmitted: false,
      restoring: false,
      autoApprovePermissions: false,
      promptQueue: [],
      adapter,
      restoreMethod: "live",
      historySource: "live",
      configOptions: [],
      persistChain: Promise.resolve(),
      pendingPersistCount: 0,
    }
    const process = this.createAcpProcess(state, 1, cwd, state.agent)
    state.process = process
    let mcpServersCount = 0

    try {
      const { supportsHttpMcp } = await this.initializeProcess(process)
      const mcpServers = this.buildMcpServers(id, supportsHttpMcp, state.isCommander)
      mcpServersCount = mcpServers.length
      const result = await this.requestSessionWithMcpFallback(
        process,
        "session/new",
        { cwd },
        mcpServers,
        this.options.sessionNewTimeoutMs ?? SESSION_NEW_TIMEOUT_MS,
      )
      const externalId = readSessionId(result)
      if (!externalId) {
        throw new RuntimeError(RUNTIME_ID, "Antigravity ACP did not return a session id", 500, JSON.stringify(result))
      }
      state.externalId = externalId
      state.updatedAt = Date.now()
      state.configOptions = isRecord(result) && Array.isArray(result.configOptions) ? result.configOptions : []
      state.models = isRecord(result) ? result.models : undefined
      state.modes = isRecord(result) ? result.modes : undefined
      this.rememberConfig(state)
      this.sessions.set(id, state)
      applySessionConfig(adapter, result)
      return this.toSession(state)
    } catch (err) {
      const pid = process.pid
      const stderrTail = process.stderrTail()
      logger.warn(
        {
          sessionId: id,
          cwd,
          agent: state.agent,
          mcpServersCount,
          pid,
          stderrTail: stderrTail || undefined,
          err,
        },
        "Antigravity ACP createSession failed",
      )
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
      if (err instanceof AcpError && err.code === -32001) {
        throw new RuntimeError(
          RUNTIME_ID,
          `Failed to create Antigravity session: ${err.message}. ${ACP_TIMEOUT_DIAGNOSTIC_HINT}`,
          500,
          stderrTail,
        )
      }
      if (err instanceof RuntimeError) throw err
      throw new RuntimeError(RUNTIME_ID, `Failed to create Antigravity session: ${errorMessage(err)}`, 500, "")
    }
  }

  async loadSession(sessionId: string, opts: LoadSessionOpts): Promise<Session> {
    const existing = this.sessions.get(sessionId)
    if (existing?.process?.alive) return this.toSession(existing)
    const inflight = this.restoringPromises.get(sessionId)
    if (inflight) {
      await inflight
      const loaded = this.sessions.get(sessionId)
      if (!loaded) throw new RuntimeError(RUNTIME_ID, `Session ${sessionId} failed to load`, 409, "")
      return this.toSession(loaded)
    }
    const externalId = opts.runtimeSessionId ?? existing?.externalId
    if (!externalId) {
      throw new RuntimeError(RUNTIME_ID, `Session ${sessionId} has no runtime session id`, 404, "")
    }
    const cwd = opts.cwd ?? existing?.cwd ?? this.directory
    let state = existing
    let created = false
    if (!state) {
      created = true
      const now = Date.now()
      state = {
        id: sessionId,
        externalId,
        title: undefined,
        createdAt: now,
        updatedAt: now,
        lastActivityAt: now,
        cwd,
        generation: 0,
        status: "idle",
        turnActive: false,
        turnErrorEmitted: false,
        restoring: false,
        autoApprovePermissions: false,
        promptQueue: [],
        adapter: createSessionState(sessionId),
        configOptions: [],
        persistChain: Promise.resolve(),
        pendingPersistCount: 0,
      }
      this.sessions.set(sessionId, state)
    }
    try {
      await this.restoreSessionDeduplicated(state, externalId, cwd, opts.desiredConfig)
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
    state.promptQueue.length = 0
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
    this.sessions.delete(sessionId)
  }

  async getMessages(sessionId: string): Promise<Message[]> {
    const state = this.sessions.get(sessionId)
    const inMemory = state ? adapterMessages(state.adapter) : []
    if (inMemory.length > 0) return inMemory
    if (this.options.loadMessages) {
      return this.options.loadMessages(sessionId)
    }
    return []
  }

  getQueuedCount(sessionId: string): number {
    return this.sessions.get(sessionId)?.promptQueue.length ?? 0
  }

  async prompt(sessionId: string, content: string, opts?: PromptOpts): Promise<void> {
    const state = this.sessions.get(sessionId)
    if (!state) throw new RuntimeError(RUNTIME_ID, `Session ${sessionId} is not loaded`, 404, "")
    const promptBlocks = buildAcpPromptBlocks(content, opts?.files)
    if (this.hasPendingPermissions(sessionId)) {
      throw new RuntimeError(
        RUNTIME_ID,
        "Antigravity session has a pending permission request; answer or dismiss it first",
        409,
        "",
      )
    }
    if (state.status === "busy") {
      if (state.promptQueue.length >= this.maxQueuedPrompts) {
        throw new RuntimeError(
          RUNTIME_ID,
          `Maximum queued prompts (${this.maxQueuedPrompts}) reached for this session`,
          429,
          "",
        )
      }
      const queued = enqueueUserMessage(state.adapter, content, opts?.files)
      state.promptQueue.push({
        content,
        files: opts?.files,
        promptBlocks,
        turnIndex: queued.turnIndex,
        userMessageId: queued.messageId,
      })
      const now = Date.now()
      state.updatedAt = now
      state.lastActivityAt = now
      this.emitBlocks(queued.blocks, state)
      return
    }
    if (!state.process?.alive) {
      await this.restoreSessionDeduplicated(state)
    }
    if (!state.process?.alive) {
      throw new RuntimeError(RUNTIME_ID, `Session ${sessionId} has no running ACP process`, 409, "")
    }
    if (this.activeTurnCount >= this.maxConcurrentTurns) {
      throw new RuntimeError(
        RUNTIME_ID,
        `Maximum concurrent Antigravity turns (${this.maxConcurrentTurns}) reached; wait for an active session to finish`,
        429,
        "",
      )
    }
    if (state.configSwitching) {
      throw new RuntimeError(RUNTIME_ID, "A config change is already in progress", 409, "")
    }

    const now = Date.now()
    state.status = "busy"
    state.lastOutcome = undefined
    state.lastError = undefined
    state.turnActive = true
    state.turnErrorEmitted = false
    state.updatedAt = now
    state.lastActivityAt = now
    this.emitBlocks(beginTurn(state.adapter, content, opts?.files), state)
    this.emit("session.status", { sessionID: sessionId, status: { type: "busy" } }, state)

    const generation = state.generation
    const process = state.process
    process
      .request("session/prompt", { sessionId: state.externalId, prompt: promptBlocks }, 0)
      .then((result) => this.finishTurn(state, result, generation))
      .catch((err) => this.failTurn(state, err, generation))
  }

  async abort(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId)
    if (!state) return
    state.promptQueue.length = 0
    this.cancelPendingPermissions(sessionId, "aborted")
    const process = state.process
    if (!process?.alive) {
      state.status = "idle"
      state.turnActive = false
      state.updatedAt = Date.now()
      state.lastActivityAt = state.updatedAt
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
      state.generation += 1
      process.kill()
      state.process = undefined
      state.status = "idle"
      state.turnActive = false
      state.lastOutcome = "interrupted"
      state.lastError = "ACP process force-terminated after cancel timeout"
      state.updatedAt = Date.now()
      state.lastActivityAt = state.updatedAt
      this.emit(
        "session.status",
        {
          sessionID: sessionId,
          status: { type: "idle", outcome: "interrupted", reason: state.lastError },
        },
        state,
      )
      this.emit(
        "session.idle",
        {
          sessionID: sessionId,
          outcome: "interrupted",
          reason: state.lastError,
        },
        state,
      )
    }, CANCEL_SETTLE_MS)
  }

  async getTodos(sessionId: string): Promise<Todo[]> {
    const state = this.sessions.get(sessionId)
    if (!state) return []
    return state.adapter.todos.map((t) => ({ ...t }))
  }

  async getSessionStatus(): Promise<Record<string, SessionStatus>> {
    const statuses: Record<string, SessionStatus> = {}
    for (const state of this.sessions.values()) {
      if (state.status === "busy") {
        statuses[state.id] = { type: "busy" }
      } else if (state.status === "error") {
        statuses[state.id] = {
          type: "error",
          outcome: state.lastOutcome ?? "failed",
          ...(state.lastError ? { reason: state.lastError } : {}),
        }
      } else {
        statuses[state.id] = {
          type: "idle",
          ...(state.lastOutcome ? { outcome: state.lastOutcome } : {}),
          ...(state.lastError ? { reason: state.lastError } : {}),
        }
      }
    }
    return statuses
  }

  async eventStream(signal?: AbortSignal): Promise<Response> {
    const encoder = new TextEncoder()
    const listeners = this.listeners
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
    if (!pending) throw new RuntimeError(RUNTIME_ID, "Permission request is no longer pending", 409, "")
    const answer = answers[0]?.[0]
    if (isAllowAndPersistAnswer(answer) && pending.allowRules) {
      const persister = this.options.persistAllowRules ?? ((rules) => persistAntigravityAllowRules(rules))
      try {
        await persister(pending.allowRules.rules)
      } catch (err) {
        logger.warn(
          { err, sessionId: pending.sessionId, rules: pending.allowRules.rules },
          "Failed to persist Antigravity allow rules",
        )
        throw new RuntimeError(RUNTIME_ID, `写入 settings.json 失败：${errorMessage(err)}`, 500, "")
      }
      if (!this.pendingPermissions.has(requestID)) return
      const acpResult = allowPermissionResult(pending.options)
      this.resolvePermission(requestID, acpResult, "user", {
        ...acpResult,
        persistedToSettings: true,
        persistedTarget: pending.allowRules.target,
        persistedRules: pending.allowRules.rules,
      })
      return
    }
    this.resolvePermission(requestID, selectPermissionResult(pending.options, answer))
  }

  async rejectQuestion(requestID: string): Promise<void> {
    const pending = this.pendingPermissions.get(requestID)
    if (!pending) throw new RuntimeError(RUNTIME_ID, "Permission request is no longer pending", 409, "")
    this.resolvePermission(requestID, denyPermissionResult(pending.options))
  }

  getDefaultConfig(): SessionConfig | null {
    return this.cachedConfig ? augmentModeConfigOptions(this.cachedConfig) : null
  }

  async discoverDefaultConfig(): Promise<SessionConfig | null> {
    if (this.cachedConfig && this.cachedConfig.configOptions.length > 0) {
      return augmentModeConfigOptions(this.cachedConfig)
    }
    const fromDisk = await readAntigravityConfigCache(this.options.configCachePath)
    if (fromDisk && fromDisk.configOptions.length > 0) {
      const augmented = augmentModeConfigOptions(fromDisk)
      this.cachedConfig = augmented
      return augmented
    }
    if (this.discoveringConfig) return this.discoveringConfig

    const promise = this.probeDefaultConfig().finally(() => {
      if (this.discoveringConfig === promise) {
        this.discoveringConfig = null
      }
    })
    this.discoveringConfig = promise
    return promise
  }

  private async probeDefaultConfig(): Promise<SessionConfig | null> {
    const proc = new AcpProcess({ cwd: this.directory })
    let externalId: string | undefined
    try {
      await this.initializeProcess(proc)
      const result = await proc.request("session/new", { cwd: this.directory, mcpServers: [] }, SESSION_NEW_TIMEOUT_MS)
      externalId = readSessionId(result)
      const configOptions = isRecord(result) && Array.isArray(result.configOptions) ? result.configOptions : []
      const models = isRecord(result) ? result.models : undefined
      const modes = isRecord(result) ? result.modes : undefined
      if (configOptions.length === 0 && !models && !modes) return null
      const discovered = augmentModeConfigOptions({ configOptions, models, modes })
      this.cachedConfig = discovered
      void writeAntigravityConfigCache(discovered, this.options.configCachePath)
      return discovered
    } catch (err) {
      logger.warn({ err }, "Antigravity default config discovery failed")
      return null
    } finally {
      if (externalId && proc.alive) {
        try {
          await proc.request("session/close", { sessionId: externalId }, 2_000)
        } catch {}
      }
      proc.close()
    }
  }

  async getSessionConfig(sessionId: string): Promise<SessionConfig> {
    const state = this.sessions.get(sessionId)
    if (!state) throw new RuntimeError(RUNTIME_ID, `Session ${sessionId} is not loaded`, 404, "")
    return {
      ...this.projectedSessionConfig(state),
      ...(state.configRestoreWarnings?.length ? { configRestoreWarnings: state.configRestoreWarnings } : {}),
    }
  }

  async setConfigOption(sessionId: string, configId: string, value: string): Promise<unknown> {
    const state = this.sessions.get(sessionId)
    if (!state) throw new RuntimeError(RUNTIME_ID, `Session ${sessionId} is not loaded`, 404, "")
    if (!state.process?.alive) {
      throw new RuntimeError(RUNTIME_ID, `Session ${sessionId} has no running ACP process`, 409, "")
    }

    if (configId === "mode" && value === AUTO_APPROVE_MODE_ID) {
      state.autoApprovePermissions = true
      this.recordDesiredConfig(state, "mode", AUTO_APPROVE_MODE_ID)
      if (state.status !== "busy") {
        await this.syncUnderlyingAutoModeBestEffort(state, state.process, state.externalId)
      }
      if (state.configRestoreWarnings?.length) {
        const remaining = state.configRestoreWarnings.filter((w) => w.configId !== "mode")
        state.configRestoreWarnings = remaining.length > 0 ? remaining : undefined
      }
      const projected = this.projectedSessionConfig(state)
      this.emitBlocks(applySessionConfig(state.adapter, projected), state)
      await this.autoApprovePendingForSession(sessionId)
      return projected
    }

    if (state.status === "busy") {
      throw new RuntimeError(RUNTIME_ID, "Cannot change config while a turn is running", 409, "")
    }
    state.configSwitching = true
    try {
      const result = await state.process.request(
        "session/set_config_option",
        { sessionId: state.externalId, configId, value },
        30_000,
      )
      if (configId === "mode") {
        state.autoApprovePermissions = false
      }
      this.applyConfigOptionResult(state, configId, value, result)
      this.recordDesiredConfig(state, configId, value)
      if (state.configRestoreWarnings?.length) {
        const remaining = state.configRestoreWarnings.filter((w) => w.configId !== configId)
        state.configRestoreWarnings = remaining.length > 0 ? remaining : undefined
      }
      this.rememberConfig(state)
      const projected = this.projectedSessionConfig(state)
      this.emitBlocks(applySessionConfig(state.adapter, projected), state)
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
    if (this.idleReapTimer) {
      clearInterval(this.idleReapTimer)
      this.idleReapTimer = undefined
    }
    for (const state of this.sessions.values()) {
      this.clearCancelTimer(state)
      state.process?.kill()
    }
    for (const [key, pending] of this.pendingPermissions) {
      clearTimeout(pending.timer)
      const state = this.sessions.get(pending.sessionId)
      if (state) {
        this.emitBlocks(
          finishPermission(state.adapter, key, denyPermissionResult(pending.options), "process_exit"),
          state,
        )
      }
      pending.resolve(denyPermissionResult(pending.options))
    }
    this.pendingPermissions.clear()
    this.restoringPromises.clear()
    this.sessions.clear()
  }

  private isEvictable(state: SessionState): boolean {
    if (state.status === "busy") return false
    if (state.promptQueue.length > 0) return false
    if (state.restoring) return false
    if (state.configSwitching) return false
    if (state.pendingPersistCount > 0) return false
    if (this.hasPendingPermissions(state.id)) return false
    return true
  }

  private async evictProcess(state: SessionState): Promise<void> {
    const proc = state.process
    if (!proc) return
    state.generation += 1
    if (proc.alive) {
      try {
        await proc.request("session/close", { sessionId: state.externalId }, 2_000)
      } catch {}
    }
    proc.close()
    state.process = undefined
  }

  async closeIdleProcess(sessionId: string): Promise<boolean> {
    const state = this.sessions.get(sessionId)
    if (!state?.process?.alive) return false
    if (!this.isEvictable(state)) return false
    await this.evictProcess(state)
    return true
  }

  private async ensureProcessCapacity(excludeSessionId: string): Promise<void> {
    while (this.liveProcessCount >= this.maxLiveProcesses) {
      let oldestDelegated: SessionState | undefined
      let oldestInteractive: SessionState | undefined
      for (const candidate of this.sessions.values()) {
        if (candidate.id === excludeSessionId) continue
        if (!candidate.process?.alive) continue
        if (!this.isEvictable(candidate)) continue
        if (candidate.isDelegatedTask) {
          if (!oldestDelegated || candidate.lastActivityAt < oldestDelegated.lastActivityAt) {
            oldestDelegated = candidate
          }
        } else if (!oldestInteractive || candidate.lastActivityAt < oldestInteractive.lastActivityAt) {
          oldestInteractive = candidate
        }
      }
      // Always prioritize reclaiming idle delegated worker processes first so
      // long-running Commander sessions never hit the 20-process wall.
      if (oldestDelegated) {
        await this.evictProcess(oldestDelegated)
        continue
      }
      if (!this.allowLruEviction) {
        throw new RuntimeError(
          RUNTIME_ID,
          `Maximum live Antigravity processes (${this.maxLiveProcesses}) reached; close or delete an existing session before starting a new one`,
          429,
          "",
        )
      }
      if (!oldestInteractive) {
        throw new RuntimeError(
          RUNTIME_ID,
          `Maximum concurrent Antigravity processes (${this.maxLiveProcesses}) reached`,
          429,
          "",
        )
      }
      await this.evictProcess(oldestInteractive)
    }
  }

  private restoreSessionDeduplicated(
    state: SessionState,
    runtimeSessionId?: string,
    cwd?: string,
    desiredConfig?: SessionConfigTarget,
  ): Promise<void> {
    const existing = this.restoringPromises.get(state.id)
    if (existing) return existing
    const promise = this.restoreSession(state, runtimeSessionId, cwd, desiredConfig).finally(() => {
      this.restoringPromises.delete(state.id)
    })
    this.restoringPromises.set(state.id, promise)
    return promise
  }

  private toSession(state: SessionState): Session {
    const effectiveMode = state.autoApprovePermissions ? AUTO_APPROVE_MODE_ID : state.adapter.mode
    const model = state.adapter.modelId
      ? {
          providerID: RUNTIME_ID,
          modelID: state.adapter.modelId,
          ...(state.adapter.thoughtLevel ? { variant: state.adapter.thoughtLevel } : {}),
          ...(effectiveMode ? { mode: effectiveMode } : {}),
        }
      : undefined
    return {
      id: state.id,
      title: state.title,
      ...(state.agent ? { agent: state.agent } : {}),
      directory: state.cwd,
      createdAt: new Date(state.createdAt).toISOString(),
      updatedAt: new Date(state.updatedAt).toISOString(),
      time: { created: state.createdAt, updated: state.updatedAt },
      ...(model ? { model } : {}),
      ...(effectiveMode ? { mode: effectiveMode } : {}),
      runtimeSessionId: state.externalId,
    }
  }

  private createAcpProcess(state: SessionState, generation: number, cwd: string, agent?: string): AcpProcess {
    const agentName = (agent ?? state.agent)?.trim()
    return new AcpProcess({
      cwd,
      ...(agentName ? { args: ["acp", "--agent", agentName] } : {}),
      onNotification: (method, params) => this.handleNotification(state.id, generation, method, params),
      onRequest: (method, params, requestId) => this.handleRequest(state.id, generation, requestId, method, params),
      onExit: (code) => this.handleProcessExit(state.id, generation, code),
    })
  }

  private buildMcpServers(
    sessionId: string,
    supportsHttpMcp: boolean,
    isCommander?: boolean,
  ): Array<Record<string, unknown>> {
    if (!supportsHttpMcp || !this.options.mcpServer) return []
    return [
      {
        type: "http",
        name: this.options.mcpServer.name,
        url: this.options.mcpServer.urlForSession(sessionId, { isCommander }),
        headers: [],
      },
    ]
  }

  private async requestSessionWithMcpFallback(
    process: AcpProcess,
    method: "session/new" | "session/load" | "session/resume",
    baseParams: Record<string, unknown>,
    mcpServers: Array<Record<string, unknown>>,
    timeoutMs: number,
  ): Promise<unknown> {
    try {
      return await process.request(method, { ...baseParams, mcpServers }, timeoutMs)
    } catch (err) {
      if (mcpServers.length > 0 && shouldRetryWithoutMcp(process, err)) {
        logger.warn({ err, method }, "Antigravity ACP rejected mcpServers; retrying with empty mcpServers")
        return await process.request(method, { ...baseParams, mcpServers: [] }, timeoutMs)
      }
      throw err
    }
  }

  private async initializeProcess(process: AcpProcess): Promise<{ supportsHttpMcp: boolean }> {
    await process.start()
    const result = await process.request(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: "fourth-spark", version: APP_VERSION },
      },
      this.options.initializeTimeoutMs ?? INITIALIZE_TIMEOUT_MS,
    )
    const agentCaps = isRecord(result) && isRecord(result.agentCapabilities) ? result.agentCapabilities : null
    const rawMcpCaps = agentCaps ? (agentCaps.mcpCapabilities ?? agentCaps.mcp_capabilities) : null
    const mcpCaps = isRecord(rawMcpCaps) ? rawMcpCaps : null
    const supportsHttpMcp = mcpCaps?.http === true
    return { supportsHttpMcp }
  }

  private async restoreSession(
    state: SessionState,
    runtimeSessionId?: string,
    cwd?: string,
    explicitDesiredConfig?: SessionConfigTarget,
  ): Promise<void> {
    const externalId = runtimeSessionId ?? state.externalId
    if (!externalId) {
      throw new RuntimeError(RUNTIME_ID, `Session ${state.id} has no runtime session id`, 404, "")
    }
    const targetCwd = cwd ?? state.cwd
    this.clearCancelTimer(state)
    this.cancelPendingPermissions(state.id, "restored")
    state.restoring = true
    await this.ensureProcessCapacity(state.id)

    let persistedConfig: SessionConfigTarget | null = null
    if (this.options.loadSessionConfig) {
      try {
        persistedConfig = await this.options.loadSessionConfig(state.id)
      } catch (err) {
        logger.warn({ err, sessionId: state.id }, "failed to load persisted Antigravity config before restore")
      }
    }
    const desiredConfig = mergeConfigTargets(persistedConfig, state.desiredConfig, explicitDesiredConfig)
    if (desiredConfig) state.desiredConfig = desiredConfig
    if (state.isCommander === undefined && this.options.resolveIsCommander) {
      try {
        state.isCommander = Boolean(await this.options.resolveIsCommander(state.id))
      } catch {
        // Keep undefined on transient DB error
      }
    }

    // Preserve display history BEFORE starting ACP restore so failed, empty, or
    // partial replays can never erase or overwrite persisted turns.
    let baselineMessages = adapterMessages(state.adapter)
    if (this.options.loadMessages) {
      try {
        const persisted = await this.options.loadMessages(state.id)
        if (persisted.length > baselineMessages.length) {
          baselineMessages = persisted
        }
      } catch (err) {
        logger.warn({ err, sessionId: state.id }, "failed to load persisted Antigravity messages before restore")
      }
    }
    const baselineTurnIndex = Math.max(state.adapter.turnIndex, computeMaxTurnIndex(baselineMessages))
    if (baselineMessages.length > 0 && adapterMessages(state.adapter).length < baselineMessages.length) {
      hydrateMessages(state.adapter, baselineMessages)
    }

    state.generation += 1
    const generation = state.generation
    if (state.process) {
      state.process.close()
      state.process = undefined
    }
    state.externalId = externalId
    state.cwd = targetCwd
    state.status = "idle"
    state.configOptions = []
    state.models = undefined
    state.modes = undefined

    const process = this.createAcpProcess(state, generation, targetCwd)
    state.process = process
    let mcpServersCount = 0
    let replayAdapter = createSessionState(state.id)
    state.replayingAdapter = replayAdapter
    try {
      const { supportsHttpMcp } = await this.initializeProcess(process)
      const mcpServers = this.buildMcpServers(state.id, supportsHttpMcp, state.isCommander)
      mcpServersCount = mcpServers.length
      const loadTimeoutMs = this.options.sessionLoadTimeoutMs ?? SESSION_LOAD_TIMEOUT_MS
      let result: unknown
      let restoreMethod: "load" | "resume" = "load"
      try {
        result = await this.requestSessionWithMcpFallback(
          process,
          "session/load",
          { sessionId: externalId, cwd: targetCwd },
          mcpServers,
          loadTimeoutMs,
        )
      } catch (loadErr) {
        // Discard any partial replay notifications received during a failed session/load
        // before attempting session/resume.
        replayAdapter = createSessionState(state.id)
        if (state.generation === generation) state.replayingAdapter = replayAdapter
        try {
          result = await this.requestSessionWithMcpFallback(
            process,
            "session/resume",
            { sessionId: externalId, cwd: targetCwd },
            mcpServers,
            loadTimeoutMs,
          )
          restoreMethod = "resume"
        } catch {
          throw loadErr
        }
      }
      if (state.generation !== generation) {
        throw new Error("Session generation changed while loading")
      }
      state.replayingAdapter = undefined
      const replayedMessages = adapterMessages(replayAdapter)
      if (baselineMessages.length === 0) {
        hydrateMessages(state.adapter, replayedMessages)
        state.adapter.turnIndex = Math.max(
          baselineTurnIndex,
          replayAdapter.turnIndex,
          computeMaxTurnIndex(replayedMessages),
        )
        state.historySource = replayedMessages.length > 0 ? "replayed" : "persisted"
        this.persistMessages(state, replayedMessages)
      } else {
        const merged = mergeReplayedMessages(state.adapter.sessionShort, baselineMessages, replayedMessages)
        hydrateMessages(state.adapter, merged.messages)
        state.adapter.turnIndex = Math.max(baselineTurnIndex, replayAdapter.turnIndex, merged.maxTurnIndex)
        state.historySource = merged.changed.length > 0 ? "merged" : "persisted"
        if (merged.changed.length > 0) this.persistMessages(state, merged.changed)
      }
      state.restoreMethod = restoreMethod
      state.status = "idle"
      state.lastError = undefined
      state.updatedAt = Date.now()
      state.lastActivityAt = state.updatedAt
      state.configOptions = isRecord(result) && Array.isArray(result.configOptions) ? result.configOptions : []
      state.models = isRecord(result) ? result.models : undefined
      state.modes = isRecord(result) ? result.modes : undefined
      const restoreWarnings = await this.reconcileRestoredConfig(state, process, externalId, generation, desiredConfig)
      if (state.generation !== generation) {
        throw new Error("Session generation changed while restoring config")
      }
      state.configRestoreWarnings = restoreWarnings.length > 0 ? restoreWarnings : undefined
      this.rememberConfig(state)
      const title = isRecord(result) && typeof result.title === "string" ? result.title : undefined
      if (title) state.title = title
      this.emitBlocks(applySessionConfig(state.adapter, this.projectedSessionConfig(state)), state)
      if (restoreWarnings.length > 0) {
        logger.warn({ sessionId: state.id, warnings: restoreWarnings }, "Antigravity session config partially restored")
        this.emit("session.config.warning", { sessionID: state.id, warnings: restoreWarnings })
      }
    } catch (err) {
      const pid = process.pid
      const stderrTail = process.stderrTail()
      logger.warn(
        {
          sessionId: state.id,
          externalId,
          cwd: targetCwd,
          agent: state.agent,
          mcpServersCount,
          pid,
          stderrTail: stderrTail || undefined,
          err,
        },
        "Antigravity ACP restoreSession failed",
      )
      if (state.generation === generation) {
        state.replayingAdapter = undefined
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
      if (err instanceof AcpError && err.code === -32001) {
        throw new RuntimeError(
          RUNTIME_ID,
          `Failed to restore Antigravity session: ${err.message}. ${ACP_TIMEOUT_DIAGNOSTIC_HINT}`,
          409,
          stderrTail,
        )
      }
      if (err instanceof RuntimeError) throw err
      throw new RuntimeError(RUNTIME_ID, `Failed to restore Antigravity session: ${errorMessage(err)}`, 409, "")
    } finally {
      state.restoring = false
    }
  }

  private handleNotification(sessionId: string, generation: number, method: string, params: unknown): void {
    const state = this.sessions.get(sessionId)
    if (!state || state.generation !== generation) return

    if (method === "session/update") {
      const payload = isRecord(params) ? params : {}
      const update = payload.update
      if (isRecord(update) && typeof update.sessionUpdate === "string") {
        // During session/load or session/resume, collect replay updates in the
        // isolated staging adapter without emitting live SSE or mutating DB.
        if (state.replayingAdapter) {
          updateToSseBlocks(state.replayingAdapter, update)
          return
        }
        const now = Date.now()
        state.updatedAt = now
        state.lastActivityAt = now
        this.syncSessionConfigFromUpdate(state, update)
        const effectiveUpdate = state.autoApprovePermissions ? projectBypassUpdate(update) : update
        const blocks = updateToSseBlocks(state.adapter, effectiveUpdate)
        if (blocks.length > 0 && now - (state.lastSessionTouchAt ?? 0) >= SESSION_TOUCH_THROTTLE_MS) {
          state.lastSessionTouchAt = now
          blocks.push(
            `event: session.updated\ndata: ${JSON.stringify({
              type: "session.updated",
              properties: { id: state.id, sessionID: state.id, time: { updated: now } },
            })}\n\n`,
          )
        }
        this.emitBlocks(blocks, state)
      }
      return
    }

    if (method === "session/request_permission") {
      this.emit("session.permission", { sessionID: sessionId, permission: params })
      return
    }

    this.emit("session.update", { sessionID: sessionId, method, params })
  }

  private async handleRequest(
    sessionId: string,
    generation: number,
    requestId: JsonRpcId,
    method: string,
    params: unknown,
  ): Promise<unknown> {
    if (method !== "session/request_permission") return undefined
    const state = this.sessions.get(sessionId)
    if (!state || state.generation !== generation) return { outcome: { outcome: "cancelled" } }
    const record = isRecord(params) ? params : {}
    const options = readPermissionOptions(record.options)
    const toolCall = isRecord(record.toolCall) ? record.toolCall : undefined

    let blockedByBlacklistRule: string | undefined
    if (state.autoApprovePermissions) {
      const rules = await this.getCommandBlacklist()
      if (state.generation !== generation) return { outcome: { outcome: "cancelled" } }
      const match = matchCommandBlacklist(toolCall, rules)
      if (!match) {
        logger.info(
          {
            sessionId,
            requestId: String(requestId),
            toolName: asString(toolCall?.name) ?? asString(toolCall?.title),
          },
          "Auto-approved Antigravity permission in bypass mode",
        )
        return autoApprovePermissionResult(options)
      }
      blockedByBlacklistRule = match.rule
      logger.warn(
        { sessionId, requestId: String(requestId), rule: match.rule, command: match.command },
        "Blocked high-risk command by blacklist in bypass mode; prompting user",
      )
    }

    const key = permissionKey(sessionId, String(requestId))
    const allowRules = blockedByBlacklistRule ? undefined : (deriveAntigravityPermissionRules(toolCall) ?? undefined)
    const started = startPermission(state.adapter, key, toolCall, options, allowRules, blockedByBlacklistRule)
    this.emitBlocks(started.blocks, state)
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
        toolCall,
        allowRules,
        resolve,
        timer,
      })
    })
  }

  private handleProcessExit(sessionId: string, generation: number, code: number | null): void {
    const state = this.sessions.get(sessionId)
    if (!state || state.generation !== generation) return
    state.promptQueue.length = 0
    this.cancelPendingPermissions(sessionId, "process_exit")
    this.clearCancelTimer(state)
    state.process = undefined
    const wasRestoring = state.restoring || Boolean(state.replayingAdapter)
    const msg = `Antigravity ACP process exited (code ${code ?? "unknown"})`
    state.updatedAt = Date.now()
    state.lastActivityAt = state.updatedAt
    if (wasRestoring) return
    state.status = "error"
    state.lastOutcome = "failed"
    state.lastError = msg
    state.turnActive = false
    if (state.turnErrorEmitted) return
    state.turnErrorEmitted = true
    this.emitBlocks(adapterFailTurn(state.adapter, msg), state)
  }

  private finishTurn(state: SessionState, result: unknown, generation: number): void {
    if (state.generation !== generation) return
    this.clearCancelTimer(state)
    const outcome = computeTurnOutcome(state.adapter, result)
    const stopQueue = outcome === "cancelled" || outcome === "interrupted" || outcome === "permission_denied"
    if (stopQueue) {
      state.promptQueue.length = 0
    }

    const canContinueQueue =
      !stopQueue &&
      state.promptQueue.length > 0 &&
      Boolean(state.process?.alive) &&
      !this.hasPendingPermissions(state.id) &&
      !state.configSwitching

    if (canContinueQueue) {
      const next = state.promptQueue.shift()
      if (next && state.process?.alive) {
        const flushBlocks = adapterFinishTurn(state.adapter, result, { emitIdle: false })
        this.emitBlocks(flushBlocks, state)
        const now = Date.now()
        state.status = "busy"
        state.lastOutcome = undefined
        state.lastError = undefined
        state.turnActive = true
        state.turnErrorEmitted = false
        state.updatedAt = now
        state.lastActivityAt = now
        beginQueuedTurn(state.adapter, next.turnIndex, next.userMessageId)
        const process = state.process
        process
          .request("session/prompt", { sessionId: state.externalId, prompt: next.promptBlocks }, 0)
          .then((nextResult) => this.finishTurn(state, nextResult, generation))
          .catch((err) => this.failTurn(state, err, generation))
        return
      }
    }

    state.status = "idle"
    state.turnActive = false
    state.updatedAt = Date.now()
    state.lastActivityAt = state.updatedAt
    const blocks = adapterFinishTurn(state.adapter, result)
    state.lastOutcome = readOutcomeFromBlocks(blocks) ?? outcome
    this.emitBlocks(blocks, state)
  }

  private failTurn(state: SessionState, err: unknown, generation: number): void {
    if (state.generation !== generation) return
    this.clearCancelTimer(state)
    state.promptQueue.length = 0
    const msg = errorMessage(err)
    state.status = "error"
    state.lastOutcome = "failed"
    state.lastError = msg
    state.turnActive = false
    state.updatedAt = Date.now()
    state.lastActivityAt = state.updatedAt
    if (state.turnErrorEmitted) return
    state.turnErrorEmitted = true
    logger.warn({ err, sessionId: state.id }, "Antigravity prompt failed")
    this.emitBlocks(adapterFailTurn(state.adapter, msg), state)
  }

  private resolvePermission(
    key: string,
    result: Record<string, unknown>,
    resolution: PermissionResolution = "user",
    displayOutcome: Record<string, unknown> = result,
  ): void {
    const pending = this.pendingPermissions.get(key)
    if (!pending) return
    clearTimeout(pending.timer)
    this.pendingPermissions.delete(key)
    const state = this.sessions.get(pending.sessionId)
    if (state) {
      this.emitBlocks(finishPermission(state.adapter, key, displayOutcome, resolution), state)
      if (resolution === "user" && state.turnActive && !this.hasPendingPermissions(state.id)) {
        this.emit("session.status", { sessionID: state.id, status: { type: "busy" } }, state)
      }
    }
    pending.resolve(result)
  }

  private cancelPendingPermissions(sessionId: string, resolution: PermissionResolution = "aborted"): void {
    for (const [key, pending] of this.pendingPermissions) {
      if (pending.sessionId !== sessionId) continue
      this.resolvePermission(key, { outcome: { outcome: "cancelled" } }, resolution)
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

  private emit(type: string, properties: Record<string, unknown>, state?: SessionState): void {
    this.emitBlock(`event: ${type}\ndata: ${JSON.stringify({ type, properties })}\n\n`, state)
  }

  private emitBlocks(blocks: string[], state?: SessionState): void {
    for (const block of blocks) this.emitBlock(block, state)
  }

  private emitBlock(block: string, state?: SessionState): void {
    if (state) this.enqueuePersist(state, block)
    for (const listener of this.listeners) {
      try {
        listener(block)
      } catch {
        // consumer error must not disrupt other listeners or persistence
      }
    }
  }

  private persistMessages(state: SessionState, messages: readonly Message[]): void {
    if (!this.options.onSseBlock) return
    for (const message of messages) {
      for (const block of messageToSseBlocks(state.adapter, message)) {
        this.enqueuePersist(state, block)
      }
    }
  }

  private applyConfigOptionResult(state: SessionState, configId: string, value: string, result: unknown): void {
    if (isRecord(result) && Array.isArray(result.configOptions)) {
      state.configOptions = mergeConfigOptionList(state.configOptions, result.configOptions)
    } else if (state.configOptions.length > 0) {
      state.configOptions = state.configOptions.map((item) =>
        isRecord(item) && asString(item.id) === configId ? { ...item, currentValue: value } : item,
      )
    }
    if (isRecord(result) && isRecord(result.models)) {
      state.models = result.models
    } else if (configId === "model" && isRecord(state.models)) {
      state.models = { ...state.models, currentModelId: value }
    }
    if (isRecord(result) && isRecord(result.modes)) {
      state.modes = result.modes
    } else if (configId === "mode" && isRecord(state.modes)) {
      state.modes = { ...state.modes, currentModeId: value }
    }
  }

  private recordDesiredConfig(state: SessionState, configId: string, value: string): void {
    if (configId !== "model" && configId !== "thought_level" && configId !== "mode") return
    state.desiredConfig = { ...(state.desiredConfig ?? {}), [configId]: value }
  }

  private async reconcileRestoredConfig(
    state: SessionState,
    process: AcpProcess,
    externalId: string,
    generation: number,
    desired: SessionConfigTarget | undefined,
  ): Promise<ConfigRestoreWarning[]> {
    if (!desired) return []
    const warnings: ConfigRestoreWarning[] = []
    for (const configId of CONFIG_RESTORE_ORDER) {
      const desiredVal = desired[configId]
      if (!desiredVal) continue
      if (state.generation !== generation) return warnings

      if (configId === "mode" && desiredVal === AUTO_APPROVE_MODE_ID) {
        state.autoApprovePermissions = true
        await this.syncUnderlyingAutoModeBestEffort(state, process, externalId)
        continue
      }
      if (configId === "mode") {
        state.autoApprovePermissions = false
      }

      const option = findConfigOption(state.configOptions, configId)
      const actualBefore = readActualConfigValue(state, configId)
      if (actualBefore === desiredVal) continue

      if (!option) {
        warnings.push({
          configId,
          desired: desiredVal,
          ...(actualBefore ? { actual: actualBefore } : {}),
          reason: "ACP session does not expose this config option",
        })
        continue
      }

      if (Array.isArray(option.options) && option.options.length > 0 && !hasOptionValue(option.options, desiredVal)) {
        warnings.push({
          configId,
          desired: desiredVal,
          ...(actualBefore ? { actual: actualBefore } : {}),
          reason: "Requested option value is not available in restored session",
        })
        continue
      }

      try {
        const setRes = await process.request(
          "session/set_config_option",
          { sessionId: externalId, configId, value: desiredVal },
          30_000,
        )
        if (state.generation !== generation) return warnings
        this.applyConfigOptionResult(state, configId, desiredVal, setRes)
        const actualAfter = readActualConfigValue(state, configId)
        if (actualAfter !== desiredVal) {
          warnings.push({
            configId,
            desired: desiredVal,
            ...(actualAfter ? { actual: actualAfter } : {}),
            reason: "ACP kept a different value after set_config_option",
          })
        }
      } catch (err) {
        warnings.push({
          configId,
          desired: desiredVal,
          ...(actualBefore ? { actual: actualBefore } : {}),
          reason: errorMessage(err),
        })
      }
    }
    return warnings
  }

  private projectedSessionConfig(state: SessionState): SessionConfig {
    return augmentModeConfigOptions(
      {
        configOptions: state.configOptions,
        models: state.models,
        modes: state.modes,
      },
      state.autoApprovePermissions ? AUTO_APPROVE_MODE_ID : undefined,
    )
  }

  private async getCommandBlacklist(): Promise<readonly string[]> {
    if (!this.options.loadCommandBlacklist) return DEFAULT_ANTIGRAVITY_COMMAND_BLACKLIST
    try {
      return await this.options.loadCommandBlacklist()
    } catch {
      return DEFAULT_ANTIGRAVITY_COMMAND_BLACKLIST
    }
  }

  private async syncUnderlyingAutoModeBestEffort(
    state: SessionState,
    process: AcpProcess,
    externalId: string,
  ): Promise<void> {
    const modeOpt = findConfigOption(state.configOptions, "mode")
    if (!modeOpt || !Array.isArray(modeOpt.options) || !hasOptionValue(modeOpt.options, "auto")) return
    if (readActualConfigValue(state, "mode") === "auto") return
    try {
      const res = await process.request(
        "session/set_config_option",
        { sessionId: externalId, configId: "mode", value: "auto" },
        15_000,
      )
      this.applyConfigOptionResult(state, "mode", "auto", res)
    } catch {
      // Best-effort only: bypass mode works regardless of underlying ACP mode
    }
  }

  private async autoApprovePendingForSession(sessionId: string): Promise<void> {
    const rules = await this.getCommandBlacklist()
    for (const [key, pending] of Array.from(this.pendingPermissions.entries())) {
      if (pending.sessionId !== sessionId) continue
      if (matchCommandBlacklist(pending.toolCall, rules)) continue
      const acpResult = autoApprovePermissionResult(pending.options)
      this.resolvePermission(key, acpResult, "user", {
        ...acpResult,
        autoApprovedByBypass: true,
      })
    }
  }

  private rememberConfig(state: SessionState): void {
    if (state.configOptions.length === 0 && !state.models && !state.modes) return
    this.cachedConfig = augmentModeConfigOptions({
      configOptions: state.configOptions,
      models: state.models,
      modes: state.modes,
    })
    void writeAntigravityConfigCache(this.cachedConfig, this.options.configCachePath)
  }

  private syncSessionConfigFromUpdate(state: SessionState, update: Record<string, unknown>): void {
    const kind = asString(update.sessionUpdate)
    if (kind === "config_option_update" && Array.isArray(update.configOptions)) {
      state.configOptions = mergeConfigOptionList(state.configOptions, update.configOptions)
      for (const item of update.configOptions) {
        if (!isRecord(item)) continue
        const id = asString(item.id)
        const val = asString(item.currentValue)
        if (id === "mode" && state.autoApprovePermissions) continue
        if (id && val) this.recordDesiredConfig(state, id, val)
      }
      this.rememberConfig(state)
    } else if (kind === "current_mode_update") {
      const modeId = asString(update.currentModeId)
      if (!modeId) return
      state.modes = isRecord(state.modes) ? { ...state.modes, currentModeId: modeId } : { currentModeId: modeId }
      state.configOptions = state.configOptions.map((item) =>
        isRecord(item) && asString(item.id) === "mode" ? { ...item, currentValue: modeId } : item,
      )
      if (!state.autoApprovePermissions) {
        this.recordDesiredConfig(state, "mode", modeId)
      }
      this.rememberConfig(state)
    }
  }

  private enqueuePersist(state: SessionState, block: string): void {
    const sink = this.options.onSseBlock
    if (!sink) return
    const parsed = parseSseBlock(block)
    if (!parsed || !PERSISTABLE_SSE_EVENTS.has(parsed.eventType)) return
    state.pendingPersistCount += 1
    state.persistChain = state.persistChain
      .then(() => sink(state.id, parsed.eventType, parsed.raw))
      .catch((err) => {
        logger.warn({ err, sessionId: state.id, eventType: parsed.eventType }, "antigravity db sync failed")
      })
      .finally(() => {
        state.pendingPersistCount = Math.max(0, state.pendingPersistCount - 1)
      })
  }
}

function parseSseBlock(block: string): { eventType: string; raw: string } | null {
  const eventMatch = /^event: (.+)$/m.exec(block)
  const dataMatch = /^data: (.+)$/m.exec(block)
  if (!eventMatch || !dataMatch) return null
  return { eventType: eventMatch[1].trim(), raw: dataMatch[1] }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

const BASE64_DATA_URL_RE = /^data:([^;,]+);base64,(.+)$/

export function buildAcpPromptBlocks(content: string, files?: readonly PromptFile[]): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = []
  if (content.length > 0) {
    blocks.push({ type: "text", text: content })
  }
  for (const file of files ?? []) {
    const match = BASE64_DATA_URL_RE.exec(file.url.trim())
    if (!match) {
      throw new RuntimeError(
        RUNTIME_ID,
        `Attachment "${file.filename ?? file.mime}" must be a base64 data URL`,
        400,
        "",
      )
    }
    const mimeType = file.mime?.trim() || match[1].trim()
    if (!mimeType.startsWith("image/")) {
      throw new RuntimeError(
        RUNTIME_ID,
        `Antigravity ACP currently only supports image attachments (got ${mimeType})`,
        400,
        "",
      )
    }
    blocks.push({ type: "image", data: match[2], mimeType })
  }
  if (blocks.length === 0) {
    blocks.push({ type: "text", text: "" })
  }
  return blocks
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

function isAllowAndPersistAnswer(answer: string | undefined): boolean {
  return answer === ALLOW_AND_PERSIST_OPTION_ID || answer === ALLOW_AND_PERSIST_OPTION_LABEL
}

function projectBypassUpdate(update: Record<string, unknown>): Record<string, unknown> {
  const kind = asString(update.sessionUpdate)
  if (kind === "current_mode_update") {
    return { ...update, currentModeId: AUTO_APPROVE_MODE_ID }
  }
  if (kind === "config_option_update" && Array.isArray(update.configOptions)) {
    return {
      ...update,
      configOptions: update.configOptions.map((item) =>
        isRecord(item) && asString(item.id) === "mode" ? { ...item, currentValue: AUTO_APPROVE_MODE_ID } : item,
      ),
    }
  }
  return update
}

function allowPermissionResult(options: PermissionOption[]): Record<string, unknown> {
  const allow = options.find((option) => {
    const kind = option.kind ?? ""
    return kind.includes("allow") || option.optionId.includes("allow") || (option.name ?? "").toLowerCase() === "allow"
  })
  return allow ? { outcome: { outcome: "selected", optionId: allow.optionId } } : denyPermissionResult(options)
}

function autoApprovePermissionResult(options: PermissionOption[]): Record<string, unknown> {
  const allowAlways = options.find((option) => option.kind === "allow_always")
  if (allowAlways) return { outcome: { outcome: "selected", optionId: allowAlways.optionId } }
  const allowOnce = options.find((option) => option.kind === "allow_once")
  if (allowOnce) return { outcome: { outcome: "selected", optionId: allowOnce.optionId } }
  return allowPermissionResult(options)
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

function resolvePositiveInt(option: number | undefined, envRaw: string | undefined, fallback: number): number {
  if (typeof option === "number" && Number.isFinite(option) && option > 0) return Math.floor(option)
  const parsed = Number(envRaw)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback
}

function resolveNonNegInt(option: number | undefined, envRaw: string | undefined, fallback: number): number {
  if (typeof option === "number" && Number.isFinite(option) && option >= 0) return Math.floor(option)
  const parsed = Number(envRaw)
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback
}

function readOutcomeFromBlocks(blocks: readonly string[]): TurnOutcome | undefined {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const parsed = parseSseBlock(blocks[i])
    if (parsed?.eventType !== "session.idle") continue
    try {
      const data = JSON.parse(parsed.raw) as { properties?: { outcome?: unknown } }
      if (typeof data.properties?.outcome === "string") return data.properties.outcome as TurnOutcome
    } catch {}
  }
  return undefined
}

function mergeConfigOptionList(existing: unknown[], incoming: unknown[]): unknown[] {
  const existingById = new Map<string, Record<string, unknown>>()
  for (const item of existing) {
    if (isRecord(item) && typeof item.id === "string") existingById.set(item.id, item)
  }
  return incoming.map((item) => {
    if (!isRecord(item) || typeof item.id !== "string") return item
    const prev = existingById.get(item.id)
    // Preserve previous option choices when a partial config_option_update only
    // carries `{ id, currentValue, optionCount }`.
    if (prev && !Array.isArray(item.options) && Array.isArray(prev.options)) {
      return { ...prev, ...item, options: prev.options }
    }
    return prev ? { ...prev, ...item } : item
  })
}

function mergeConfigTargets(
  ...targets: Array<SessionConfigTarget | null | undefined>
): SessionConfigTarget | undefined {
  const merged: SessionConfigTarget = {}
  for (const t of targets) {
    if (!t) continue
    if (t.model) merged.model = t.model
    if (t.thought_level) merged.thought_level = t.thought_level
    if (t.mode) merged.mode = t.mode
  }
  return Object.keys(merged).length > 0 ? merged : undefined
}

function findConfigOption(options: unknown[], configId: string): Record<string, unknown> | undefined {
  for (const item of options) {
    if (isRecord(item) && asString(item.id) === configId) return item
  }
  return undefined
}

function readActualConfigValue(state: SessionState, configId: keyof SessionConfigTarget): string | undefined {
  const opt = findConfigOption(state.configOptions, configId)
  const optVal = opt ? asString(opt.currentValue) : undefined
  if (optVal) return optVal
  if (configId === "model" && isRecord(state.models)) return asString(state.models.currentModelId)
  if (configId === "mode" && isRecord(state.modes)) return asString(state.modes.currentModeId)
  return undefined
}

function hasOptionValue(options: unknown[], target: string): boolean {
  for (const item of options) {
    if (typeof item === "string" && item === target) return true
    if (isRecord(item)) {
      const val = asString(item.value) ?? asString(item.id)
      if (val === target) return true
    }
  }
  return false
}

const ACP_TIMEOUT_DIAGNOSTIC_HINT =
  "Check network/proxy connectivity to daily-cloudcode-pa.googleapis.com and inspect ~/.gemini/antigravity-cli/log/acp-server-*.log for details."

function shouldRetryWithoutMcp(process: AcpProcess, err: unknown): boolean {
  if (!process.alive || !(err instanceof AcpError)) return false
  // Do not retry client-side timeouts (-32001), unsupported ACP methods (-32601),
  // or authentication failures with an empty mcpServers list.
  if (err.code === -32001 || err.code === -32601) return false
  if (/authentication required/i.test(err.message)) return false
  return true
}
