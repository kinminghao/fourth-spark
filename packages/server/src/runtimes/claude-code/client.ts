import { execFileSync } from "node:child_process"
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
import { logger } from "../../middleware/logger"
import { DEFAULT_ANTIGRAVITY_COMMAND_BLACKLIST, matchesCommandBlacklistRule } from "../antigravity/blacklist"
import {
  buildClaudeSessionConfig,
  CLAUDE_AUTO_APPROVE_MODE_ID,
  CLAUDE_CONFIG_CACHE_TTL_MS,
  CLAUDE_DEFAULT_MODE_ID,
  type ClaudeModelEntry,
  type ClaudePermissionMode,
  isClaudeConfigCacheFresh,
  isKnownClaudeMode,
  mergePersistedClaudeConfig,
  parseClaudeModels,
  readClaudeConfigCacheEntry,
  resolveClaudeModePreset,
  writeClaudeConfigCache,
} from "./config-cache"
import { ClaudeControlProcess, ClaudeProcessError } from "./control-process"
import {
  failTurn as adapterFailTurn,
  finishTurn as adapterFinishTurn,
  getMessages as adapterMessages,
  applySessionConfig,
  beginQueuedTurn,
  beginTurn,
  type ClaudeSessionState,
  claudeEventToSseBlocks,
  computeMaxTurnIndex,
  createSessionState,
  enqueueUserMessage,
  finishPermission,
  hydrateMessages,
  mapResultToOutcome,
  type PermissionResolution,
  type QuestionSpec,
  startPermission,
  startUserInputQuestions,
} from "./event-adapter"

const RUNTIME_ID = "claude-code"
const INITIALIZE_TIMEOUT_MS = 30_000
const CONTROL_TIMEOUT_MS = 15_000
const CANCEL_SETTLE_MS = 3_000
const INTERACTIVE_PERMISSION_TIMEOUT_MS = 10 * 60 * 1000

const PERSISTABLE_SSE_EVENTS = new Set([
  "session.updated",
  "session.status",
  "session.idle",
  "session.error",
  "message.updated",
  "message.part.updated",
  "todo.updated",
])

export type ClaudeSseSink = (sessionId: string, eventType: string, raw: string) => Promise<void> | void
export type ClaudeMessageLoader = (sessionId: string) => Promise<Message[]>
export type ClaudeTodoLoader = (sessionId: string) => Promise<Todo[]>
export type ClaudeConfigLoader = (sessionId: string) => Promise<SessionConfigTarget | null>

const DEFAULT_MAX_LIVE_PROCESSES = 20
const DEFAULT_MAX_CONCURRENT_TURNS = 10
const DEFAULT_MAX_QUEUED_PROMPTS = 20
const IDLE_REAP_INTERVAL_MIN_MS = 1_000
const IDLE_REAP_INTERVAL_MAX_MS = 30_000

export type ClaudeCodeClientOptions = {
  onSseBlock?: ClaudeSseSink
  loadMessages?: ClaudeMessageLoader
  loadTodos?: ClaudeTodoLoader
  loadSessionConfig?: ClaudeConfigLoader
  maxLiveProcesses?: number
  maxConcurrentTurns?: number
  maxQueuedPrompts?: number
  idleTtlMs?: number
  allowLruEviction?: boolean
  configCachePath?: string
  configCacheTtlMs?: number
  loadCommandBlacklist?: () => Promise<readonly string[]> | readonly string[]
  mcpServer?: {
    name: string
    urlForSession: (sessionId: string, opts?: { isCommander?: boolean }) => string
  }
  resolveIsCommander?: (sessionId: string) => Promise<boolean> | boolean
  binary?: string
  permissionTimeoutMs?: number
  cancelSettleMs?: number
}

type PendingKind =
  | {
      type: "tool"
      toolName: string
      command?: string
      input: Record<string, unknown>
      permissionSuggestions?: unknown[]
    }
  | {
      type: "askUserQuestion"
      input: Record<string, unknown>
      questionTexts: string[]
    }

type PendingInteraction = {
  key: string
  requestId: string
  sessionId: string
  kind: "permission" | "question"
  meta: PendingKind
  questions: QuestionSpec[]
  messageId: string
  partId: string
  resolve: (result: Record<string, unknown>) => void
  timer: ReturnType<typeof setTimeout>
}

type QueuedPrompt = {
  content: string
  files?: PromptFile[]
  message: Record<string, unknown>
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
  cwd: string
  process?: ClaudeControlProcess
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
  selectedModel?: string
  selectedEffort?: string
  selectedMode: string
  pendingPermissionModeSync?: ClaudePermissionMode
  desiredConfig?: SessionConfigTarget
  promptQueue: QueuedPrompt[]
  adapter: ClaudeSessionState
  configRestoreWarnings?: ConfigRestoreWarning[]
  cancelTimer?: ReturnType<typeof setTimeout>
  configSwitching?: boolean
  persistChain: Promise<void>
  pendingPersistCount: number
}

export class ClaudeCodeClient implements RuntimeClient {
  readonly directory: string
  readonly automationAllowed = false
  private readonly options: ClaudeCodeClientOptions
  private readonly maxLiveProcesses: number
  private readonly maxConcurrentTurns: number
  private readonly maxQueuedPrompts: number
  private readonly idleTtlMs: number
  private readonly allowLruEviction: boolean
  private readonly sessions = new Map<string, SessionState>()
  private readonly restoringPromises = new Map<string, Promise<void>>()
  private readonly pendingInteractions = new Map<string, PendingInteraction>()
  private readonly listeners = new Set<(block: string) => void>()
  private idleReapTimer?: ReturnType<typeof setInterval>
  private modelCatalog: ClaudeModelEntry[] = []
  private cachedConfig: SessionConfig | null = null
  private cachedConfigAt = 0
  private cachedCliVersion?: string
  private discoveringConfig: Promise<SessionConfig | null> | null = null

  constructor(directory: string, options: ClaudeCodeClientOptions = {}) {
    this.directory = directory
    this.options = options
    this.maxLiveProcesses = resolvePositiveInt(
      options.maxLiveProcesses,
      process.env.FOURTH_SPARK_CLAUDE_MAX_PROCESSES,
      DEFAULT_MAX_LIVE_PROCESSES,
    )
    this.maxConcurrentTurns = resolvePositiveInt(
      options.maxConcurrentTurns,
      process.env.FOURTH_SPARK_CLAUDE_MAX_CONCURRENT_TURNS,
      DEFAULT_MAX_CONCURRENT_TURNS,
    )
    this.maxQueuedPrompts = resolvePositiveInt(
      options.maxQueuedPrompts,
      process.env.FOURTH_SPARK_CLAUDE_MAX_QUEUED_PROMPTS,
      DEFAULT_MAX_QUEUED_PROMPTS,
    )
    this.idleTtlMs = resolveNonNegInt(options.idleTtlMs, process.env.FOURTH_SPARK_CLAUDE_IDLE_TTL_MS, 0)
    this.allowLruEviction =
      options.allowLruEviction ?? (process.env.FOURTH_SPARK_CLAUDE_ALLOW_LRU_EVICTION === "1" || this.idleTtlMs > 0)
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
        this.hasPendingInteractions(sessionId),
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
    const defaultPreset = resolveClaudeModePreset(CLAUDE_DEFAULT_MODE_ID)
    const state: SessionState = {
      id,
      externalId: id,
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
      autoApprovePermissions: defaultPreset.autoApprove,
      selectedMode: defaultPreset.id,
      promptQueue: [],
      adapter: createSessionState(id),
      persistChain: Promise.resolve(),
      pendingPersistCount: 0,
    }

    const proc = this.spawnProcess(state, false, state.generation)
    state.process = proc
    this.sessions.set(id, state)

    try {
      await this.initializeProcess(proc)
      state.selectedModel = this.defaultModelId()
      state.selectedEffort = this.defaultEffortFor(state.selectedModel)
      state.updatedAt = Date.now()
      state.lastActivityAt = state.updatedAt

      const config = this.buildSessionConfig(state)
      this.rememberConfig(config)
      applySessionConfig(state.adapter, config)
      return this.toSession(state)
    } catch (err) {
      proc.kill()
      this.sessions.delete(id)
      throw this.normalizeError(err, "Failed to create Claude Code session")
    }
  }

  async loadSession(sessionId: string, opts: LoadSessionOpts): Promise<Session> {
    const existing = this.sessions.get(sessionId)
    if (existing?.process?.alive) {
      existing.lastActivityAt = Date.now()
      return this.toSession(existing)
    }

    const inflight = this.restoringPromises.get(sessionId)
    if (inflight) {
      await inflight
      const loaded = this.sessions.get(sessionId)
      if (!loaded) throw new RuntimeError(RUNTIME_ID, `Session ${sessionId} not found`, 404, "")
      return this.toSession(loaded)
    }

    const externalId = opts.runtimeSessionId ?? existing?.externalId ?? sessionId
    const targetCwd = opts.cwd ?? existing?.cwd ?? this.directory
    const now = Date.now()
    const created = !existing
    const state: SessionState = existing ?? {
      id: sessionId,
      externalId,
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,
      cwd: targetCwd,
      generation: 0,
      status: "idle",
      turnActive: false,
      turnErrorEmitted: false,
      restoring: false,
      autoApprovePermissions: false,
      selectedMode: CLAUDE_DEFAULT_MODE_ID,
      promptQueue: [],
      adapter: createSessionState(sessionId),
      persistChain: Promise.resolve(),
      pendingPersistCount: 0,
    }
    state.externalId = externalId
    state.cwd = targetCwd
    this.sessions.set(sessionId, state)

    const restorePromise = this.restoreSessionProcess(state, externalId, targetCwd, opts.desiredConfig)
    this.restoringPromises.set(sessionId, restorePromise)
    try {
      await restorePromise
      return this.toSession(state)
    } catch (err) {
      if (created) this.sessions.delete(sessionId)
      throw err
    } finally {
      if (this.restoringPromises.get(sessionId) === restorePromise) {
        this.restoringPromises.delete(sessionId)
      }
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
    state.generation += 1
    state.promptQueue.length = 0
    this.clearCancelTimer(state)
    this.cancelPendingInteractions(sessionId, "deleted")
    const proc = state.process
    state.process = undefined
    proc?.close()
    this.sessions.delete(sessionId)
  }

  async getMessages(sessionId: string): Promise<Message[]> {
    const state = this.sessions.get(sessionId)
    if (state) {
      const live = adapterMessages(state.adapter)
      if (live.length > 0) return live
    }
    if (this.options.loadMessages) {
      return this.options.loadMessages(sessionId)
    }
    return []
  }

  async getTodos(sessionId: string): Promise<Todo[]> {
    const state = this.sessions.get(sessionId)
    if (state && state.adapter.todos.length > 0) {
      return state.adapter.todos.slice()
    }
    if (this.options.loadTodos) {
      return this.options.loadTodos(sessionId)
    }
    return []
  }

  getQueuedCount(sessionId: string): number {
    return this.sessions.get(sessionId)?.promptQueue.length ?? 0
  }

  async prompt(sessionId: string, content: string, opts?: PromptOpts): Promise<void> {
    const state = this.sessions.get(sessionId)
    if (!state) {
      throw new RuntimeError(RUNTIME_ID, `Session ${sessionId} not found`, 404, "")
    }
    if (this.hasPendingInteractions(sessionId)) {
      throw new RuntimeError(
        RUNTIME_ID,
        "Claude Code session has a pending permission or question request; answer or dismiss it first",
        409,
        "",
      )
    }
    if (state.configSwitching) {
      throw new RuntimeError(RUNTIME_ID, "A config change is already in progress", 409, "")
    }
    if (!state.process?.alive) {
      await this.loadSession(sessionId, {
        runtimeSessionId: state.externalId,
        cwd: state.cwd,
        desiredConfig: this.currentDesiredConfig(state),
      })
    }
    const proc = state.process
    if (!proc?.alive) {
      throw new RuntimeError(RUNTIME_ID, "Claude Code process is not running", 503, "")
    }

    const userMsg = buildClaudeUserMessage(content, opts?.files)
    const now = Date.now()
    if (!state.title && content.trim()) {
      state.title = deriveTitle(content)
    }
    state.updatedAt = now
    state.lastActivityAt = now

    if (state.status === "busy" || state.turnActive) {
      if (state.promptQueue.length >= this.maxQueuedPrompts) {
        throw new RuntimeError(RUNTIME_ID, `Prompt queue limit reached (${this.maxQueuedPrompts})`, 429, "")
      }
      const queued = enqueueUserMessage(state.adapter, content, opts?.files)
      state.promptQueue.push({
        content,
        files: opts?.files,
        message: userMsg,
        turnIndex: queued.turnIndex,
        userMessageId: queued.userMessageId,
      })
      this.emitBlocks(queued.blocks, state)
      return
    }

    if (this.activeTurnCount >= this.maxConcurrentTurns) {
      throw new RuntimeError(
        RUNTIME_ID,
        `Too many concurrent Claude Code turns (limit ${this.maxConcurrentTurns})`,
        429,
        "",
      )
    }

    const started = beginTurn(state.adapter, content, opts?.files)
    state.status = "busy"
    state.lastOutcome = undefined
    state.lastError = undefined
    state.turnActive = true
    state.turnErrorEmitted = false
    this.emitBlocks(started.blocks, state)

    await this.flushPendingPermissionModeSync(state)

    try {
      proc.sendUserMessage(userMsg)
    } catch (err) {
      this.failTurn(state, this.normalizeError(err, "Failed to send prompt to Claude Code"), state.generation)
    }
  }

  async abort(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId)
    if (!state) return
    state.promptQueue.length = 0
    this.cancelPendingInteractions(sessionId, "aborted")
    const proc = state.process
    if (!proc?.alive || !state.turnActive) {
      state.status = "idle"
      state.turnActive = false
      return
    }

    const generation = state.generation
    try {
      await proc.controlRequest({ subtype: "interrupt" }, 5_000)
    } catch (err) {
      logger.warn({ err, sessionId }, "Claude Code interrupt control_request failed; will fall back to process kill")
    }

    this.clearCancelTimer(state)
    state.cancelTimer = setTimeout(() => {
      state.cancelTimer = undefined
      if (state.generation !== generation || !state.turnActive) return
      logger.warn({ sessionId }, "Claude Code abort did not settle in time; terminating process")
      state.generation += 1
      proc.kill()
      state.process = undefined
      state.turnActive = false
      state.status = "idle"
      state.lastOutcome = "interrupted"
      state.lastError = "Claude Code process force-terminated after cancel timeout"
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
    }, this.options.cancelSettleMs ?? CANCEL_SETTLE_MS)
  }

  async revert(_sessionId: string, _messageID: string, _partID?: string): Promise<Session> {
    throw new RuntimeError(RUNTIME_ID, "Claude Code does not support session revert", 501, "")
  }

  async getSessionStatus(): Promise<Record<string, SessionStatus>> {
    const out: Record<string, SessionStatus> = {}
    for (const [id, state] of this.sessions) {
      out[id] = {
        type: state.status,
        ...(state.lastOutcome ? { outcome: state.lastOutcome } : {}),
        ...(state.lastError ? { reason: state.lastError } : {}),
      }
    }
    return out
  }

  async eventStream(signal?: AbortSignal): Promise<Response> {
    const encoder = new TextEncoder()
    let listener: ((block: string) => void) | null = null
    let closed = false

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        listener = (block: string) => {
          if (closed) return
          try {
            controller.enqueue(encoder.encode(block))
          } catch {
            closed = true
          }
        }
        this.listeners.add(listener)
      },
      cancel: () => {
        closed = true
        if (listener) {
          this.listeners.delete(listener)
          listener = null
        }
      },
    })

    if (signal) {
      const onAbort = () => {
        closed = true
        if (listener) {
          this.listeners.delete(listener)
          listener = null
        }
      }
      if (signal.aborted) onAbort()
      else signal.addEventListener("abort", onAbort, { once: true })
    }

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    })
  }

  async listQuestions(): Promise<PendingQuestion[]> {
    return Array.from(this.pendingInteractions.values()).map((pending) => ({
      id: pending.key,
      requestId: pending.requestId,
      sessionID: pending.sessionId,
      kind: pending.kind,
      questions: pending.questions,
      tool: {
        messageID: pending.messageId,
        callID: pending.key,
      },
    }))
  }

  async replyQuestion(requestID: string, answers: string[][]): Promise<void> {
    const pending = this.pendingInteractions.get(requestID)
    if (!pending) {
      throw new RuntimeError(RUNTIME_ID, "Permission or question request is no longer pending", 409, "")
    }

    if (pending.meta.type === "askUserQuestion") {
      const mappedAnswers: Record<string, string> = {}
      for (let i = 0; i < pending.meta.questionTexts.length; i++) {
        const qText = pending.meta.questionTexts[i]
        const ans = Array.isArray(answers[i]) ? answers[i].filter((v): v is string => typeof v === "string") : []
        mappedAnswers[qText] = ans.join(", ")
      }
      const rpcResult = {
        behavior: "allow",
        updatedInput: { ...pending.meta.input, answers: mappedAnswers },
      }
      this.resolveInteraction(pending.key, rpcResult, "user", { answers: mappedAnswers })
      return
    }

    const chosen = answers[0]?.[0] ?? ""
    const decision = mapApprovalAnswerToDecision(chosen, pending.questions[0]?.options ?? [])
    const state = this.sessions.get(pending.sessionId)

    if (decision === "decline" || decision === "cancel") {
      if (state) state.adapter.permissionDenied = true
      const rpcResult = {
        behavior: "deny",
        message: "User denied permission",
        interrupt: decision === "cancel",
      }
      this.resolveInteraction(pending.key, rpcResult, "user", {
        outcome: { outcome: "selected", optionId: decision },
        decision,
      })
      return
    }

    const rpcResult: Record<string, unknown> = {
      behavior: "allow",
      updatedInput: pending.meta.input,
    }
    if (decision === "acceptForSession" && pending.meta.permissionSuggestions?.length) {
      rpcResult.updatedPermissions = pending.meta.permissionSuggestions
    }
    this.resolveInteraction(pending.key, rpcResult, "user", {
      outcome: { outcome: "selected", optionId: decision },
      decision,
    })
  }

  async rejectQuestion(requestID: string): Promise<void> {
    const pending = this.pendingInteractions.get(requestID)
    if (!pending) {
      throw new RuntimeError(RUNTIME_ID, "Permission or question request is no longer pending", 409, "")
    }
    const state = this.sessions.get(pending.sessionId)
    if (state && pending.kind === "permission") {
      state.adapter.permissionDenied = true
    }
    const result = denyInteractionResult()
    this.resolveInteraction(pending.key, result, "user", {
      outcome: { outcome: "selected", optionId: "decline" },
      decision: "decline",
    })
  }

  async listAgents(): Promise<Agent[]> {
    return [{ id: "claude-code", name: "Claude Code" }]
  }

  async getProviders(): Promise<ProviderListResponse> {
    if (this.modelCatalog.length === 0) {
      await this.discoverDefaultConfig().catch(() => null)
    }
    const models: Record<string, { id: string; name?: string; status?: string }> = {}
    for (const m of this.modelCatalog) {
      models[m.value] = { id: m.value, name: m.displayName ?? m.value, status: "active" }
    }
    return {
      all: [{ id: "anthropic", name: "Anthropic (Claude Code)", models }],
      connected: ["anthropic"],
    }
  }

  getDefaultConfig(): SessionConfig | null {
    return this.cachedConfig
  }

  async discoverDefaultConfig(): Promise<SessionConfig | null> {
    const ttlMs = this.options.configCacheTtlMs ?? CLAUDE_CONFIG_CACHE_TTL_MS
    const currentCliVersion = this.detectCliVersionBestEffort()
    const now = Date.now()

    if (
      this.cachedConfig &&
      this.cachedConfig.configOptions.length > 0 &&
      isClaudeConfigCacheFresh(
        { config: this.cachedConfig, updatedAt: this.cachedConfigAt, cliVersion: this.cachedCliVersion },
        { now, ttlMs, currentCliVersion },
      )
    ) {
      return this.cachedConfig
    }

    const diskEntry = await readClaudeConfigCacheEntry(this.options.configCachePath)
    if (diskEntry && isClaudeConfigCacheFresh(diskEntry, { now, ttlMs, currentCliVersion })) {
      this.cachedConfig = diskEntry.config
      this.cachedConfigAt = diskEntry.updatedAt
      this.cachedCliVersion = diskEntry.cliVersion ?? currentCliVersion
      return diskEntry.config
    }

    if (this.discoveringConfig) return this.discoveringConfig

    this.discoveringConfig = (async () => {
      const proc = new ClaudeControlProcess({
        cwd: this.directory,
        ...(this.options.binary ? { binary: this.options.binary } : {}),
        args: [
          "-p",
          "--input-format",
          "stream-json",
          "--output-format",
          "stream-json",
          "--permission-prompt-tool",
          "stdio",
          "--verbose",
        ],
      })
      try {
        await proc.start()
        await this.initializeProcess(proc)
        if (this.modelCatalog.length > 0) {
          const cfg = buildClaudeSessionConfig(this.modelCatalog, {})
          this.rememberConfig(cfg, currentCliVersion)
          return cfg
        }
      } catch (err) {
        logger.debug({ err }, "Claude Code default config discovery failed")
      } finally {
        proc.close()
      }

      if (diskEntry) {
        this.cachedConfig = diskEntry.config
        this.cachedConfigAt = diskEntry.updatedAt
        this.cachedCliVersion = diskEntry.cliVersion
        return diskEntry.config
      }
      return buildClaudeSessionConfig([], {})
    })()

    try {
      return await this.discoveringConfig
    } finally {
      this.discoveringConfig = null
    }
  }

  async getSessionConfig(sessionId: string): Promise<SessionConfig> {
    const state = this.sessions.get(sessionId)
    if (!state) throw new RuntimeError(RUNTIME_ID, `Session ${sessionId} not found`, 404, "")
    return {
      ...this.buildSessionConfig(state),
      ...(state.configRestoreWarnings?.length ? { configRestoreWarnings: state.configRestoreWarnings } : {}),
    }
  }

  async setConfigOption(sessionId: string, configId: string, value: string): Promise<SessionConfig> {
    const state = this.sessions.get(sessionId)
    if (!state) throw new RuntimeError(RUNTIME_ID, `Session ${sessionId} not found`, 404, "")
    const trimmed = value.trim()
    if (!trimmed) {
      throw new RuntimeError(RUNTIME_ID, `Config value for ${configId} must be non-empty`, 400, "")
    }

    if (configId === "mode" && trimmed === CLAUDE_AUTO_APPROVE_MODE_ID) {
      state.selectedMode = CLAUDE_AUTO_APPROVE_MODE_ID
      state.autoApprovePermissions = true
      this.recordDesiredConfig(state, "mode", CLAUDE_AUTO_APPROVE_MODE_ID)
      this.clearConfigWarning(state, "mode")
      state.updatedAt = Date.now()
      state.lastActivityAt = state.updatedAt
      if (state.process?.alive) {
        if (state.status !== "busy" && !state.turnActive) {
          state.pendingPermissionModeSync = undefined
          await state.process
            .controlRequest({ subtype: "set_permission_mode", mode: "default" }, CONTROL_TIMEOUT_MS)
            .catch(() => {
              state.pendingPermissionModeSync = "default"
            })
        } else {
          // Ensure CLI exits plan/auto/acceptEdits back to default before next turn so our blacklist mediates can_use_tool
          state.pendingPermissionModeSync = "default"
        }
      }
      const config = this.buildSessionConfig(state)
      this.rememberConfig(config)
      this.emitBlocks(applySessionConfig(state.adapter, config), state)
      await this.autoApprovePendingForSession(sessionId)
      return config
    }

    if (state.status === "busy" || state.turnActive) {
      throw new RuntimeError(RUNTIME_ID, "Cannot change config while a turn is running", 409, "")
    }

    state.configSwitching = true
    try {
      if (configId === "model") {
        const modelId = stripProviderPrefix(trimmed)
        if (state.process?.alive) {
          await state.process.controlRequest({ subtype: "set_model", model: modelId }, CONTROL_TIMEOUT_MS)
        }
        state.selectedModel = modelId
        this.recordDesiredConfig(state, "model", modelId)
        const entry = this.modelCatalog.find((m) => m.value === modelId)
        if (
          entry?.supportedEffortLevels?.length &&
          state.selectedEffort &&
          !entry.supportedEffortLevels.includes(state.selectedEffort)
        ) {
          state.selectedEffort = entry.supportedEffortLevels[0]
          if (state.selectedEffort) {
            this.recordDesiredConfig(state, "thought_level", state.selectedEffort)
            if (state.process?.alive) {
              await state.process
                .controlRequest(
                  { subtype: "apply_flag_settings", settings: { effortLevel: state.selectedEffort } },
                  CONTROL_TIMEOUT_MS,
                )
                .catch(() => {})
            }
          }
        }
      } else if (configId === "thought_level") {
        if (state.process?.alive) {
          await state.process.controlRequest(
            { subtype: "apply_flag_settings", settings: { effortLevel: trimmed } },
            CONTROL_TIMEOUT_MS,
          )
        }
        state.selectedEffort = trimmed
        this.recordDesiredConfig(state, "thought_level", trimmed)
      } else if (configId === "mode") {
        if (!isKnownClaudeMode(trimmed)) {
          throw new RuntimeError(RUNTIME_ID, `Unknown Claude Code mode: ${trimmed}`, 400, "")
        }
        const preset = resolveClaudeModePreset(trimmed)
        if (state.process?.alive) {
          await state.process.controlRequest(
            { subtype: "set_permission_mode", mode: preset.permissionMode },
            CONTROL_TIMEOUT_MS,
          )
        }
        state.pendingPermissionModeSync = undefined
        state.selectedMode = preset.id
        state.autoApprovePermissions = preset.autoApprove
        this.recordDesiredConfig(state, "mode", preset.id)
      } else {
        throw new RuntimeError(RUNTIME_ID, `Unsupported Claude Code config option: ${configId}`, 400, "")
      }

      this.clearConfigWarning(state, configId)
      state.updatedAt = Date.now()
      state.lastActivityAt = state.updatedAt
      const config = this.buildSessionConfig(state)
      this.rememberConfig(config)
      this.emitBlocks(applySessionConfig(state.adapter, config), state)
      return config
    } finally {
      state.configSwitching = false
    }
  }

  killAllSync(): void {
    if (this.idleReapTimer) {
      clearInterval(this.idleReapTimer)
      this.idleReapTimer = undefined
    }
    for (const state of this.sessions.values()) {
      state.generation += 1
      this.clearCancelTimer(state)
      this.cancelPendingInteractions(state.id, "process_exit")
      state.process?.kill()
      state.process = undefined
    }
    this.sessions.clear()
  }

  killAll(): void {
    this.killAllSync()
  }

  // -------------------------------------------------------------------------
  // Internal: process spawning, initialize, restore
  // -------------------------------------------------------------------------

  private spawnProcess(state: SessionState, resume: boolean, generation: number): ClaudeControlProcess {
    const preset = resolveClaudeModePreset(state.selectedMode)
    const args = [
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--permission-prompt-tool",
      "stdio",
      "--include-partial-messages",
      "--verbose",
      "--permission-mode",
      preset.permissionMode,
    ]
    if (resume) {
      args.push("--resume", state.externalId)
    } else {
      args.push("--session-id", state.externalId)
    }
    if (state.selectedModel && state.selectedModel !== "default") {
      args.push("--model", state.selectedModel)
    }
    if (state.selectedEffort) {
      args.push("--effort", state.selectedEffort)
    }
    if (state.agent && state.agent !== "claude-code") {
      args.push("--agent", state.agent)
    }
    if (this.options.mcpServer) {
      const mcpConfig = {
        mcpServers: {
          [this.options.mcpServer.name]: {
            type: "http",
            url: this.options.mcpServer.urlForSession(state.id, { isCommander: state.isCommander }),
          },
        },
      }
      args.push("--mcp-config", JSON.stringify(mcpConfig))
    }

    return new ClaudeControlProcess({
      cwd: state.cwd,
      ...(this.options.binary ? { binary: this.options.binary } : {}),
      args,
      onEvent: (event) => this.handleEvent(state.id, generation, event),
      onControlRequest: (reqId, req) => this.handleControlRequest(state.id, generation, reqId, req),
      onExit: (code) => this.handleProcessExit(state.id, generation, code),
    })
  }

  private async initializeProcess(proc: ClaudeControlProcess): Promise<void> {
    if (!proc.alive) {
      await proc.start()
    }
    const res = await proc.controlRequest({ subtype: "initialize" }, INITIALIZE_TIMEOUT_MS)
    const parsedModels = parseClaudeModels(res.models)
    if (parsedModels.length > 0) {
      this.modelCatalog = parsedModels
    }
  }

  private async restoreSessionProcess(
    state: SessionState,
    externalId: string,
    targetCwd: string,
    desiredConfig?: SessionConfigTarget,
  ): Promise<void> {
    state.restoring = true
    await this.ensureProcessCapacity(state.id)
    state.generation += 1
    const generation = state.generation

    let persistedConfig: SessionConfigTarget | null = null
    if (this.options.loadSessionConfig) {
      try {
        persistedConfig = await this.options.loadSessionConfig(state.id)
      } catch {}
    }
    const effectiveDesired = mergeConfigTargets(persistedConfig, state.desiredConfig, desiredConfig)
    if (effectiveDesired) state.desiredConfig = effectiveDesired
    if (state.isCommander === undefined && this.options.resolveIsCommander) {
      try {
        state.isCommander = Boolean(await this.options.resolveIsCommander(state.id))
      } catch {}
    }

    const preset = resolveClaudeModePreset(effectiveDesired?.mode ?? state.selectedMode)
    state.selectedMode = preset.id
    state.autoApprovePermissions = preset.autoApprove
    if (effectiveDesired?.model) state.selectedModel = stripProviderPrefix(effectiveDesired.model)
    if (effectiveDesired?.thought_level) state.selectedEffort = effectiveDesired.thought_level

    let baselineMessages: Message[] = adapterMessages(state.adapter)
    if (this.options.loadMessages) {
      try {
        const persisted = await this.options.loadMessages(state.id)
        if (persisted.length > baselineMessages.length) baselineMessages = persisted
      } catch {}
    }
    if (baselineMessages.length > 0 && adapterMessages(state.adapter).length < baselineMessages.length) {
      hydrateMessages(state.adapter, baselineMessages)
    }
    state.adapter.turnIndex = Math.max(state.adapter.turnIndex, computeMaxTurnIndex(baselineMessages))

    state.externalId = externalId
    state.cwd = targetCwd
    const proc = this.spawnProcess(state, true, generation)
    state.process = proc

    try {
      await this.initializeProcess(proc)
      if (state.generation !== generation) {
        throw new Error("Session generation changed while loading")
      }
      const warnings: ConfigRestoreWarning[] = []
      if (effectiveDesired?.mode && !isKnownClaudeMode(effectiveDesired.mode)) {
        warnings.push({
          configId: "mode",
          desired: effectiveDesired.mode,
          actual: state.selectedMode,
          reason: "Requested Claude Code mode is unknown; fell back to default",
        })
      }
      state.selectedModel = state.selectedModel ?? this.defaultModelId()
      state.selectedEffort = state.selectedEffort ?? this.defaultEffortFor(state.selectedModel)
      state.configRestoreWarnings = warnings.length > 0 ? warnings : undefined
      state.status = "idle"
      state.lastError = undefined
      state.updatedAt = Date.now()
      state.lastActivityAt = state.updatedAt

      const config = this.buildSessionConfig(state)
      this.rememberConfig(config)
      this.emitBlocks(applySessionConfig(state.adapter, config), state)
    } catch (err) {
      if (state.generation === generation) {
        proc.kill()
        state.process = undefined
        state.status = "idle"
      }
      throw this.normalizeError(err, "Failed to restore Claude Code session")
    } finally {
      state.restoring = false
    }
  }

  // -------------------------------------------------------------------------
  // Event & ControlRequest handlers
  // -------------------------------------------------------------------------

  private handleEvent(sessionId: string, generation: number, event: Record<string, unknown>): void {
    const state = this.sessions.get(sessionId)
    if (!state || state.generation !== generation) return

    if (event.type === "system" && event.subtype === "init") {
      const realSessionId = asString(event.session_id)
      if (realSessionId) state.externalId = realSessionId
    }

    const blocks = claudeEventToSseBlocks(state.adapter, event)
    if (blocks.length > 0) {
      state.lastActivityAt = Date.now()
      this.emitBlocks(blocks, state)
    }

    if (event.type === "result") {
      this.handleTurnCompleted(state, event, generation)
    }
  }

  private async flushPendingPermissionModeSync(state: SessionState): Promise<void> {
    const pendingMode = state.pendingPermissionModeSync
    if (!pendingMode || !state.process?.alive) return
    state.pendingPermissionModeSync = undefined
    try {
      await state.process.controlRequest({ subtype: "set_permission_mode", mode: pendingMode }, CONTROL_TIMEOUT_MS)
    } catch (err) {
      state.pendingPermissionModeSync = pendingMode
      logger.warn({ err, sessionId: state.id, mode: pendingMode }, "failed to sync deferred Claude permission mode")
    }
  }

  private handleTurnCompleted(state: SessionState, resultEvent: Record<string, unknown>, generation: number): void {
    if (state.generation !== generation) return
    this.clearCancelTimer(state)

    const { outcome, errorMessage: errMsg } = mapResultToOutcome(resultEvent, state.adapter.permissionDenied)
    if (outcome === "failed" && errMsg) {
      this.failTurn(state, new Error(errMsg), generation)
      return
    }

    const stopQueue = outcome === "cancelled" || outcome === "interrupted" || outcome === "permission_denied"
    if (stopQueue) state.promptQueue.length = 0

    const canContinueQueue =
      !stopQueue &&
      state.promptQueue.length > 0 &&
      Boolean(state.process?.alive) &&
      !this.hasPendingInteractions(state.id)

    if (canContinueQueue) {
      const next = state.promptQueue.shift()
      if (next && state.process?.alive) {
        const flushBlocks = adapterFinishTurn(state.adapter, outcome, { emitIdle: false })
        this.emitBlocks(flushBlocks, state)
        const now = Date.now()
        state.status = "busy"
        state.lastOutcome = undefined
        state.lastError = undefined
        state.turnActive = true
        state.turnErrorEmitted = false
        state.updatedAt = now
        state.lastActivityAt = now
        beginQueuedTurn(state.adapter, next.turnIndex)
        const proc = state.process
        void this.flushPendingPermissionModeSync(state).finally(() => {
          if (state.generation !== generation || !proc.alive) return
          try {
            proc.sendUserMessage(next.message)
          } catch (err) {
            this.failTurn(state, err, generation)
          }
        })
        return
      }
    }

    state.status = "idle"
    state.turnActive = false
    state.lastOutcome = outcome
    state.updatedAt = Date.now()
    state.lastActivityAt = state.updatedAt
    if (state.pendingPermissionModeSync && state.process?.alive) {
      void this.flushPendingPermissionModeSync(state)
    }
    this.emitBlocks(adapterFinishTurn(state.adapter, outcome), state)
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
    logger.warn({ err, sessionId: state.id }, "Claude Code turn failed")
    this.emitBlocks(adapterFailTurn(state.adapter, msg), state)
  }

  private async handleControlRequest(
    sessionId: string,
    generation: number,
    requestId: string,
    request: Record<string, unknown>,
  ): Promise<Record<string, unknown> | undefined> {
    const state = this.sessions.get(sessionId)
    if (!state || state.generation !== generation) {
      return denyInteractionResult()
    }
    if (request.subtype !== "can_use_tool") return undefined

    const toolName = asString(request.tool_name) ?? "tool"
    const input = isRecord(request.input) ? request.input : {}

    if (toolName === "AskUserQuestion") {
      return this.handleAskUserQuestion(state, requestId, input)
    }

    const command = extractBashCommand(toolName, input)
    let blockedByBlacklistRule: string | undefined

    if (state.autoApprovePermissions) {
      const rules = await this.getCommandBlacklist()
      if (state.generation !== generation) return denyInteractionResult()
      const matchedRule = command ? findMatchingBlacklistRule(command, rules) : undefined
      if (!matchedRule) {
        logger.info({ sessionId: state.id, requestId, toolName }, "Auto-approved Claude Code tool in bypass mode")
        return { behavior: "allow", updatedInput: input }
      }
      blockedByBlacklistRule = matchedRule
      logger.warn(
        { sessionId: state.id, requestId, rule: matchedRule, command },
        "Blocked high-risk Claude Code command by blacklist in bypass mode; prompting user",
      )
    }

    const summary = summarizeToolRequest(toolName, input)
    const baseTitle = summary ? `Allow ${toolName}: ${summary}?` : `Allow ${toolName}?`
    const questionText = blockedByBlacklistRule
      ? `[高危命令拦截] 命中黑名单规则「${blockedByBlacklistRule}」— ${baseTitle}`
      : baseTitle

    const suggestions = Array.isArray(request.permission_suggestions) ? request.permission_suggestions : undefined
    const question: QuestionSpec = {
      question: questionText,
      header: "Permission",
      options: [
        { id: "accept", label: "允许一次", description: "仅批准本次工具调用", kind: "allow_once" },
        ...(suggestions?.length && !blockedByBlacklistRule
          ? [
              {
                id: "acceptForSession",
                label: "本会话始终允许",
                description: "本会话内同类操作不再询问",
                kind: "allow_always",
              },
            ]
          : []),
        { id: "decline", label: "拒绝", description: "拒绝本次操作，继续当前回合", kind: "reject_once" },
        { id: "cancel", label: "拒绝并停止", description: "拒绝本次操作并中断当前回合", kind: "reject_always" },
      ],
      multiple: false,
      ...(blockedByBlacklistRule ? { blacklistRule: blockedByBlacklistRule } : {}),
    }

    return this.awaitInteraction(
      state,
      requestId,
      "permission",
      {
        type: "tool",
        toolName,
        ...(command ? { command } : {}),
        input,
        ...(suggestions ? { permissionSuggestions: suggestions } : {}),
      },
      [question],
    )
  }

  private async handleAskUserQuestion(
    state: SessionState,
    requestId: string,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const rawQuestions = Array.isArray(input.questions) ? input.questions : []
    const questionTexts: string[] = []
    const questions: QuestionSpec[] = []

    for (const raw of rawQuestions) {
      if (!isRecord(raw)) continue
      const qText = asString(raw.question)
      if (!qText) continue
      questionTexts.push(qText)
      const options = Array.isArray(raw.options)
        ? raw.options.flatMap((opt) => {
            if (!isRecord(opt)) return []
            const label = asString(opt.label)
            if (!label) return []
            return [
              { id: label, label, ...(asString(opt.description) ? { description: asString(opt.description) } : {}) },
            ]
          })
        : []
      questions.push({
        question: qText,
        header: asString(raw.header) ?? "Question",
        options,
        multiple: raw.multiSelect === true || raw.multiple === true,
      })
    }

    if (questions.length === 0) {
      return { behavior: "allow", updatedInput: { ...input, answers: {} } }
    }

    return this.awaitInteraction(
      state,
      requestId,
      "question",
      { type: "askUserQuestion", input, questionTexts },
      questions,
    )
  }

  private awaitInteraction(
    state: SessionState,
    requestId: string,
    kind: "permission" | "question",
    meta: PendingKind,
    questions: QuestionSpec[],
  ): Promise<Record<string, unknown>> {
    const key = interactionKey(state.id, requestId)
    const started =
      kind === "permission"
        ? startPermission(state.adapter, key, questions[0])
        : startUserInputQuestions(state.adapter, key, questions)
    this.emitBlocks(started.blocks, state)
    const timeoutMs = this.options.permissionTimeoutMs ?? INTERACTIVE_PERMISSION_TIMEOUT_MS
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.resolveInteraction(key, denyInteractionResult(), "timeout", {
          outcome: { outcome: "selected", optionId: "decline" },
          decision: "timeout",
        })
      }, timeoutMs)
      this.pendingInteractions.set(key, {
        key,
        requestId,
        sessionId: state.id,
        kind,
        meta,
        questions,
        messageId: started.messageId,
        partId: started.partId,
        resolve,
        timer,
      })
    })
  }

  private resolveInteraction(
    key: string,
    result: Record<string, unknown>,
    resolution: PermissionResolution = "user",
    displayOutcome: Record<string, unknown> = result,
  ): void {
    const pending = this.pendingInteractions.get(key)
    if (!pending) return
    clearTimeout(pending.timer)
    this.pendingInteractions.delete(key)
    const state = this.sessions.get(pending.sessionId)
    if (state) {
      this.emitBlocks(finishPermission(state.adapter, key, displayOutcome, resolution, pending.kind), state)
      if (resolution === "user" && state.turnActive && !this.hasPendingInteractions(state.id)) {
        this.emit("session.status", { sessionID: state.id, status: { type: "busy" } }, state)
      }
    }
    pending.resolve(result)
  }

  private cancelPendingInteractions(sessionId: string, resolution: PermissionResolution = "aborted"): void {
    for (const [key, pending] of Array.from(this.pendingInteractions.entries())) {
      if (pending.sessionId !== sessionId) continue
      this.resolveInteraction(key, denyInteractionResult(), resolution, {
        outcome: { outcome: "cancelled" },
      })
    }
  }

  private hasPendingInteractions(sessionId: string): boolean {
    for (const pending of this.pendingInteractions.values()) {
      if (pending.sessionId === sessionId) return true
    }
    return false
  }

  private async autoApprovePendingForSession(sessionId: string): Promise<void> {
    const rules = await this.getCommandBlacklist()
    for (const [key, pending] of Array.from(this.pendingInteractions.entries())) {
      if (pending.sessionId !== sessionId || pending.kind !== "permission" || pending.meta.type !== "tool") continue
      if (pending.meta.command && findMatchingBlacklistRule(pending.meta.command, rules)) continue
      const rpcResult = { behavior: "allow", updatedInput: pending.meta.input }
      this.resolveInteraction(key, rpcResult, "user", {
        outcome: { outcome: "selected", optionId: "accept" },
        decision: "accept",
        autoApprovedByBypass: true,
      })
    }
  }

  private handleProcessExit(sessionId: string, generation: number, code: number | null): void {
    const state = this.sessions.get(sessionId)
    if (!state || state.generation !== generation) return
    state.promptQueue.length = 0
    this.cancelPendingInteractions(sessionId, "process_exit")
    this.clearCancelTimer(state)
    state.process = undefined
    const wasRestoring = state.restoring
    const msg = `Claude Code process exited (code ${code ?? "unknown"})`
    state.updatedAt = Date.now()
    state.lastActivityAt = state.updatedAt
    if (wasRestoring) return
    if (!state.turnActive) {
      state.status = "idle"
      return
    }
    state.status = "error"
    state.lastOutcome = "failed"
    state.lastError = msg
    state.turnActive = false
    if (state.turnErrorEmitted) return
    state.turnErrorEmitted = true
    this.emitBlocks(adapterFailTurn(state.adapter, msg), state)
  }

  // -------------------------------------------------------------------------
  // Config, eviction, persistence, helpers
  // -------------------------------------------------------------------------

  private buildSessionConfig(state: SessionState): SessionConfig {
    return buildClaudeSessionConfig(this.modelCatalog, {
      model: state.selectedModel,
      effort: state.selectedEffort,
      mode: state.selectedMode,
    })
  }

  private currentDesiredConfig(state: SessionState): SessionConfigTarget {
    return {
      ...(state.selectedModel ? { model: state.selectedModel } : {}),
      ...(state.selectedEffort ? { thought_level: state.selectedEffort } : {}),
      ...(state.selectedMode ? { mode: state.selectedMode } : {}),
    }
  }

  private defaultModelId(): string {
    return (this.modelCatalog.find((m) => m.value === "default") ?? this.modelCatalog[0])?.value ?? "default"
  }

  private defaultEffortFor(modelId?: string): string {
    const entry = modelId ? this.modelCatalog.find((m) => m.value === modelId) : this.modelCatalog[0]
    if (entry?.supportedEffortLevels?.includes("high")) return "high"
    return entry?.supportedEffortLevels?.[0] ?? "high"
  }

  private detectCliVersionBestEffort(): string | undefined {
    const binary = this.options.binary ?? process.env.FOURTH_SPARK_CLAUDE_BIN ?? "claude"
    try {
      const raw = execFileSync(binary, ["--version"], { stdio: "pipe", timeout: 2_000 }).toString().trim()
      return raw || undefined
    } catch {
      return undefined
    }
  }

  private rememberConfig(config: SessionConfig, cliVersion?: string): void {
    if (!config.configOptions.length) return
    const effectiveVersion = cliVersion ?? this.cachedCliVersion
    this.cachedConfig = config
    this.cachedConfigAt = Date.now()
    if (effectiveVersion) this.cachedCliVersion = effectiveVersion
    void writeClaudeConfigCache(config, this.options.configCachePath, {
      ...(effectiveVersion ? { cliVersion: effectiveVersion } : {}),
    })
  }

  private recordDesiredConfig(state: SessionState, configId: keyof SessionConfigTarget, value: string): void {
    state.desiredConfig = { ...(state.desiredConfig ?? {}), [configId]: value }
  }

  private clearConfigWarning(state: SessionState, configId: string): void {
    if (!state.configRestoreWarnings?.length) return
    const remaining = state.configRestoreWarnings.filter((w) => w.configId !== configId)
    state.configRestoreWarnings = remaining.length > 0 ? remaining : undefined
  }

  private async getCommandBlacklist(): Promise<readonly string[]> {
    if (!this.options.loadCommandBlacklist) return DEFAULT_ANTIGRAVITY_COMMAND_BLACKLIST
    try {
      return await this.options.loadCommandBlacklist()
    } catch {
      return DEFAULT_ANTIGRAVITY_COMMAND_BLACKLIST
    }
  }

  private isEvictable(state: SessionState): boolean {
    return (
      !state.turnActive &&
      !state.restoring &&
      !state.configSwitching &&
      state.pendingPersistCount === 0 &&
      state.status !== "busy" &&
      state.promptQueue.length === 0 &&
      !this.hasPendingInteractions(state.id)
    )
  }

  private async evictProcess(state: SessionState): Promise<void> {
    state.generation += 1
    this.clearCancelTimer(state)
    const proc = state.process
    state.process = undefined
    proc?.close()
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
      const evictable = Array.from(this.sessions.values())
        .filter((s) => s.id !== excludeSessionId && s.process?.alive && this.isEvictable(s))
        .sort((a, b) => a.lastActivityAt - b.lastActivityAt)
      const delegatedCandidate = evictable.find((s) => s.isDelegatedTask)
      if (delegatedCandidate) {
        await this.evictProcess(delegatedCandidate)
        continue
      }
      if (!this.allowLruEviction) {
        throw new RuntimeError(
          RUNTIME_ID,
          `Live Claude Code process limit reached (${this.maxLiveProcesses}). Close idle sessions to continue.`,
          429,
          "",
        )
      }
      if (evictable.length === 0) {
        throw new RuntimeError(
          RUNTIME_ID,
          `Live Claude Code process limit reached (${this.maxLiveProcesses}) and no idle session can be evicted.`,
          429,
          "",
        )
      }
      await this.evictProcess(evictable[0])
    }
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
      } catch {}
    }
  }

  private enqueuePersist(state: SessionState, block: string): void {
    const onSseBlock = this.options.onSseBlock
    if (!onSseBlock) return
    const parsed = parseSseBlock(block)
    if (!parsed || !PERSISTABLE_SSE_EVENTS.has(parsed.eventType)) return
    state.pendingPersistCount += 1
    state.persistChain = state.persistChain
      .then(() => onSseBlock(state.id, parsed.eventType, parsed.raw))
      .catch((err) => {
        logger.warn({ err, sessionId: state.id, eventType: parsed.eventType }, "claude-code db sync failed")
      })
      .finally(() => {
        state.pendingPersistCount = Math.max(0, state.pendingPersistCount - 1)
      })
  }

  private toSession(state: SessionState): Session {
    const usage = state.adapter.usage
    return {
      id: state.id,
      ...(state.title ? { title: state.title } : {}),
      directory: state.cwd,
      createdAt: new Date(state.createdAt).toISOString(),
      updatedAt: new Date(state.updatedAt).toISOString(),
      time: { created: state.createdAt, updated: state.updatedAt },
      ...(state.selectedModel
        ? {
            model: {
              providerID: RUNTIME_ID,
              modelID: state.selectedModel,
              ...(state.selectedEffort ? { variant: state.selectedEffort } : {}),
              mode: state.selectedMode,
            },
          }
        : {}),
      ...(state.adapter.costUsd !== undefined ? { cost: state.adapter.costUsd } : {}),
      ...(usage
        ? {
            tokens: {
              input: usage.input,
              output: usage.output,
              reasoning: 0,
              cache: { read: usage.cacheRead, write: usage.cacheWrite },
            },
          }
        : {}),
      mode: state.selectedMode,
      runtimeSessionId: state.externalId,
    }
  }

  private normalizeError(err: unknown, fallbackPrefix: string): RuntimeError {
    if (err instanceof RuntimeError) return err
    const msg = errorMessage(err)
    if (err instanceof ClaudeProcessError && msg.startsWith("Failed to start Claude Code CLI")) {
      return new RuntimeError(RUNTIME_ID, msg, 503, "")
    }
    if (/not logged in|authentication required|unauthorized|sign in|login required|invalid api key/i.test(msg)) {
      return new RuntimeError(
        RUNTIME_ID,
        "Claude Code CLI is not signed in. Run `claude auth login` or configure `ANTHROPIC_API_KEY` and retry.",
        401,
        msg,
      )
    }
    return new RuntimeError(RUNTIME_ID, `${fallbackPrefix}: ${msg}`, 500, msg)
  }
}

export { ClaudeCodeClient as StdioRuntimeClient }

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

// Text block MUST stay first: Claude CLI silently drops leading image blocks
function buildClaudeUserMessage(content: string, files?: PromptFile[]): Record<string, unknown> {
  const blocks: Array<Record<string, unknown>> = []
  const extraNotes: string[] = []
  const imageBlocks: Array<Record<string, unknown>> = []

  for (const file of files ?? []) {
    if (file.mime.startsWith("image/")) {
      const comma = file.url.indexOf(",")
      const data = comma >= 0 ? file.url.slice(comma + 1) : file.url
      imageBlocks.push({
        type: "image",
        source: { type: "base64", media_type: file.mime, data },
      })
    } else if (file.filename) {
      extraNotes.push(`[Attached file: ${file.filename} (${file.mime})]`)
    }
  }

  const combinedText = [content, ...extraNotes].filter((s) => s.length > 0).join("\n\n")
  const textContent = combinedText || (imageBlocks.length > 0 ? "请查看附带的图片" : "")
  blocks.push({ type: "text", text: textContent })
  blocks.push(...imageBlocks)

  return { role: "user", content: blocks }
}

function extractBashCommand(toolName: string, input: Record<string, unknown>): string | undefined {
  const lower = toolName.toLowerCase()
  if (lower !== "bash" && lower !== "run_command" && lower !== "shell") return undefined
  return asString(input.command)
}

function summarizeToolRequest(toolName: string, input: Record<string, unknown>): string | undefined {
  const cmd = asString(input.command)
  if (cmd) return cmd
  const filePath = asString(input.file_path) ?? asString(input.path)
  if (filePath) return filePath
  const url = asString(input.url)
  if (url) return url
  const pattern = asString(input.pattern)
  if (pattern) return pattern
  if (toolName.includes("mcp__")) return JSON.stringify(input).slice(0, 120)
  return undefined
}

function findMatchingBlacklistRule(command: string, rules: readonly string[]): string | undefined {
  for (const rule of rules) {
    const trimmed = rule.trim()
    if (!trimmed || trimmed.startsWith("#")) continue
    if (matchesCommandBlacklistRule(command, trimmed)) return trimmed
  }
  return undefined
}

function mapApprovalAnswerToDecision(
  chosen: string,
  options: Array<{ id?: string; label: string; kind?: string }>,
): "accept" | "acceptForSession" | "decline" | "cancel" {
  const normalized = chosen.trim()
  if (
    normalized === "accept" ||
    normalized === "acceptForSession" ||
    normalized === "decline" ||
    normalized === "cancel"
  ) {
    return normalized
  }
  const byLabel = options.find((opt) => opt.label === normalized || opt.id === normalized)
  if (
    byLabel?.id === "accept" ||
    byLabel?.id === "acceptForSession" ||
    byLabel?.id === "decline" ||
    byLabel?.id === "cancel"
  ) {
    return byLabel.id
  }
  if (byLabel?.kind === "allow_always") return "acceptForSession"
  if (byLabel?.kind === "allow_once") return "accept"
  if (byLabel?.kind === "reject_always") return "cancel"
  return "decline"
}

function denyInteractionResult(): Record<string, unknown> {
  return { behavior: "deny", message: "User denied permission", interrupt: false }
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

function interactionKey(sessionId: string, requestId: string): string {
  return `claude-req:${sessionId}:${requestId}`
}

function parseSseBlock(block: string): { eventType: string; raw: string } | null {
  const eventMatch = /^event:\s*(.+)$/m.exec(block)
  const dataMatch = /^data:\s*(.+)$/m.exec(block)
  if (!eventMatch || !dataMatch) return null
  return { eventType: eventMatch[1].trim(), raw: dataMatch[1].trim() }
}

function stripProviderPrefix(model: string): string {
  const slash = model.indexOf("/")
  return slash > 0 ? model.slice(slash + 1) : model
}

function deriveTitle(content: string): string {
  const firstLine = content.trim().split(/\r?\n/)[0] ?? ""
  return firstLine.length > 50 ? `${firstLine.slice(0, 50)}…` : firstLine
}

function resolvePositiveInt(explicit: number | undefined, envRaw: string | undefined, fallback: number): number {
  if (typeof explicit === "number" && Number.isInteger(explicit) && explicit > 0) return explicit
  if (envRaw) {
    const parsed = Number(envRaw)
    if (Number.isInteger(parsed) && parsed > 0) return parsed
  }
  return fallback
}

function resolveNonNegInt(explicit: number | undefined, envRaw: string | undefined, fallback: number): number {
  if (typeof explicit === "number" && Number.isInteger(explicit) && explicit >= 0) return explicit
  if (envRaw) {
    const parsed = Number(envRaw)
    if (Number.isInteger(parsed) && parsed >= 0) return parsed
  }
  return fallback
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export { CLAUDE_AUTO_APPROVE_MODE_ID, mergePersistedClaudeConfig }
