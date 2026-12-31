// ---------------------------------------------------------------------------
// RuntimeClient — the unified session operations interface routes depend on.
// One instance per repo. Implementations live under src/runtimes/<id>/client.ts.
// ---------------------------------------------------------------------------

import type {
  Agent,
  Message,
  PendingQuestion,
  PromptOpts,
  ProviderListResponse,
  Session,
  SessionConfig,
  SessionStatus,
  Todo,
} from "./runtime-types"

export type CreateSessionOpts = {
  agent?: string
  title?: string
  /** Working directory for runtimes that bind cwd at session creation. */
  cwd?: string
  /** True when the session belongs to a Commander agent or Commander Control Room,
   *  so MCP handshakes during session creation know to expose Commander tools
   *  even before the session row is persisted to the database. */
  isCommander?: boolean
  /** True when the session was spawned as a delegated sub-task worker; allows
   *  prioritized LRU eviction & post-completion idle process reaping without
   *  affecting human-interactive sessions. */
  isDelegatedTask?: boolean
}

export type SessionConfigTarget = {
  model?: string
  thought_level?: string
  mode?: string
}

export type LoadSessionOpts = {
  runtimeSessionId?: string
  cwd?: string
  desiredConfig?: SessionConfigTarget
}

export interface RuntimeClient {
  readonly directory: string
  /** False for human-driven-only runtimes that must never receive automatic
   *  continuation, retry, account-switching, or memory-extraction prompts. */
  readonly automationAllowed?: boolean
  /** True when the runtime persists its own SSE events directly on the server,
   *  so SSE proxy routes skip redundant syncSseEvent calls. */
  readonly selfPersistsEvents?: boolean
  withDirectory(directory: string): RuntimeClient

  listSessions(): Promise<Session[]>
  createSession(opts: CreateSessionOpts): Promise<Session>
  loadSession?(sessionId: string, opts: LoadSessionOpts): Promise<Session>
  /** True when the session currently has live in-memory/process state. Used by
   *  read-only routes to decide whether to query live runtime state or fall
   *  back to persisted DB data without spawning a new process. */
  hasLoadedSession?(sessionId: string): boolean
  /** Close the underlying CLI subprocess for a session if it is currently idle
   *  and safe to evict (keeping persisted DB state so future loadSession works). */
  closeIdleProcess?(sessionId: string): Promise<boolean>
  getSession(sessionId: string): Promise<Session>
  deleteSession(sessionId: string): Promise<void>
  getMessages(sessionId: string): Promise<Message[]>
  prompt(sessionId: string, content: string, opts?: PromptOpts): Promise<void>
  abort(sessionId: string): Promise<void>
  getTodos(sessionId: string): Promise<Todo[]>
  getSessionStatus(): Promise<Record<string, SessionStatus>>
  eventStream(signal?: AbortSignal): Promise<Response>
  listQuestions(): Promise<PendingQuestion[]>
  replyQuestion(requestID: string, answers: string[][]): Promise<void>
  rejectQuestion(requestID: string): Promise<void>
  listAgents(): Promise<Agent[]>
  getProviders(): Promise<ProviderListResponse>
  getDefaultConfig?(): SessionConfig | null
  discoverDefaultConfig?(): Promise<SessionConfig | null>
  getSessionConfig?(sessionId: string): Promise<SessionConfig>
  setConfigOption?(sessionId: string, configId: string, value: string): Promise<unknown>
  revert(sessionId: string, messageID: string, partID?: string): Promise<Session>
}
