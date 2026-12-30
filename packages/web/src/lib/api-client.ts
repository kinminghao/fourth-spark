/*
 * API client for the Fourth Spark backend.
 *
 * In browser: paths like "/api/…" are proxied by Vite to the backend.
 * In Capacitor: getApiBaseUrl() prepends the remote server address.
 *
 * All session/agent calls are scoped to a repo via /api/repos/:repoId/*.
 */

import { getApiBaseUrl } from "./config"

export type SessionStatusValue = "idle" | "busy" | "retry" | "error"

export type TurnOutcome =
  | "completed"
  | "truncated"
  | "cancelled"
  | "interrupted"
  | "failed"
  | "permission_denied"
  | "unknown"

export interface RuntimeCapabilities {
  todo: boolean
  revert: boolean
  subSessions: boolean
  models: boolean
  mcp: boolean
  customAgents: boolean
  multiSession: boolean
  questions: boolean
  permission: boolean
  systemPrompt: boolean
  automation: boolean
  instructionFile: boolean
  attachments?: boolean
  queueing?: boolean
  sessionConfig?: boolean
  costTracking?: boolean
  issueContext?: boolean
}

export interface RuntimeInfo {
  id: string
  name: string
  shortLabel?: string
  description?: string
  installUrl?: string
  minVersion?: string
  capabilities: RuntimeCapabilities
  installed?: boolean
  version?: string
  versionSupported?: boolean
  versionWarning?: string
  enabled?: boolean
  userDisabled?: boolean
  available?: boolean
}

export interface RuntimeCatalogResponse {
  runtimes: RuntimeInfo[]
  defaultRuntime: string | null
  preferredDefaultRuntime?: string | null
}

export interface ConfigRestoreWarning {
  configId: string
  desired: string
  actual?: string
  reason: string
}

export interface SessionConfig {
  configOptions: unknown[]
  models?: unknown
  modes?: unknown
  configRestoreWarnings?: ConfigRestoreWarning[]
  loaded?: boolean
}

export interface PeerTargetRef {
  peerId: string
  peerName: string
  repoId: string
  isLocal: boolean
}

export interface PeerSyncScope {
  customAgents: boolean
  promptFragments: boolean
  agentMemories: boolean
  agentsMd: boolean
  settings: boolean
  gitHosts: boolean
  commanderAssets: boolean
}

export interface PeerCapabilities {
  runtimes: string[]
  runtimeHealth?: Record<string, RuntimeHealthEntry>
  version?: string
  hostname?: string
  platform?: string
  tags?: string[]
  description?: string
}

export interface PeerSelfInfo {
  peerId: string
  peerName: string
  hostname: string
  platform: string
  version: string
  pairToken: string
  advertisedUrl: string | null
  detectedUrls: string[]
  runtimes: string[]
  tags: string[]
  description: string
  syncScope: PeerSyncScope
}

export interface PeerSyncSummary {
  syncedAt: number
  pulled: number
  pushed: number
  conflictsResolved: number
  details: {
    promptFragments: number
    customAgents: number
    agentMemories: number
    gitHosts: number
    settings: number
    agentsMd: number
    commanderRepoProfiles?: number
    commanderConfigs?: number
    tombstones: number
  }
}

export type PeerStatus = "online" | "connecting" | "offline" | "auth_error"

export interface PeerInfo {
  id: string
  name: string
  url: string
  enabled: boolean
  status: PeerStatus
  latencyMs: number | null
  repoCount: number
  runningCount: number
  capabilities: PeerCapabilities | null
  lastSeenAt: number | null
  lastSyncAt: number | null
  lastError: string | null
  lastSyncError: string | null
  lastSyncSummary: PeerSyncSummary | null
  createdAt: number
  updatedAt: number
}

const PEER_SCOPE_STORAGE_KEY = "fs:peer-scope"
let activePeerScopeCache: string | null = null

export function getActivePeerScope(): string {
  if (activePeerScopeCache !== null) return activePeerScopeCache
  try {
    activePeerScopeCache = localStorage.getItem(PEER_SCOPE_STORAGE_KEY) || "all"
  } catch {
    activePeerScopeCache = "all"
  }
  return activePeerScopeCache
}

export function setActivePeerScope(scope: string): void {
  activePeerScopeCache = scope || "all"
  try {
    localStorage.setItem(PEER_SCOPE_STORAGE_KEY, activePeerScopeCache)
  } catch {
    // ignore
  }
}

function appendPeerScope(qs: URLSearchParams): void {
  const scope = getActivePeerScope()
  if (scope && scope !== "all" && !qs.has("peerId")) {
    qs.set("peerId", scope)
  }
}

export interface Repo {
  id: string
  name: string
  gitUrl: string
  localPath: string
  port: number | null
  status: string
  running: boolean
  runningRuntimes?: string[]
  branch: string | null
  worktreeEnabled: boolean
  runtimeType?: string
  capabilities: RuntimeCapabilities
  peerId?: string
  peerName?: string
  isLocal?: boolean
  remoteRepoId?: string
  createdAt: number
  updatedAt: number
}

export interface SessionTokens {
  input: number
  output: number
  reasoning: number
  cache: { read: number; write: number }
}

export interface Session {
  id: string
  repoId?: string
  repoName?: string
  peerId?: string
  peerName?: string
  isLocal?: boolean
  title?: string
  agent?: string
  customAgentId?: string
  issueId?: string
  createdAt?: string
  time?: { created?: number; updated?: number }
  parentID?: string
  runtimeType?: string
  runtimeSessionId?: string
  cost?: number
  tokens?: SessionTokens
  model?: { providerID?: string; modelID?: string; variant?: string }
  mode?: string
  completedAt?: number
  pinnedAt?: number
  revert?: { messageID: string }
}

export interface DevActiveAgentInfo {
  id?: string
  name: string
  running: boolean
}

export interface Issue {
  id: string
  repoId: string
  repoName?: string
  peerId?: string
  peerName?: string
  isLocal?: boolean
  availablePeers?: PeerTargetRef[]
  parentId?: string
  number: number
  title: string
  body?: string
  state: "open" | "closed"
  labels?: Array<{ id: number; name: string; color: string }>
  milestoneId?: string | null
  htmlUrl?: string
  authorLogin?: string
  authorAvatar?: string
  assignees?: Array<{ login: string; avatar_url: string }>
  commentCount?: number
  sessionCount?: number
  activeAgent?: DevActiveAgentInfo | null
  createdAt: number
  updatedAt: number
}

export interface ToolState {
  status?: string
  input?: unknown
  output?: unknown
  title?: string
  error?: string
  resolution?: string
  metadata?: Record<string, unknown>
  time?: { start?: number; end?: number }
}

export interface MessagePart {
  type: string
  id?: string
  // Text / thinking content — spec uses `content`, OpenCode uses `text`.
  content?: string
  text?: string
  // Tool fields — spec uses toolName/input/output, OpenCode uses tool + state{}.
  toolName?: string
  tool?: string
  callID?: string
  input?: unknown
  output?: unknown
  state?: ToolState
  // File parts — url is a data: URL
  mime?: string
  url?: string
  filename?: string
}

export interface PromptFile {
  mime: string
  url: string
  filename?: string
}

export interface Message {
  id: string
  role: string
  parts?: MessagePart[]
  info?: {
    agent?: string
    modelID?: string
    providerID?: string
    error?: { name?: string; data?: { message?: string } }
    finish?: string
  }
  tokens?: SessionTokens
  // OpenCode-native compatibility fields.
  sessionID?: string
  time?: { created?: number; completed?: number }
  agent?: string
  modelID?: string
  providerID?: string
}

export interface Todo {
  id: string
  content: string
  status: string
  priority?: string
}

export interface Agent {
  id: string
  name: string
  description?: string
}

export interface SessionStatus {
  type: SessionStatusValue
}

export interface PromptFragment {
  id: string
  name: string
  content: string
  repoId: string | null
  sortOrder: number
  createdAt: number
  updatedAt: number
}

export type AgentRole = "worker" | "commander"
export type RiskLevel = "L0" | "L1" | "L2" | "L3"
export type ApprovalGateType = "plan" | "escalation" | "merge" | "external"
export type ApprovalStatus = "pending" | "approved" | "rejected" | "cancelled"

export const COMMANDER_WORKSPACE_ID = "__commander__"

export interface AgentRuntimeConfig {
  baseAgent?: string | null
  model?: string | null
  variant?: string | null
  mode?: string | null
}

export type AgentRuntimeConfigs = Partial<Record<string, AgentRuntimeConfig>>

export interface CustomAgent {
  id: string
  name: string
  description: string
  role?: AgentRole
  runtimeType?: string | null
  baseAgent: string
  model: string | null
  variant: string | null
  mode?: string | null
  runtimeConfigs?: AgentRuntimeConfigs
  systemPrompt: string
  systemPromptPosition: number
  isSystem: number
  memoryModel: string | null
  fragments: Array<{ id: string; name: string; content: string }>
  repoId: string | null
  sortOrder: number
  createdAt: number
  updatedAt: number
}

export interface ModelInfo {
  id: string
  name: string
  providerID: string
  providerName: string
  configured: boolean
  cost?: { input?: number; output?: number }
  contextLimit?: number
  supportsImage?: boolean
}

export interface PaginatedList<T> {
  items: T[]
  total: number
  limit: number
  offset: number
}

export class ApiError extends Error {
  readonly status: number
  constructor(message: string, status: number) {
    super(message)
    this.name = "ApiError"
    this.status = status
  }
}

async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response
  try {
    response = await fetch(getApiBaseUrl() + path, {
      ...init,
      headers: {
        Accept: "application/json",
        ...(init?.body ? { "Content-Type": "application/json" } : {}),
        ...init?.headers,
      },
    })
  } catch (cause) {
    throw new ApiError(cause instanceof Error ? cause.message : "Network request failed", 0)
  }

  if (!response.ok) {
    const body = await response.text().catch(() => "")
    throw new ApiError(body.trim() || `${response.status} ${response.statusText}`, response.status)
  }

  if (response.status === 204) {
    return undefined as T
  }

  const raw = await response.text()
  if (!raw) {
    return undefined as T
  }
  return JSON.parse(raw) as T
}

/**
 * Backends sometimes wrap list payloads in an envelope ({ sessions: [...] },
 * { data: [...] }, { items: [...] }). Accept either an array or a single-key
 * envelope so the client survives minor contract drift.
 */
function unwrapList<T>(payload: unknown, ...keys: string[]): T[] {
  if (Array.isArray(payload)) {
    return payload as T[]
  }
  if (payload && typeof payload === "object") {
    const record = payload as Record<string, unknown>
    for (const key of [...keys, "data", "items"]) {
      if (Array.isArray(record[key])) {
        return record[key] as T[]
      }
    }
  }
  return []
}

function unwrapPaginated<T>(payload: unknown, ...keys: string[]): PaginatedList<T> {
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const record = payload as Record<string, unknown>
    if (Array.isArray(record.items) && typeof record.total === "number") {
      return {
        items: record.items as T[],
        total: record.total,
        limit: typeof record.limit === "number" ? record.limit : 50,
        offset: typeof record.offset === "number" ? record.offset : 0,
      }
    }
  }
  const items = unwrapList<T>(payload, ...keys)
  return { items, total: items.length, limit: items.length, offset: 0 }
}

// ---------------------------------------------------------------------------
// Repo API — /api/repos
// ---------------------------------------------------------------------------

export async function listRepos(): Promise<Repo[]> {
  const qs = new URLSearchParams()
  appendPeerScope(qs)
  const suffix = qs.toString()
  return unwrapList<Repo>(await apiFetch<unknown>(`/api/repos${suffix ? `?${suffix}` : ""}`), "repos")
}

export async function listRuntimes(options?: { refresh?: boolean }): Promise<RuntimeCatalogResponse> {
  const qs = options?.refresh ? "?refresh=1" : ""
  return apiFetch<RuntimeCatalogResponse>(`/api/runtimes${qs}`)
}

export async function setRuntimeEnabled(runtimeId: string, enabled: boolean): Promise<RuntimeCatalogResponse> {
  return apiFetch<RuntimeCatalogResponse>(`/api/runtimes/${encodeURIComponent(runtimeId)}`, {
    method: "PATCH",
    body: JSON.stringify({ enabled }),
  })
}

export async function setDefaultRuntime(runtimeId: string | null): Promise<RuntimeCatalogResponse> {
  return apiFetch<RuntimeCatalogResponse>("/api/runtimes/default", {
    method: "PUT",
    body: JSON.stringify({ runtimeId }),
  })
}

export async function createRepo(name: string, gitUrl: string, localPath: string, runtimeType?: string): Promise<Repo> {
  return apiFetch<Repo>("/api/repos", {
    method: "POST",
    body: JSON.stringify({ name, gitUrl, localPath, runtimeType }),
  })
}

export interface RepoResolveResult {
  name: string
  gitUrl: string
  localPath: string
}

export async function resolveRepo(localPath: string): Promise<RepoResolveResult> {
  return apiFetch<RepoResolveResult>("/api/repos/resolve", {
    method: "POST",
    body: JSON.stringify({ localPath }),
  })
}

export interface DirEntry {
  name: string
  isGitRepo: boolean
}

export interface BrowseResult {
  path: string
  parent: string | null
  entries: DirEntry[]
}

export async function browseDir(path?: string, showHidden?: boolean): Promise<BrowseResult> {
  return apiFetch<BrowseResult>("/api/fs/browse", {
    method: "POST",
    body: JSON.stringify({ path, showHidden }),
  })
}

export async function cloneRepo(gitUrl: string, targetDir?: string): Promise<RepoResolveResult> {
  return apiFetch<RepoResolveResult>("/api/repos/clone", {
    method: "POST",
    body: JSON.stringify({ gitUrl, targetDir }),
  })
}

export async function deleteRepo(id: string): Promise<void> {
  await apiFetch<void>(`/api/repos/${encodeURIComponent(id)}`, { method: "DELETE" })
}

export async function startRepo(id: string): Promise<void> {
  await apiFetch<void>(`/api/repos/${encodeURIComponent(id)}/start`, { method: "POST" })
}

export async function stopRepo(id: string): Promise<void> {
  await apiFetch<void>(`/api/repos/${encodeURIComponent(id)}/stop`, { method: "POST" })
}

export interface BranchList {
  current: string | null
  local: string[]
  remote: string[]
}

export async function listBranches(repoId: string): Promise<BranchList> {
  return apiFetch<BranchList>(`/api/repos/${encodeURIComponent(repoId)}/branches`)
}

export async function checkoutBranch(repoId: string, branch: string): Promise<{ branch: string; warning?: string }> {
  return apiFetch<{ branch: string; warning?: string }>(`/api/repos/${encodeURIComponent(repoId)}/checkout`, {
    method: "POST",
    body: JSON.stringify({ branch }),
  })
}

export interface PullResult {
  output: string
  branch: string | null
  summary: string
  alreadyUpToDate: boolean
  autostashed: boolean
  filesChanged: number
}

export async function pullRepo(id: string): Promise<PullResult> {
  return apiFetch<PullResult>(`/api/repos/${encodeURIComponent(id)}/pull`, { method: "POST" })
}

// ---------------------------------------------------------------------------
// Repo-scoped helpers
// ---------------------------------------------------------------------------

function repoBase(repoId: string): string {
  return `/api/repos/${encodeURIComponent(repoId)}`
}

// ---------------------------------------------------------------------------
// Workspace API — /api/repos/:repoId/workspaces
// ---------------------------------------------------------------------------

export interface Workspace {
  id: string
  repoId: string
  branch: string
  localPath: string
  baseBranch: string
  status: string
  port: number | null
  createdAt: number
  updatedAt: number
  diskUsage: number
  merged: boolean
  running: boolean
}

export async function listWorkspaces(repoId: string): Promise<Workspace[]> {
  return unwrapList<Workspace>(await apiFetch<unknown>(`${repoBase(repoId)}/workspaces`), "workspaces")
}

export async function removeWorkspace(repoId: string, workspaceId: string): Promise<void> {
  await apiFetch<void>(`${repoBase(repoId)}/workspaces/${encodeURIComponent(workspaceId)}`, {
    method: "DELETE",
  })
}

export async function cleanupWorkspaces(repoId: string): Promise<{ removed: number }> {
  return apiFetch<{ removed: number }>(`${repoBase(repoId)}/workspaces/cleanup`, {
    method: "POST",
  })
}

export async function toggleWorktree(repoId: string, enabled: boolean): Promise<void> {
  await apiFetch(`/api/repos/${repoId}/worktree`, {
    method: "PATCH",
    body: JSON.stringify({ enabled }),
  })
}

export async function switchRuntime(repoId: string, runtimeType: string): Promise<void> {
  await apiFetch(`/api/repos/${repoId}/runtime`, {
    method: "PATCH",
    body: JSON.stringify({ runtimeType }),
  })
}

export async function getDefaultSessionConfig(
  repoId: string,
  runtimeType?: string,
): Promise<SessionConfig & { available?: boolean }> {
  const qs = runtimeType ? `?runtimeType=${encodeURIComponent(runtimeType)}` : ""
  return apiFetch<SessionConfig & { available?: boolean }>(`${repoBase(repoId)}/sessions/config-defaults${qs}`)
}

export async function getSessionConfig(repoId: string, sessionId: string): Promise<SessionConfig> {
  return apiFetch<SessionConfig>(`${repoBase(repoId)}/sessions/${encodeURIComponent(sessionId)}/config`)
}

export async function setSessionConfig(
  repoId: string,
  sessionId: string,
  configId: string,
  value: string,
): Promise<{ ok: true; result: unknown }> {
  return apiFetch<{ ok: true; result: unknown }>(
    `${repoBase(repoId)}/sessions/${encodeURIComponent(sessionId)}/actions/config`,
    {
      method: "POST",
      body: JSON.stringify({ configId, value }),
    },
  )
}

// ---------------------------------------------------------------------------
// Session API — /api/repos/:repoId/sessions
// ---------------------------------------------------------------------------

export async function listSessions(
  repoId: string,
  opts?: { limit?: number; offset?: number },
): Promise<PaginatedList<Session>> {
  const params = new URLSearchParams()
  if (opts?.limit != null) params.set("limit", String(opts.limit))
  if (opts?.offset != null) params.set("offset", String(opts.offset))
  const qs = params.toString()
  return unwrapPaginated<Session>(
    await apiFetch<unknown>(`${repoBase(repoId)}/sessions${qs ? `?${qs}` : ""}`),
    "sessions",
  )
}

export async function createSession(
  repoId: string,
  message: string,
  agent?: string,
  model?: string,
  variant?: string,
  issueId?: string,
  customAgentId?: string,
  files?: PromptFile[],
  configOptions?: Array<{ configId: string; value: string }>,
  runtimeType?: string,
): Promise<Session> {
  return apiFetch<Session>(`${repoBase(repoId)}/sessions`, {
    method: "POST",
    body: JSON.stringify({
      message,
      runtimeType,
      agent,
      model,
      variant,
      issueId,
      customAgentId,
      files,
      configOptions,
    }),
  })
}

export async function sendMessage(
  repoId: string,
  sessionId: string,
  content: string,
  agent?: string,
  model?: string,
  variant?: string,
  files?: PromptFile[],
): Promise<void> {
  await apiFetch<void>(`${repoBase(repoId)}/sessions/${encodeURIComponent(sessionId)}/actions/prompt`, {
    method: "POST",
    body: JSON.stringify({ content, agent, model, variant, files }),
  })
}

export async function abortSession(repoId: string, sessionId: string): Promise<void> {
  await apiFetch<void>(`${repoBase(repoId)}/sessions/${encodeURIComponent(sessionId)}/actions/abort`, {
    method: "POST",
  })
}

export async function replyQuestion(
  repoId: string,
  sessionId: string,
  answers: string[][],
  requestId?: string,
): Promise<void> {
  await apiFetch<void>(`${repoBase(repoId)}/sessions/${encodeURIComponent(sessionId)}/questions/reply`, {
    method: "POST",
    body: JSON.stringify(requestId ? { answers, requestId } : { answers }),
  })
}

export async function rejectQuestion(repoId: string, sessionId: string, requestId?: string): Promise<void> {
  await apiFetch<void>(`${repoBase(repoId)}/sessions/${encodeURIComponent(sessionId)}/questions/reject`, {
    method: "POST",
    ...(requestId ? { body: JSON.stringify({ requestId }) } : {}),
  })
}

export async function revertSession(repoId: string, sessionId: string, messageID: string): Promise<Session> {
  return apiFetch<Session>(`${repoBase(repoId)}/sessions/${encodeURIComponent(sessionId)}/actions/revert`, {
    method: "POST",
    body: JSON.stringify({ messageID }),
  })
}

function normalizeMessage(raw: unknown): Message {
  const r = raw as Record<string, unknown>
  const info = r.info as Record<string, unknown> | undefined
  if (info && typeof info.id === "string") {
    const parts = Array.isArray(r.parts) ? (r.parts as MessagePart[]) : undefined
    return { ...(info as unknown as Message), ...(parts ? { parts } : {}) }
  }
  return r as unknown as Message
}

export interface PaginatedMessages {
  messages: Message[]
  total: number
  hasMore: boolean
}

export async function getMessages(
  repoId: string,
  sessionId: string,
  opts?: { limit?: number; before?: string },
): Promise<PaginatedMessages> {
  const params = new URLSearchParams()
  if (opts?.limit) params.set("limit", String(opts.limit))
  if (opts?.before) params.set("before", opts.before)
  const qs = params.toString()
  const url = `${repoBase(repoId)}/sessions/${encodeURIComponent(sessionId)}/messages${qs ? `?${qs}` : ""}`
  const raw = await apiFetch<unknown>(url)
  if (Array.isArray(raw)) {
    const msgs = raw.map(normalizeMessage)
    return { messages: msgs, total: msgs.length, hasMore: false }
  }
  const data = raw as { messages: unknown[]; total: number; hasMore: boolean }
  const msgList = Array.isArray(data.messages) ? data.messages : []
  return {
    messages: msgList.map(normalizeMessage),
    total: data.total ?? msgList.length,
    hasMore: data.hasMore ?? false,
  }
}

export async function getSessionStatus(repoId: string, sessionId: string): Promise<SessionStatus> {
  return apiFetch<SessionStatus>(`${repoBase(repoId)}/sessions/${encodeURIComponent(sessionId)}/status`)
}

export interface SessionLinks {
  issues: Issue[]
  pullRequests: PersistentPullRequest[]
}

export async function getSessionLinks(repoId: string, sessionId: string): Promise<SessionLinks> {
  return apiFetch<SessionLinks>(`${repoBase(repoId)}/sessions/${encodeURIComponent(sessionId)}/links`)
}

export interface SessionSnapshot {
  session: Session | null
  todos: Todo[]
  status: SessionStatus
  links: SessionLinks
}

export async function getSessionSnapshot(repoId: string, sessionId: string): Promise<SessionSnapshot> {
  return apiFetch<SessionSnapshot>(`${repoBase(repoId)}/sessions/snapshot/${encodeURIComponent(sessionId)}`)
}

export interface SessionLinkSummary {
  issues: Array<{ id: string; number: number; title: string; state: string }>
  pullRequests: Array<{ id: string; number: number; title: string; state: string; mergedAt?: number | null }>
}

export async function getAllSessionLinks(repoId: string): Promise<Record<string, SessionLinkSummary>> {
  return apiFetch<Record<string, SessionLinkSummary>>(`${repoBase(repoId)}/sessions/all-links`)
}

export async function addSessionLink(
  repoId: string,
  sessionId: string,
  type: "issue" | "pr",
  targetId: string,
): Promise<void> {
  await apiFetch<void>(`${repoBase(repoId)}/sessions/${encodeURIComponent(sessionId)}/links`, {
    method: "POST",
    body: JSON.stringify({ type, targetId }),
  })
}

export async function removeSessionLink(
  repoId: string,
  sessionId: string,
  type: "issue" | "pr",
  targetId: string,
): Promise<void> {
  await apiFetch<void>(`${repoBase(repoId)}/sessions/${encodeURIComponent(sessionId)}/links`, {
    method: "DELETE",
    body: JSON.stringify({ type, targetId }),
  })
}

// ---------------------------------------------------------------------------
// Agent API — /api/repos/:repoId/agents
// ---------------------------------------------------------------------------

export async function listAgents(repoId: string): Promise<Agent[]> {
  return unwrapList<Agent>(await apiFetch<unknown>(`${repoBase(repoId)}/agents`), "agents")
}

// ---------------------------------------------------------------------------
// Base Agent API — /api/base-agents
// ---------------------------------------------------------------------------

export interface BaseAgentOption {
  name: string
  description?: string
  source: "builtin" | "local"
}

export async function listBaseAgents(): Promise<BaseAgentOption[]> {
  return unwrapList<BaseAgentOption>(await apiFetch<unknown>("/api/base-agents"), "baseAgents")
}

export interface BaseAgentPresetInfo {
  id: string
  label: string
  description: string
  agentName: string
  installed: boolean
}

export interface InstallBaseAgentPresetResult {
  installed: boolean
  alreadyExists: boolean
  path: string
}

export async function listBaseAgentPresets(): Promise<BaseAgentPresetInfo[]> {
  return unwrapList<BaseAgentPresetInfo>(await apiFetch<unknown>("/api/base-agents/presets"), "presets")
}

export async function installBaseAgentPreset(id: string): Promise<InstallBaseAgentPresetResult> {
  return apiFetch<InstallBaseAgentPresetResult>(`/api/base-agents/presets/${encodeURIComponent(id)}/install`, {
    method: "POST",
  })
}

// ---------------------------------------------------------------------------
// Custom Agent API
// ---------------------------------------------------------------------------

export interface AgentOverviewStats {
  runningCount: number
  needsInputCount: number
  unreadCount: number
  totalSessions: number
  totalCost: number
  memoryCount: number
  lastActiveAt: number | null
  activeRepos: Array<{ id: string; name: string }>
}

export interface AgentOverviewItem extends CustomAgent {
  stats: AgentOverviewStats
}

export async function listGlobalCustomAgents(): Promise<CustomAgent[]> {
  return unwrapList<CustomAgent>(await apiFetch<unknown>("/api/custom-agents"))
}

export async function listCustomAgentsOverview(): Promise<AgentOverviewItem[]> {
  return unwrapList<AgentOverviewItem>(await apiFetch<unknown>("/api/custom-agents/overview"))
}

export async function createGlobalCustomAgent(data: {
  name: string
  description?: string
  role?: AgentRole
  runtimeType?: string | null
  baseAgent?: string
  model?: string
  variant?: string
  mode?: string | null
  runtimeConfigs?: AgentRuntimeConfigs
  systemPrompt?: string
  systemPromptPosition?: number
  fragmentIds?: string[]
}): Promise<CustomAgent> {
  return apiFetch<CustomAgent>("/api/custom-agents", { method: "POST", body: JSON.stringify(data) })
}

export async function updateCustomAgent(
  id: string,
  data: {
    name?: string
    description?: string
    role?: AgentRole
    runtimeType?: string | null
    baseAgent?: string
    model?: string | null
    variant?: string | null
    mode?: string | null
    runtimeConfigs?: AgentRuntimeConfigs
    memoryModel?: string | null
    systemPrompt?: string
    systemPromptPosition?: number
    fragmentIds?: string[]
  },
): Promise<CustomAgent> {
  return apiFetch<CustomAgent>(`/api/custom-agents/${encodeURIComponent(id)}`, {
    method: "PUT",
    body: JSON.stringify(data),
  })
}

export async function deleteCustomAgent(id: string): Promise<void> {
  await apiFetch<void>(`/api/custom-agents/${encodeURIComponent(id)}`, { method: "DELETE" })
}

export interface CustomAgentExport {
  version: number
  type: "fourth-spark-custom-agent"
  exportedAt: number
  agent: {
    name: string
    role?: AgentRole
    runtimeType?: string | null
    baseAgent: string
    model: string | null
    variant: string | null
    mode?: string | null
    runtimeConfigs?: AgentRuntimeConfigs
    systemPrompt: string
  }
  fragments: Array<{ name: string; content: string }>
}

export async function exportCustomAgent(id: string): Promise<CustomAgentExport> {
  return apiFetch<CustomAgentExport>(`/api/custom-agents/${encodeURIComponent(id)}/export`)
}

export async function importCustomAgent(data: CustomAgentExport): Promise<CustomAgent> {
  return apiFetch<CustomAgent>("/api/custom-agents/import", { method: "POST", body: JSON.stringify(data) })
}

export async function reorderCustomAgents(items: Array<{ id: string; sortOrder: number }>): Promise<void> {
  await apiFetch<{ ok: boolean }>("/api/custom-agents/reorder", { method: "PATCH", body: JSON.stringify({ items }) })
}

export async function reorderRepoCustomAgents(
  repoId: string,
  items: Array<{ id: string; sortOrder: number }>,
): Promise<void> {
  await apiFetch<{ ok: boolean }>(`${repoBase(repoId)}/custom-agents/reorder`, {
    method: "PATCH",
    body: JSON.stringify({ items }),
  })
}

export interface MemoryVersion {
  content: string
  importance: number
  category: string
  action: "create" | "update" | "merge" | "decay" | "reinforce" | "manual"
  ts: number
  source?: string
}

export interface AgentMemory {
  id: string
  customAgentId: string
  sessionId: string | null
  mergedFrom: string[] | null
  content: string
  category: string
  importance: number
  supersededBy: string | null
  history: MemoryVersion[] | null
  createdAt: number
  updatedAt: number
}

export async function listAgentMemories(
  agentId: string,
  opts?: { category?: string; includeSuperseded?: boolean },
): Promise<AgentMemory[]> {
  const params = new URLSearchParams()
  if (opts?.category) params.set("category", opts.category)
  if (opts?.includeSuperseded) params.set("includeSuperseded", "true")
  const qs = params.toString()
  return apiFetch<AgentMemory[]>(`/api/custom-agents/${encodeURIComponent(agentId)}/memories${qs ? `?${qs}` : ""}`)
}

export async function updateAgentMemory(
  agentId: string,
  memId: string,
  data: { content?: string; category?: string; importance?: number },
): Promise<AgentMemory> {
  return apiFetch<AgentMemory>(
    `/api/custom-agents/${encodeURIComponent(agentId)}/memories/${encodeURIComponent(memId)}`,
    { method: "PUT", body: JSON.stringify(data) },
  )
}

export async function deleteAgentMemory(agentId: string, memId: string): Promise<void> {
  await apiFetch<void>(`/api/custom-agents/${encodeURIComponent(agentId)}/memories/${encodeURIComponent(memId)}`, {
    method: "DELETE",
  })
}

export async function extractAgentMemories(agentId: string, sessionIds: string[]): Promise<{ queued: number }> {
  return apiFetch<{ queued: number }>(`/api/custom-agents/${encodeURIComponent(agentId)}/memories/extract`, {
    method: "POST",
    body: JSON.stringify({ sessionIds }),
  })
}

export interface MemoryChange {
  action: "update" | "merge" | "delete" | "reinforce" | "decay" | "add"
  ts: number
  oldContent?: string
  oldImportance?: number
  newImportance?: number
  sourceContents?: string[]
  sourceIds?: string[]
  reason?: string
}

export interface ConsolidationStats {
  totalActive: number
  stale: number
  lastConsolidatedAt: number | null
  lastActions: { update: number; merge: number; delete: number; skip: number; decayed: number } | null
  recentChanges: Record<string, MemoryChange>
}

export async function getMemoryConsolidationStats(agentId: string): Promise<ConsolidationStats> {
  return apiFetch<ConsolidationStats>(`/api/custom-agents/${encodeURIComponent(agentId)}/memories/stats`)
}

export async function triggerConsolidation(agentId: string): Promise<ConsolidationStats> {
  return apiFetch<ConsolidationStats>(`/api/custom-agents/${encodeURIComponent(agentId)}/memories/consolidate`, {
    method: "POST",
  })
}

export interface AgentSession {
  id: string
  title: string
  agent: string | null
  customAgentId?: string | null
  repoId?: string | null
  repoName?: string | null
  runtimeType?: string | null
  issueId?: string | null
  cost: number
  tokensInput: number
  tokensOutput: number
  timeCreated: number
  timeUpdated: number
  completedAt: number | null
  liveStatus?: string
  triageStatus?: string | null
  eventType?: string | null
  previewText?: string | null
  readAt?: number | null
}

export async function listAgentSessions(agentId: string): Promise<AgentSession[]> {
  return apiFetch<AgentSession[]>(`/api/custom-agents/${encodeURIComponent(agentId)}/sessions`)
}

export async function listRepoCustomAgents(repoId: string): Promise<CustomAgent[]> {
  return unwrapList<CustomAgent>(await apiFetch<unknown>(`${repoBase(repoId)}/custom-agents`))
}

export async function createRepoCustomAgent(
  repoId: string,
  data: {
    name: string
    description?: string
    runtimeType?: string | null
    baseAgent?: string
    model?: string
    variant?: string
    mode?: string | null
    systemPrompt?: string
    systemPromptPosition?: number
    fragmentIds?: string[]
  },
): Promise<CustomAgent> {
  return apiFetch<CustomAgent>(`${repoBase(repoId)}/custom-agents`, { method: "POST", body: JSON.stringify(data) })
}

// ---------------------------------------------------------------------------
// Model API — /api/repos/:repoId/models
// ---------------------------------------------------------------------------

export async function listModels(repoId: string): Promise<ModelInfo[]> {
  return unwrapList<ModelInfo>(await apiFetch<unknown>(`${repoBase(repoId)}/models`))
}

// ---------------------------------------------------------------------------
// Prompt Fragment API
// ---------------------------------------------------------------------------

export async function listGlobalFragments(): Promise<PromptFragment[]> {
  return unwrapList<PromptFragment>(await apiFetch<unknown>("/api/prompt-fragments"))
}

export async function createGlobalFragment(data: { name: string; content?: string }): Promise<PromptFragment> {
  return apiFetch<PromptFragment>("/api/prompt-fragments", { method: "POST", body: JSON.stringify(data) })
}

export async function updateFragment(id: string, data: { name?: string; content?: string }): Promise<PromptFragment> {
  return apiFetch<PromptFragment>(`/api/prompt-fragments/${encodeURIComponent(id)}`, {
    method: "PUT",
    body: JSON.stringify(data),
  })
}

export async function deleteFragment(id: string): Promise<void> {
  await apiFetch<void>(`/api/prompt-fragments/${encodeURIComponent(id)}`, { method: "DELETE" })
}

// ---------------------------------------------------------------------------
// Tag API — /api/repos/:repoId/tags
// ---------------------------------------------------------------------------

export interface Tag {
  id: string
  repoId: string
  repoName?: string
  name: string
  color: string
  description: string | null
  createdAt: number
}

export interface Milestone {
  id: string
  repoId: string
  repoName?: string
  number: number
  title: string
  description: string | null
  state: "open" | "closed"
  dueOn: number | null
  openIssues: number
  closedIssues: number
  createdAt: number
  updatedAt: number
}

export async function listTags(repoId: string): Promise<Tag[]> {
  return unwrapList<Tag>(await apiFetch<unknown>(`${repoBase(repoId)}/tags`))
}

// ---------------------------------------------------------------------------
// Milestone API — /api/repos/:repoId/milestones
// ---------------------------------------------------------------------------

export async function listMilestones(repoId: string, state?: string): Promise<Milestone[]> {
  const params = state ? `?state=${encodeURIComponent(state)}` : ""
  return unwrapList<Milestone>(await apiFetch<unknown>(`${repoBase(repoId)}/milestones${params}`))
}

// ---------------------------------------------------------------------------
// Issue API — /api/repos/:repoId/issues
// ---------------------------------------------------------------------------

export async function listIssues(
  repoId: string,
  state = "open",
  opts?: { limit?: number; offset?: number },
): Promise<PaginatedList<Issue>> {
  const params = new URLSearchParams({ state })
  if (opts?.limit != null) params.set("limit", String(opts.limit))
  if (opts?.offset != null) params.set("offset", String(opts.offset))
  return unwrapPaginated<Issue>(await apiFetch<unknown>(`${repoBase(repoId)}/issues?${params}`), "issues")
}

export async function syncIssues(repoId: string, state = "all"): Promise<{ synced: number }> {
  return apiFetch<{ synced: number }>(`${repoBase(repoId)}/issues/sync`, {
    method: "POST",
    body: JSON.stringify({ state }),
  })
}

export async function createIssue(repoId: string, title: string, body?: string): Promise<Issue> {
  return apiFetch<Issue>(`${repoBase(repoId)}/issues`, {
    method: "POST",
    body: JSON.stringify({ title, body }),
  })
}

export async function linkChildIssue(repoId: string, parentNumber: number, childNumber: number): Promise<void> {
  await apiFetch<void>(`${repoBase(repoId)}/issues/${parentNumber}/children`, {
    method: "POST",
    body: JSON.stringify({ childNumber }),
  })
}

export interface IssueComment {
  id: number
  body: string
  user: { login: string; avatar_url: string }
  created_at: string
  updated_at: string
}

export async function getIssue(
  repoId: string,
  issueNumber: number,
): Promise<{ issue: Issue; milestone: Milestone | null }> {
  return apiFetch<{ issue: Issue; milestone: Milestone | null }>(`${repoBase(repoId)}/issues/${issueNumber}`)
}

export async function updateIssue(
  repoId: string,
  issueNumber: number,
  updates: { title?: string; body?: string; state?: "open" | "closed" },
): Promise<Issue> {
  return apiFetch<Issue>(`${repoBase(repoId)}/issues/${issueNumber}`, {
    method: "PATCH",
    body: JSON.stringify(updates),
  })
}

export interface PullRequest {
  number: number
  title: string
  body: string
  state: string
  html_url: string
  user: { login: string; avatar_url: string }
  created_at: string
  updated_at: string
  mergeable: boolean | null
}

export async function listIssuePullRequests(repoId: string, issueNumber: number): Promise<PullRequest[]> {
  return unwrapList<PullRequest>(await apiFetch<unknown>(`${repoBase(repoId)}/issues/${issueNumber}/pulls`))
}

export async function mergePullRequest(
  repoId: string,
  issueNumber: number,
  prNumber: number,
  closeIssue = false,
): Promise<void> {
  await apiFetch<void>(`${repoBase(repoId)}/issues/${issueNumber}/pulls/${prNumber}/merge`, {
    method: "POST",
    body: JSON.stringify({ closeIssue }),
  })
}

export interface PersistentPullRequest {
  id: string
  repoId: string
  peerId?: string
  peerName?: string
  isLocal?: boolean
  availablePeers?: PeerTargetRef[]
  repoName?: string
  number: number
  title: string
  body?: string | null
  state: string
  headBranch: string
  baseBranch: string
  labels?: Array<{ id: number; name: string; color: string }> | null
  htmlUrl?: string | null
  authorLogin?: string | null
  authorAvatar?: string | null
  assignees?: Array<{ login: string; avatar_url: string }> | null
  mergeable?: string | null
  draft: number
  commentCount: number
  activeAgent?: DevActiveAgentInfo | null
  additions?: number | null
  deletions?: number | null
  changedFilesCount?: number | null
  commitCount?: number | null
  diffStats?: Array<{ filename: string; status: string; additions: number; deletions: number }> | null
  createdAt: number
  updatedAt: number
  mergedAt?: number | null
}

export async function listPulls(repoId: string, state = "open"): Promise<PersistentPullRequest[]> {
  return unwrapList<PersistentPullRequest>(
    await apiFetch<unknown>(`${repoBase(repoId)}/pulls?state=${encodeURIComponent(state)}`),
  )
}

export async function syncPulls(repoId: string, state = "all"): Promise<{ synced: number }> {
  return apiFetch<{ synced: number }>(`${repoBase(repoId)}/pulls/sync`, {
    method: "POST",
    body: JSON.stringify({ state }),
  })
}

export async function getPull(repoId: string, number: number): Promise<PersistentPullRequest> {
  return apiFetch<PersistentPullRequest>(`${repoBase(repoId)}/pulls/${number}`)
}

export async function mergePull(repoId: string, prNumber: number): Promise<void> {
  await apiFetch<void>(`${repoBase(repoId)}/pulls/${prNumber}/merge`, { method: "POST" })
}

export async function listPrLinkedIssues(repoId: string, prNumber: number): Promise<Issue[]> {
  return unwrapList<Issue>(await apiFetch<unknown>(`${repoBase(repoId)}/pulls/${prNumber}/issues`))
}

export async function linkPrToIssue(repoId: string, prNumber: number, issueNumber: number): Promise<void> {
  await apiFetch<void>(`${repoBase(repoId)}/pulls/${prNumber}/issues`, {
    method: "POST",
    body: JSON.stringify({ issueNumber }),
  })
}

export async function unlinkPrFromIssue(repoId: string, prNumber: number, issueNumber: number): Promise<void> {
  await apiFetch<void>(`${repoBase(repoId)}/pulls/${prNumber}/issues/${issueNumber}`, { method: "DELETE" })
}

export async function listPullComments(repoId: string, prNumber: number): Promise<IssueComment[]> {
  return apiFetch<IssueComment[]>(`${repoBase(repoId)}/pulls/${prNumber}/comments`)
}

export async function listIssueComments(repoId: string, issueNumber: number): Promise<IssueComment[]> {
  return apiFetch<IssueComment[]>(`${repoBase(repoId)}/issues/${issueNumber}/comments`)
}

export async function createIssueComment(repoId: string, issueNumber: number, body: string): Promise<IssueComment> {
  return apiFetch<IssueComment>(`${repoBase(repoId)}/issues/${issueNumber}/comments`, {
    method: "POST",
    body: JSON.stringify({ body }),
  })
}

export async function polishComment(
  repoId: string,
  issueNumber: number,
  draft: string,
): Promise<{ sessionId: string; draftPath: string }> {
  return apiFetch<{ sessionId: string; draftPath: string }>(`${repoBase(repoId)}/issues/${issueNumber}/polish`, {
    method: "POST",
    body: JSON.stringify({ draft }),
  })
}

export async function getDraft(repoId: string, issueNumber: number): Promise<{ body: string }> {
  return apiFetch<{ body: string }>(`${repoBase(repoId)}/issues/${issueNumber}/draft`)
}

export async function polishIssueCreate(
  repoId: string,
  title: string,
  body?: string,
): Promise<{ sessionId: string; draftPath: string }> {
  return apiFetch<{ sessionId: string; draftPath: string }>(`${repoBase(repoId)}/issues/polish-create`, {
    method: "POST",
    body: JSON.stringify({ title, body }),
  })
}

export async function getIssueCreateDraft(repoId: string): Promise<{ title: string; body: string }> {
  return apiFetch<{ title: string; body: string }>(`${repoBase(repoId)}/issues/draft-create`)
}

export async function deleteIssueCreateDraft(repoId: string): Promise<void> {
  await apiFetch<{ ok: boolean }>(`${repoBase(repoId)}/issues/draft-create`, { method: "DELETE" })
}

export async function renameSession(repoId: string, sessionId: string, title: string): Promise<void> {
  await apiFetch<void>(`${repoBase(repoId)}/sessions/${encodeURIComponent(sessionId)}`, {
    method: "PATCH",
    body: JSON.stringify({ title }),
  })
}

export async function updateSessionCompleted(
  repoId: string,
  sessionId: string,
  completedAt: number | null,
): Promise<void> {
  await apiFetch<void>(`${repoBase(repoId)}/sessions/${encodeURIComponent(sessionId)}`, {
    method: "PATCH",
    body: JSON.stringify({ completedAt }),
  })
}

export async function updateSessionPinned(repoId: string, sessionId: string, pinnedAt: number | null): Promise<void> {
  await apiFetch<void>(`${repoBase(repoId)}/sessions/${encodeURIComponent(sessionId)}`, {
    method: "PATCH",
    body: JSON.stringify({ pinnedAt }),
  })
}

// ---------------------------------------------------------------------------
// AGENTS.md API — global + repo-scoped
// ---------------------------------------------------------------------------

export async function getGlobalAgentsMd(runtimeType?: string): Promise<{ content: string }> {
  const qs = runtimeType ? `?runtimeType=${encodeURIComponent(runtimeType)}` : ""
  return apiFetch<{ content: string }>(`/api/agents-md${qs}`)
}

export async function updateGlobalAgentsMd(content: string, runtimeType?: string): Promise<void> {
  await apiFetch<void>("/api/agents-md", {
    method: "PUT",
    body: JSON.stringify(runtimeType ? { content, runtimeType } : { content }),
  })
}

export async function getRepoAgentsMd(repoId: string): Promise<{ content: string }> {
  return apiFetch<{ content: string }>(`/api/repos/${encodeURIComponent(repoId)}/agents-md`)
}

export async function updateRepoAgentsMd(repoId: string, content: string): Promise<void> {
  await apiFetch<void>(`/api/repos/${encodeURIComponent(repoId)}/agents-md`, {
    method: "PUT",
    body: JSON.stringify({ content }),
  })
}

// ---------------------------------------------------------------------------
// Realtime event stream URL builders (WebSocket primary + SSE fallback)
// ---------------------------------------------------------------------------

export function inboxEventsUrl(): string {
  return `${getApiBaseUrl()}/api/inbox/events`
}

export function repoEventsUrl(repoId: string): string {
  return `${getApiBaseUrl()}${repoBase(repoId)}/events`
}

export function sessionEventsUrl(repoId: string, sessionId: string): string {
  return `${getApiBaseUrl()}${repoBase(repoId)}/sessions/${encodeURIComponent(sessionId)}/events`
}

export function eventsWsUrl(): string {
  const base = getApiBaseUrl()
  if (base) {
    const wsBase = base.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:")
    return `${wsBase}/api/ws`
  }
  if (typeof window !== "undefined" && window.location?.host) {
    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:"
    return `${protocol}//${window.location.host}/api/ws`
  }
  return "ws://localhost:3000/api/ws"
}

export async function getAllSessionStatuses(repoId: string): Promise<Record<string, SessionStatus>> {
  return apiFetch<Record<string, SessionStatus>>(`${repoBase(repoId)}/sessions/status`)
}

// ---------------------------------------------------------------------------
// Settings API — /api/settings
// ---------------------------------------------------------------------------

export async function getSettings(): Promise<Record<string, string>> {
  return apiFetch<Record<string, string>>("/api/settings")
}

export async function updateSetting(key: string, value: string): Promise<void> {
  await apiFetch<void>(`/api/settings/${encodeURIComponent(key)}`, {
    method: "PUT",
    body: JSON.stringify({ value }),
  })
}

export async function deleteSetting(key: string): Promise<void> {
  await apiFetch<void>(`/api/settings/${encodeURIComponent(key)}`, {
    method: "DELETE",
  })
}

// ---------------------------------------------------------------------------
// Cloud Worker API — /api/cloud
// ---------------------------------------------------------------------------

export interface CloudStatus {
  mode: string
  masterUrl?: string
  workerId?: string
  connected?: boolean
  heldAccount?: { id: string; label: string }
  defaultWorkerId?: string
}

export async function getCloudStatus(): Promise<CloudStatus> {
  return apiFetch<CloudStatus>("/api/cloud/status")
}

export async function reloadCloudPool(): Promise<CloudStatus> {
  return apiFetch<CloudStatus>("/api/cloud/reload", { method: "POST" })
}

export async function testMasterConnection(url: string): Promise<boolean> {
  try {
    const res = await apiFetch<{ connected: boolean }>("/api/cloud/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    })
    return res.connected
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Git Host API — /api/git-hosts
// ---------------------------------------------------------------------------

export interface GitHost {
  id: string
  host: string
  platform: string
  name: string
  token: string
  createdAt: number
  updatedAt: number
}

export async function listGitHosts(): Promise<GitHost[]> {
  return unwrapList<GitHost>(await apiFetch<unknown>("/api/git-hosts"), "gitHosts")
}

export async function createGitHost(host: string, name: string, token: string, platform = "gitea"): Promise<GitHost> {
  return apiFetch<GitHost>("/api/git-hosts", {
    method: "POST",
    body: JSON.stringify({ host, name, token, platform }),
  })
}

export async function deleteGitHost(id: string): Promise<void> {
  await apiFetch<void>(`/api/git-hosts/${encodeURIComponent(id)}`, { method: "DELETE" })
}

// ---------------------------------------------------------------------------
// Usage API — /api/usage (Claude subscription quota)
// ---------------------------------------------------------------------------

export interface UsageWindow {
  utilization: number
  resets_at?: string
}

export interface ScopedUsageWindow extends UsageWindow {
  label: string
}

export interface UsageResponse {
  five_hour?: UsageWindow | null
  seven_day?: UsageWindow | null
  monthly?: UsageWindow | null
  seven_day_sonnet?: UsageWindow | null
  seven_day_opus?: UsageWindow | null
  scoped?: ScopedUsageWindow[]
}

export interface AccountUsage {
  id: string
  label: string
  active: boolean
  excluded: boolean
  usage?: UsageResponse
  error?: string
  needsReauth?: boolean
  holders?: string[]
}

export interface UsageResult {
  activeId?: string
  accounts: AccountUsage[]
}

export interface AntigravityQuotaBucket {
  id: string
  name: string
  window: string
  remainingFraction: number
  remainingPercent: number
  usedPercent: number
  resetTime?: string
  description?: string
}

export interface AntigravityQuotaGroup {
  name: string
  description?: string
  buckets: AntigravityQuotaBucket[]
}

export type AntigravityUsageErrorCode =
  | "not_installed"
  | "not_authenticated"
  | "timeout"
  | "command_failed"
  | "parse_failed"

export interface AntigravityUsageResult {
  available: boolean
  fetchedAt: number
  description?: string
  groups: AntigravityQuotaGroup[]
  error?: string
  errorCode?: AntigravityUsageErrorCode
}

export interface CodexQuotaBucket {
  id: string
  name: string
  window: string
  remainingFraction: number
  remainingPercent: number
  usedPercent: number
  resetTime?: string
}

export interface CodexQuotaGroup {
  name: string
  description?: string
  planType?: string
  buckets: CodexQuotaBucket[]
}

export type CodexUsageErrorCode = "not_installed" | "not_authenticated" | "timeout" | "command_failed" | "parse_failed"

export interface CodexUsageResult {
  available: boolean
  fetchedAt: number
  planType?: string
  credits?: {
    hasCredits: boolean
    unlimited: boolean
    balance?: string
  }
  groups: CodexQuotaGroup[]
  error?: string
  errorCode?: CodexUsageErrorCode
}

export async function fetchUsage(provider?: string): Promise<UsageResult> {
  return apiFetch<UsageResult>(`/api/usage${provider ? `?provider=${encodeURIComponent(provider)}` : ""}`)
}

export async function fetchAntigravityUsage(options?: { refresh?: boolean }): Promise<AntigravityUsageResult> {
  return apiFetch<AntigravityUsageResult>(`/api/usage/antigravity${options?.refresh ? "?refresh=1" : ""}`)
}

export async function fetchCodexUsage(options?: { refresh?: boolean }): Promise<CodexUsageResult> {
  return apiFetch<CodexUsageResult>(`/api/usage/codex${options?.refresh ? "?refresh=1" : ""}`)
}

interface OAuthLoginHandle {
  url: string
  pendingId: string
  expiresAt: number
}

export interface OAuthCallbackLogin extends OAuthLoginHandle {
  mode: "oauth-callback"
}

export interface OAuthDeviceLogin extends OAuthLoginHandle {
  mode: "oauth-device"
  userCode: string
  intervalMs: number
}

export type OAuthLoginStart = OAuthCallbackLogin | OAuthDeviceLogin
export type OAuthLoginMethod = "callback" | "device"

export type OAuthLoginState = { state: "pending" } | { state: "complete"; result: ExchangeAccountResult }

export async function startOAuthLogin(
  provider: string,
  method: OAuthLoginMethod = "callback",
): Promise<OAuthLoginStart> {
  return apiFetch<OAuthLoginStart>("/api/usage/oauth/authorize", {
    method: "POST",
    body: JSON.stringify({ provider, method }),
  })
}

export async function getOAuthLoginState(
  provider: string,
  pendingId: string,
  method: OAuthLoginMethod = "callback",
): Promise<OAuthLoginState> {
  const query = method === "device" ? "?method=device" : ""
  return apiFetch<OAuthLoginState>(
    `/api/usage/oauth/${encodeURIComponent(provider)}/logins/${encodeURIComponent(pendingId)}${query}`,
  )
}

export async function cancelOAuthLogin(
  provider: string,
  pendingId: string,
  method: OAuthLoginMethod = "callback",
): Promise<void> {
  const query = method === "device" ? "?method=device" : ""
  await apiFetch<void>(
    `/api/usage/oauth/${encodeURIComponent(provider)}/logins/${encodeURIComponent(pendingId)}${query}`,
    {
      method: "DELETE",
    },
  )
}

export async function switchUsageAccount(accountId: string, provider?: string): Promise<UsageResult> {
  return apiFetch<UsageResult>("/api/usage/switch", {
    method: "POST",
    body: JSON.stringify({ accountId, ...(provider ? { provider } : {}) }),
  })
}

export interface AuthorizeAccountResult {
  url: string
  pendingId: string
  expiresAt: number
}

export async function authorizeAccount(): Promise<AuthorizeAccountResult> {
  return apiFetch<AuthorizeAccountResult>("/api/usage/authorize", { method: "POST" })
}

export type ExchangeAccountResult =
  | { ok: true; id: string; label: string; existing: boolean }
  | { ok: false; reason: string; detail?: string; attemptsLeft?: number; retryAfterMs?: number }

export async function exchangeAccount(pendingId: string, code: string): Promise<ExchangeAccountResult> {
  return apiFetch<ExchangeAccountResult>("/api/usage/exchange", {
    method: "POST",
    body: JSON.stringify({ pendingId, code }),
  })
}

export type AddApiKeyAccountResult =
  | { ok: true; id: string; label: string; existing: boolean }
  | { ok: false; reason: string; detail?: string }

export async function addApiKeyAccount(provider: string, key: string): Promise<AddApiKeyAccountResult> {
  let response: Response
  try {
    response = await fetch(`${getApiBaseUrl()}/api/usage/accounts`, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ provider, key }),
    })
  } catch (cause) {
    throw new ApiError(cause instanceof Error ? cause.message : "Network request failed", 0)
  }

  const raw = await response.text()
  try {
    return JSON.parse(raw) as AddApiKeyAccountResult
  } catch (cause) {
    if (!(cause instanceof SyntaxError)) throw cause
    throw new ApiError(raw.trim() || `${response.status} ${response.statusText}`, response.status)
  }
}

export async function deleteUsageAccount(accountId: string): Promise<void> {
  await apiFetch<void>(`/api/usage/accounts/${encodeURIComponent(accountId)}`, { method: "DELETE" })
}

// ---------------------------------------------------------------------------
// Session File Preview API — /api/repos/:repoId/sessions/:id/files
// ---------------------------------------------------------------------------

export interface SessionFile {
  path: string
  ext: string
}

export async function getSessionFiles(repoId: string, sessionId: string): Promise<SessionFile[]> {
  return apiFetch<SessionFile[]>(`${repoBase(repoId)}/sessions/${encodeURIComponent(sessionId)}/files`)
}

export function getSessionFileUrl(repoId: string, sessionId: string, filePath: string): string {
  const encodedPath = filePath
    .split("/")
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join("/")
  return `${getApiBaseUrl()}${repoBase(repoId)}/sessions/${encodeURIComponent(sessionId)}/files/${encodedPath}`
}

export function getSessionAbsoluteFileUrl(repoId: string, sessionId: string, filePath: string): string {
  const qs = new URLSearchParams({ path: filePath }).toString()
  return `${getApiBaseUrl()}${repoBase(repoId)}/sessions/${encodeURIComponent(sessionId)}/file?${qs}`
}

export interface SessionFileDiff {
  path: string
  diff: string
  additions: number
  deletions: number
  untracked?: boolean
  truncated?: boolean
  empty?: boolean
}

export async function getSessionFileDiff(
  repoId: string,
  sessionId: string,
  filePath: string,
): Promise<SessionFileDiff> {
  const qs = new URLSearchParams({ path: filePath }).toString()
  return apiFetch<SessionFileDiff>(`${repoBase(repoId)}/sessions/${encodeURIComponent(sessionId)}/diff?${qs}`)
}

// ---------------------------------------------------------------------------
// Analytics API — /api/analytics/summary
// ---------------------------------------------------------------------------

export interface AnalyticsSummary {
  cost: number
  tokensInput: number
  tokensOutput: number
  tokensReasoning: number
  tokensCacheRead: number
  tokensCacheWrite: number
  sessionCount: number
}

export interface AnalyticsGroup extends AnalyticsSummary {
  key: string
  label: string
  repoId?: string
  date?: string
  agent?: string
  modelId?: string
  customAgentId?: string | null
  isSystem: boolean
}

export interface AnalyticsResponse {
  groups: AnalyticsGroup[]
  total: AnalyticsSummary
}

export async function fetchAnalyticsSummary(
  from: number,
  to: number,
  groupBy: "repo" | "day" | "agent",
  repoId?: string,
): Promise<AnalyticsResponse> {
  const params = new URLSearchParams({ from: String(from), to: String(to), groupBy })
  if (repoId) params.set("repoId", repoId)
  return apiFetch<AnalyticsResponse>(`/api/analytics/summary?${params}`)
}

// ---------------------------------------------------------------------------
// Cross-repo Inbox & Workbench API
// ---------------------------------------------------------------------------

export type InboxItemType = "session" | "issue" | "pr"
export const ALL_INBOX_SOURCES = ["session", "scheduled", "issue", "pr"] as const
export type InboxSource = (typeof ALL_INBOX_SOURCES)[number]
export type InboxTriageStatus = "inbox" | "bookmarked" | "snoozed" | "archived"
export type InboxEventType =
  | "needs_input"
  | "error"
  | "completed"
  | "running"
  | "issue_comment"
  | "issue_updated"
  | "pr_opened"
  | "pr_conflict"
  | "pr_comment"
export type InboxBucket = "inbox" | "running" | "bookmarked" | "snoozed" | "archived"
export type InboxAction = "read" | "unread" | "archive" | "unarchive" | "snooze" | "bookmark" | "unbookmark"

export interface InboxLinkedRef {
  id: string
  number: number
  title: string
  state: string
}

export interface InboxItem {
  itemKey: string
  itemType?: InboxItemType
  source?: InboxSource
  scheduledTaskId?: string | null
  scheduledTaskName?: string | null
  sessionId: string
  repoId: string
  repoName: string
  peerId?: string
  peerName?: string
  isLocal?: boolean
  repoLocalPath: string
  sessionTitle: string
  agent: string | null
  customAgentId: string | null
  customAgentName: string | null
  runtimeType: string
  issueId: string | null
  issueNumber?: number | null
  prId?: string | null
  prNumber?: number | null
  entityState?: string | null
  triageStatus: InboxTriageStatus
  eventType: InboxEventType
  liveStatus: string
  previewText: string
  readAt: number | null
  archivedAt: number | null
  bookmarkedAt?: number | null
  snoozedUntil: number | null
  lastEventAt: number
  linkCount: number
  linkedIssues?: InboxLinkedRef[]
  linkedPrs?: InboxLinkedRef[]
  todoDone?: number
  todoTotal?: number
  sessionCompletedAt: number | null
}

export interface InboxCounts {
  inbox: number
  unread: number
  running: number
  bookmarked: number
  snoozed: number
  archived: number
}

export interface InboxListResponse {
  items: InboxItem[]
  counts: InboxCounts
}

export async function listInbox(params?: {
  bucket?: InboxBucket
  repoId?: string
  agent?: string
  sources?: InboxSource[]
}): Promise<InboxListResponse> {
  const qs = new URLSearchParams()
  if (params?.bucket) qs.set("bucket", params.bucket)
  if (params?.repoId) qs.set("repoId", params.repoId)
  if (params?.agent) qs.set("agent", params.agent)
  if (params?.sources && params.sources.length > 0 && params.sources.length < ALL_INBOX_SOURCES.length) {
    qs.set("sources", params.sources.join(","))
  }
  appendPeerScope(qs)
  const suffix = qs.toString()
  return apiFetch<InboxListResponse>(`/api/inbox${suffix ? `?${suffix}` : ""}`)
}

export async function updateInboxItem(
  idOrKey: string,
  action: InboxAction,
  opts?: { snoozedUntil?: number },
): Promise<void> {
  await apiFetch<unknown>(`/api/inbox/${encodeURIComponent(idOrKey)}`, {
    method: "PATCH",
    body: JSON.stringify({ action, ...(opts?.snoozedUntil ? { snoozedUntil: opts.snoozedUntil } : {}) }),
  })
}

export async function batchUpdateInbox(params: {
  action: "mark_all_read" | "archive_read" | "archive"
  sessionIds?: string[]
  itemKeys?: string[]
  repoId?: string
  sources?: InboxSource[]
}): Promise<{ ok: boolean; affected: number }> {
  return apiFetch<{ ok: boolean; affected: number }>("/api/inbox/batch", {
    method: "POST",
    body: JSON.stringify(params),
  })
}

export type WorkViewId = "running" | "attention" | "issues" | "pulls" | "recent"

export interface WorkViewCounts {
  running: number
  attention: number
  issues: number
  pulls: number
  recent: number
}

export interface WorkProjectSummary {
  repoId: string
  repoName: string
  peerId?: string
  peerName?: string
  isLocal?: boolean
  localPath: string
  branch: string | null
  runningCount: number
  activeSessionCount: number
  openIssueCount: number
  openPrCount: number
}

export interface WorkOverviewResponse {
  viewCounts: WorkViewCounts
  projects: WorkProjectSummary[]
}

export interface WorkSessionItem {
  kind: "session"
  id: string
  repoId: string
  repoName: string
  peerId?: string
  peerName?: string
  isLocal?: boolean
  title: string
  agent: string | null
  customAgentId: string | null
  customAgentName: string | null
  runtimeType: string
  liveStatus: string
  eventType: string | null
  previewText: string
  todoDone: number
  todoTotal: number
  issueId: string | null
  completedAt: number | null
  updatedAt: number
}

export interface WorkIssueItem {
  kind: "issue"
  id: string
  repoId: string
  repoName: string
  peerId?: string
  peerName?: string
  isLocal?: boolean
  number: number
  title: string
  state: string
  labels: Array<{ id: number; name: string; color: string }>
  milestoneTitle: string | null
  authorLogin: string | null
  commentCount: number
  sessionCount: number
  activeAgentName: string | null
  activeAgentRunning: boolean
  updatedAt: number
}

export interface WorkPrItem {
  kind: "pr"
  id: string
  repoId: string
  repoName: string
  peerId?: string
  peerName?: string
  isLocal?: boolean
  number: number
  title: string
  state: string
  headBranch: string
  baseBranch: string
  mergeable: string | null
  draft: number
  additions: number | null
  deletions: number | null
  changedFilesCount: number | null
  commentCount: number
  authorLogin: string | null
  sessionCount: number
  updatedAt: number
}

export type WorkListItem = WorkSessionItem | WorkIssueItem | WorkPrItem

export interface WorkProjectItemsResponse {
  repoId: string
  repoName: string
  sessions: WorkSessionItem[]
  sessionsTotal: number
  issues: WorkIssueItem[]
  issuesTotal: number
  pulls: WorkPrItem[]
  pullsTotal: number
}

export interface WorkViewResponse {
  viewId: WorkViewId
  items: WorkListItem[]
  total: number
}

export async function getWorkOverview(): Promise<WorkOverviewResponse> {
  const qs = new URLSearchParams()
  appendPeerScope(qs)
  const suffix = qs.toString()
  return apiFetch<WorkOverviewResponse>(`/api/work/overview${suffix ? `?${suffix}` : ""}`)
}

export async function saveWorkProjectOrder(repoIds: string[]): Promise<{ ok: boolean; repoIds: string[] }> {
  return apiFetch<{ ok: boolean; repoIds: string[] }>("/api/work/projects/order", {
    method: "PUT",
    body: JSON.stringify({ repoIds }),
  })
}

export async function getWorkProjectItems(repoId: string, limit = 6): Promise<WorkProjectItemsResponse> {
  return apiFetch<WorkProjectItemsResponse>(`/api/work/projects/${encodeURIComponent(repoId)}/items?limit=${limit}`)
}

export async function listWorkViewItems(
  viewId: WorkViewId,
  params?: {
    repoId?: string
    agentId?: string
    q?: string
    state?: string
    limit?: number
    offset?: number
  },
): Promise<WorkViewResponse> {
  const qs = new URLSearchParams()
  if (params?.repoId) qs.set("repoId", params.repoId)
  if (params?.agentId) qs.set("agentId", params.agentId)
  if (params?.q) qs.set("q", params.q)
  if (params?.state) qs.set("state", params.state)
  if (params?.limit != null) qs.set("limit", String(params.limit))
  if (params?.offset != null) qs.set("offset", String(params.offset))
  appendPeerScope(qs)
  const suffix = qs.toString()
  return apiFetch<WorkViewResponse>(`/api/work/views/${encodeURIComponent(viewId)}${suffix ? `?${suffix}` : ""}`)
}

// ---------------------------------------------------------------------------
// Scheduled Tasks API — /api/scheduled-tasks
// ---------------------------------------------------------------------------

export type ScheduleType = "cron" | "once"
export type OverlapPolicy = "skip" | "allow"
export type InboxNotifyPolicy = "always" | "errors_only" | "never"
export type ScheduledTaskRunStatus = "running" | "succeeded" | "failed" | "skipped"

export interface ScheduledTask {
  id: string
  name: string
  description: string
  repoId: string
  repoName: string
  peerId?: string
  peerName?: string
  isLocal?: boolean
  customAgentId: string | null
  customAgentName: string | null
  agent: string | null
  runtimeType: string | null
  effectiveRuntimeType: string
  prompt: string
  scheduleType: ScheduleType
  cronExpr: string | null
  scheduleLabel: string
  runAt: number | null
  timezone: string
  enabled: boolean
  overlapPolicy: OverlapPolicy
  inboxNotifyPolicy: InboxNotifyPolicy
  maxConsecutiveFailures: number
  consecutiveFailures: number
  createdBy: "user" | "ai"
  createdBySessionId: string | null
  lastRunAt: number | null
  lastStatus: ScheduledTaskRunStatus | null
  lastError: string | null
  lastSessionId: string | null
  nextRunAt: number | null
  runCount: number
  createdAt: number
  updatedAt: number
}

export interface ScheduledTaskRun {
  id: string
  taskId: string
  sessionId: string | null
  sessionTitle: string | null
  triggerType: "schedule" | "manual"
  status: ScheduledTaskRunStatus
  error: string | null
  startedAt: number
  finishedAt: number | null
}

export interface ScheduledTaskListResponse {
  tasks: ScheduledTask[]
  defaultTimezone: string
}

export interface ScheduledTaskDetailResponse {
  task: ScheduledTask
  runs: ScheduledTaskRun[]
}

export interface CronPreviewResponse {
  valid: boolean
  normalized?: string
  description?: string
  timezone?: string
  nextRuns: number[]
  error?: string
}

export interface CreateScheduledTaskPayload {
  name: string
  description?: string
  repoId: string
  customAgentId?: string | null
  agent?: string | null
  runtimeType?: string | null
  prompt: string
  scheduleType: ScheduleType
  cronExpr?: string | null
  runAt?: number | null
  timezone?: string
  enabled?: boolean
  overlapPolicy?: OverlapPolicy
  inboxNotifyPolicy?: InboxNotifyPolicy
  maxConsecutiveFailures?: number
}

export type UpdateScheduledTaskPayload = Partial<CreateScheduledTaskPayload>

export async function listScheduledTasks(params?: {
  repoId?: string
  customAgentId?: string
  enabled?: boolean
  createdBy?: "user" | "ai"
}): Promise<ScheduledTaskListResponse> {
  const qs = new URLSearchParams()
  if (params?.repoId) qs.set("repoId", params.repoId)
  if (params?.customAgentId) qs.set("customAgentId", params.customAgentId)
  if (params?.enabled !== undefined) qs.set("enabled", String(params.enabled))
  if (params?.createdBy) qs.set("createdBy", params.createdBy)
  appendPeerScope(qs)
  const suffix = qs.toString()
  return apiFetch<ScheduledTaskListResponse>(`/api/scheduled-tasks${suffix ? `?${suffix}` : ""}`)
}

export async function getScheduledTask(id: string): Promise<ScheduledTaskDetailResponse> {
  return apiFetch<ScheduledTaskDetailResponse>(`/api/scheduled-tasks/${encodeURIComponent(id)}`)
}

export async function createScheduledTask(payload: CreateScheduledTaskPayload): Promise<ScheduledTask> {
  return apiFetch<ScheduledTask>("/api/scheduled-tasks", {
    method: "POST",
    body: JSON.stringify(payload),
  })
}

export async function updateScheduledTask(id: string, payload: UpdateScheduledTaskPayload): Promise<ScheduledTask> {
  return apiFetch<ScheduledTask>(`/api/scheduled-tasks/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  })
}

export async function deleteScheduledTask(id: string): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(`/api/scheduled-tasks/${encodeURIComponent(id)}`, {
    method: "DELETE",
  })
}

export async function triggerScheduledTask(id: string): Promise<{ run: ScheduledTaskRun; sessionId: string | null }> {
  return apiFetch<{ run: ScheduledTaskRun; sessionId: string | null }>(
    `/api/scheduled-tasks/${encodeURIComponent(id)}/trigger`,
    { method: "POST" },
  )
}

export async function previewCronExpr(cronExpr: string, timezone?: string, count = 3): Promise<CronPreviewResponse> {
  return apiFetch<CronPreviewResponse>("/api/scheduled-tasks/preview-cron", {
    method: "POST",
    body: JSON.stringify({ cronExpr, timezone, count }),
  })
}

// ---------------------------------------------------------------------------
// Cross-Repo Dev API — /api/dev
// ---------------------------------------------------------------------------

export interface DevIssuesResponse {
  items: Issue[]
  total: number
  tags: Tag[]
  milestones: Milestone[]
}

export interface DevPullsResponse {
  items: PersistentPullRequest[]
  total: number
}

export interface DevSyncResponse {
  synced: number
  total: number
  failed: Array<{ repoId: string; repoName: string; error: string }>
}

export async function listDevIssues(params?: { repoId?: string | null; state?: string }): Promise<DevIssuesResponse> {
  const qs = new URLSearchParams()
  if (params?.repoId) qs.set("repoId", params.repoId)
  if (params?.state) qs.set("state", params.state)
  appendPeerScope(qs)
  const suffix = qs.toString()
  return apiFetch<DevIssuesResponse>(`/api/dev/issues${suffix ? `?${suffix}` : ""}`)
}

export async function listDevPulls(params?: { repoId?: string | null; state?: string }): Promise<DevPullsResponse> {
  const qs = new URLSearchParams()
  if (params?.repoId) qs.set("repoId", params.repoId)
  if (params?.state) qs.set("state", params.state)
  appendPeerScope(qs)
  const suffix = qs.toString()
  return apiFetch<DevPullsResponse>(`/api/dev/pulls${suffix ? `?${suffix}` : ""}`)
}

export async function syncDev(repoId?: string | null): Promise<DevSyncResponse> {
  return apiFetch<DevSyncResponse>("/api/dev/sync", {
    method: "POST",
    body: JSON.stringify(repoId ? { repoId } : {}),
  })
}

export interface RunSessionsResponse {
  items: Session[]
  total: number
  statuses: Record<string, string>
  allLinks: Record<string, SessionLinkSummary>
}

export async function listRunSessions(params?: {
  repoId?: string | null
  limit?: number
}): Promise<RunSessionsResponse> {
  const qs = new URLSearchParams()
  if (params?.repoId) qs.set("repoId", params.repoId)
  if (params?.limit) qs.set("limit", String(params.limit))
  appendPeerScope(qs)
  const suffix = qs.toString()
  return apiFetch<RunSessionsResponse>(`/api/run/sessions${suffix ? `?${suffix}` : ""}`)
}

// ---------------------------------------------------------------------------
// Cross-Repo Kanban Board API — /api/board
// ---------------------------------------------------------------------------

export type BoardColumn = "backlog" | "in_progress" | "in_review" | "done"
export type BoardAttention = "needs_input" | "error" | null

export interface BoardLinkedPr {
  id: string
  number: number
  title: string
  state: string
  draft: number
  mergeable: string | null
  mergedAt: number | null
  htmlUrl: string | null
}

export interface BoardActiveAgent {
  id?: string
  name: string
  running: boolean
}

export interface BoardCard {
  issueId: string
  repoId: string
  repoName: string
  peerId?: string
  peerName?: string
  isLocal?: boolean
  number: number
  title: string
  state: string
  htmlUrl: string | null
  labels: Array<{ id: number; name: string; color: string }>
  authorLogin: string | null
  authorAvatar: string | null
  commentCount: number
  createdAt: number
  updatedAt: number
  column: BoardColumn
  attention: BoardAttention
  liveStatus: string | null
  latestSessionId: string | null
  latestSessionTitle: string | null
  sessionCount: number
  activeAgent: BoardActiveAgent | null
  linkedPrs: BoardLinkedPr[]
}

export interface BoardCounts {
  backlog: number
  in_progress: number
  in_review: number
  done: number
  needsAction: number
  running: number
  total: number
}

export interface BoardResponse {
  columns: Record<BoardColumn, BoardCard[]>
  counts: BoardCounts
  updatedAt: number
}

export async function getBoard(params?: {
  repoId?: string | null
  agentId?: string | null
  q?: string
  agentOnly?: boolean
  doneLimit?: number
}): Promise<BoardResponse> {
  const qs = new URLSearchParams()
  if (params?.repoId) qs.set("repoId", params.repoId)
  if (params?.agentId) qs.set("agentId", params.agentId)
  if (params?.q?.trim()) qs.set("q", params.q.trim())
  if (params?.agentOnly) qs.set("agentOnly", "true")
  if (params?.doneLimit !== undefined) qs.set("doneLimit", String(params.doneLimit))
  appendPeerScope(qs)
  const suffix = qs.toString()
  return apiFetch<BoardResponse>(`/api/board${suffix ? `?${suffix}` : ""}`)
}

// ---------------------------------------------------------------------------
// Global unified search (⌘K Command Palette)
// ---------------------------------------------------------------------------

export type GlobalSearchCategory =
  | "sessions"
  | "messages"
  | "issues"
  | "pulls"
  | "schedules"
  | "memories"
  | "fragments"
  | "files"

export interface SearchGroupResult<T> {
  items: T[]
  total: number
}

export interface SearchSessionItem {
  id: string
  repoId: string | null
  repoName: string | null
  title: string
  agent: string | null
  customAgentId: string | null
  customAgentName: string | null
  runtimeType: string
  triageStatus: string | null
  eventType: string | null
  readAt: number | null
  pinnedAt: number | null
  completedAt: number | null
  previewText: string
  updatedAt: number
  score: number
  matchSource?: string
  snippet?: string
}

export interface SearchIssueItem {
  id: string
  repoId: string
  repoName: string
  number: number
  title: string
  state: string
  htmlUrl: string | null
  labels: Array<{ id: number; name: string; color: string }>
  authorLogin: string | null
  commentCount: number
  updatedAt: number
  score: number
  matchSource?: string
  snippet?: string
}

export interface SearchPrItem {
  id: string
  repoId: string
  repoName: string
  number: number
  title: string
  state: string
  htmlUrl: string | null
  headBranch: string
  baseBranch: string
  draft: number
  authorLogin: string | null
  labels: Array<{ id: number; name: string; color: string }>
  updatedAt: number
  score: number
  matchSource?: string
  snippet?: string
}

export interface SearchScheduleItem {
  id: string
  name: string
  description: string
  repoId: string
  repoName: string
  customAgentId: string | null
  customAgentName: string | null
  scheduleType: string
  cronExpr: string | null
  enabled: boolean
  lastStatus: string | null
  nextRunAt: number | null
  updatedAt: number
  score: number
  matchSource?: string
  snippet?: string
}

export interface SearchMemoryItem {
  id: string
  customAgentId: string
  customAgentName: string
  content: string
  category: string
  importance: number
  updatedAt: number
  score: number
  matchSource?: string
  snippet?: string
}

export interface SearchFragmentItem {
  id: string
  name: string
  content: string
  repoId: string | null
  repoName: string | null
  updatedAt: number
  score: number
  matchSource?: string
  snippet?: string
}

export interface SearchMessageItem {
  id: string
  sessionId: string
  repoId: string | null
  repoName: string | null
  sessionTitle: string
  agentName: string | null
  role: string
  updatedAt: number
  score: number
  matchSource: "message" | "todo"
  snippet: string
}

export interface SearchFileItem {
  id: string
  repoId: string
  repoName: string
  path: string
  filename: string
  directory: string
  score: number
}

export interface GlobalSearchResponse {
  query: string
  tookMs: number
  groups: {
    sessions: SearchGroupResult<SearchSessionItem>
    messages: SearchGroupResult<SearchMessageItem>
    issues: SearchGroupResult<SearchIssueItem>
    pulls: SearchGroupResult<SearchPrItem>
    schedules: SearchGroupResult<SearchScheduleItem>
    memories: SearchGroupResult<SearchMemoryItem>
    fragments: SearchGroupResult<SearchFragmentItem>
    files: SearchGroupResult<SearchFileItem>
  }
}

export async function globalSearch(
  params: {
    q?: string
    scope?: string
    repoId?: string | null
    limit?: number
  },
  init?: { signal?: AbortSignal },
): Promise<GlobalSearchResponse> {
  const qs = new URLSearchParams()
  if (params.q !== undefined) qs.set("q", params.q)
  if (params.scope) qs.set("scope", params.scope)
  if (params.repoId) qs.set("repoId", params.repoId)
  if (params.limit !== undefined) qs.set("limit", String(params.limit))
  appendPeerScope(qs)
  const suffix = qs.toString()
  return apiFetch<GlobalSearchResponse>(`/api/search${suffix ? `?${suffix}` : ""}`, {
    signal: init?.signal,
  })
}

// ---------------------------------------------------------------------------
// Multi-Device Peer Federation API — /api/peers
// ---------------------------------------------------------------------------

export interface PeersListResponse {
  self: PeerSelfInfo
  peers: PeerInfo[]
}

export async function listPeers(): Promise<PeersListResponse> {
  return apiFetch<PeersListResponse>("/api/peers")
}

export async function updateSelfPeer(patch: {
  peerName?: string
  advertisedUrl?: string | null
  regenerateToken?: boolean
  syncScope?: Partial<PeerSyncScope>
  tags?: string[]
  description?: string
}): Promise<PeerSelfInfo> {
  return apiFetch<PeerSelfInfo>("/api/peers/self", {
    method: "PUT",
    body: JSON.stringify(patch),
  })
}

export async function addPeer(payload: { url: string; pairToken: string; name?: string }): Promise<PeerInfo> {
  return apiFetch<PeerInfo>("/api/peers", {
    method: "POST",
    body: JSON.stringify(payload),
  })
}

export async function updatePeer(
  peerId: string,
  patch: { name?: string; url?: string; authToken?: string; enabled?: boolean },
): Promise<PeerInfo> {
  return apiFetch<PeerInfo>(`/api/peers/${encodeURIComponent(peerId)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  })
}

export async function deletePeer(peerId: string): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(`/api/peers/${encodeURIComponent(peerId)}`, {
    method: "DELETE",
  })
}

export async function pingPeer(peerId: string): Promise<{ online: boolean; peer: PeerInfo | null }> {
  return apiFetch<{ online: boolean; peer: PeerInfo | null }>(`/api/peers/${encodeURIComponent(peerId)}/ping`, {
    method: "POST",
  })
}

export async function syncPeer(peerId: string, full = false): Promise<{ ok: boolean; summary: PeerSyncSummary }> {
  return apiFetch<{ ok: boolean; summary: PeerSyncSummary }>(
    `/api/peers/${encodeURIComponent(peerId)}/sync${full ? "?full=true" : ""}`,
    { method: "POST" },
  )
}

export interface PeerSyncAllResultItem {
  peerId: string
  peerName: string
  ok: boolean
  summary?: PeerSyncSummary
  error?: string
}

export async function syncAllPeers(full = false): Promise<{ ok: boolean; results: PeerSyncAllResultItem[] }> {
  return apiFetch<{ ok: boolean; results: PeerSyncAllResultItem[] }>(`/api/peers/sync-all${full ? "?full=true" : ""}`, {
    method: "POST",
  })
}

// ---------------------------------------------------------------------------
// Multi-Repo & Multi-Node Task Delegation API — /api/delegations
// ---------------------------------------------------------------------------

export type DelegationStatus = "running" | "needs_input" | "completed" | "failed" | "cancelled"

export interface ClusterRepoInfo {
  id: string
  remoteRepoId: string
  name: string
  gitUrl: string
  localPath: string
  status: string
  runtimeType: string
  worktreeEnabled: boolean
}

export interface ClusterNodeInfo {
  peerId: string
  peerName: string
  isLocal: boolean
  status: "online"
  platform: string
  hostname: string
  runtimes: string[]
  tags: string[]
  description: string
  latencyMs: number | null
  runningCount: number
  repoCount: number
  repos: ClusterRepoInfo[]
}

export interface TaskDelegation {
  id: string
  parentSessionId: string
  parentRepoId: string
  qualifiedParentRepoId?: string
  ownerPeerId?: string | null
  ownerPeerName?: string
  targetPeerId: string | null
  targetPeerName: string
  targetRepoId: string
  qualifiedRepoId: string
  targetRepoName: string
  isRemote: boolean
  childSessionId: string
  customAgentId: string | null
  customAgentName: string | null
  runtimeType: string | null
  title: string
  prompt: string
  depth: number
  status: DelegationStatus
  riskLevel?: RiskLevel
  acceptanceCriteria?: string[]
  maxRounds?: number
  followupCount?: number
  resultSummary: string | null
  error: string | null
  todoDone: number
  todoTotal: number
  autoWakeParent: boolean
  parentWokenAt: number | null
  createdAt: number
  updatedAt: number
  finishedAt: number | null
}

export async function listClusterNodes(): Promise<{ nodes: ClusterNodeInfo[] }> {
  return apiFetch<{ nodes: ClusterNodeInfo[] }>("/api/delegations/nodes")
}

export async function listDelegations(params: {
  parentSessionId?: string
  parentRepoId?: string | null
  status?: DelegationStatus
  refresh?: boolean
  scope?: "all" | "local"
}): Promise<{ items: TaskDelegation[] }> {
  const qs = new URLSearchParams()
  if (params.parentSessionId) qs.set("parentSessionId", params.parentSessionId)
  if (params.parentRepoId) qs.set("parentRepoId", params.parentRepoId)
  if (params.status) qs.set("status", params.status)
  if (params.scope) qs.set("scope", params.scope)
  if (params.refresh === false) qs.set("refresh", "false")
  const suffix = qs.toString()
  return apiFetch<{ items: TaskDelegation[] }>(`/api/delegations${suffix ? `?${suffix}` : ""}`)
}

export async function dispatchDelegation(payload: {
  parentSessionId: string
  parentRepoId: string
  title?: string
  prompt: string
  repo?: string
  peer?: string
  requiredTags?: string[]
  preferRemote?: boolean
  agent?: string
  runtimeType?: string
  autoWakeParent?: boolean
  riskLevel?: RiskLevel
  acceptanceCriteria?: string[]
  maxRounds?: number
}): Promise<TaskDelegation> {
  return apiFetch<TaskDelegation>("/api/delegations", {
    method: "POST",
    body: JSON.stringify(payload),
  })
}

export async function followupDelegation(
  id: string,
  message: string,
  parentRepoId?: string | null,
): Promise<TaskDelegation> {
  const qs = parentRepoId ? `?parentRepoId=${encodeURIComponent(parentRepoId)}` : ""
  return apiFetch<TaskDelegation>(`/api/delegations/${encodeURIComponent(id)}/followup${qs}`, {
    method: "POST",
    body: JSON.stringify({ message }),
  })
}

export async function cancelDelegation(id: string, parentRepoId?: string | null): Promise<TaskDelegation> {
  const qs = parentRepoId ? `?parentRepoId=${encodeURIComponent(parentRepoId)}` : ""
  return apiFetch<TaskDelegation>(`/api/delegations/${encodeURIComponent(id)}/cancel${qs}`, {
    method: "POST",
  })
}

// ---------------------------------------------------------------------------
// Commander (Global Multi-Agent Orchestrator & Human Approval Gates)
// ---------------------------------------------------------------------------

export interface CommanderApproval {
  id: string
  sessionId: string
  repoId: string
  gateType: ApprovalGateType
  riskLevel: RiskLevel
  title: string
  summary: string
  evidence: string[]
  risks: string[]
  options: string[]
  relatedDelegationIds: string[]
  relatedPrUrl: string | null
  status: ApprovalStatus
  decisionNote: string | null
  decidedOption: string | null
  createdAt: number
  updatedAt: number
  decidedAt: number | null
}

export interface CommanderSessionSummary {
  id: string
  repoId: string
  customAgentId: string | null
  customAgentName: string | null
  title: string
  agent: string | null
  runtimeType: string
  cost: number
  status: string
  completedAt: number | null
  pinnedAt: number | null
  timeCreated: number
  timeUpdated: number
}

export interface CommanderBootstrapResponse {
  workspace: {
    id: string
    name: string
    localPath: string
    runtimeType: string
    running: boolean
    runningRuntimes: string[]
  }
  commanders: CustomAgent[]
  defaultCommanderId: string
  sessions: CommanderSessionSummary[]
  pendingApprovals: CommanderApproval[]
  pendingApprovalsCount: number
  clusterSummary: {
    nodeCount: number
    repoCount: number
    nodes: Array<{
      peerId: string
      peerName: string
      isLocal: boolean
      platform: string
      tags: string[]
      runningCount: number
      repoCount: number
      runtimes?: string[]
      runtimeHealth?: Record<string, RuntimeHealthEntry>
    }>
  }
}

export type RuntimeHealthLevel = "healthy" | "degraded" | "unavailable"

export interface RuntimeHealthEntry {
  installed: boolean
  enabled: boolean
  version?: string
  health: RuntimeHealthLevel
  reason?: string
  checkedAt: number
  cooldownUntil?: number
}

export interface CommanderNodeSummary {
  peerId: string
  peerName: string
  isLocal: boolean
  platform: string
  tags: string[]
  description: string
  runningCount: number
  repoCount: number
  latencyMs: number | null
  runtimes: string[]
  runtimeHealth: Record<string, RuntimeHealthEntry>
}

export type CommanderRepoProfileStatus = "empty" | "refreshing" | "ready" | "stale" | "failed"

export interface CommanderRepoProfileStructured {
  positioning: {
    summary?: string
    ownership?: string
    stage?: string
  }
  capabilities: string[]
  nonGoals: string[]
  techStack: string[]
  envConstraints: string[]
  relations: {
    upstream: string[]
    downstream: string[]
    protocols: string[]
  }
  verifyCommands: {
    build?: string
    test?: string
    lint?: string
    sources?: string[]
  }
  redlines: {
    highRiskPaths: string[]
    collaborationRules: string[]
  }
}

export type PartialCommanderRepoProfileStructured = {
  positioning?: {
    summary?: string
    ownership?: string
    stage?: string
  }
  capabilities?: string[]
  nonGoals?: string[]
  techStack?: string[]
  envConstraints?: string[]
  relations?: {
    upstream?: string[]
    downstream?: string[]
    protocols?: string[]
  }
  verifyCommands?: {
    build?: string
    test?: string
    lint?: string
    sources?: string[]
  }
  redlines?: {
    highRiskPaths?: string[]
    collaborationRules?: string[]
  }
}

export interface CommanderRepoInstance {
  peerId: string
  peerName: string
  isLocal: boolean
  repoId: string
  qualifiedRepoId: string
  name: string
  gitUrl: string
  localPath: string
  status: string
  runtimeType: string
  platform: string
  tags: string[]
}

export interface CommanderRepoProfile {
  repoKey: string
  displayName: string
  gitUrl: string | null
  domainGroup: string
  summaryOneLiner: string | null
  structuredData: CommanderRepoProfileStructured | null
  profileMarkdown: string | null
  humanNotes: string
  pinnedFields: string[]
  status: CommanderRepoProfileStatus
  analyzedCommitSha: string | null
  analyzedBranch: string | null
  analyzedPeerId: string | null
  analyzedAt: number | null
  lastDelegationId: string | null
  lastError: string | null
  updatedByPeerId: string | null
  createdAt: number | null
  updatedAt: number | null
  persisted?: boolean
  instances?: CommanderRepoInstance[]
}

export type CommanderProfileRefreshMode = "single" | "missing" | "stale" | "all"
export type CommanderRefreshJobStatus = "running" | "completed" | "failed"
export type CommanderRefreshJobItemStatus = "queued" | "running" | "succeeded" | "failed" | "skipped"

export interface CommanderRefreshJobItem {
  repoKey: string
  displayName: string
  targetPeerId: string | null
  targetPeerName: string | null
  targetRepoId: string | null
  status: CommanderRefreshJobItemStatus
  delegationId: string | null
  error: string | null
  startedAt: number | null
  finishedAt: number | null
}

export interface CommanderRefreshJobSnapshot {
  id: string
  mode: CommanderProfileRefreshMode
  status: CommanderRefreshJobStatus
  total: number
  completed: number
  succeeded: number
  failed: number
  skipped: number
  items: CommanderRefreshJobItem[]
  startedAt: number
  finishedAt: number | null
}

export interface CommanderRepoScope {
  mode: "all" | "include" | "exclude"
  repoKeys?: string[]
  domains?: string[]
}

export interface CommanderRoutingPolicy {
  byRiskLevel: {
    L0?: string | null
    L1?: string | null
    L2?: string | null
    L3?: string | null
  }
  fallbackOrder: string[]
  maxConcurrencyPerNode: number
}

export interface CommanderGovernancePolicy {
  defaultMaxRounds: number
  requirePlanApprovalForL3: boolean
  globalRedlines: string[]
}

export interface CommanderConfig {
  id: string
  agentId: string | null
  repoScope: CommanderRepoScope
  routingPolicy: CommanderRoutingPolicy
  governancePolicy: CommanderGovernancePolicy
  updatedByPeerId: string | null
  createdAt: number
  updatedAt: number
}

export interface CommanderConfigPatch {
  agentId?: string | null
  repoScope?: Partial<CommanderRepoScope>
  routingPolicy?: {
    byRiskLevel?: Partial<CommanderRoutingPolicy["byRiskLevel"]>
    fallbackOrder?: string[]
    maxConcurrencyPerNode?: number
  }
  governancePolicy?: Partial<CommanderGovernancePolicy>
  updatedByPeerId?: string | null
}

export interface CommanderRepoProfilePatch {
  displayName?: string
  domainGroup?: string
  summaryOneLiner?: string | null
  humanNotes?: string
  pinnedFields?: string[]
  profileMarkdown?: string | null
  structuredData?: PartialCommanderRepoProfileStructured | null
  updatedByPeerId?: string | null
}

export interface CommanderImportRepoProfileItem {
  repoKey?: string
  repoId?: string
  peerId?: string | null
  displayName?: string
  gitUrl?: string | null
  domainGroup?: string
  summaryOneLiner?: string | null
  structuredData?: PartialCommanderRepoProfileStructured | null
  profileMarkdown?: string | null
  humanNotes?: string
  pinnedFields?: string[]
  status?: CommanderRepoProfileStatus
  analyzedCommitSha?: string | null
  analyzedBranch?: string | null
  analyzedPeerId?: string | null
  analyzedAt?: number | null
}

export interface CommanderImportRepoProfilesResult {
  imported: number
  created: number
  updated: number
  items: CommanderRepoProfile[]
}

export interface CommanderRefreshProfilesInput {
  mode?: CommanderProfileRefreshMode
  repo?: string
  force?: boolean
}

export interface CommanderNodeProbeResult {
  ok: boolean
  online: boolean
  node: CommanderNodeSummary
}

export interface CommanderNodeUpdatePatch {
  tags?: string[]
  description?: string
}

export async function getDelegation(
  id: string,
  opts?: { parentRepoId?: string | null; refresh?: boolean },
): Promise<TaskDelegation> {
  const qs = new URLSearchParams()
  if (opts?.parentRepoId) qs.set("parentRepoId", opts.parentRepoId)
  if (opts?.refresh === false) qs.set("refresh", "false")
  const suffix = qs.toString()
  return apiFetch<TaskDelegation>(`/api/delegations/${encodeURIComponent(id)}${suffix ? `?${suffix}` : ""}`)
}

export async function getCommanderBootstrap(): Promise<CommanderBootstrapResponse> {
  return apiFetch<CommanderBootstrapResponse>("/api/commander/bootstrap")
}

export async function listCommanderSessions(): Promise<{ sessions: CommanderSessionSummary[] }> {
  return apiFetch<{ sessions: CommanderSessionSummary[] }>("/api/commander/sessions")
}

export async function createCommanderSession(payload: {
  message: string
  title?: string
  customAgentId?: string
  runtimeType?: string
  model?: string
  variant?: string
  configOptions?: Array<{ configId: string; value: string }>
}): Promise<Session & { repoId: string; runtimeType: string }> {
  return apiFetch<Session & { repoId: string; runtimeType: string }>("/api/commander/sessions", {
    method: "POST",
    body: JSON.stringify(payload),
  })
}

export async function listCommanderApprovals(params?: {
  status?: ApprovalStatus
  sessionId?: string
}): Promise<{ items: CommanderApproval[] }> {
  const qs = new URLSearchParams()
  if (params?.status) qs.set("status", params.status)
  if (params?.sessionId) qs.set("sessionId", params.sessionId)
  const suffix = qs.toString()
  return apiFetch<{ items: CommanderApproval[] }>(`/api/commander/approvals${suffix ? `?${suffix}` : ""}`)
}

export async function decideCommanderApproval(
  id: string,
  payload: {
    decision: "approved" | "rejected" | "cancelled"
    note?: string
    selectedOption?: string
  },
): Promise<{ approval: CommanderApproval; woken: boolean }> {
  return apiFetch<{ approval: CommanderApproval; woken: boolean }>(
    `/api/commander/approvals/${encodeURIComponent(id)}/decide`,
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
  )
}

export async function listCommanderDelegations(params?: {
  sessionId?: string
  refresh?: boolean
}): Promise<{ items: TaskDelegation[] }> {
  const qs = new URLSearchParams()
  if (params?.sessionId) qs.set("sessionId", params.sessionId)
  if (params?.refresh === false) qs.set("refresh", "false")
  const suffix = qs.toString()
  return apiFetch<{ items: TaskDelegation[] }>(`/api/commander/delegations${suffix ? `?${suffix}` : ""}`)
}

export async function getCommanderConfig(id?: string): Promise<CommanderConfig> {
  const qs = id?.trim() ? `?id=${encodeURIComponent(id.trim())}` : ""
  return apiFetch<CommanderConfig>(`/api/commander/config${qs}`)
}

export async function updateCommanderConfig(patch: CommanderConfigPatch, id?: string): Promise<CommanderConfig> {
  const qs = id?.trim() ? `?id=${encodeURIComponent(id.trim())}` : ""
  return apiFetch<CommanderConfig>(`/api/commander/config${qs}`, {
    method: "PUT",
    body: JSON.stringify(patch),
  })
}

export async function listCommanderProfiles(params?: {
  query?: string
  domain?: string
  envTag?: string
  peer?: string
  status?: string
}): Promise<{ items: CommanderRepoProfile[]; total: number }> {
  const qs = new URLSearchParams()
  if (params?.query) qs.set("query", params.query)
  if (params?.domain) qs.set("domain", params.domain)
  if (params?.envTag) qs.set("envTag", params.envTag)
  if (params?.peer) qs.set("peer", params.peer)
  if (params?.status) qs.set("status", params.status)
  const suffix = qs.toString()
  return apiFetch<{ items: CommanderRepoProfile[]; total: number }>(
    `/api/commander/profiles${suffix ? `?${suffix}` : ""}`,
  )
}

export async function getCommanderProfile(repoKey: string): Promise<CommanderRepoProfile> {
  return apiFetch<CommanderRepoProfile>(`/api/commander/profiles/${encodeURIComponent(repoKey)}`)
}

export async function updateCommanderProfile(
  repoKey: string,
  patch: CommanderRepoProfilePatch,
): Promise<CommanderRepoProfile> {
  return apiFetch<CommanderRepoProfile>(`/api/commander/profiles/${encodeURIComponent(repoKey)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  })
}

export async function importCommanderProfiles(
  items: CommanderImportRepoProfileItem[],
  updatedByPeerId?: string | null,
): Promise<CommanderImportRepoProfilesResult> {
  const payload = updatedByPeerId !== undefined ? { items, updatedByPeerId } : { items }
  return apiFetch<CommanderImportRepoProfilesResult>("/api/commander/profiles/import", {
    method: "POST",
    body: JSON.stringify(payload),
  })
}

export async function deleteCommanderProfile(
  repoKey: string,
): Promise<{ ok: boolean; deleted: boolean; repoKey: string }> {
  return apiFetch<{ ok: boolean; deleted: boolean; repoKey: string }>(
    `/api/commander/profiles/${encodeURIComponent(repoKey)}`,
    {
      method: "DELETE",
    },
  )
}

export interface CommanderStaleCheckResult {
  checked: number
  markedStale: number
  staleRepos: Array<{
    repoKey: string
    displayName: string
    reason: string
  }>
}

export async function checkCommanderProfilesStale(): Promise<CommanderStaleCheckResult> {
  return apiFetch<CommanderStaleCheckResult>("/api/commander/profiles/check-stale", {
    method: "POST",
  })
}

export async function refreshCommanderProfiles(
  input: CommanderRefreshProfilesInput = {},
): Promise<CommanderRefreshJobSnapshot> {
  return apiFetch<CommanderRefreshJobSnapshot>("/api/commander/profiles/refresh", {
    method: "POST",
    body: JSON.stringify(input),
  })
}

export async function listCommanderRefreshJobs(): Promise<{ items: CommanderRefreshJobSnapshot[]; total: number }> {
  return apiFetch<{ items: CommanderRefreshJobSnapshot[]; total: number }>("/api/commander/profiles/refresh-jobs")
}

export async function getCommanderRefreshJob(jobId: string): Promise<CommanderRefreshJobSnapshot> {
  return apiFetch<CommanderRefreshJobSnapshot>(`/api/commander/profiles/refresh-jobs/${encodeURIComponent(jobId)}`)
}

export async function listCommanderNodes(): Promise<{ nodes: CommanderNodeSummary[] }> {
  return apiFetch<{ nodes: CommanderNodeSummary[] }>("/api/commander/nodes")
}

export async function probeCommanderNode(peerId: string, runtimeType?: string): Promise<CommanderNodeProbeResult> {
  return apiFetch<CommanderNodeProbeResult>(`/api/commander/nodes/${encodeURIComponent(peerId)}/probe`, {
    method: "POST",
    ...(runtimeType ? { body: JSON.stringify({ runtimeType }) } : {}),
  })
}

export async function updateCommanderNode(
  peerId: string,
  patch: CommanderNodeUpdatePatch,
): Promise<CommanderNodeSummary> {
  return apiFetch<CommanderNodeSummary>(`/api/commander/nodes/${encodeURIComponent(peerId)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  })
}
