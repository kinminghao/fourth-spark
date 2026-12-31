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
import { APP_VERSION } from "../../lib/config"
import { logger } from "../../middleware/logger"
import { DEFAULT_ANTIGRAVITY_COMMAND_BLACKLIST, matchesCommandBlacklistRule } from "../antigravity/blacklist"
import { CodexAppServerProcess, CodexRpcError, type JsonRpcId } from "./app-server-process"
import {
  buildCodexSessionConfig,
  CODEX_AUTO_APPROVE_MODE_ID,
  CODEX_CONFIG_CACHE_TTL_MS,
  CODEX_DEFAULT_MODE_ID,
  type CodexModelEntry,
  type CodexSandboxMode,
  isCodexConfigCacheFresh,
  isKnownCodexMode,
  mergePersistedCodexConfig,
  parseModelListResponse,
  readCodexConfigCacheEntry,
  resolveCodexModePreset,
  writeCodexConfigCache,
} from "./config-cache"
import {
  failTurn as adapterFailTurn,
  finishTurn as adapterFinishTurn,
  getMessages as adapterMessages,
  applySessionConfig,
  beginQueuedTurn,
  beginTurn,
  type CodexSessionState,
  computeMaxTurnIndex,
  createSessionState,
  enqueueUserMessage,
  finishPermission,
  hydrateMessages,
  mapTurnStatusToOutcome,
  mergeReplayedMessages,
  messageToSseBlocks,
  notificationToSseBlocks,
  type PermissionResolution,
  type QuestionSpec,
  replayThreadTurns,
  startPermission,
  startUserInputQuestions,
} from "./event-adapter"

const RUNTIME_ID = "codex"
const INITIALIZE_TIMEOUT_MS = 30_000
const MODEL_LIST_TIMEOUT_MS = 20_000
const THREAD_START_TIMEOUT_MS = 60_000
const THREAD_RESUME_TIMEOUT_MS = 60_000
const TURN_START_TIMEOUT_MS = 30_000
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

export type CodexSseSink = (sessionId: string, eventType: string, raw: string) => Promise<void> | void
export type CodexMessageLoader = (sessionId: string) => Promise<Message[]>
export type CodexMessagePruner = (sessionId: string, keepMessageIds: string[]) => Promise<void>
export type CodexTodoLoader = (sessionId: string) => Promise<Todo[]>
export type CodexConfigLoader = (sessionId: string) => Promise<SessionConfigTarget | null>

const DEFAULT_MAX_LIVE_PROCESSES = 20
const DEFAULT_MAX_CONCURRENT_TURNS = 10
const DEFAULT_MAX_QUEUED_PROMPTS = 20
const IDLE_REAP_INTERVAL_MIN_MS = 1_000
const IDLE_REAP_INTERVAL_MAX_MS = 30_000

export type CodexClientOptions = {
  onSseBlock?: CodexSseSink
  loadMessages?: CodexMessageLoader
  pruneMessages?: CodexMessagePruner
  loadTodos?: CodexTodoLoader
  loadSessionConfig?: CodexConfigLoader
  /** Maximum number of live app-server subprocesses per repo client (default: 20). */
  maxLiveProcesses?: number
  /** Maximum number of simultaneously executing turns per repo client (default: 10). */
  maxConcurrentTurns?: number
  /** Maximum number of queued prompts per busy session (default: 20). */
  maxQueuedPrompts?: number
  /** Idle TTL in ms before closing idle app-server processes (default: 0 / disabled). */
  idleTtlMs?: number
  /** Allow automatic LRU eviction of idle processes when maxLiveProcesses is reached. */
  allowLruEviction?: boolean
  /** Override disk path for caching discovered default config options. */
  configCachePath?: string
  /** TTL in ms before refreshing cached default config/models from live Codex CLI (default: 5 minutes). */
  configCacheTtlMs?: number
  /** Provide global high-risk command blacklist rules for bypass mode. */
  loadCommandBlacklist?: () => Promise<readonly string[]> | readonly string[]
  /** Optional HTTP MCP server descriptor injected via `-c mcp_servers.<name>.url=...`. */
  mcpServer?: {
    name: string
    urlForSession: (sessionId: string, opts?: { isCommander?: boolean }) => string
  }
  resolveIsCommander?: (sessionId: string) => Promise<boolean> | boolean
  /** Override binary/args (primarily for tests). */
  binary?: string
  args?: string[]
  /** Override approval/question timeout in ms (primarily for tests). */
  permissionTimeoutMs?: number
  /** Override cancel settle timeout before force-killing process (primarily for tests). */
  cancelSettleMs?: number
}

type PendingKind =
  | { type: "command"; command?: string; legacy?: boolean; proposedExecpolicyAmendment?: string[] }
  | { type: "fileChange"; legacy?: boolean }
  | { type: "permissions"; requestedPermissions: Record<string, unknown> }
  | { type: "userInput"; questionIds: string[] }

type PendingInteraction = {
  key: string
  requestId: JsonRpcId
  requestIdString: string
  sessionId: string
  kind: "permission" | "question"
  meta: PendingKind
  questions: QuestionSpec[]
  messageId: string
  partId: string
  itemId?: string
  resolve: (result: unknown) => void
  timer: ReturnType<typeof setTimeout>
}

type QueuedPrompt = {
  content: string
  files?: PromptFile[]
  input: Array<Record<string, unknown>>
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
  process?: CodexAppServerProcess
  generation: number
  isCommander?: boolean
  isDelegatedTask?: boolean
  status: "idle" | "busy" | "error"
  lastOutcome?: TurnOutcome
  lastError?: string
  turnActive: boolean
  activeTurnId?: string
  turnErrorEmitted: boolean
  restoring: boolean
  autoApprovePermissions: boolean
  selectedModel?: string
  selectedEffort?: string
  selectedMode: string
  desiredConfig?: SessionConfigTarget
  promptQueue: QueuedPrompt[]
  adapter: CodexSessionState
  configRestoreWarnings?: ConfigRestoreWarning[]
  cancelTimer?: ReturnType<typeof setTimeout>
  configSwitching?: boolean
  persistChain: Promise<void>
  pendingPersistCount: number
}

export class CodexClient implements RuntimeClient {
  readonly directory: string
  readonly automationAllowed = false
  private readonly options: CodexClientOptions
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
  private modelCatalog: CodexModelEntry[] = []
  private cachedConfig: SessionConfig | null = null
  private cachedConfigAt = 0
  private cachedCliVersion?: string
  private discoveringConfig: Promise<SessionConfig | null> | null = null

  constructor(directory: string, options: CodexClientOptions = {}) {
    this.directory = directory
    this.options = options
    this.maxLiveProcesses = resolvePositiveInt(
      options.maxLiveProcesses,
      process.env.FOURTH_SPARK_CODEX_MAX_PROCESSES,
      DEFAULT_MAX_LIVE_PROCESSES,
    )
    this.maxConcurrentTurns = resolvePositiveInt(
      options.maxConcurrentTurns,
      process.env.FOURTH_SPARK_CODEX_MAX_CONCURRENT_TURNS,
      DEFAULT_MAX_CONCURRENT_TURNS,
    )
    this.maxQueuedPrompts = resolvePositiveInt(
      options.maxQueuedPrompts,
      process.env.FOURTH_SPARK_CODEX_MAX_QUEUED_PROMPTS,
      DEFAULT_MAX_QUEUED_PROMPTS,
    )
    this.idleTtlMs = resolveNonNegInt(options.idleTtlMs, process.env.FOURTH_SPARK_CODEX_IDLE_TTL_MS, 0)
    this.allowLruEviction =
      options.allowLruEviction ?? (process.env.FOURTH_SPARK_CODEX_ALLOW_LRU_EVICTION === "1" || this.idleTtlMs > 0)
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
    const adapter = createSessionState(id)
    const defaultPreset = resolveCodexModePreset(CODEX_DEFAULT_MODE_ID)
    const state: SessionState = {
      id,
      externalId: "",
      title: opts.title,
      agent: opts.agent,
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
      adapter,
      persistChain: Promise.resolve(),
      pendingPersistCount: 0,
    }

    const proc = this.spawnProcess(id, cwd, state.generation, state.isCommander)
    state.process = proc
    this.sessions.set(id, state)

    try {
      await this.initializeProcess(proc)
      await this.refreshModelsBestEffort(proc)
      const result = await proc.request<Record<string, unknown>>(
        "thread/start",
        {
          cwd,
          approvalPolicy: defaultPreset.approvalPolicy,
          sandbox: defaultPreset.sandbox,
        },
        THREAD_START_TIMEOUT_MS,
      )
      const thread = isRecord(result?.thread) ? result.thread : undefined
      const externalId = asString(thread?.id)
      if (!externalId) {
        throw new Error("Codex thread/start did not return a thread id")
      }
      state.externalId = externalId
      state.selectedModel = asString(result?.model) ?? this.defaultModelId()
      state.selectedEffort = asString(result?.reasoningEffort) ?? this.defaultEffortFor(state.selectedModel)
      state.updatedAt = Date.now()
      state.lastActivityAt = state.updatedAt

      const config = this.buildSessionConfig(state)
      this.rememberConfig(config)
      applySessionConfig(state.adapter, config)
      return this.toSession(state)
    } catch (err) {
      proc.kill()
      this.sessions.delete(id)
      throw this.normalizeError(err, "Failed to create Codex session")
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

    const externalId = opts.runtimeSessionId ?? existing?.externalId
    if (!externalId) {
      throw new RuntimeError(RUNTIME_ID, `Session ${sessionId} has no Codex thread id to restore`, 409, "")
    }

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
      selectedMode: CODEX_DEFAULT_MODE_ID,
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
    if (!state) {
      throw new RuntimeError(RUNTIME_ID, `Session ${sessionId} not found`, 404, "")
    }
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
    if (proc?.alive && state.externalId) {
      try {
        await proc.request("thread/delete", { threadId: state.externalId }, 5_000)
      } catch {
        // best-effort cleanup
      }
    }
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
        "Codex session has a pending permission or question request; answer or dismiss it first",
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
      throw new RuntimeError(RUNTIME_ID, "Codex app-server process is not running", 503, "")
    }

    // Apply explicit per-prompt model/variant overrides if passed by callers
    if (opts?.model?.trim()) {
      const normalized = stripProviderPrefix(opts.model.trim())
      if (normalized) state.selectedModel = normalized
    }
    if (opts?.variant?.trim()) {
      state.selectedEffort = opts.variant.trim()
    }

    const input = buildUserInputBlocks(content, opts?.files)
    if (input.length === 0) {
      throw new RuntimeError(RUNTIME_ID, "Prompt must include text or at least one image attachment", 400, "")
    }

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
        input,
        turnIndex: queued.turnIndex,
        userMessageId: queued.userMessageId,
      })
      this.emitBlocks(queued.blocks, state)
      return
    }

    if (this.activeTurnCount >= this.maxConcurrentTurns) {
      throw new RuntimeError(RUNTIME_ID, `Too many concurrent Codex turns (limit ${this.maxConcurrentTurns})`, 429, "")
    }

    const started = beginTurn(state.adapter, content, opts?.files)
    state.status = "busy"
    state.lastOutcome = undefined
    state.lastError = undefined
    state.turnActive = true
    state.activeTurnId = undefined
    state.turnErrorEmitted = false
    this.emitBlocks(started.blocks, state)

    await this.dispatchTurnStart(state, proc, input, state.generation)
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
      state.activeTurnId = undefined
      return
    }

    const generation = state.generation
    const turnId = state.activeTurnId
    if (turnId) {
      try {
        await proc.request("turn/interrupt", { threadId: state.externalId, turnId }, 5_000)
      } catch (err) {
        logger.warn({ err, sessionId, turnId }, "Codex turn/interrupt failed; will fall back to process kill")
      }
    }

    // Fallback: if turn/completed does not arrive shortly after interrupt, force-kill process tree so UI unlocks cleanly.
    this.clearCancelTimer(state)
    state.cancelTimer = setTimeout(() => {
      state.cancelTimer = undefined
      if (state.generation !== generation || !state.turnActive) return
      logger.warn({ sessionId }, "Codex abort did not settle in time; terminating process")
      state.generation += 1
      proc.kill()
      state.process = undefined
      state.turnActive = false
      state.activeTurnId = undefined
      state.status = "idle"
      state.lastOutcome = "interrupted"
      state.lastError = "Codex app-server process force-terminated after cancel timeout"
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

  async revert(sessionId: string, messageID: string, _partID?: string): Promise<Session> {
    const state = this.sessions.get(sessionId)
    if (!state) {
      throw new RuntimeError(RUNTIME_ID, `Session ${sessionId} not found`, 404, "")
    }
    if (state.turnActive) {
      throw new RuntimeError(RUNTIME_ID, "Cannot revert while a Codex turn is in progress", 409, "")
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
      throw new RuntimeError(RUNTIME_ID, "Codex app-server process is not running", 503, "")
    }

    const messages = adapterMessages(state.adapter)
    const targetIdx = messages.findIndex((m) => m.id === messageID)
    if (targetIdx < 0) {
      throw new RuntimeError(RUNTIME_ID, `Message ${messageID} not found in session`, 404, "")
    }

    // Count user turns starting from targetIdx onwards (inclusive if target is user, or after target if assistant)
    const startIdx = messages[targetIdx].role === "user" ? targetIdx : targetIdx + 1
    let numTurns = 0
    for (let i = startIdx; i < messages.length; i++) {
      if (messages[i].role === "user") numTurns += 1
    }
    if (numTurns <= 0) numTurns = 1

    try {
      const res = await proc.request<Record<string, unknown>>(
        "thread/rollback",
        { threadId: state.externalId, numTurns },
        30_000,
      )
      const thread = isRecord(res?.thread) ? res.thread : undefined
      const rolledBack = thread ? replayThreadTurns(state.id, thread.turns) : messages.slice(0, startIdx)
      hydrateMessages(state.adapter, rolledBack)
      if (this.options.pruneMessages) {
        await state.persistChain.catch(() => {})
        await this.options.pruneMessages(
          state.id,
          rolledBack.map((m) => m.id),
        )
      }
      state.updatedAt = Date.now()
      state.lastActivityAt = state.updatedAt
      this.emit("session.updated", { id: state.id, sessionID: state.id, reverted: true }, state)
      return this.toSession(state)
    } catch (err) {
      throw this.normalizeError(err, "Failed to revert Codex session")
    }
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
      requestId: pending.requestIdString,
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

    if (pending.meta.type === "userInput") {
      const mapped: Record<string, { answers: string[] }> = {}
      for (let i = 0; i < pending.meta.questionIds.length; i++) {
        const qid = pending.meta.questionIds[i]
        const ans = Array.isArray(answers[i]) ? answers[i].filter((v): v is string => typeof v === "string") : []
        mapped[qid] = { answers: ans }
      }
      this.resolveInteraction(pending.key, { answers: mapped }, "user", { answers: mapped })
      return
    }

    const chosen = answers[0]?.[0] ?? ""
    if (
      pending.meta.type === "command" &&
      !pending.meta.legacy &&
      pending.meta.proposedExecpolicyAmendment?.length &&
      isExecpolicyAmendmentAnswer(chosen, pending.questions[0]?.options ?? [])
    ) {
      const amendment = pending.meta.proposedExecpolicyAmendment
      const rpcResult = {
        decision: {
          acceptWithExecpolicyAmendment: {
            execpolicy_amendment: amendment,
          },
        },
      }
      this.resolveInteraction(pending.key, rpcResult, "user", {
        outcome: { outcome: "selected", optionId: EXECPOLICY_AMENDMENT_OPTION_ID },
        decision: "acceptWithExecpolicyAmendment",
        execpolicyAmendment: amendment,
      })
      return
    }

    if (pending.meta.type === "command" || pending.meta.type === "fileChange") {
      const decision = mapApprovalAnswerToDecision(chosen, pending.questions[0]?.options ?? [])
      const state = this.sessions.get(pending.sessionId)
      if (state && (decision === "decline" || decision === "cancel")) {
        state.adapter.permissionDenied = true
      }
      const rpcResult = pending.meta.legacy ? { decision: mapLegacyDecision(decision) } : { decision }
      this.resolveInteraction(pending.key, rpcResult, "user", {
        outcome: { outcome: "selected", optionId: decision },
        decision,
      })
      return
    }

    if (pending.meta.type === "permissions") {
      const choice = mapPermissionProfileChoice(chosen, pending.questions[0]?.options ?? [])
      if (choice === "deny") {
        const state = this.sessions.get(pending.sessionId)
        if (state) state.adapter.permissionDenied = true
        const rpcResult = { permissions: {}, scope: "turn" }
        this.resolveInteraction(pending.key, rpcResult, "user", {
          outcome: { outcome: "selected", optionId: "deny" },
          decision: "decline",
        })
        return
      }
      const scope = choice === "session" ? "session" : "turn"
      const rpcResult = { permissions: pending.meta.requestedPermissions, scope }
      this.resolveInteraction(pending.key, rpcResult, "user", {
        outcome: { outcome: "selected", optionId: scope },
        decision: scope === "session" ? "acceptForSession" : "accept",
      })
    }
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
    const result = denyInteractionResult(pending.meta)
    const optionId = pending.meta.type === "permissions" ? "deny" : "decline"
    this.resolveInteraction(pending.key, result, "user", {
      outcome: { outcome: "selected", optionId },
      decision: "decline",
    })
  }

  async listAgents(): Promise<Agent[]> {
    return [{ id: "codex", name: "Codex" }]
  }

  async getProviders(): Promise<ProviderListResponse> {
    if (this.modelCatalog.length === 0) {
      await this.discoverDefaultConfig().catch(() => null)
    }
    const models: Record<string, { id: string; name?: string; status?: string }> = {}
    for (const m of this.modelCatalog) {
      models[m.id] = {
        id: m.id,
        name: m.displayName ?? m.id,
        status: "active",
      }
    }
    return {
      all: [
        {
          id: "openai",
          name: "OpenAI (Codex)",
          models,
        },
      ],
      connected: ["openai"],
    }
  }

  getDefaultConfig(): SessionConfig | null {
    return this.cachedConfig
  }

  async discoverDefaultConfig(): Promise<SessionConfig | null> {
    const ttlMs = this.options.configCacheTtlMs ?? CODEX_CONFIG_CACHE_TTL_MS
    const currentCliVersion = this.detectCliVersionBestEffort()
    const now = Date.now()

    if (
      this.cachedConfig &&
      this.cachedConfig.configOptions.length > 0 &&
      isCodexConfigCacheFresh(
        { config: this.cachedConfig, updatedAt: this.cachedConfigAt, cliVersion: this.cachedCliVersion },
        { now, ttlMs, currentCliVersion },
      )
    ) {
      return this.cachedConfig
    }

    const diskEntry = await readCodexConfigCacheEntry(this.options.configCachePath)
    if (diskEntry && isCodexConfigCacheFresh(diskEntry, { now, ttlMs, currentCliVersion })) {
      this.cachedConfig = diskEntry.config
      this.cachedConfigAt = diskEntry.updatedAt
      this.cachedCliVersion = diskEntry.cliVersion ?? currentCliVersion
      return diskEntry.config
    }

    if (this.discoveringConfig) return this.discoveringConfig

    this.discoveringConfig = (async () => {
      // Try live process first if any session is running
      for (const state of this.sessions.values()) {
        if (state.process?.alive) {
          await this.refreshModelsBestEffort(state.process)
          if (this.modelCatalog.length > 0) {
            const userDefaults = await this.readUserConfigDefaultsBestEffort(state.process)
            const cfg = buildCodexSessionConfig(this.modelCatalog, userDefaults)
            this.rememberConfig(cfg, currentCliVersion)
            return cfg
          }
        }
      }

      // Probe an ephemeral codex app-server for model/list + config/read
      const proc = new CodexAppServerProcess({
        cwd: this.directory,
        ...(this.options.binary ? { binary: this.options.binary } : {}),
        ...(this.options.args ? { args: this.options.args } : {}),
      })
      try {
        await proc.start()
        const detectedVersion = (await this.initializeProcess(proc)) ?? currentCliVersion
        await this.refreshModelsBestEffort(proc)
        if (this.modelCatalog.length > 0) {
          const userDefaults = await this.readUserConfigDefaultsBestEffort(proc)
          const cfg = buildCodexSessionConfig(this.modelCatalog, userDefaults)
          this.rememberConfig(cfg, detectedVersion)
          return cfg
        }
      } catch (err) {
        logger.debug({ err }, "Codex default config discovery failed")
      } finally {
        proc.close()
      }

      // Fall back to stale disk cache if live discovery failed
      if (diskEntry) {
        this.cachedConfig = diskEntry.config
        this.cachedConfigAt = diskEntry.updatedAt
        this.cachedCliVersion = diskEntry.cliVersion
        return diskEntry.config
      }
      return buildCodexSessionConfig([], {})
    })()

    try {
      return await this.discoveringConfig
    } finally {
      this.discoveringConfig = null
    }
  }

  async getSessionConfig(sessionId: string): Promise<SessionConfig> {
    const state = this.sessions.get(sessionId)
    if (!state) {
      throw new RuntimeError(RUNTIME_ID, `Session ${sessionId} not found`, 404, "")
    }
    const cfg = this.buildSessionConfig(state)
    return {
      ...cfg,
      ...(state.configRestoreWarnings?.length ? { configRestoreWarnings: state.configRestoreWarnings } : {}),
    }
  }

  async setConfigOption(sessionId: string, configId: string, value: string): Promise<SessionConfig> {
    const state = this.sessions.get(sessionId)
    if (!state) {
      throw new RuntimeError(RUNTIME_ID, `Session ${sessionId} not found`, 404, "")
    }
    const trimmed = value.trim()
    if (!trimmed) {
      throw new RuntimeError(RUNTIME_ID, `Config value for ${configId} must be non-empty`, 400, "")
    }

    // Switching to bypass mode is allowed even while busy, matching Antigravity
    if (configId === "mode" && trimmed === CODEX_AUTO_APPROVE_MODE_ID) {
      state.selectedMode = CODEX_AUTO_APPROVE_MODE_ID
      state.autoApprovePermissions = true
      this.recordDesiredConfig(state, "mode", CODEX_AUTO_APPROVE_MODE_ID)
      this.clearConfigWarning(state, "mode")
      state.updatedAt = Date.now()
      state.lastActivityAt = state.updatedAt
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
        state.selectedModel = stripProviderPrefix(trimmed)
        this.recordDesiredConfig(state, "model", state.selectedModel)
        const entry = this.modelCatalog.find((m) => m.id === state.selectedModel || m.model === state.selectedModel)
        if (
          entry?.supportedReasoningEfforts?.length &&
          state.selectedEffort &&
          !entry.supportedReasoningEfforts.some((e) => e.reasoningEffort === state.selectedEffort)
        ) {
          state.selectedEffort = entry.defaultReasoningEffort ?? entry.supportedReasoningEfforts[0]?.reasoningEffort
          if (state.selectedEffort) this.recordDesiredConfig(state, "thought_level", state.selectedEffort)
        }
      } else if (configId === "thought_level") {
        state.selectedEffort = trimmed
        this.recordDesiredConfig(state, "thought_level", trimmed)
      } else if (configId === "mode") {
        if (!isKnownCodexMode(trimmed)) {
          throw new RuntimeError(RUNTIME_ID, `Unknown Codex mode: ${trimmed}`, 400, "")
        }
        const preset = resolveCodexModePreset(trimmed)
        state.selectedMode = preset.id
        state.autoApprovePermissions = preset.autoApprove
        this.recordDesiredConfig(state, "mode", preset.id)
      } else {
        throw new RuntimeError(RUNTIME_ID, `Unsupported Codex config option: ${configId}`, 400, "")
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

  // -------------------------------------------------------------------------
  // Internal: process spawning, initialization, restore, turn dispatch
  // -------------------------------------------------------------------------

  private spawnProcess(
    sessionId: string,
    cwd: string,
    generation: number,
    isCommander?: boolean,
  ): CodexAppServerProcess {
    const args = this.options.args ? [...this.options.args] : ["app-server", "--stdio"]
    if (!this.options.args && this.options.mcpServer) {
      const url = this.options.mcpServer.urlForSession(sessionId, { isCommander })
      args.push("-c", `mcp_servers.${this.options.mcpServer.name}.url=${JSON.stringify(url)}`)
    }
    const proc = new CodexAppServerProcess({
      cwd,
      ...(this.options.binary ? { binary: this.options.binary } : {}),
      args,
      onNotification: (method, params) => this.handleNotification(sessionId, generation, method, params),
      onRequest: (method, params, id) => this.handleRequest(sessionId, generation, id, method, params),
      onExit: (code) => this.handleProcessExit(sessionId, generation, code),
    })
    return proc
  }

  private async initializeProcess(proc: CodexAppServerProcess): Promise<string | undefined> {
    if (!proc.alive) {
      await proc.start()
    }
    const res = await proc.request<Record<string, unknown>>(
      "initialize",
      {
        clientInfo: {
          name: "fourth-spark",
          title: "Fourth Spark",
          version: APP_VERSION,
        },
        capabilities: {
          experimentalApi: true,
        },
      },
      INITIALIZE_TIMEOUT_MS,
    )
    proc.notify("initialized", {})
    const userAgent = isRecord(res) ? asString(res.userAgent) : undefined
    const parsedVersion = extractCodexCliVersion(userAgent)
    if (parsedVersion) this.cachedCliVersion = parsedVersion
    return parsedVersion
  }

  private async refreshModelsBestEffort(proc: CodexAppServerProcess): Promise<void> {
    try {
      const collected: CodexModelEntry[] = []
      const seen = new Set<string>()
      let cursor: string | undefined

      for (let page = 0; page < 10; page++) {
        const params = cursor ? { cursor } : {}
        const res = await proc.request("model/list", params, MODEL_LIST_TIMEOUT_MS)
        for (const entry of parseModelListResponse(res)) {
          if (seen.has(entry.id)) continue
          seen.add(entry.id)
          collected.push(entry)
        }
        const nextCursor = isRecord(res) ? asString(res.nextCursor) : undefined
        if (!nextCursor || nextCursor === cursor) break
        cursor = nextCursor
      }

      if (collected.length > 0) {
        this.modelCatalog = collected
      }
    } catch (err) {
      logger.debug({ err }, "Codex model/list failed (non-fatal)")
    }
  }

  private async readUserConfigDefaultsBestEffort(
    proc: CodexAppServerProcess,
  ): Promise<{ model?: string; effort?: string }> {
    try {
      const res = await proc.request("config/read", {}, 10_000)
      const config = isRecord(res) && isRecord(res.config) ? res.config : undefined
      if (!config) return {}
      const model = asString(config.model)
      const effort = asString(config.model_reasoning_effort)
      return {
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
      }
    } catch {
      return {}
    }
  }

  private detectCliVersionBestEffort(): string | undefined {
    const binary = this.options.binary ?? process.env.FOURTH_SPARK_CODEX_BIN ?? "codex"
    try {
      const raw = execFileSync(binary, ["--version"], { stdio: "pipe", timeout: 2_000 }).toString().trim()
      return extractCodexCliVersion(raw) ?? (raw || undefined)
    } catch {
      return undefined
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

    const preset = resolveCodexModePreset(effectiveDesired?.mode ?? state.selectedMode)
    state.selectedMode = preset.id
    state.autoApprovePermissions = preset.autoApprove

    let baselineMessages: Message[] = adapterMessages(state.adapter)
    if (this.options.loadMessages) {
      try {
        const persisted = await this.options.loadMessages(state.id)
        if (persisted.length > baselineMessages.length) {
          baselineMessages = persisted
        }
      } catch {}
    }
    const baselineTurnIndex = Math.max(state.adapter.turnIndex, computeMaxTurnIndex(baselineMessages))
    if (baselineMessages.length > 0 && adapterMessages(state.adapter).length < baselineMessages.length) {
      hydrateMessages(state.adapter, baselineMessages)
    }

    const proc = this.spawnProcess(state.id, targetCwd, generation, state.isCommander)
    state.process = proc

    try {
      await this.initializeProcess(proc)
      await this.refreshModelsBestEffort(proc)
      const result = await proc.request<Record<string, unknown>>(
        "thread/resume",
        {
          threadId: externalId,
          cwd: targetCwd,
          approvalPolicy: preset.approvalPolicy,
          sandbox: preset.sandbox,
          ...(effectiveDesired?.model ? { model: stripProviderPrefix(effectiveDesired.model) } : {}),
        },
        THREAD_RESUME_TIMEOUT_MS,
      )
      if (state.generation !== generation) {
        throw new Error("Session generation changed while loading")
      }

      const thread = isRecord(result?.thread) ? result.thread : undefined
      const replayed = replayThreadTurns(state.id, thread?.turns)
      if (baselineMessages.length === 0) {
        hydrateMessages(state.adapter, replayed)
        state.adapter.turnIndex = Math.max(baselineTurnIndex, computeMaxTurnIndex(replayed))
        this.persistMessages(state, replayed)
      } else {
        const merged = mergeReplayedMessages(state.adapter.sessionShort, baselineMessages, replayed)
        hydrateMessages(state.adapter, merged.messages)
        state.adapter.turnIndex = Math.max(baselineTurnIndex, merged.maxTurnIndex)
        if (merged.changed.length > 0) this.persistMessages(state, merged.changed)
      }

      state.selectedModel =
        (effectiveDesired?.model ? stripProviderPrefix(effectiveDesired.model) : undefined) ??
        asString(result?.model) ??
        this.defaultModelId()
      state.selectedEffort =
        effectiveDesired?.thought_level ??
        asString(result?.reasoningEffort) ??
        this.defaultEffortFor(state.selectedModel)

      const warnings: ConfigRestoreWarning[] = []
      if (effectiveDesired?.mode && !isKnownCodexMode(effectiveDesired.mode)) {
        warnings.push({
          configId: "mode",
          desired: effectiveDesired.mode,
          actual: state.selectedMode,
          reason: "Requested Codex mode is unknown; fell back to default",
        })
      }
      state.configRestoreWarnings = warnings.length > 0 ? warnings : undefined
      state.status = "idle"
      state.lastError = undefined
      state.updatedAt = Date.now()
      state.lastActivityAt = state.updatedAt

      const threadName = asString(thread?.name)
      if (threadName && !state.title) state.title = threadName

      const config = this.buildSessionConfig(state)
      this.rememberConfig(config)
      this.emitBlocks(applySessionConfig(state.adapter, config), state)
    } catch (err) {
      if (state.generation === generation) {
        proc.kill()
        state.process = undefined
        state.status = "idle"
      }
      throw this.normalizeError(err, "Failed to restore Codex session")
    } finally {
      state.restoring = false
    }
  }

  private async dispatchTurnStart(
    state: SessionState,
    proc: CodexAppServerProcess,
    input: Array<Record<string, unknown>>,
    generation: number,
  ): Promise<void> {
    const preset = resolveCodexModePreset(state.selectedMode)
    const params: Record<string, unknown> = {
      threadId: state.externalId,
      input,
      cwd: state.cwd,
      approvalPolicy: preset.approvalPolicy,
      sandboxPolicy: toSandboxPolicy(preset.sandbox),
      ...(state.selectedModel ? { model: state.selectedModel } : {}),
      ...(state.selectedEffort ? { effort: state.selectedEffort } : {}),
    }

    try {
      const res = await proc.request<Record<string, unknown>>("turn/start", params, TURN_START_TIMEOUT_MS)
      if (state.generation !== generation) return
      const turn = isRecord(res?.turn) ? res.turn : undefined
      const turnId = asString(turn?.id)
      if (turnId) state.activeTurnId = turnId
    } catch (err) {
      this.failTurn(state, this.normalizeError(err, "Failed to start Codex turn"), generation)
    }
  }

  // -------------------------------------------------------------------------
  // Notification & ServerRequest handlers
  // -------------------------------------------------------------------------

  private handleNotification(sessionId: string, generation: number, method: string, params: unknown): void {
    const state = this.sessions.get(sessionId)
    if (!state || state.generation !== generation) return
    const rec = isRecord(params) ? params : {}

    if (method === "turn/started") {
      const turn = isRecord(rec.turn) ? rec.turn : undefined
      const turnId = asString(turn?.id)
      if (turnId) state.activeTurnId = turnId
      state.turnActive = true
      state.status = "busy"
      state.lastActivityAt = Date.now()
      return
    }

    if (method === "turn/completed") {
      const turn = isRecord(rec.turn) ? rec.turn : undefined
      const turnStatus = asString(turn?.status)
      const turnError = isRecord(turn?.error) ? asString(turn.error.message) : undefined
      this.handleTurnCompleted(state, turnStatus, turnError, generation)
      return
    }

    if (method === "error") {
      const willRetry = rec.willRetry === true
      const errObj = isRecord(rec.error) ? rec.error : undefined
      const message = asString(errObj?.message) ?? asString(rec.message) ?? "Codex runtime error"
      if (!willRetry) {
        this.failTurn(state, new Error(message), generation)
      }
      return
    }

    const blocks = notificationToSseBlocks(state.adapter, method, params)
    if (blocks.length > 0) {
      state.lastActivityAt = Date.now()
      this.emitBlocks(blocks, state)
    }
  }

  private handleTurnCompleted(
    state: SessionState,
    turnStatus: string | undefined,
    turnError: string | undefined,
    generation: number,
  ): void {
    if (state.generation !== generation) return
    this.clearCancelTimer(state)
    state.activeTurnId = undefined

    if (turnStatus === "failed" && turnError) {
      this.failTurn(state, new Error(turnError), generation)
      return
    }

    const outcome = mapTurnStatusToOutcome(turnStatus, state.adapter.permissionDenied)
    const stopQueue = outcome === "cancelled" || outcome === "interrupted" || outcome === "permission_denied"
    if (stopQueue) {
      state.promptQueue.length = 0
    }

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
        void this.dispatchTurnStart(state, state.process, next.input, generation)
        return
      }
    }

    state.status = "idle"
    state.turnActive = false
    state.lastOutcome = outcome
    state.updatedAt = Date.now()
    state.lastActivityAt = state.updatedAt
    this.emitBlocks(adapterFinishTurn(state.adapter, outcome), state)
  }

  private failTurn(state: SessionState, err: unknown, generation: number): void {
    if (state.generation !== generation) return
    this.clearCancelTimer(state)
    state.promptQueue.length = 0
    state.activeTurnId = undefined
    const msg = errorMessage(err)
    state.status = "error"
    state.lastOutcome = "failed"
    state.lastError = msg
    state.turnActive = false
    state.updatedAt = Date.now()
    state.lastActivityAt = state.updatedAt
    if (state.turnErrorEmitted) return
    state.turnErrorEmitted = true
    logger.warn({ err, sessionId: state.id }, "Codex turn failed")
    this.emitBlocks(adapterFailTurn(state.adapter, msg), state)
  }

  private async handleRequest(
    sessionId: string,
    generation: number,
    requestId: JsonRpcId,
    method: string,
    params: unknown,
  ): Promise<unknown> {
    const state = this.sessions.get(sessionId)
    if (!state || state.generation !== generation) {
      return defaultCancelForMethod(method)
    }
    const rec = isRecord(params) ? params : {}

    if (method === "item/commandExecution/requestApproval" || method === "execCommandApproval") {
      return this.handleCommandApproval(state, generation, requestId, rec, method === "execCommandApproval")
    }
    if (method === "item/fileChange/requestApproval" || method === "applyPatchApproval") {
      return this.handleFileChangeApproval(state, generation, requestId, rec, method === "applyPatchApproval")
    }
    if (method === "item/permissions/requestApproval") {
      return this.handlePermissionsApproval(state, generation, requestId, rec)
    }
    if (method === "mcpServer/elicitation/request") {
      if (state.autoApprovePermissions) {
        const schema = isRecord(rec.requestedSchema) ? rec.requestedSchema : undefined
        const props = schema && isRecord(schema.properties) ? Object.keys(schema.properties) : []
        if (props.length === 0) {
          logger.info(
            { sessionId: state.id, requestId: String(requestId), serverName: asString(rec.serverName) },
            "Auto-accepted Codex MCP elicitation in bypass mode",
          )
          return { action: "accept", content: {} }
        }
      }
      return { action: "decline" }
    }
    if (method === "item/tool/requestUserInput") {
      return this.handleUserInputRequest(state, generation, requestId, rec)
    }
    return undefined
  }

  private async handleCommandApproval(
    state: SessionState,
    generation: number,
    requestId: JsonRpcId,
    rec: Record<string, unknown>,
    legacy: boolean,
  ): Promise<unknown> {
    const command = extractCommandFromApprovalParams(rec)
    const reason = asString(rec.reason)
    let blockedByBlacklistRule: string | undefined

    if (state.autoApprovePermissions) {
      const rules = await this.getCommandBlacklist()
      if (state.generation !== generation) return { decision: legacy ? "abort" : "cancel" }
      const matchedRule = command ? findMatchingBlacklistRule(command, rules) : undefined
      if (!matchedRule) {
        logger.info(
          { sessionId: state.id, requestId: String(requestId), command },
          "Auto-approved Codex command in bypass mode",
        )
        return { decision: legacy ? "approved" : "accept" }
      }
      blockedByBlacklistRule = matchedRule
      logger.warn(
        { sessionId: state.id, requestId: String(requestId), rule: matchedRule, command },
        "Blocked high-risk Codex command by blacklist in bypass mode; prompting user",
      )
    }

    const baseTitle = command ? `Allow command: ${command}?` : "Allow command execution?"
    const questionText = blockedByBlacklistRule
      ? `[高危命令拦截] 命中黑名单规则「${blockedByBlacklistRule}」— ${baseTitle}`
      : reason
        ? `${baseTitle}\n${reason}`
        : baseTitle

    const proposedAmendment =
      !blockedByBlacklistRule && !legacy ? extractExecpolicyAmendment(rec.proposedExecpolicyAmendment) : undefined
    const options: QuestionSpec["options"] = [
      { id: "accept", label: "允许一次", description: "仅批准本次命令执行", kind: "allow_once" },
      ...(proposedAmendment
        ? [
            {
              id: EXECPOLICY_AMENDMENT_OPTION_ID,
              label: EXECPOLICY_AMENDMENT_OPTION_LABEL,
              description: `写入 Codex execpolicy：${proposedAmendment.join(" ")}`,
              kind: "allow_always",
            },
          ]
        : []),
      {
        id: "acceptForSession",
        label: "本会话始终允许",
        description: "本会话内同类命令不再询问",
        kind: "allow_always",
      },
      { id: "decline", label: "拒绝", description: "拒绝该命令，继续当前回合", kind: "reject_once" },
      { id: "cancel", label: "拒绝并停止", description: "拒绝该命令并中断当前回合", kind: "reject_always" },
    ]

    const question: QuestionSpec = {
      question: questionText,
      header: "Permission",
      options,
      multiple: false,
      ...(blockedByBlacklistRule ? { blacklistRule: blockedByBlacklistRule } : {}),
    }

    return this.awaitInteraction(
      state,
      requestId,
      "permission",
      {
        type: "command",
        command,
        legacy,
        ...(proposedAmendment ? { proposedExecpolicyAmendment: proposedAmendment } : {}),
      },
      [question],
      asString(rec.itemId),
    )
  }

  private async handleFileChangeApproval(
    state: SessionState,
    generation: number,
    requestId: JsonRpcId,
    rec: Record<string, unknown>,
    legacy: boolean,
  ): Promise<unknown> {
    if (state.autoApprovePermissions) {
      if (state.generation !== generation) return { decision: legacy ? "abort" : "cancel" }
      logger.info(
        { sessionId: state.id, requestId: String(requestId) },
        "Auto-approved Codex file change in bypass mode",
      )
      return { decision: legacy ? "approved" : "accept" }
    }

    const grantRoot = asString(rec.grantRoot)
    const reason = asString(rec.reason)
    const target = grantRoot ? `file changes under ${grantRoot}` : "file changes"
    const questionText = reason ? `Allow ${target}?\n${reason}` : `Allow ${target}?`

    const question: QuestionSpec = {
      question: questionText,
      header: "Permission",
      options: [
        { id: "accept", label: "允许一次", description: "批准本次文件修改", kind: "allow_once" },
        {
          id: "acceptForSession",
          label: "本会话始终允许",
          description: "本会话内后续同类修改不再询问",
          kind: "allow_always",
        },
        { id: "decline", label: "拒绝", description: "拒绝本次修改，继续当前回合", kind: "reject_once" },
        { id: "cancel", label: "拒绝并停止", description: "拒绝本次修改并中断当前回合", kind: "reject_always" },
      ],
      multiple: false,
    }

    return this.awaitInteraction(
      state,
      requestId,
      "permission",
      { type: "fileChange", legacy },
      [question],
      asString(rec.itemId),
    )
  }

  private async handlePermissionsApproval(
    state: SessionState,
    generation: number,
    requestId: JsonRpcId,
    rec: Record<string, unknown>,
  ): Promise<unknown> {
    const requestedPermissions = isRecord(rec.permissions) ? rec.permissions : {}
    if (state.autoApprovePermissions) {
      if (state.generation !== generation) return { permissions: {}, scope: "turn" }
      logger.info(
        { sessionId: state.id, requestId: String(requestId) },
        "Auto-granted Codex permissions in bypass mode",
      )
      return { permissions: requestedPermissions, scope: "turn" }
    }

    const reason = asString(rec.reason)
    const summary = JSON.stringify(requestedPermissions)
    const questionText = reason
      ? `Grant additional permissions?\n${reason}\n${summary}`
      : `Grant additional permissions: ${summary}?`

    const question: QuestionSpec = {
      question: questionText,
      header: "Permission",
      options: [
        { id: "turn", label: "本回合允许", description: "仅在当前回合授予权限", kind: "allow_once" },
        { id: "session", label: "本会话允许", description: "在整个会话期间授予权限", kind: "allow_always" },
        { id: "deny", label: "拒绝", description: "不授予额外权限", kind: "reject_once" },
      ],
      multiple: false,
    }

    return this.awaitInteraction(
      state,
      requestId,
      "permission",
      { type: "permissions", requestedPermissions },
      [question],
      asString(rec.itemId),
    )
  }

  private async handleUserInputRequest(
    state: SessionState,
    _generation: number,
    requestId: JsonRpcId,
    rec: Record<string, unknown>,
  ): Promise<unknown> {
    const rawQuestions = Array.isArray(rec.questions) ? rec.questions : []
    const questionIds: string[] = []
    const questions: QuestionSpec[] = []
    for (let i = 0; i < rawQuestions.length; i++) {
      const q = rawQuestions[i]
      if (!isRecord(q)) continue
      const qid = asString(q.id) ?? `q-${i + 1}`
      questionIds.push(qid)
      const options = Array.isArray(q.options)
        ? q.options.flatMap((opt) => {
            if (!isRecord(opt)) return []
            const label = asString(opt.label)
            if (!label) return []
            return [
              { id: label, label, ...(asString(opt.description) ? { description: asString(opt.description) } : {}) },
            ]
          })
        : []
      questions.push({
        question: asString(q.question) ?? "Please provide input",
        header: asString(q.header) ?? "Question",
        options,
        multiple: false,
      })
    }

    if (questions.length === 0) {
      return { answers: {} }
    }

    return this.awaitInteraction(
      state,
      requestId,
      "question",
      { type: "userInput", questionIds },
      questions,
      asString(rec.itemId),
    )
  }

  private awaitInteraction(
    state: SessionState,
    requestId: JsonRpcId,
    kind: "permission" | "question",
    meta: PendingKind,
    questions: QuestionSpec[],
    itemId?: string,
  ): Promise<unknown> {
    const key = interactionKey(state.id, String(requestId))
    const started =
      kind === "permission"
        ? startPermission(state.adapter, key, questions[0])
        : startUserInputQuestions(state.adapter, key, questions)
    this.emitBlocks(started.blocks, state)
    const timeoutMs = this.options.permissionTimeoutMs ?? INTERACTIVE_PERMISSION_TIMEOUT_MS
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const optionId = meta.type === "permissions" ? "deny" : "decline"
        this.resolveInteraction(key, denyInteractionResult(meta), "timeout", {
          outcome: { outcome: "selected", optionId },
          decision: "timeout",
        })
      }, timeoutMs)
      this.pendingInteractions.set(key, {
        key,
        requestId,
        requestIdString: String(requestId),
        sessionId: state.id,
        kind,
        meta,
        questions,
        messageId: started.messageId,
        partId: started.partId,
        itemId,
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
      this.resolveInteraction(key, denyInteractionResult(pending.meta), resolution, {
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
      if (pending.sessionId !== sessionId || pending.kind !== "permission") continue
      if (pending.meta.type === "command") {
        if (pending.meta.command && findMatchingBlacklistRule(pending.meta.command, rules)) continue
        const rpcResult = { decision: pending.meta.legacy ? "approved" : "accept" }
        this.resolveInteraction(key, rpcResult, "user", {
          outcome: { outcome: "selected", optionId: "accept" },
          ...rpcResult,
          autoApprovedByBypass: true,
        })
      } else if (pending.meta.type === "fileChange") {
        const rpcResult = { decision: pending.meta.legacy ? "approved" : "accept" }
        this.resolveInteraction(key, rpcResult, "user", {
          outcome: { outcome: "selected", optionId: "accept" },
          ...rpcResult,
          autoApprovedByBypass: true,
        })
      } else if (pending.meta.type === "permissions") {
        const rpcResult = { permissions: pending.meta.requestedPermissions, scope: "turn" }
        this.resolveInteraction(key, rpcResult, "user", {
          outcome: { outcome: "selected", optionId: "turn" },
          decision: "accept",
          autoApprovedByBypass: true,
        })
      }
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
    const msg = `Codex app-server process exited (code ${code ?? "unknown"})`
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
    state.activeTurnId = undefined
    if (state.turnErrorEmitted) return
    state.turnErrorEmitted = true
    this.emitBlocks(adapterFailTurn(state.adapter, msg), state)
  }

  // -------------------------------------------------------------------------
  // Internal: config, eviction, persistence, helpers
  // -------------------------------------------------------------------------

  private buildSessionConfig(state: SessionState): SessionConfig {
    return buildCodexSessionConfig(this.modelCatalog, {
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

  private defaultModelId(): string | undefined {
    return (this.modelCatalog.find((m) => m.isDefault) ?? this.modelCatalog[0])?.id
  }

  private defaultEffortFor(modelId?: string): string | undefined {
    const entry = modelId
      ? this.modelCatalog.find((m) => m.id === modelId || m.model === modelId)
      : (this.modelCatalog.find((m) => m.isDefault) ?? this.modelCatalog[0])
    return entry?.defaultReasoningEffort ?? "medium"
  }

  private rememberConfig(config: SessionConfig, cliVersion?: string): void {
    if (!config.configOptions.length) return
    const effectiveVersion = cliVersion ?? this.cachedCliVersion
    this.cachedConfig = config
    this.cachedConfigAt = Date.now()
    if (effectiveVersion) this.cachedCliVersion = effectiveVersion
    void writeCodexConfigCache(config, this.options.configCachePath, {
      ...(effectiveVersion ? { cliVersion: effectiveVersion } : {}),
    })
  }

  private async getCommandBlacklist(): Promise<readonly string[]> {
    if (!this.options.loadCommandBlacklist) return DEFAULT_ANTIGRAVITY_COMMAND_BLACKLIST
    try {
      return await this.options.loadCommandBlacklist()
    } catch {
      return DEFAULT_ANTIGRAVITY_COMMAND_BLACKLIST
    }
  }

  private recordDesiredConfig(state: SessionState, configId: keyof SessionConfigTarget, value: string): void {
    state.desiredConfig = { ...(state.desiredConfig ?? {}), [configId]: value }
  }

  private clearConfigWarning(state: SessionState, configId: string): void {
    if (!state.configRestoreWarnings?.length) return
    const remaining = state.configRestoreWarnings.filter((w) => w.configId !== configId)
    state.configRestoreWarnings = remaining.length > 0 ? remaining : undefined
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
          `Live Codex process limit reached (${this.maxLiveProcesses}). Close idle sessions to continue.`,
          429,
          "",
        )
      }
      if (evictable.length === 0) {
        throw new RuntimeError(
          RUNTIME_ID,
          `Live Codex process limit reached (${this.maxLiveProcesses}) and no idle session can be evicted.`,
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

  private persistMessages(state: SessionState, messages: readonly Message[]): void {
    if (!this.options.onSseBlock) return
    for (const message of messages) {
      for (const block of messageToSseBlocks(state.adapter, message)) {
        this.enqueuePersist(state, block)
      }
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
        logger.warn({ err, sessionId: state.id, eventType: parsed.eventType }, "codex db sync failed")
      })
      .finally(() => {
        state.pendingPersistCount = Math.max(0, state.pendingPersistCount - 1)
      })
  }

  private toSession(state: SessionState): Session {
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
      mode: state.selectedMode,
      ...(state.externalId ? { runtimeSessionId: state.externalId } : {}),
    }
  }

  private normalizeError(err: unknown, fallbackPrefix: string): RuntimeError {
    if (err instanceof RuntimeError) return err
    const msg = errorMessage(err)
    if (err instanceof CodexRpcError && msg.startsWith("Failed to start Codex CLI")) {
      return new RuntimeError(RUNTIME_ID, msg, 503, "")
    }
    if (/authentication required|not logged in|unauthorized|sign in|missing.*api.?key|login required/i.test(msg)) {
      return new RuntimeError(
        RUNTIME_ID,
        "Codex CLI is not signed in. Run `codex login` or configure `OPENAI_API_KEY` and retry.",
        401,
        msg,
      )
    }
    return new RuntimeError(RUNTIME_ID, `${fallbackPrefix}: ${msg}`, 500, msg)
  }
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

const EXECPOLICY_AMENDMENT_OPTION_ID = "acceptWithExecpolicyAmendment"
const EXECPOLICY_AMENDMENT_OPTION_LABEL = "永久允许此类命令"

function extractExecpolicyAmendment(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items = value.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
  return items.length > 0 ? items : undefined
}

function isExecpolicyAmendmentAnswer(
  chosen: string,
  options: Array<{ id?: string; label: string; kind?: string }>,
): boolean {
  const normalized = chosen.trim()
  if (normalized === EXECPOLICY_AMENDMENT_OPTION_ID || normalized === EXECPOLICY_AMENDMENT_OPTION_LABEL) {
    return true
  }
  const byLabel = options.find((opt) => opt.label === normalized || opt.id === normalized)
  return byLabel?.id === EXECPOLICY_AMENDMENT_OPTION_ID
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

function toSandboxPolicy(sandbox: CodexSandboxMode): Record<string, unknown> {
  switch (sandbox) {
    case "read-only":
      return { type: "readOnly" }
    case "danger-full-access":
      return { type: "dangerFullAccess" }
    default:
      return { type: "workspaceWrite" }
  }
}

function buildUserInputBlocks(content: string, files?: PromptFile[]): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = []
  const extraNotes: string[] = []

  for (const file of files ?? []) {
    if (file.mime.startsWith("image/")) {
      blocks.push({ type: "image", url: file.url })
    } else if (file.filename) {
      extraNotes.push(`[Attached file: ${file.filename} (${file.mime})]`)
    }
  }

  const combinedText = [content, ...extraNotes].filter((s) => s.length > 0).join("\n\n")
  if (combinedText.length > 0) {
    blocks.unshift({ type: "text", text: combinedText })
  }
  return blocks
}

function extractCommandFromApprovalParams(rec: Record<string, unknown>): string | undefined {
  const direct = asString(rec.command)
  if (direct) return direct
  if (Array.isArray(rec.command)) {
    const joined = rec.command
      .filter((x): x is string => typeof x === "string")
      .join(" ")
      .trim()
    if (joined) return joined
  }
  if (Array.isArray(rec.commandActions)) {
    for (const action of rec.commandActions) {
      if (isRecord(action) && asString(action.command)) return asString(action.command)
    }
  }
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

function mapLegacyDecision(decision: "accept" | "acceptForSession" | "decline" | "cancel"): string {
  switch (decision) {
    case "accept":
      return "approved"
    case "acceptForSession":
      return "approved_for_session"
    case "cancel":
      return "abort"
    default:
      return "denied"
  }
}

function mapPermissionProfileChoice(
  chosen: string,
  options: Array<{ id?: string; label: string; kind?: string }>,
): "turn" | "session" | "deny" {
  const normalized = chosen.trim()
  if (normalized === "turn" || normalized === "session" || normalized === "deny") return normalized
  const byLabel = options.find((opt) => opt.label === normalized || opt.id === normalized)
  if (byLabel?.id === "turn" || byLabel?.id === "session" || byLabel?.id === "deny") return byLabel.id
  if (byLabel?.kind === "allow_always") return "session"
  if (byLabel?.kind === "allow_once") return "turn"
  return "deny"
}

function denyInteractionResult(meta: PendingKind): Record<string, unknown> {
  if (meta.type === "userInput") return { answers: {} }
  if (meta.type === "permissions") return { permissions: {}, scope: "turn" }
  return { decision: meta.legacy ? "denied" : "decline" }
}

function defaultCancelForMethod(method: string): Record<string, unknown> | undefined {
  if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
    return { decision: "cancel" }
  }
  if (method === "execCommandApproval" || method === "applyPatchApproval") {
    return { decision: "abort" }
  }
  if (method === "item/permissions/requestApproval") {
    return { permissions: {}, scope: "turn" }
  }
  if (method === "item/tool/requestUserInput") {
    return { answers: {} }
  }
  return undefined
}

function interactionKey(sessionId: string, requestId: string): string {
  return `codex-req:${sessionId}:${requestId}`
}

function parseSseBlock(block: string): { eventType: string; raw: string } | null {
  const eventMatch = /^event:\s*(.+)$/m.exec(block)
  const dataMatch = /^data:\s*(.+)$/m.exec(block)
  if (!eventMatch || !dataMatch) return null
  return { eventType: eventMatch[1].trim(), raw: dataMatch[1].trim() }
}

function extractCodexCliVersion(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  // Matches "codex-cli 0.180.0" or "fourth-spark/0.180.0 (...)"
  const cliMatch = /\bcodex-cli\s+([^\s)]+)/i.exec(raw)
  if (cliMatch?.[1]) return cliMatch[1]
  const uaMatch = /fourth-spark\/([^\s(]+)/i.exec(raw)
  if (uaMatch?.[1]) return uaMatch[1]
  return undefined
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

export { CODEX_AUTO_APPROVE_MODE_ID, mergePersistedCodexConfig }
