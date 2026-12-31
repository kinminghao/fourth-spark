import { randomUUID } from "node:crypto"
import { and, asc, desc, eq, inArray, isNull, lt, lte } from "drizzle-orm"
import { isSessionConfigRuntime, RUNTIME_IDS } from "../core/runtime-capabilities"
import type { RuntimeClient } from "../core/runtime-client"
import { runtimeDiscovery } from "../core/runtime-discovery"
import { type PendingQuestion, RuntimeError, type SessionStatus } from "../core/runtime-types"
import { db } from "../db/index"
import { getMessagesPaginated, getTodosFromDB } from "../db/query"
import {
  type CommanderRepoProfileStructured,
  type CommanderRoutingPolicy,
  commanderApprovals,
  commanderRepoProfiles,
  customAgents,
  type DelegationArtifacts,
  type DelegationOutputSection,
  type DelegationPhaseEntry,
  type DelegationWakeMode,
  delegationOutputs,
  messages as messagesTable,
  parts as partsTable,
  type RuntimeHealthEntry,
  type RuntimeHealthLevel,
  repos as reposTable,
  sessions as sessionsTable,
  taskDelegations,
  workspaces as workspacesTable,
} from "../db/schema"
import { logger } from "../middleware/logger"
import { DEFAULT_FALLBACK_ORDER, getCommanderConfig } from "./commander-config-service"
import { isCommanderSession, isCommanderWorkspaceId, normalizeRiskLevel, type RiskLevel } from "./commander-service"
import { DEFAULT_VARIANT } from "./config"
import {
  buildSlimWakeSummary,
  formatUpstreamHandoffsBlock,
  type HandoffFilePayload,
  type HandoffReference,
  materializeHandoffFile,
  type OutputSliceResult,
  parseMarkdownSections,
  sliceOutputText,
  WAKE_SUMMARY_MAX_CHARS,
} from "./delegation-handoff"
import { runGit } from "./git-runner"
import { recordInboxEvent, truncatePreview } from "./inbox-service"
import { getLocalPeerIdentity } from "./peers/identity"
import { peerManager } from "./peers/peer-manager"
import { flushPendingAssetPush } from "./peers/sync-engine"
import { parseQualifiedId, qualifyId } from "./peers/types"
import { runtimeManager } from "./process-manager"
import {
  isSilentEmptyCompletion,
  LOCAL_NODE_KEY,
  type RuntimeHealthTracker,
  resolveStaticNodeRuntimeHealth,
  runtimeHealthTracker,
} from "./runtime-health"
import { launchSession } from "./session-launcher"
import { sessionMonitor } from "./session-monitor"
import { getSessionClient, getSessionRuntimeType, requireSessionClient } from "./session-runtime"
import { DEFAULT_AGENT_ID } from "./system-agents"

export const MAX_DELEGATION_DEPTH = 2
const STARTUP_GRACE_MS = 15_000
const DELEGATION_MONITOR_INTERVAL_MS = 4_000
const DEFAULT_WAIT_TIMEOUT_MS = 600_000
const MIN_WAIT_TIMEOUT_MS = 5_000
const MAX_WAIT_TIMEOUT_MS = 1_800_000
export const MCP_WAIT_DEFAULT_TIMEOUT_SECONDS = 90
export const MCP_WAIT_MAX_TIMEOUT_SECONDS = 120
const DEFAULT_WAIT_POLL_MS = 2_500
export const MAX_SUMMARY_LENGTH = 12_000
export const PARTIAL_WAKE_MERGE_WINDOW_MS = 90_000
export const DEFAULT_DELEGATION_CHILD_IDLE_REAP_MS = 5 * 60 * 1000
export { WAKE_SUMMARY_MAX_CHARS }

function resolveDelegationChildIdleReapMs(): number {
  const raw = process.env.FOURTH_SPARK_DELEGATION_IDLE_REAP_MS
  if (raw === undefined || raw.trim() === "") return DEFAULT_DELEGATION_CHILD_IDLE_REAP_MS
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_DELEGATION_CHILD_IDLE_REAP_MS
}

const VALID_WAKE_MODES = new Set<DelegationWakeMode>(["auto", "batch", "immediate"])

export function normalizeWakeMode(raw?: string | null): DelegationWakeMode {
  if (!raw) return "auto"
  const lower = raw.trim().toLowerCase()
  return VALID_WAKE_MODES.has(lower as DelegationWakeMode) ? (lower as DelegationWakeMode) : "auto"
}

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
  runtimeHealth: Record<string, RuntimeHealthEntry>
  tags: string[]
  description: string
  latencyMs: number | null
  runningCount: number
  repoCount: number
  repos: ClusterRepoInfo[]
}

export interface DelegationPendingRequest {
  requestId: string
  kind: "permission" | "question"
  header?: string
  question: string
  blacklistRule?: string
  options: Array<{ id?: string; label: string; description?: string; kind?: string }>
  multiple?: boolean
}

export interface DelegationApiItem {
  id: string
  parentSessionId: string
  parentRepoId: string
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
  riskLevel: RiskLevel
  acceptanceCriteria: string[]
  maxRounds: number
  followupCount: number
  phaseHistory: DelegationPhaseEntry[]
  artifacts: DelegationArtifacts | null
  resultSummary: string | null
  error: string | null
  todoDone: number
  todoTotal: number
  autoWakeParent: boolean
  wakeMode: DelegationWakeMode
  parentWokenAt: number | null
  pendingRequests?: DelegationPendingRequest[]
  createdAt: number
  updatedAt: number
  finishedAt: number | null
}

export interface ResolveTargetInput {
  repo?: string
  peer?: string
  requiredTags?: readonly string[]
  preferRemote?: boolean
  runtimeType?: string
  /** Fallback repo context (current parent repo) when `repo` is omitted. */
  fallbackRepo?: {
    id: string
    name: string
    gitUrl?: string | null
  }
}

export type RuntimeSelectionTier =
  | "P1_explicit"
  | "P1_custom_agent"
  | "P2_risk_policy"
  | "P3_repo_default"
  | "P4_fallback"

export interface ResolveDelegationRuntimeInput {
  node: Pick<ClusterNodeInfo, "peerId" | "peerName" | "isLocal" | "runtimes" | "runtimeHealth">
  repoRuntimeType?: string | null
  explicitRuntimeType?: string | null
  customAgent?: {
    id?: string
    name?: string
    runtimeType?: string | null
  } | null
  riskLevel?: RiskLevel
  routingPolicy?: Pick<CommanderRoutingPolicy, "byRiskLevel" | "fallbackOrder"> | null
  tracker?: RuntimeHealthTracker
  now?: number
}

export interface ResolvedDelegationRuntime {
  runtimeType: string
  tier: RuntimeSelectionTier
  health: RuntimeHealthLevel
  fallbackFrom?: string
  fallbackReason?: string
}

export interface ResolvedTarget {
  node: ClusterNodeInfo
  repo: ClusterRepoInfo
  matchReason: string
}

export interface DispatchDelegationParams {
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
  wakeMode?: DelegationWakeMode
  riskLevel?: RiskLevel
  acceptanceCriteria?: string[]
  maxRounds?: number
  contextFrom?: string[]
  useWorktree?: boolean
}

export interface FollowupDelegationOptions {
  force?: boolean
  newPhase?: boolean
  title?: string
  riskLevel?: RiskLevel
  acceptanceCriteria?: string[]
  maxRounds?: number
  wakeMode?: DelegationWakeMode
  contextFrom?: string[]
}

export class DelegationError extends Error {
  readonly status: number

  constructor(message: string, status = 400) {
    super(message)
    this.name = "DelegationError"
    this.status = status
  }
}

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested directly)
// ---------------------------------------------------------------------------

export function isTerminalDelegationStatus(status: string): boolean {
  return status === "completed" || status === "failed" || status === "cancelled"
}

export function parseDelegatedDepthFromPrompt(text: string | null | undefined): number | null {
  if (!text?.includes("[DELEGATED TASK]")) return null
  const match = text.match(/\[DELEGATED TASK\][\s\S]*?\(delegation depth (\d+)\/\d+\)/)
  if (!match) return null
  const parsed = Number.parseInt(match[1], 10)
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : null
}

export function normalizeGitUrlForMatch(url: string | null | undefined): string {
  if (!url) return ""
  const trimmed = url.trim().toLowerCase()
  if (!trimmed) return ""
  // Convert ssh git@host:owner/repo.git -> host/owner/repo
  const sshMatch = trimmed.match(/^[^@]+@([^:]+):(.+)$/)
  if (sshMatch) {
    return `${sshMatch[1]}/${sshMatch[2]}`.replace(/\.git$/, "").replace(/\/+$/, "")
  }
  try {
    const parsed = new URL(trimmed)
    return `${parsed.host}${parsed.pathname}`.replace(/\.git$/, "").replace(/\/+$/, "")
  } catch {
    return trimmed.replace(/\.git$/, "").replace(/\/+$/, "")
  }
}

function repoBasename(repo: Pick<ClusterRepoInfo, "name" | "gitUrl" | "localPath">): string {
  const normGit = normalizeGitUrlForMatch(repo.gitUrl)
  if (normGit) {
    const parts = normGit.split("/").filter(Boolean)
    if (parts.length > 0) return parts[parts.length - 1]
  }
  const pathParts = repo.localPath.split(/[\\/]/).filter(Boolean)
  if (pathParts.length > 0) return pathParts[pathParts.length - 1].toLowerCase()
  return repo.name.toLowerCase()
}

function expandPlatformTagAliases(platform: string): string[] {
  const p = platform.trim().toLowerCase()
  if (!p) return []
  if (p === "darwin") return ["darwin", "macos", "mac", "osx"]
  if (p === "win32") return ["win32", "windows", "win"]
  return [p]
}

export function nodeMatchesRequiredTags(node: ClusterNodeInfo, requiredTags?: readonly string[]): boolean {
  if (!requiredTags || requiredTags.length === 0) return true
  const searchable = new Set<string>([
    ...node.tags.map((t) => t.trim().toLowerCase()).filter(Boolean),
    ...expandPlatformTagAliases(node.platform),
    ...node.runtimes.map((r) => r.trim().toLowerCase()).filter(Boolean),
  ])
  for (const raw of requiredTags) {
    const tag = raw.trim().toLowerCase()
    if (!tag) continue
    if (!searchable.has(tag)) return false
  }
  return true
}

function isRuntimeEntryUsable(entry: RuntimeHealthEntry | undefined): boolean {
  return Boolean(entry?.installed && entry.enabled && entry.health !== "unavailable")
}

function getRuntimeEntryRank(entry: RuntimeHealthEntry | undefined): number {
  if (!entry || !isRuntimeEntryUsable(entry)) return 0
  return entry.health === "healthy" ? 2 : 1
}

function getNodeHealthRank(
  node: ClusterNodeInfo,
  preferredRuntimeType?: string,
): { preferred: number; overall: number; preferredQuota: number; overallQuota: number } {
  const healthMap = resolveStaticNodeRuntimeHealth(node)
  let overall = 0
  let overallQuota = -1
  for (const entry of Object.values(healthMap)) {
    const rank = getRuntimeEntryRank(entry)
    const quota = typeof entry.quotaMinRemainingPercent === "number" ? entry.quotaMinRemainingPercent : -1
    if (rank > overall) {
      overall = rank
      overallQuota = quota
    } else if (rank === overall && quota > overallQuota) {
      overallQuota = quota
    }
  }
  const preferredEntry = preferredRuntimeType?.trim() ? healthMap[preferredRuntimeType.trim()] : undefined
  const preferred = getRuntimeEntryRank(preferredEntry)
  const preferredQuota =
    typeof preferredEntry?.quotaMinRemainingPercent === "number" ? preferredEntry.quotaMinRemainingPercent : -1
  return { preferred, overall, preferredQuota, overallQuota }
}

function describeUnavailableRuntime(entry: RuntimeHealthEntry | undefined): string {
  if (!entry) return "未安装（节点未上报该引擎）"
  if (!entry.installed) return entry.reason ?? "CLI 未安装"
  if (!entry.enabled) return entry.reason ?? "引擎已停用或版本不支持"
  const base =
    entry.reason ??
    (entry.authStatus === "unauthenticated"
      ? "尚未登录"
      : entry.authStatus === "expired"
        ? "登录凭证已过期"
        : entry.quotaStatus === "exhausted"
          ? "额度已耗尽"
          : "当前不可用")
  if (entry.quotaStatus === "exhausted" && entry.quotaResetAt) {
    return `${base}（预计重置于 ${new Date(entry.quotaResetAt).toISOString()}）`
  }
  if (entry.cooldownUntil) {
    return `${base}（冷却至 ${new Date(entry.cooldownUntil).toISOString()}）`
  }
  return base
}

function formatNodeRuntimeDiagnostics(healthMap: Record<string, RuntimeHealthEntry>): string {
  const ids = [...new Set<string>([...RUNTIME_IDS, ...Object.keys(healthMap)])]
  return ids
    .map((id) => {
      const entry = healthMap[id]
      if (!entry) return `- ${id}: unavailable（未检测到该引擎）`
      const parts: string[] = []
      if (entry.reason) {
        parts.push(entry.reason)
      } else if (!entry.installed) {
        parts.push("CLI 未安装")
      } else if (!entry.enabled) {
        parts.push("已停用")
      } else {
        parts.push(entry.health)
      }
      if (entry.authStatus && entry.authStatus !== "unknown" && !entry.reason) {
        parts.push(`auth=${entry.authStatus}`)
      }
      if (entry.quotaSummary && !entry.reason?.includes(entry.quotaSummary)) {
        parts.push(entry.quotaSummary)
      }
      return `- ${id}: ${entry.health}（${parts.join("；")}）`
    })
    .join("\n")
}

function pickFallbackRuntime(
  healthMap: Record<string, RuntimeHealthEntry>,
  fallbackOrder: readonly string[],
): { runtimeType: string; entry: RuntimeHealthEntry } | null {
  const orderedIds = [
    ...new Set<string>([
      ...fallbackOrder.map((id) => id.trim()).filter(Boolean),
      ...RUNTIME_IDS,
      ...Object.keys(healthMap),
    ]),
  ]

  for (const id of orderedIds) {
    const entry = healthMap[id]
    if (entry && isRuntimeEntryUsable(entry) && entry.health === "healthy") {
      return { runtimeType: id, entry }
    }
  }
  for (const id of orderedIds) {
    const entry = healthMap[id]
    if (entry && isRuntimeEntryUsable(entry) && entry.health === "degraded") {
      return { runtimeType: id, entry }
    }
  }
  return null
}

/**
 * 5-tier deterministic runtime selection with health-aware fallback and fail-fast diagnostics.
 *
 * - P1: explicit `runtime_type` (strict) or `customAgent.runtimeType` (health-checked with fallback)
 * - P2: `commanderConfig.routingPolicy.byRiskLevel[riskLevel]`
 * - P3: target repo default `runtimeType`
 * - P4: health-aware fallback along `routingPolicy.fallbackOrder` (healthy first, then degraded)
 * - P5: fail-fast `DelegationError(503)` listing every runtime's health and reason when all are unavailable
 */
export function resolveDelegationRuntime(input: ResolveDelegationRuntimeInput): ResolvedDelegationRuntime {
  const healthMap = input.tracker
    ? input.tracker.resolveNodeRuntimeHealth(input.node)
    : resolveStaticNodeRuntimeHealth(input.node, input.now)
  const fallbackOrder =
    input.routingPolicy?.fallbackOrder && input.routingPolicy.fallbackOrder.length > 0
      ? input.routingPolicy.fallbackOrder
      : DEFAULT_FALLBACK_ORDER

  // P1a: explicit runtime_type — fail immediately with diagnostics if unavailable on target node
  const explicit = input.explicitRuntimeType?.trim() || null
  if (explicit) {
    const entry = healthMap[explicit]
    if (!entry || !isRuntimeEntryUsable(entry)) {
      const reason = describeUnavailableRuntime(entry)
      const status = entry?.installed && entry.enabled && entry.health === "unavailable" ? 503 : 400
      throw new DelegationError(
        `节点 "${input.node.peerName}" 上显式指定的执行引擎 "${explicit}" 不可用：${reason}。\n节点引擎状态:\n${formatNodeRuntimeDiagnostics(healthMap)}`,
        status,
      )
    }
    return {
      runtimeType: explicit,
      tier: "P1_explicit",
      health: entry.health,
    }
  }

  let preferredRuntime: string | null = null
  let preferredLabel = ""
  let preferredReason = ""

  // P1b: customAgent.runtimeType — use if healthy/degraded, else fall back via P4
  const agentRuntime = input.customAgent?.runtimeType?.trim() || null
  if (agentRuntime) {
    const entry = healthMap[agentRuntime]
    if (entry && isRuntimeEntryUsable(entry)) {
      return {
        runtimeType: agentRuntime,
        tier: "P1_custom_agent",
        health: entry.health,
      }
    }
    preferredRuntime = agentRuntime
    preferredLabel = input.customAgent?.name ? `协作 Agent "${input.customAgent.name}" 绑定引擎` : "协作 Agent 绑定引擎"
    preferredReason = describeUnavailableRuntime(entry)
  }

  // P2: routingPolicy.byRiskLevel[riskLevel]
  if (!preferredRuntime) {
    const riskLevel = input.riskLevel ?? "L1"
    const policyRuntime = input.routingPolicy?.byRiskLevel?.[riskLevel]?.trim() || null
    if (policyRuntime) {
      const entry = healthMap[policyRuntime]
      if (entry && isRuntimeEntryUsable(entry)) {
        return {
          runtimeType: policyRuntime,
          tier: "P2_risk_policy",
          health: entry.health,
        }
      }
      preferredRuntime = policyRuntime
      preferredLabel = `风险等级策略 (${riskLevel})`
      preferredReason = describeUnavailableRuntime(entry)
    }
  }

  // P3: target repo default runtimeType
  if (!preferredRuntime) {
    const repoRuntime = input.repoRuntimeType?.trim() || null
    if (repoRuntime) {
      const entry = healthMap[repoRuntime]
      if (entry && isRuntimeEntryUsable(entry)) {
        return {
          runtimeType: repoRuntime,
          tier: "P3_repo_default",
          health: entry.health,
        }
      }
      preferredRuntime = repoRuntime
      preferredLabel = "仓库默认引擎"
      preferredReason = describeUnavailableRuntime(entry)
    }
  }

  // P4: health-aware automatic fallback along fallbackOrder (healthy first, then degraded)
  const fallback = pickFallbackRuntime(healthMap, fallbackOrder)
  if (fallback) {
    const fallbackReason = preferredRuntime
      ? `节点 "${input.node.peerName}" 上${preferredLabel} "${preferredRuntime}" 不可用（${preferredReason}），已自动回退至 "${fallback.runtimeType}"（${fallback.entry.health}）`
      : `节点 "${input.node.peerName}" 未命中首选引擎，已按 fallbackOrder 选择 "${fallback.runtimeType}"（${fallback.entry.health}）`
    return {
      runtimeType: fallback.runtimeType,
      tier: "P4_fallback",
      health: fallback.entry.health,
      ...(preferredRuntime ? { fallbackFrom: preferredRuntime } : {}),
      fallbackReason,
    }
  }

  // P5: all runtimes on the target node are unavailable -> Fail-fast 503 with full diagnostics
  throw new DelegationError(
    `节点 "${input.node.peerName}" 上所有执行引擎均不可用，已拒绝派单：\n${formatNodeRuntimeDiagnostics(healthMap)}`,
    503,
  )
}

function formatAvailableNodesHint(nodes: readonly ClusterNodeInfo[]): string {
  if (nodes.length === 0) return "No online nodes available."
  return nodes
    .map((n) => {
      const label = n.isLocal ? `${n.peerName} [local]` : `${n.peerName} (${n.peerId})`
      const tagStr = n.tags.length > 0 ? ` tags=[${n.tags.join(",")}]` : ""
      const repoNames = n.repos.map((r) => r.name).join(", ") || "none"
      return `- ${label} (${n.platform}${tagStr}): repos=[${repoNames}]`
    })
    .join("\n")
}

export function resolveDelegationTarget(nodes: readonly ClusterNodeInfo[], input: ResolveTargetInput): ResolvedTarget {
  if (nodes.length === 0) {
    throw new DelegationError("没有可用的在线节点", 503)
  }

  let candidateNodes = [...nodes]
  const requestedRepo = input.repo?.trim() || ""

  // If `repo` is a qualified ID (`peer~<peerId>~<innerRepoId>`), pin both node and inner repo ID.
  const qualified = parseQualifiedId(requestedRepo)
  if (qualified) {
    const pinnedNode = candidateNodes.find((n) => !n.isLocal && n.peerId === qualified.peerId)
    if (!pinnedNode) {
      throw new DelegationError(
        `目标设备 (${qualified.peerId}) 当前不在线或未找到。\n可用节点:\n${formatAvailableNodesHint(nodes)}`,
        404,
      )
    }
    const pinnedRepo = pinnedNode.repos.find((r) => r.remoteRepoId === qualified.innerId || r.id === requestedRepo)
    if (!pinnedRepo) {
      throw new DelegationError(
        `在节点 "${pinnedNode.peerName}" 上未找到仓库 "${qualified.innerId}"。\n可用节点:\n${formatAvailableNodesHint(nodes)}`,
        404,
      )
    }
    if (!nodeMatchesRequiredTags(pinnedNode, input.requiredTags)) {
      throw new DelegationError(
        `节点 "${pinnedNode.peerName}" 不满足标签要求 [${(input.requiredTags ?? []).join(", ")}]。`,
        400,
      )
    }
    return { node: pinnedNode, repo: pinnedRepo, matchReason: "qualified_id" }
  }

  // Filter by explicit `peer` selector
  const peerSelector = input.peer?.trim()
  if (peerSelector) {
    const lower = peerSelector.toLowerCase()
    if (lower === "local" || lower === "self" || lower === "this") {
      candidateNodes = candidateNodes.filter((n) => n.isLocal)
    } else {
      const exactMatches = candidateNodes.filter(
        (n) => n.peerId === peerSelector || n.peerName.toLowerCase() === lower || n.hostname.toLowerCase() === lower,
      )
      if (exactMatches.length > 0) {
        candidateNodes = exactMatches
      } else {
        candidateNodes = candidateNodes.filter(
          (n) => n.peerName.toLowerCase().includes(lower) || n.hostname.toLowerCase().includes(lower),
        )
      }
    }
    if (candidateNodes.length === 0) {
      throw new DelegationError(
        `未找到匹配的在线节点 "${peerSelector}"。\n可用节点:\n${formatAvailableNodesHint(nodes)}`,
        404,
      )
    }
  }

  // Filter by requiredTags (tags + platform aliases + runtimes)
  if (input.requiredTags && input.requiredTags.length > 0) {
    candidateNodes = candidateNodes.filter((n) => nodeMatchesRequiredTags(n, input.requiredTags))
    if (candidateNodes.length === 0) {
      throw new DelegationError(
        `没有在线节点满足能力标签要求 [${input.requiredTags.join(", ")}]。\n可用节点:\n${formatAvailableNodesHint(nodes)}`,
        404,
      )
    }
  }

  interface ScoredCandidate {
    node: ClusterNodeInfo
    repo: ClusterRepoInfo
    tier: number
    reason: string
  }

  const matches: ScoredCandidate[] = []

  const collectMatchesForQuery = (query: string, gitUrlHint?: string) => {
    const lower = query.toLowerCase()
    const normQueryGit = normalizeGitUrlForMatch(gitUrlHint || query)

    for (const node of candidateNodes) {
      for (const repo of node.repos) {
        if (repo.id === query || repo.remoteRepoId === query) {
          matches.push({ node, repo, tier: 0, reason: "exact_id" })
          continue
        }
        if (repo.name.toLowerCase() === lower) {
          matches.push({ node, repo, tier: 1, reason: "exact_name" })
          continue
        }
        const normRepoGit = normalizeGitUrlForMatch(repo.gitUrl)
        if (normQueryGit && normRepoGit && normRepoGit === normQueryGit) {
          matches.push({ node, repo, tier: 2, reason: "git_url" })
          continue
        }
        if (normQueryGit && normRepoGit?.endsWith(`/${normQueryGit}`)) {
          matches.push({ node, repo, tier: 3, reason: "git_slug" })
          continue
        }
        if (repoBasename(repo) === lower) {
          matches.push({ node, repo, tier: 4, reason: "basename" })
          continue
        }
        if (repo.name.toLowerCase().includes(lower)) {
          matches.push({ node, repo, tier: 5, reason: "name_substring" })
        }
      }
    }
  }

  if (requestedRepo) {
    collectMatchesForQuery(requestedRepo)
  } else if (input.fallbackRepo) {
    // When `repo` is omitted, match the parent repo and its clones on remote/tagged peers
    // at the same exact-match tier so `preferRemote` and load balancing apply across nodes.
    const fb = input.fallbackRepo
    const normFbGit = normalizeGitUrlForMatch(fb.gitUrl)
    for (const node of candidateNodes) {
      for (const repo of node.repos) {
        if (repo.id === fb.id || repo.remoteRepoId === fb.id) {
          matches.push({ node, repo, tier: 1, reason: "parent_repo" })
          continue
        }
        const normRepoGit = normalizeGitUrlForMatch(repo.gitUrl)
        if (normFbGit && normRepoGit && normRepoGit === normFbGit) {
          matches.push({ node, repo, tier: 1, reason: "parent_git_url" })
          continue
        }
        if (repo.name.toLowerCase() === fb.name.toLowerCase()) {
          matches.push({ node, repo, tier: 2, reason: "parent_repo_name" })
        }
      }
    }
  } else {
    throw new DelegationError("必须指定目标仓库 repo（或在会话上下文内调用以默认使用当前仓库）", 400)
  }

  if (matches.length === 0) {
    const queryDesc = requestedRepo || input.fallbackRepo?.name || "(current repo)"
    throw new DelegationError(
      `在符合条件的节点上未找到仓库 "${queryDesc}"。\n可用节点与仓库:\n${formatAvailableNodesHint(nodes)}`,
      404,
    )
  }

  // Keep only the best match tier (unless exact_id + parent_git_url when preferRemote or peer/tags filter)
  const bestTier = Math.min(...matches.map((m) => m.tier))
  // If user requested a repo by name/gitUrl that exists on multiple nodes, exact_name (1) and git_url (2)
  // are both exact repo matches — allow comparing load across all exact matches (tier <= 2) when no exact_id pin.
  const pool =
    bestTier === 0
      ? matches.filter((m) => m.tier === 0)
      : bestTier <= 2
        ? matches.filter((m) => m.tier <= 2)
        : matches.filter((m) => m.tier === bestTier)

  const healthRankCache = new Map<
    string,
    { preferred: number; overall: number; preferredQuota: number; overallQuota: number }
  >()
  const getRank = (node: ClusterNodeInfo) => {
    let cached = healthRankCache.get(node.peerId)
    if (!cached) {
      cached = getNodeHealthRank(node, input.runtimeType)
      healthRankCache.set(node.peerId, cached)
    }
    return cached
  }

  pool.sort((a, b) => {
    const rankA = getRank(a.node)
    const rankB = getRank(b.node)
    if (input.runtimeType?.trim() && rankA.preferred !== rankB.preferred) {
      return rankB.preferred - rankA.preferred
    }
    if (rankA.overall !== rankB.overall) {
      return rankB.overall - rankA.overall
    }
    if (input.preferRemote && a.node.isLocal !== b.node.isLocal) {
      return a.node.isLocal ? 1 : -1
    }
    if (a.node.runningCount !== b.node.runningCount) {
      return a.node.runningCount - b.node.runningCount
    }
    if (input.runtimeType?.trim() && rankA.preferredQuota !== rankB.preferredQuota) {
      return rankB.preferredQuota - rankA.preferredQuota
    }
    if (rankA.overallQuota !== rankB.overallQuota) {
      return rankB.overallQuota - rankA.overallQuota
    }
    if (a.tier !== b.tier) {
      return a.tier - b.tier
    }
    if (a.node.isLocal !== b.node.isLocal) {
      return a.node.isLocal ? -1 : 1
    }
    const latA = a.node.latencyMs ?? 0
    const latB = b.node.latencyMs ?? 0
    if (latA !== latB) return latA - latB
    return a.node.peerName.localeCompare(b.node.peerName)
  })

  const chosen = pool[0]
  return {
    node: chosen.node,
    repo: chosen.repo,
    matchReason: chosen.reason,
  }
}

export function truncateSummaryPreservingTail(text: string, maxLen = MAX_SUMMARY_LENGTH): string {
  if (text.length <= maxLen) return text
  if (maxLen < 400) {
    return `${text.slice(0, Math.max(0, maxLen - 1))}…`
  }
  const probeMarker = `\n\n… [已省略中间 ${text.length} 字符，已保留开头与结尾结论] …\n\n`
  const available = Math.max(200, maxLen - probeMarker.length)
  const headLen = Math.floor(available * 0.72)
  const tailLen = available - headLen
  const omitted = Math.max(1, text.length - headLen - tailLen)
  const marker = `\n\n… [已省略中间 ${omitted} 字符，已保留开头与结尾结论] …\n\n`
  return `${text.slice(0, headLen)}${marker}${text.slice(text.length - tailLen)}`
}

export function extractAssistantSummary(
  messages: readonly unknown[],
  maxLen = MAX_SUMMARY_LENGTH,
): { summary: string | null; fullText: string | null; hasAssistantReply: boolean; errorMessage: string | null } {
  let hasAssistantReply = false
  let errorMessage: string | null = null

  for (let i = messages.length - 1; i >= 0; i--) {
    const raw = messages[i] as Record<string, unknown> | null | undefined
    if (!raw || typeof raw !== "object") continue
    const info = (raw.info && typeof raw.info === "object" ? (raw.info as Record<string, unknown>) : raw) as Record<
      string,
      unknown
    >
    const role = typeof info.role === "string" ? info.role : typeof raw.role === "string" ? raw.role : ""
    // If the newest message in the transcript is a user prompt (e.g. a freshly sent follow-up),
    // the current turn has NOT received an assistant reply yet — never reach back to an older turn.
    if (role === "user") {
      if (!hasAssistantReply) {
        return { summary: null, fullText: null, hasAssistantReply: false, errorMessage: null }
      }
      break
    }
    if (role !== "assistant") continue

    hasAssistantReply = true

    // Inspect error field if present on assistant message
    const rawErr = info.error ?? raw.error
    if (rawErr && !errorMessage) {
      if (typeof rawErr === "string" && rawErr.trim()) {
        errorMessage = rawErr.trim()
      } else if (typeof rawErr === "object") {
        const errObj = rawErr as Record<string, unknown>
        const nested = errObj.data && typeof errObj.data === "object" ? (errObj.data as Record<string, unknown>) : null
        const msg =
          (typeof errObj.message === "string" && errObj.message) ||
          (typeof nested?.message === "string" && nested.message) ||
          (typeof errObj.name === "string" && errObj.name) ||
          null
        if (msg) errorMessage = msg.trim()
      }
    }

    const parts = Array.isArray(raw.parts) ? (raw.parts as Array<Record<string, unknown>>) : []
    const textChunks: string[] = []
    for (const part of parts) {
      if (!part || typeof part !== "object") continue
      if (part.type === "text") {
        const textVal = typeof part.text === "string" ? part.text : typeof part.content === "string" ? part.content : ""
        if (textVal.trim()) textChunks.push(textVal.trim())
      }
    }

    if (textChunks.length > 0) {
      const joined = textChunks.join("\n\n").trim()
      const summary = truncateSummaryPreservingTail(joined, maxLen)
      return { summary, fullText: joined, hasAssistantReply: true, errorMessage }
    }
  }

  return { summary: null, fullText: null, hasAssistantReply, errorMessage }
}

export function deriveDelegationState(params: {
  currentStatus: DelegationStatus
  liveStatus: { type: string; message?: string; error?: string } | null
  pendingQuestionsCount: number
  assistantSummary: string | null
  hasAssistantReply: boolean
  assistantError: string | null
  createdAt: number
  /** Timestamp when the current turn started (e.g. follow-up `updatedAt`); defaults to `createdAt`. */
  turnStartedAt?: number
  now?: number
}): { status: DelegationStatus; resultSummary: string | null; error: string | null } {
  const now = params.now ?? Date.now()
  const graceOrigin = params.turnStartedAt ?? params.createdAt
  if (params.currentStatus === "cancelled") {
    return { status: "cancelled", resultSummary: params.assistantSummary, error: null }
  }
  if (params.pendingQuestionsCount > 0) {
    return { status: "needs_input", resultSummary: params.assistantSummary, error: null }
  }
  const liveType = params.liveStatus?.type
  if (liveType === "busy" || liveType === "retry") {
    return { status: "running", resultSummary: params.assistantSummary, error: null }
  }
  if (liveType === "error") {
    const summarySnippet = params.assistantSummary?.trim() ? truncatePreview(params.assistantSummary.trim(), 300) : null
    const errMsg =
      params.liveStatus?.message ||
      params.liveStatus?.error ||
      params.assistantError ||
      summarySnippet ||
      "子任务执行失败"
    return { status: "failed", resultSummary: params.assistantSummary, error: errMsg }
  }
  if (params.assistantError) {
    return { status: "failed", resultSummary: params.assistantSummary, error: params.assistantError }
  }
  if (params.hasAssistantReply || params.assistantSummary) {
    return { status: "completed", resultSummary: params.assistantSummary, error: null }
  }
  // Keep running during initial startup/follow-up grace period before the runtime reports busy/messages
  if (now - graceOrigin < STARTUP_GRACE_MS) {
    return { status: "running", resultSummary: null, error: null }
  }
  return { status: params.currentStatus, resultSummary: params.assistantSummary, error: null }
}

// ---------------------------------------------------------------------------
// Cluster discovery
// ---------------------------------------------------------------------------

interface RemoteRepoApiRow {
  id: string
  remoteRepoId?: string
  name: string
  gitUrl?: string
  localPath?: string
  status?: string
  runtimeType?: string
  worktreeEnabled?: boolean | number
}

export async function listClusterNodes(): Promise<ClusterNodeInfo[]> {
  const [self, localRepos, catalog] = await Promise.all([
    getLocalPeerIdentity(),
    db.select().from(reposTable).where(eq(reposTable.kind, "repo")),
    runtimeDiscovery.getCatalog().catch(() => runtimeDiscovery.getCachedCatalog()),
  ])

  let localRunning = 0
  const localClusterRepos: ClusterRepoInfo[] = localRepos.map((r) => {
    const isRunning = runtimeManager.isRunning(r.id)
    if (isRunning) localRunning += 1
    return {
      id: r.id,
      remoteRepoId: r.id,
      name: r.name,
      gitUrl: r.gitUrl,
      localPath: r.localPath,
      status: isRunning ? "running" : r.status,
      runtimeType: r.runtimeType ?? "opencode",
      worktreeEnabled: Boolean(r.worktreeEnabled),
    }
  })

  const localRuntimeHealth = catalog
    ? runtimeHealthTracker.buildLocalRuntimeHealth(catalog, self.peerId)
    : runtimeHealthTracker.resolveNodeRuntimeHealth({
        peerId: self.peerId,
        isLocal: true,
        runtimes: self.runtimes,
        runtimeHealth: self.runtimeHealth,
      })
  const localRuntimes = catalog
    ? catalog.runtimes.filter((r) => r.installed && r.enabled).map((r) => r.id)
    : self.runtimes

  const localNode: ClusterNodeInfo = {
    peerId: self.peerId,
    peerName: self.peerName,
    isLocal: true,
    status: "online",
    platform: self.platform,
    hostname: self.hostname,
    runtimes: localRuntimes,
    runtimeHealth: localRuntimeHealth,
    tags: self.tags,
    description: self.description,
    latencyMs: 0,
    runningCount: localRunning,
    repoCount: localClusterRepos.length,
    repos: localClusterRepos,
  }

  const remoteResults = await peerManager.fanOutToPeers("all", async (peer) => {
    const res = await peerManager.fetchPeerJson<RemoteRepoApiRow[]>(peer, "/api/repos?peerId=local", {
      timeoutMs: 4_000,
    })
    if (!res.ok) return [] as RemoteRepoApiRow[]
    return Array.isArray(res.data) ? res.data : []
  })

  const remoteNodes: ClusterNodeInfo[] = remoteResults.map(({ peer, result }) => {
    const info = peerManager.toPeerInfo(peer)
    const repos: ClusterRepoInfo[] = result.map((r) => {
      const innerId = r.remoteRepoId || r.id
      return {
        id: qualifyId(peer.id, innerId),
        remoteRepoId: innerId,
        name: r.name,
        gitUrl: r.gitUrl ?? "",
        localPath: r.localPath ?? "",
        status: r.status ?? "idle",
        runtimeType: r.runtimeType ?? "opencode",
        worktreeEnabled: Boolean(r.worktreeEnabled),
      }
    })
    const reportedRuntimes = info.capabilities?.runtimes ?? []
    const runtimeHealth = runtimeHealthTracker.resolveNodeRuntimeHealth({
      peerId: peer.id,
      isLocal: false,
      runtimes: reportedRuntimes,
      runtimeHealth: info.capabilities?.runtimeHealth,
    })
    return {
      peerId: peer.id,
      peerName: info.name,
      isLocal: false,
      status: "online",
      platform: info.capabilities?.platform ?? "unknown",
      hostname: info.capabilities?.hostname ?? info.name,
      runtimes: reportedRuntimes,
      runtimeHealth,
      tags: info.capabilities?.tags ?? [],
      description: info.capabilities?.description ?? "",
      latencyMs: info.latencyMs,
      runningCount: info.runningCount,
      repoCount: repos.length,
      repos,
    }
  })

  return [localNode, ...remoteNodes]
}

// ---------------------------------------------------------------------------
// Delegation CRUD & lifecycle
// ---------------------------------------------------------------------------

const BLACKLIST_PROMPT_RE = /命中黑名单规则「([^」]+)」/

/**
 * Normalize runtime `PendingQuestion` entries (covering both permission gates and
 * clarifying questions across Antigravity, Codex, Claude Code, and OpenCode) into
 * compact MCP/API summaries visible to the parent Commander.
 */
export function summarizePendingQuestions(
  questions: readonly PendingQuestion[],
  sessionId?: string,
): DelegationPendingRequest[] {
  const seen = new Set<string>()
  const out: DelegationPendingRequest[] = []
  for (const q of questions) {
    if (!q || typeof q.id !== "string") continue
    if (sessionId && q.sessionID !== sessionId) continue
    if (seen.has(q.id)) continue
    seen.add(q.id)

    const primary = Array.isArray(q.questions) ? q.questions[0] : undefined
    const questionText = typeof primary?.question === "string" ? primary.question.trim() : ""
    const header = typeof primary?.header === "string" ? primary.header.trim() : undefined
    const explicitRule =
      typeof primary?.blacklistRule === "string" && primary.blacklistRule.trim()
        ? primary.blacklistRule.trim()
        : undefined
    const parsedRule = !explicitRule ? BLACKLIST_PROMPT_RE.exec(questionText)?.[1]?.trim() : undefined
    const blacklistRule = explicitRule || parsedRule || undefined
    const kind: "permission" | "question" =
      q.kind === "permission" || header?.toLowerCase() === "permission" || blacklistRule ? "permission" : "question"

    const options = Array.isArray(primary?.options)
      ? primary.options.map((o) => ({
          ...(o.id ? { id: o.id } : {}),
          label: o.label,
          ...(o.description ? { description: o.description } : {}),
          ...(o.kind ? { kind: o.kind } : {}),
        }))
      : []

    out.push({
      requestId: q.id,
      kind,
      ...(header ? { header } : {}),
      question: questionText || "(pending input request)",
      ...(blacklistRule ? { blacklistRule } : {}),
      options,
      ...(primary?.multiple ? { multiple: true } : {}),
    })
  }
  return out
}

function pendingRequestsFingerprint(requests: readonly DelegationPendingRequest[]): string {
  return requests
    .map((r) => r.requestId)
    .sort()
    .join(",")
}

/**
 * Determines whether a delegation row's `parentWokenAt` marker should be cleared
 * so the background monitor can wake the parent again:
 * - When a `needs_input` child resumes `running` (so subsequent completion/failure wakes parent)
 * - When a child remains in `needs_input` but with a DIFFERENT set of pending request IDs
 */
export function shouldResetParentWokenAt(params: {
  previousStatus: string
  nextStatus: DelegationStatus
  lastWokenPendingKey?: string
  currentPendingKey: string
}): boolean {
  if (params.previousStatus === "needs_input" && params.nextStatus === "running") {
    return true
  }
  if (
    params.nextStatus === "needs_input" &&
    params.currentPendingKey.length > 0 &&
    params.lastWokenPendingKey !== undefined &&
    params.lastWokenPendingKey !== params.currentPendingKey
  ) {
    return true
  }
  return false
}

export function selectPermissionApproveOption(
  request: Pick<DelegationPendingRequest, "options">,
  explicitOption?: string,
): string {
  const cleaned = explicitOption?.trim()
  if (cleaned) {
    const matched = request.options.find((o) => o.id === cleaned || o.label.toLowerCase() === cleaned.toLowerCase())
    if (matched) return matched.id ?? matched.label
    return cleaned
  }
  // Prefer single-use allow_once over persistent allow_always so delegated workers never
  // mutate global user settings.json or widen session permissions silently.
  const allowOnce = request.options.find((o) => o.kind === "allow_once")
  if (allowOnce) return allowOnce.id ?? allowOnce.label
  const anyAllow = request.options.find((o) => {
    const k = (o.kind ?? "").toLowerCase()
    const id = (o.id ?? "").toLowerCase()
    const label = o.label.toLowerCase()
    return (
      (k.includes("allow") && !k.includes("always")) ||
      id === "allow" ||
      id === "allow_once" ||
      id === "accept" ||
      label === "allow" ||
      label === "允许一次"
    )
  })
  if (anyAllow) return anyAllow.id ?? anyAllow.label
  const fallbackAllow = request.options.find((o) => (o.kind ?? "").toLowerCase().includes("allow"))
  if (fallbackAllow) return fallbackAllow.id ?? fallbackAllow.label
  return "allow"
}

export type DelegatedInputAction = "approve" | "reject" | "answer"

export interface DelegatedInputPolicyDecision {
  allowed: boolean
  reason?: string
  resolvedMode: "reject" | "reply"
  resolvedAnswers?: string[][]
}

function isRejectOptionSelection(
  request: Pick<DelegationPendingRequest, "options">,
  selection: string | undefined,
): boolean {
  if (!selection) return false
  const lower = selection.trim().toLowerCase()
  if (lower === "deny" || lower === "decline" || lower === "cancel" || lower === "reject" || lower === "拒绝") {
    return true
  }
  const matched = request.options.find((o) => o.id?.toLowerCase() === lower || o.label.toLowerCase() === lower)
  return Boolean(matched?.kind?.toLowerCase().includes("reject"))
}

/**
 * Pure server-side authorization policy for Commander adjudication of child session
 * permissions and clarifying questions.
 *
 * Hard safety invariant:
 * - `reject` is ALWAYS allowed immediately (even on blacklisted high-risk commands) so
 *   Commander can block bad worker actions (e.g. `git push --force`, `git rebase`) and
 *   steer the worker without interrupting the human.
 * - `approve` (or an allow-style `answer`) on a `blacklistRule`-guarded permission is
 *   BLOCKED for Commander unless backed by an explicitly approved human gate (`approval_id`).
 */
export function evaluateDelegatedInputPolicy(params: {
  request: DelegationPendingRequest
  action: DelegatedInputAction
  option?: string
  answers?: string[][]
  callerIsCommander?: boolean
  hasApprovedHumanGate?: boolean
}): DelegatedInputPolicyDecision {
  const { request, action, option, answers, callerIsCommander = true, hasApprovedHumanGate = false } = params

  if (action === "reject") {
    return { allowed: true, resolvedMode: "reject" }
  }

  const isBlacklistedPermission = Boolean(request.blacklistRule)

  if (action === "approve") {
    if (isBlacklistedPermission && callerIsCommander && !hasApprovedHumanGate) {
      return {
        allowed: false,
        resolvedMode: "reply",
        reason: `高危黑名单拦截（规则「${request.blacklistRule}」）不允许指挥官静默批准。若该命令不合理或存在安全替代方案（如用 git merge + 普通 git push 替代 rebase/force-push），请直接调用 respond_delegated_input(action="reject", followup_message="...") 拒绝并纠偏；若确需执行，请先通过 request_human_approval(gate_type="external") 获得人类批准后，再传入 approval_id 放行。`,
      }
    }
    const chosen = selectPermissionApproveOption(request, option)
    return { allowed: true, resolvedMode: "reply", resolvedAnswers: [[chosen]] }
  }

  // action === "answer"
  const normalizedAnswers =
    Array.isArray(answers) && answers.length > 0 ? answers : option?.trim() ? [[option.trim()]] : undefined
  if (!normalizedAnswers || normalizedAnswers.every((group) => group.length === 0)) {
    return {
      allowed: false,
      resolvedMode: "reply",
      reason: "action='answer' 时必须提供 answers 或 option 参数。",
    }
  }

  const firstChoice = normalizedAnswers[0]?.[0]
  if (
    isBlacklistedPermission &&
    callerIsCommander &&
    !hasApprovedHumanGate &&
    !isRejectOptionSelection(request, firstChoice)
  ) {
    return {
      allowed: false,
      resolvedMode: "reply",
      reason: `高危黑名单拦截（规则「${request.blacklistRule}」）不允许通过 answer 静默放行。请改用 action="reject" 拒绝并纠偏，或先通过 request_human_approval 获人类批准后再传 approval_id。`,
    }
  }

  if (request.kind === "permission" && isRejectOptionSelection(request, firstChoice)) {
    return { allowed: true, resolvedMode: "reject" }
  }

  return { allowed: true, resolvedMode: "reply", resolvedAnswers: normalizedAnswers }
}

const pendingRequestsCache = new Map<string, DelegationPendingRequest[]>()
const lastWokenPendingKey = new Map<string, string>()
const reapedChildSessions = new Set<string>()

type DelegationRow = typeof taskDelegations.$inferSelect

export function normalizePhaseHistory(
  row: Pick<
    DelegationRow,
    | "phaseHistory"
    | "title"
    | "riskLevel"
    | "status"
    | "followupCount"
    | "maxRounds"
    | "createdAt"
    | "finishedAt"
    | "resultSummary"
  >,
): DelegationPhaseEntry[] {
  if (Array.isArray(row.phaseHistory) && row.phaseHistory.length > 0) {
    return row.phaseHistory.map((entry, idx) => ({
      phase: typeof entry.phase === "number" && entry.phase > 0 ? entry.phase : idx + 1,
      title: entry.title || row.title,
      riskLevel: normalizeRiskLevel(entry.riskLevel, "L1"),
      status: entry.status || "completed",
      followupCount: typeof entry.followupCount === "number" ? entry.followupCount : 0,
      maxRounds: typeof entry.maxRounds === "number" && entry.maxRounds > 0 ? entry.maxRounds : (row.maxRounds ?? 3),
      startedAt: typeof entry.startedAt === "number" ? entry.startedAt : row.createdAt,
      finishedAt: typeof entry.finishedAt === "number" ? entry.finishedAt : null,
      ...(entry.summaryPreview !== undefined ? { summaryPreview: entry.summaryPreview } : {}),
    }))
  }
  return [
    {
      phase: 1,
      title: row.title,
      riskLevel: normalizeRiskLevel(row.riskLevel, "L1"),
      status: row.status,
      followupCount: row.followupCount ?? 0,
      maxRounds: row.maxRounds ?? 3,
      startedAt: row.createdAt,
      finishedAt: row.finishedAt ?? null,
      summaryPreview: row.resultSummary ? truncatePreview(row.resultSummary, 240) : null,
    },
  ]
}

export function syncLatestPhaseEntry(
  history: readonly DelegationPhaseEntry[],
  patch: {
    status: string
    followupCount?: number
    finishedAt?: number | null
    summaryPreview?: string | null
  },
): DelegationPhaseEntry[] {
  if (history.length === 0) return []
  const copy = history.map((e) => ({ ...e }))
  const last = copy[copy.length - 1]
  last.status = patch.status
  if (patch.followupCount !== undefined) last.followupCount = patch.followupCount
  if (patch.finishedAt !== undefined) last.finishedAt = patch.finishedAt
  if (patch.summaryPreview !== undefined) last.summaryPreview = patch.summaryPreview
  return copy
}

export function advancePhaseHistory(
  current: readonly DelegationPhaseEntry[],
  params: {
    isNewPhase: boolean
    title: string
    riskLevel: RiskLevel
    maxRounds: number
    previousStatus: string
    previousFollowupCount: number
    previousSummary: string | null
    now: number
  },
): DelegationPhaseEntry[] {
  const copy = current.map((e) => ({ ...e }))
  const last = copy[copy.length - 1]
  const titleChanged = Boolean(last && params.title.trim() && params.title.trim() !== last.title.trim())
  const shouldAppendNewPhase = params.isNewPhase || titleChanged

  if (!last) {
    return [
      {
        phase: 1,
        title: params.title,
        riskLevel: params.riskLevel,
        status: "running",
        followupCount: 0,
        maxRounds: params.maxRounds,
        startedAt: params.now,
        finishedAt: null,
        summaryPreview: null,
      },
    ]
  }

  if (shouldAppendNewPhase) {
    last.status = isTerminalDelegationStatus(params.previousStatus) ? params.previousStatus : "completed"
    last.followupCount = params.previousFollowupCount
    last.finishedAt = last.finishedAt ?? params.now
    if (params.previousSummary) {
      last.summaryPreview = truncatePreview(params.previousSummary, 240)
    }
    copy.push({
      phase: copy.length + 1,
      title: params.title,
      riskLevel: params.riskLevel,
      status: "running",
      followupCount: 0,
      maxRounds: params.maxRounds,
      startedAt: params.now,
      finishedAt: null,
      summaryPreview: null,
    })
    return copy
  }

  last.status = "running"
  last.riskLevel = params.riskLevel
  last.followupCount = params.previousFollowupCount + 1
  last.maxRounds = params.maxRounds
  last.finishedAt = null
  return copy
}

function toApiItem(row: DelegationRow): DelegationApiItem {
  const pendingRequests = pendingRequestsCache.get(row.id)
  return {
    id: row.id,
    parentSessionId: row.parentSessionId,
    parentRepoId: row.parentRepoId,
    targetPeerId: row.targetPeerId ?? null,
    targetPeerName: row.targetPeerName,
    targetRepoId: row.targetRepoId,
    qualifiedRepoId: row.targetPeerId ? qualifyId(row.targetPeerId, row.targetRepoId) : row.targetRepoId,
    targetRepoName: row.targetRepoName,
    isRemote: Boolean(row.targetPeerId),
    childSessionId: row.childSessionId ?? "",
    customAgentId: row.customAgentId ?? null,
    customAgentName: row.customAgentName ?? null,
    runtimeType: row.runtimeType ?? null,
    title: row.title,
    prompt: row.prompt,
    depth: row.depth,
    status: row.status as DelegationStatus,
    riskLevel: normalizeRiskLevel(row.riskLevel, "L1"),
    acceptanceCriteria: Array.isArray(row.acceptanceCriteria) ? row.acceptanceCriteria : [],
    maxRounds: row.maxRounds ?? 3,
    followupCount: row.followupCount ?? 0,
    phaseHistory: normalizePhaseHistory(row),
    artifacts: row.artifacts ?? null,
    resultSummary: row.resultSummary ?? null,
    error: row.error ?? null,
    todoDone: row.todoDone,
    todoTotal: row.todoTotal,
    autoWakeParent: row.autoWakeParent === 1,
    wakeMode: normalizeWakeMode(row.wakeMode),
    parentWokenAt: row.parentWokenAt ?? null,
    ...(pendingRequests && pendingRequests.length > 0 ? { pendingRequests } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    finishedAt: row.finishedAt ?? null,
  }
}

export interface DefaultWorkerAgentCandidate {
  id: string
  name: string
  role?: string | null
  isSystem?: number | null
  runtimeType?: string | null
  repoId?: string | null
  sortOrder?: number | null
  createdAt?: number | null
}

/**
 * Select the default collaborator Worker Agent when a delegation does not specify `agent`.
 *
 * Rules:
 * 1. Only eligible worker collaborators (`role !== "commander"` and `isSystem < 2`, global or matching `targetRepoId`).
 * 2. Prefer `system-default` ("默认助手") so generic delegations run through a clean, universal worker
 *    without accidentally applying a niche specialist's system prompt, while honoring the resolved `runtimeType`.
 * 3. If `system-default` is absent, prefer a worker matching `resolvedRuntimeType` (or unbound `runtimeType == null`),
 *    then fall back to the first eligible worker by `(sortOrder, createdAt, name)`.
 */
export function selectDefaultWorkerAgent<T extends DefaultWorkerAgentCandidate>(
  agents: readonly T[],
  opts?: { targetRepoId?: string | null; resolvedRuntimeType?: string | null },
): T | null {
  const targetRepoId = opts?.targetRepoId ?? null
  const resolvedRuntimeType = opts?.resolvedRuntimeType ?? null

  const eligible = agents
    .filter((a) => {
      if ((a.role ?? "worker") === "commander") return false
      if ((a.isSystem ?? 0) >= 2) return false
      if (a.repoId && (!targetRepoId || a.repoId !== targetRepoId)) return false
      return true
    })
    .sort((a, b) => {
      const sortDiff = (a.sortOrder ?? 0) - (b.sortOrder ?? 0)
      if (sortDiff !== 0) return sortDiff
      const createdDiff = (a.createdAt ?? 0) - (b.createdAt ?? 0)
      if (createdDiff !== 0) return createdDiff
      return a.name.localeCompare(b.name)
    })

  if (eligible.length === 0) return null

  const systemDefault = eligible.find((a) => a.id === DEFAULT_AGENT_ID)
  if (systemDefault) return systemDefault

  if (resolvedRuntimeType) {
    const runtimeMatch = eligible.find((a) => a.runtimeType === resolvedRuntimeType)
    if (runtimeMatch) return runtimeMatch
  }

  const unboundWorker = eligible.find((a) => !a.runtimeType)
  if (unboundWorker) return unboundWorker

  return eligible[0] ?? null
}

async function resolveCustomAgent(
  agentIdOrName?: string | null,
): Promise<{ id: string; name: string; runtimeType: string | null } | null> {
  const input = agentIdOrName?.trim()
  if (!input) return null
  const all = await db
    .select({
      id: customAgents.id,
      name: customAgents.name,
      runtimeType: customAgents.runtimeType,
      role: customAgents.role,
      isSystem: customAgents.isSystem,
    })
    .from(customAgents)
  const lower = input.toLowerCase()
  const matched = all.find((a) => a.id === input) ?? all.find((a) => a.name.toLowerCase() === lower)
  if (!matched) {
    throw new DelegationError(`未找到名为 "${input}" 的协作 Agent，请先调用 list_agents 查看可用列表。`, 404)
  }
  if (matched.role === "commander" || (matched.isSystem ?? 0) >= 2) {
    throw new DelegationError(
      `不能将指挥官或系统内部工具 Agent（"${matched.name}"）作为委派执行者，请调用 list_agents 选择协作 Worker Agent。`,
      400,
    )
  }
  return { id: matched.id, name: matched.name, runtimeType: matched.runtimeType }
}

async function resolveDefaultWorkerAgent(opts: {
  targetRepoId?: string | null
  resolvedRuntimeType?: string | null
}): Promise<{ id: string; name: string; runtimeType: string | null } | null> {
  const rows = await db
    .select({
      id: customAgents.id,
      name: customAgents.name,
      role: customAgents.role,
      isSystem: customAgents.isSystem,
      runtimeType: customAgents.runtimeType,
      repoId: customAgents.repoId,
      sortOrder: customAgents.sortOrder,
      createdAt: customAgents.createdAt,
    })
    .from(customAgents)
    .where(lt(customAgents.isSystem, 2))
  const selected = selectDefaultWorkerAgent(rows, opts)
  if (!selected) return null
  return { id: selected.id, name: selected.name, runtimeType: selected.runtimeType ?? null }
}

export function formatRepoProfileHintsForChild(
  structured: CommanderRepoProfileStructured | null | undefined,
  humanNotes?: string | null,
): string {
  if (!structured && !humanNotes?.trim()) return ""
  const lines: string[] = []
  const vc = structured?.verifyCommands
  if (vc) {
    const cmds = [
      vc.build ? `build: \`${vc.build}\`` : null,
      vc.test ? `test: \`${vc.test}\`` : null,
      vc.lint ? `lint: \`${vc.lint}\`` : null,
    ].filter(Boolean)
    if (cmds.length > 0) lines.push(`- Verify Commands: ${cmds.join(" | ")}`)
  }
  if (structured?.envConstraints && structured.envConstraints.length > 0) {
    lines.push(`- Env Constraints: ${structured.envConstraints.slice(0, 5).join("; ")}`)
  }
  if (structured?.redlines?.highRiskPaths && structured.redlines.highRiskPaths.length > 0) {
    lines.push(`- High-Risk Paths: ${structured.redlines.highRiskPaths.slice(0, 5).join(", ")}`)
  }
  if (structured?.redlines?.collaborationRules && structured.redlines.collaborationRules.length > 0) {
    lines.push(`- Collaboration Rules: ${structured.redlines.collaborationRules.slice(0, 4).join("; ")}`)
  }
  if (humanNotes?.trim()) {
    lines.push(`- Human Notes: ${humanNotes.trim().slice(0, 300)}`)
  }
  if (lines.length === 0) return ""
  return ["[REPO PROFILE HINTS]", ...lines, "[/REPO PROFILE HINTS]"].join("\n")
}

async function loadTargetRepoProfileHints(repo: { name: string; gitUrl?: string | null }): Promise<string> {
  try {
    const rows = await db
      .select({
        repoKey: commanderRepoProfiles.repoKey,
        displayName: commanderRepoProfiles.displayName,
        gitUrl: commanderRepoProfiles.gitUrl,
        structuredData: commanderRepoProfiles.structuredData,
        humanNotes: commanderRepoProfiles.humanNotes,
      })
      .from(commanderRepoProfiles)
    const normUrl = normalizeGitUrlForMatch(repo.gitUrl)
    const normName = repo.name.trim().toLowerCase()
    const matched = rows.find(
      (r) =>
        (normUrl && (r.repoKey === normUrl || normalizeGitUrlForMatch(r.gitUrl) === normUrl)) ||
        r.displayName.trim().toLowerCase() === normName ||
        r.repoKey.trim().toLowerCase() === normName,
    )
    if (!matched) return ""
    return formatRepoProfileHintsForChild(matched.structuredData, matched.humanNotes)
  } catch {
    return ""
  }
}

function isLocalRepoDirty(localPath: string): boolean {
  try {
    const res = runGit(["status", "--porcelain"], localPath)
    return res.ok && res.stdout.trim().length > 0
  } catch {
    return false
  }
}

async function resolveUpstreamHandoffs(
  delegationIds: readonly string[] | undefined,
  isRemoteTarget: boolean,
): Promise<{ refs: HandoffReference[]; remotePayloads: HandoffFilePayload[] }> {
  if (!delegationIds || delegationIds.length === 0) {
    return { refs: [], remotePayloads: [] }
  }
  const uniqueIds = [...new Set(delegationIds.map((s) => s.trim()).filter(Boolean))].slice(0, 10)
  if (uniqueIds.length === 0) return { refs: [], remotePayloads: [] }

  const [rows, outputRows] = await Promise.all([
    db.select().from(taskDelegations).where(inArray(taskDelegations.id, uniqueIds)),
    db.select().from(delegationOutputs).where(inArray(delegationOutputs.delegationId, uniqueIds)),
  ])
  const rowMap = new Map(rows.map((r) => [r.id, r]))
  const outMap = new Map(outputRows.map((o) => [o.delegationId, o]))

  const refs: HandoffReference[] = []
  const remotePayloads: HandoffFilePayload[] = []

  for (const id of uniqueIds) {
    const row = rowMap.get(id)
    if (!row) continue
    const out = outMap.get(id)
    let fullMarkdown = out?.fullMarkdown ?? ""
    let sections: DelegationOutputSection[] = Array.isArray(out?.sections) ? out.sections : []

    if (!fullMarkdown) {
      // Fall back to live fetch / stored resultSummary for pre-migration delegations
      const fetched = await getDelegationOutput(id, { offset: 0, limit: 60_000 }).catch(() => null)
      if (fetched?.text) {
        fullMarkdown = fetched.text
        sections = fetched.availableSections
      } else if (row.resultSummary?.trim()) {
        fullMarkdown = row.resultSummary.trim()
        sections = parseMarkdownSections(fullMarkdown)
      }
    }
    if (!fullMarkdown) continue

    if (isRemoteTarget) {
      remotePayloads.push({
        delegationId: id,
        title: row.title,
        repoName: row.targetRepoName,
        markdown: fullMarkdown,
      })
      refs.push({
        delegationId: id,
        title: row.title,
        repoName: row.targetRepoName,
        totalChars: fullMarkdown.length,
        filePath: null,
        sections,
      })
    } else {
      const filePath = materializeHandoffFile(id, fullMarkdown, {
        title: row.title,
        repoName: row.targetRepoName,
      })
      refs.push({
        delegationId: id,
        title: row.title,
        repoName: row.targetRepoName,
        totalChars: fullMarkdown.length,
        filePath,
        sections,
      })
    }
  }

  return { refs, remotePayloads }
}

function buildDelegatedChildPrompt(params: {
  title: string
  prompt: string
  parentRepoName?: string
  targetPeerName: string
  targetRepoName: string
  depth: number
  riskLevel: RiskLevel
  acceptanceCriteria: string[]
  maxRounds: number
  upstreamHandoffsBlock?: string
  repoProfileHintsBlock?: string
}): string {
  const lines = [
    "[DELEGATED TASK]",
    `Task: ${params.title}`,
    `Target: ${params.targetRepoName} @ ${params.targetPeerName} (delegation depth ${params.depth}/${MAX_DELEGATION_DEPTH})`,
    `Risk Level: ${params.riskLevel} | Max Follow-up Rounds: ${params.maxRounds}`,
    "You are executing a delegated sub-task dispatched by a coordinator agent.",
    "Complete the task autonomously in your workspace. Avoid asking clarifying questions unless truly blocked on missing credentials or an ambiguous destructive action.",
    "Git Safety Redline: NEVER rewrite pushed branch history with `git rebase` or `git push --force` / `-f` / `--force-with-lease`. Always sync upstream branches with `git merge` and push with normal `git push`.",
  ]
  if (params.acceptanceCriteria.length > 0) {
    lines.push("Acceptance Criteria (MUST verify and report objective evidence for each):")
    for (const criterion of params.acceptanceCriteria) {
      lines.push(`- ${criterion}`)
    }
  }
  lines.push(
    "Output Format: Lead with a concise Executive Summary (<= 2,000 chars) covering: (1) verdict/what changed, (2) files/branches/PRs/commands verified (with real exit codes), and (3) open risks or blockers. Put any long technical details (line-by-line mappings, full YAML/manifests, snapshots) under clear `##` Markdown headings below the summary — they are automatically archived as a full handoff artifact for downstream agents.",
    "[/DELEGATED TASK]",
  )
  const sections = [lines.join("\n")]
  if (params.repoProfileHintsBlock) sections.push(params.repoProfileHintsBlock)
  if (params.upstreamHandoffsBlock) sections.push(params.upstreamHandoffsBlock)
  sections.push(params.prompt.trim())
  return sections.join("\n\n")
}

async function resolveParentDelegationDepth(parentSessionId: string, parentRepoId: string): Promise<number> {
  // 1. Check local task_delegations table first
  const [asChild] = await db
    .select({ depth: taskDelegations.depth })
    .from(taskDelegations)
    .where(eq(taskDelegations.childSessionId, parentSessionId))
    .limit(1)
  if (asChild) return asChild.depth

  // 2. Cross-peer fallback: inspect the session's first user message for the [DELEGATED TASK] header
  try {
    const firstRows = await db
      .select({ data: partsTable.data })
      .from(messagesTable)
      .innerJoin(partsTable, eq(partsTable.messageId, messagesTable.id))
      .where(
        and(eq(messagesTable.sessionId, parentSessionId), eq(messagesTable.role, "user"), eq(partsTable.type, "text")),
      )
      .orderBy(asc(messagesTable.timeCreated), asc(partsTable.timeCreated))
      .limit(3)

    for (const row of firstRows) {
      const data = row.data as Record<string, unknown> | null
      const text = typeof data?.text === "string" ? data.text : typeof data?.content === "string" ? data.content : ""
      const parsed = parseDelegatedDepthFromPrompt(text)
      if (parsed !== null) return parsed
    }
  } catch {
    // ignore DB lookup errors
  }

  // 3. Live runtime fallback when messages haven't been flushed to DB yet
  try {
    const client = await getSessionClient(parentRepoId, parentSessionId, { load: false })
    if (client) {
      const liveMsgs = await client.getMessages(parentSessionId).catch(() => [])
      for (const msg of liveMsgs.slice(0, 3)) {
        const raw = msg as unknown as Record<string, unknown>
        const info = (raw.info && typeof raw.info === "object" ? (raw.info as Record<string, unknown>) : raw) as Record<
          string,
          unknown
        >
        const role = typeof info.role === "string" ? info.role : typeof raw.role === "string" ? raw.role : ""
        if (role !== "user") continue
        const msgParts = Array.isArray(raw.parts) ? (raw.parts as Array<Record<string, unknown>>) : []
        for (const p of msgParts) {
          const text = typeof p.text === "string" ? p.text : typeof p.content === "string" ? p.content : ""
          const parsed = parseDelegatedDepthFromPrompt(text)
          if (parsed !== null) return parsed
        }
      }
    }
  } catch {
    // ignore runtime fallback errors
  }

  return 0
}

export async function dispatchDelegatedTask(params: DispatchDelegationParams): Promise<DelegationApiItem> {
  const prompt = params.prompt.trim()
  if (!prompt) {
    throw new DelegationError("任务指令 prompt 不能为空", 400)
  }
  if (!params.parentSessionId?.trim()) {
    throw new DelegationError("缺少 parentSessionId", 400)
  }

  // Depth guard — prevent runaway recursive delegation chains (both local & cross-peer)
  const parentDepth = await resolveParentDelegationDepth(params.parentSessionId, params.parentRepoId)
  const depth = parentDepth + 1
  if (depth > MAX_DELEGATION_DEPTH) {
    throw new DelegationError(
      `委派嵌套深度超过上限（当前深度 ${depth}，最大允许 ${MAX_DELEGATION_DEPTH}），请直接在当前会话完成或向父任务汇报。`,
      400,
    )
  }

  const parentIsCommanderWorkspace = isCommanderWorkspaceId(params.parentRepoId)
  if (parentIsCommanderWorkspace && !params.repo?.trim()) {
    throw new DelegationError(
      "指挥官控制室派发子任务时必须明确指定目标仓库 `repo`（可先调用 list_repos 或 list_cluster_nodes 查询）。",
      400,
    )
  }

  const [nodes, explicitCustomAgent, parentRepoRow, parentIsCommander, commanderCfg] = await Promise.all([
    listClusterNodes(),
    resolveCustomAgent(params.agent),
    params.parentRepoId && !parentIsCommanderWorkspace
      ? db
          .select({ id: reposTable.id, name: reposTable.name, gitUrl: reposTable.gitUrl })
          .from(reposTable)
          .where(eq(reposTable.id, params.parentRepoId))
          .then((r) => r[0] ?? null)
      : Promise.resolve(null),
    isCommanderSession(params.parentSessionId, params.parentRepoId),
    getCommanderConfig().catch(() => null),
  ])

  const target = resolveDelegationTarget(nodes, {
    repo: params.repo,
    peer: params.peer,
    requiredTags: params.requiredTags,
    preferRemote: params.preferRemote,
    runtimeType: params.runtimeType,
    fallbackRepo: parentRepoRow
      ? { id: parentRepoRow.id, name: parentRepoRow.name, gitUrl: parentRepoRow.gitUrl }
      : undefined,
  })

  const riskLevel = normalizeRiskLevel(params.riskLevel, "L1")
  const runtimeDecision = resolveDelegationRuntime({
    node: target.node,
    repoRuntimeType: target.repo.runtimeType,
    explicitRuntimeType: params.runtimeType,
    customAgent: explicitCustomAgent,
    riskLevel,
    routingPolicy: commanderCfg?.routingPolicy ?? null,
    tracker: runtimeHealthTracker,
  })
  // When no explicit `agent` was requested, attach the default collaborator worker
  // (system-default / 默认助手) after runtime routing so delegated tasks never run as
  // bare unassigned sessions while still honoring the resolved runtime.
  const customAgent =
    explicitCustomAgent ??
    (await resolveDefaultWorkerAgent({
      targetRepoId: target.repo.remoteRepoId,
      resolvedRuntimeType: runtimeDecision.runtimeType,
    }).catch(() => null))
  const acceptanceCriteria = (params.acceptanceCriteria ?? [])
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 20)
  const maxRounds = Math.min(Math.max(Math.trunc(params.maxRounds ?? 3), 1), 10)
  const autoWakeParent = params.autoWakeParent === false ? 0 : 1
  const wakeMode = normalizeWakeMode(params.wakeMode)
  // Commander-dispatched worker tasks are owned and reviewed by the Commander
  // (via auto-wake or wait_for_tasks) and must never flood the human Inbox.
  const childInboxPolicy = parentIsCommander ? "never" : "errors_only"

  const [{ refs: upstreamRefs, remotePayloads: remoteHandoffFiles }, repoProfileHintsBlock] = await Promise.all([
    resolveUpstreamHandoffs(params.contextFrom, !target.node.isLocal),
    loadTargetRepoProfileHints({ name: target.repo.name, gitUrl: target.repo.gitUrl }),
  ])

  // For remote targets where the remote peer will materialize handoffFiles itself,
  // still include the fallback block only when no remote payloads were built;
  // when remoteHandoffFiles are sent, launchSession on the remote peer injects local file paths.
  const upstreamHandoffsBlock =
    target.node.isLocal || remoteHandoffFiles.length === 0 ? formatUpstreamHandoffsBlock(upstreamRefs) : ""

  // Auto-enable platform-managed worktree (with APFS CoW dependency hydration) when
  // explicitly requested, or when a local non-L0 coding task targets a dirty working tree.
  const effectiveUseWorktree =
    params.useWorktree !== undefined
      ? params.useWorktree
      : riskLevel !== "L0" &&
          target.node.isLocal &&
          !target.repo.worktreeEnabled &&
          isLocalRepoDirty(target.repo.localPath)
        ? true
        : undefined

  const title = params.title?.trim() || truncatePreview(prompt, 80) || "委派子任务"
  const childPrompt = buildDelegatedChildPrompt({
    title,
    prompt,
    parentRepoName: parentRepoRow?.name,
    targetPeerName: target.node.peerName,
    targetRepoName: target.repo.name,
    depth,
    riskLevel,
    acceptanceCriteria,
    maxRounds,
    upstreamHandoffsBlock,
    repoProfileHintsBlock,
  })

  let childSessionId: string
  let resolvedRuntimeType: string | null = runtimeDecision.runtimeType
  const targetNodeKey = target.node.isLocal ? LOCAL_NODE_KEY : target.node.peerId

  if (target.node.isLocal) {
    try {
      const launched = await launchSession({
        repoId: target.repo.remoteRepoId,
        message: childPrompt,
        title,
        customAgentId: customAgent?.id,
        runtimeType: runtimeDecision.runtimeType,
        inboxNotifyPolicy: childInboxPolicy,
        isDelegatedTask: true,
        useWorktree: effectiveUseWorktree,
      })
      childSessionId = launched.session.id
      resolvedRuntimeType = launched.runtimeType
    } catch (err) {
      runtimeHealthTracker.recordFailure(
        targetNodeKey,
        runtimeDecision.runtimeType,
        err instanceof Error ? err.message : String(err),
      )
      throw err
    }
  } else {
    const peer = await peerManager.getPeerRow(target.node.peerId)
    if (peer?.enabled !== 1) {
      throw new DelegationError(`目标设备 "${target.node.peerName}" 不可用或已禁用`, 503)
    }
    // Ensure freshly created/updated Custom Agents & fragments are synced to the remote peer first
    await flushPendingAssetPush()

    const payload: Record<string, unknown> = {
      message: childPrompt,
      title,
      runtimeType: runtimeDecision.runtimeType,
      inboxNotifyPolicy: childInboxPolicy,
      isDelegatedTask: true,
    }
    if (customAgent?.id) payload.customAgentId = customAgent.id
    if (effectiveUseWorktree !== undefined) payload.useWorktree = effectiveUseWorktree
    if (remoteHandoffFiles.length > 0) payload.handoffFiles = remoteHandoffFiles

    const res = await peerManager.fetchPeerJson<{ id: string; runtimeType?: string }>(
      peer,
      `/api/repos/${encodeURIComponent(target.repo.remoteRepoId)}/sessions`,
      {
        method: "POST",
        body: JSON.stringify(payload),
        timeoutMs: 25_000,
      },
    )
    if (!res.ok) {
      runtimeHealthTracker.recordFailure(targetNodeKey, runtimeDecision.runtimeType, res.error)
      throw new DelegationError(`在设备 "${target.node.peerName}" 启动子任务失败：${res.error}`, res.status ?? 502)
    }
    if (!res.data?.id) {
      runtimeHealthTracker.recordFailure(targetNodeKey, runtimeDecision.runtimeType, "未返回有效的子会话 ID")
      throw new DelegationError(`设备 "${target.node.peerName}" 未返回有效的子会话 ID`, 502)
    }
    childSessionId = res.data.id
    resolvedRuntimeType = res.data.runtimeType ?? resolvedRuntimeType
  }

  const now = Date.now()
  const id = `del_${randomUUID().replace(/-/g, "").slice(0, 12)}`
  const row: typeof taskDelegations.$inferInsert = {
    id,
    parentSessionId: params.parentSessionId,
    parentRepoId: params.parentRepoId,
    targetPeerId: target.node.isLocal ? null : target.node.peerId,
    targetPeerName: target.node.peerName,
    targetRepoId: target.repo.remoteRepoId,
    targetRepoName: target.repo.name,
    childSessionId,
    customAgentId: customAgent?.id ?? null,
    customAgentName: customAgent?.name ?? null,
    runtimeType: resolvedRuntimeType,
    title,
    prompt,
    depth,
    status: "running",
    riskLevel,
    acceptanceCriteria: acceptanceCriteria.length > 0 ? acceptanceCriteria : null,
    maxRounds,
    followupCount: 0,
    phaseHistory: [
      {
        phase: 1,
        title,
        riskLevel,
        status: "running",
        followupCount: 0,
        maxRounds,
        startedAt: now,
        finishedAt: null,
        summaryPreview: null,
      },
    ],
    artifacts: null,
    resultSummary: null,
    error: null,
    todoDone: 0,
    todoTotal: 0,
    autoWakeParent,
    wakeMode,
    parentWokenAt: null,
    createdAt: now,
    updatedAt: now,
    finishedAt: null,
  }

  await db.insert(taskDelegations).values(row)
  logger.info(
    {
      delegationId: id,
      parentSessionId: params.parentSessionId,
      targetPeer: target.node.peerName,
      targetRepo: target.repo.name,
      childSessionId,
      matchReason: target.matchReason,
      customAgentId: customAgent?.id ?? null,
      customAgentName: customAgent?.name ?? null,
      agentSource: explicitCustomAgent ? "explicit" : customAgent ? "default_fallback" : "none",
      runtimeType: resolvedRuntimeType,
      runtimeTier: runtimeDecision.tier,
      ...(runtimeDecision.fallbackFrom ? { fallbackFrom: runtimeDecision.fallbackFrom } : {}),
      ...(runtimeDecision.fallbackReason ? { fallbackReason: runtimeDecision.fallbackReason } : {}),
    },
    "Dispatched delegated task",
  )

  return toApiItem(row as DelegationRow)
}

interface SnapshotProbe {
  liveStatus: { type: string; message?: string; error?: string } | null
  pendingQuestionsCount: number
  pendingRequests: DelegationPendingRequest[]
  todos: Array<{ status?: string }>
  messages: unknown[]
}

async function resolveSessionCwd(sessionId: string): Promise<string | null> {
  try {
    const [row] = await db
      .select({ directory: sessionsTable.directory, workspaceId: sessionsTable.workspaceId })
      .from(sessionsTable)
      .where(eq(sessionsTable.id, sessionId))
      .limit(1)
    if (!row) return null
    if (row.workspaceId) {
      const [ws] = await db
        .select({ localPath: workspacesTable.localPath })
        .from(workspacesTable)
        .where(eq(workspacesTable.id, row.workspaceId))
        .limit(1)
      if (ws?.localPath) return ws.localPath
    }
    return row.directory ?? null
  } catch {
    return null
  }
}

async function collectSessionProbeClients(
  repoId: string,
  sessionId: string,
  primaryClient: RuntimeClient | null,
): Promise<RuntimeClient[]> {
  const candidates: RuntimeClient[] = []
  const seen = new Set<RuntimeClient>()
  const add = (c: RuntimeClient | null | undefined) => {
    if (!c || seen.has(c)) return
    seen.add(c)
    candidates.push(c)
  }

  const cwd = await resolveSessionCwd(sessionId)
  const baseClients: RuntimeClient[] = []
  if (primaryClient) baseClients.push(primaryClient)
  for (const c of runtimeManager.listClients(repoId)) {
    if (!baseClients.includes(c)) baseClients.push(c)
  }

  // Prefer worktree-scoped clients first so OpenCode worktree sessions report accurate live status
  if (cwd) {
    for (const c of baseClients) {
      if (c.directory !== cwd) {
        try {
          add(c.withDirectory(cwd))
        } catch {
          // Ignore runtimes without per-directory scoping
        }
      }
    }
  }
  for (const c of baseClients) add(c)
  return candidates
}

async function probeLocalChildSession(repoId: string, childSessionId: string): Promise<SnapshotProbe> {
  const primaryClient = await getSessionClient(repoId, childSessionId, { load: false })
  const clients = await collectSessionProbeClients(repoId, childSessionId, primaryClient)

  let liveStatus: SessionStatus | null = null
  const collectedQuestions: PendingQuestion[] = []
  let todos: Array<{ status?: string }> = []
  let messages: unknown[] = []

  for (const client of clients) {
    const [statusMap, questions] = await Promise.all([
      client.getSessionStatus().catch(() => ({}) as Record<string, SessionStatus>),
      client.listQuestions().catch(() => []),
    ])
    const found = statusMap[childSessionId]
    if (found) {
      if (found.type === "busy" || found.type === "retry") {
        liveStatus = found
      } else if (!liveStatus || (liveStatus.type === "idle" && found.type === "error")) {
        liveStatus = found
      }
    }
    for (const q of questions) {
      if (q.sessionID === childSessionId) collectedQuestions.push(q)
    }
    if (todos.length === 0) {
      const liveTodos = await client.getTodos(childSessionId).catch(() => null)
      if (liveTodos && liveTodos.length > 0) todos = liveTodos
    }
    if (messages.length === 0) {
      const liveMsgs = await client.getMessages(childSessionId).catch(() => null)
      if (liveMsgs && liveMsgs.length > 0) messages = liveMsgs.slice(-10)
    }
  }

  if (todos.length === 0) {
    todos = await getTodosFromDB(childSessionId).catch(() => [])
  }
  if (messages.length === 0) {
    const paged = await getMessagesPaginated(childSessionId, 8).catch(() => ({ messages: [] }))
    messages = paged.messages
  }

  const pendingRequests = summarizePendingQuestions(collectedQuestions, childSessionId)
  return {
    liveStatus: liveStatus as { type: string; message?: string; error?: string } | null,
    pendingQuestionsCount: pendingRequests.length,
    pendingRequests,
    todos,
    messages,
  }
}

async function probeRemoteChildSession(
  peerId: string,
  remoteRepoId: string,
  childSessionId: string,
): Promise<SnapshotProbe | null> {
  const peer = await peerManager.getPeerRow(peerId)
  if (peer?.enabled !== 1) return null

  const encodedRepo = encodeURIComponent(remoteRepoId)
  const encodedSession = encodeURIComponent(childSessionId)

  const [snapRes, msgRes] = await Promise.all([
    peerManager.fetchPeerJson<{
      status?: { type: string; message?: string; error?: string }
      todos?: Array<{ status?: string }>
      pendingQuestions?: PendingQuestion[]
    }>(peer, `/api/repos/${encodedRepo}/sessions/snapshot/${encodedSession}`, { timeoutMs: 5_000 }),
    peerManager.fetchPeerJson<{ messages?: unknown[] } | unknown[]>(
      peer,
      `/api/repos/${encodedRepo}/sessions/${encodedSession}/messages?limit=8`,
      { timeoutMs: 5_000 },
    ),
  ])

  if (!snapRes.ok && !msgRes.ok) return null

  const liveStatus = snapRes.ok ? (snapRes.data?.status ?? null) : null
  const pendingRequests =
    snapRes.ok && Array.isArray(snapRes.data?.pendingQuestions)
      ? summarizePendingQuestions(snapRes.data.pendingQuestions, childSessionId)
      : []
  const pendingQuestionsCount = pendingRequests.length
  const todos = snapRes.ok && Array.isArray(snapRes.data?.todos) ? snapRes.data.todos : []
  let messages: unknown[] = []
  if (msgRes.ok) {
    if (Array.isArray(msgRes.data)) messages = msgRes.data
    else if (Array.isArray(msgRes.data?.messages)) messages = msgRes.data.messages
  }

  return { liveStatus, pendingQuestionsCount, pendingRequests, todos, messages }
}

async function refreshDelegationRow(row: DelegationRow, force = false): Promise<DelegationRow> {
  if (!force && isTerminalDelegationStatus(row.status)) {
    return row
  }
  if (!row.childSessionId) {
    return row
  }

  const probe = row.targetPeerId
    ? await probeRemoteChildSession(row.targetPeerId, row.targetRepoId, row.childSessionId)
    : await probeLocalChildSession(row.targetRepoId, row.childSessionId)

  if (!probe) return row

  const extracted = extractAssistantSummary(probe.messages)
  const fullMarkdown = extracted.fullText?.trim() || null
  const slimDigest = fullMarkdown ? buildSlimWakeSummary({ delegationId: row.id, fullMarkdown }) : null
  const derived = deriveDelegationState({
    currentStatus: row.status as DelegationStatus,
    liveStatus: probe.liveStatus,
    pendingQuestionsCount: probe.pendingQuestionsCount,
    assistantSummary: slimDigest?.summary ?? extracted.summary,
    hasAssistantReply: extracted.hasAssistantReply,
    assistantError: extracted.errorMessage,
    createdAt: row.createdAt,
    turnStartedAt: Math.max(row.createdAt, row.updatedAt),
  })
  const finalSummary = derived.resultSummary ?? row.resultSummary ?? null

  const todoTotal = probe.todos.length
  const todoDone = probe.todos.filter((t) => t.status === "completed").length
  const now = Date.now()
  const finishedAt = isTerminalDelegationStatus(derived.status) ? (row.finishedAt ?? now) : null

  // Archive full untruncated Markdown output as a Pass-by-Reference handoff artifact
  // whenever the delegation reaches a terminal state with non-empty output.
  if (fullMarkdown && slimDigest && isTerminalDelegationStatus(derived.status)) {
    await db
      .insert(delegationOutputs)
      .values({
        delegationId: row.id,
        fullMarkdown,
        sections: slimDigest.sections,
        totalChars: slimDigest.totalChars,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: delegationOutputs.delegationId,
        set: {
          fullMarkdown,
          sections: slimDigest.sections,
          totalChars: slimDigest.totalChars,
          updatedAt: now,
        },
      })
      .catch((err) => {
        logger.warn({ err, delegationId: row.id }, "Failed to persist full delegation handoff output")
      })
    materializeHandoffFile(row.id, fullMarkdown, {
      title: row.title,
      repoName: row.targetRepoName,
    })
  }

  if (probe.pendingRequests.length > 0 && !isTerminalDelegationStatus(derived.status)) {
    pendingRequestsCache.set(row.id, probe.pendingRequests)
  } else {
    pendingRequestsCache.delete(row.id)
    lastWokenPendingKey.delete(row.id)
  }

  const currentPendingKey = pendingRequestsFingerprint(probe.pendingRequests)
  const resetWake = shouldResetParentWokenAt({
    previousStatus: row.status,
    nextStatus: derived.status,
    lastWokenPendingKey: lastWokenPendingKey.get(row.id),
    currentPendingKey,
  })
  const nextParentWokenAt = resetWake ? null : row.parentWokenAt

  const changed =
    derived.status !== row.status ||
    finalSummary !== row.resultSummary ||
    derived.error !== row.error ||
    todoDone !== row.todoDone ||
    todoTotal !== row.todoTotal ||
    finishedAt !== row.finishedAt ||
    nextParentWokenAt !== row.parentWokenAt

  if (!changed) return row

  const isEnteringTerminal = !isTerminalDelegationStatus(row.status) && isTerminalDelegationStatus(derived.status)
  const whereClause =
    !force && !isTerminalDelegationStatus(row.status)
      ? and(eq(taskDelegations.id, row.id), inArray(taskDelegations.status, ["running", "needs_input"]))
      : eq(taskDelegations.id, row.id)

  const nextPhaseHistory = syncLatestPhaseEntry(normalizePhaseHistory(row), {
    status: derived.status,
    followupCount: row.followupCount ?? 0,
    finishedAt,
    summaryPreview: finalSummary ? truncatePreview(finalSummary, 240) : null,
  })

  const updatedRows = await db
    .update(taskDelegations)
    .set({
      status: derived.status,
      resultSummary: finalSummary,
      error: derived.error,
      todoDone,
      todoTotal,
      finishedAt,
      parentWokenAt: nextParentWokenAt,
      phaseHistory: nextPhaseHistory,
      updatedAt: now,
    })
    .where(whereClause)
    .returning({ id: taskDelegations.id })

  if (updatedRows.length === 0) {
    const [latestRow] = await db.select().from(taskDelegations).where(eq(taskDelegations.id, row.id))
    return latestRow ?? row
  }

  // Passive runtime health feedback only when this update atomically transitioned a live row to terminal state
  if (isEnteringTerminal && row.runtimeType) {
    const nodeKey = row.targetPeerId ?? LOCAL_NODE_KEY
    const delegationHealthKey = (row.followupCount ?? 0) > 0 ? `${row.id}#${row.followupCount}` : row.id
    if (derived.status === "failed") {
      runtimeHealthTracker.recordFailure(nodeKey, row.runtimeType, {
        error: derived.error ?? "子任务执行失败",
        delegationId: delegationHealthKey,
        now,
      })
    } else if (derived.status === "completed") {
      const hasSummary = Boolean(finalSummary && finalSummary.trim().length > 0)
      if (hasSummary) {
        runtimeHealthTracker.recordSuccess(nodeKey, row.runtimeType)
      } else {
        const turnStart = (row.followupCount ?? 0) > 0 ? row.updatedAt : row.createdAt
        const durationMs = Math.max(0, (finishedAt ?? now) - turnStart)
        if (isSilentEmptyCompletion({ status: derived.status, resultSummary: finalSummary, durationMs })) {
          runtimeHealthTracker.recordFailure(nodeKey, row.runtimeType, {
            kind: "silent_empty",
            durationMs,
            delegationId: delegationHealthKey,
            now,
          })
        }
      }
    }
  }

  return {
    ...row,
    status: derived.status,
    resultSummary: finalSummary,
    error: derived.error,
    todoDone,
    todoTotal,
    finishedAt,
    parentWokenAt: nextParentWokenAt,
    phaseHistory: nextPhaseHistory,
    updatedAt: now,
  }
}

export async function getDelegation(id: string, opts?: { refresh?: boolean }): Promise<DelegationApiItem | null> {
  const [row] = await db.select().from(taskDelegations).where(eq(taskDelegations.id, id))
  if (!row) return null
  const finalRow = opts?.refresh === false ? row : await refreshDelegationRow(row)
  return toApiItem(finalRow)
}

/**
 * Retrieve the full untruncated handoff output (or a specific Markdown section /
 * character window) for a delegated sub-task without waking or messaging the child.
 */
export async function getDelegationOutput(
  id: string,
  opts?: { offset?: number; limit?: number; section?: string },
): Promise<OutputSliceResult | null> {
  const [row] = await db.select().from(taskDelegations).where(eq(taskDelegations.id, id))
  if (!row) return null

  const [archived] = await db.select().from(delegationOutputs).where(eq(delegationOutputs.delegationId, id))
  if (archived?.fullMarkdown) {
    return sliceOutputText(archived.fullMarkdown, {
      offset: opts?.offset,
      limit: opts?.limit,
      section: opts?.section,
      sections: Array.isArray(archived.sections) ? archived.sections : undefined,
    })
  }

  // Fallback for pre-migration or still-running delegations: probe the child session transcript read-only.
  if (row.childSessionId) {
    const probe = row.targetPeerId
      ? await probeRemoteChildSession(row.targetPeerId, row.targetRepoId, row.childSessionId)
      : await probeLocalChildSession(row.targetRepoId, row.childSessionId)
    if (probe) {
      const extracted = extractAssistantSummary(probe.messages)
      const fullMarkdown = extracted.fullText?.trim() || null
      if (fullMarkdown) {
        const sections = parseMarkdownSections(fullMarkdown)
        if (isTerminalDelegationStatus(row.status)) {
          const now = Date.now()
          await db
            .insert(delegationOutputs)
            .values({
              delegationId: row.id,
              fullMarkdown,
              sections,
              totalChars: fullMarkdown.length,
              updatedAt: now,
            })
            .onConflictDoUpdate({
              target: delegationOutputs.delegationId,
              set: { fullMarkdown, sections, totalChars: fullMarkdown.length, updatedAt: now },
            })
            .catch(() => {})
        }
        return sliceOutputText(fullMarkdown, {
          offset: opts?.offset,
          limit: opts?.limit,
          section: opts?.section,
          sections,
        })
      }
    }
  }

  if (row.resultSummary?.trim()) {
    return sliceOutputText(row.resultSummary.trim(), {
      offset: opts?.offset,
      limit: opts?.limit,
      section: opts?.section,
    })
  }
  return null
}

export async function listDelegations(filters?: {
  parentSessionId?: string
  status?: DelegationStatus
  refresh?: boolean
  limit?: number
}): Promise<DelegationApiItem[]> {
  const conditions = []
  if (filters?.parentSessionId) {
    conditions.push(eq(taskDelegations.parentSessionId, filters.parentSessionId))
  }
  if (filters?.status) {
    conditions.push(eq(taskDelegations.status, filters.status))
  }

  const baseQuery = db
    .select()
    .from(taskDelegations)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(taskDelegations.createdAt))
    .limit(filters?.limit ?? 100)

  const rows = await baseQuery
  if (filters?.refresh === false) {
    return rows.map(toApiItem)
  }

  const refreshed = await Promise.all(
    rows.map((r) => (isTerminalDelegationStatus(r.status) ? Promise.resolve(r) : refreshDelegationRow(r))),
  )
  return refreshed.map(toApiItem)
}

export async function waitForDelegations(
  ids: readonly string[],
  opts?: {
    timeoutMs?: number
    pollMs?: number
    returnOnNeedsInput?: boolean
    signal?: AbortSignal
  },
): Promise<{
  tasks: DelegationApiItem[]
  allDone: boolean
  waitingForHuman: boolean
  timedOut: boolean
}> {
  const uniqueIds = [...new Set(ids.map((s) => s.trim()).filter(Boolean))]
  if (uniqueIds.length === 0) {
    throw new DelegationError("请提供至少一个任务 ID", 400)
  }

  const timeoutMs = Math.min(
    Math.max(opts?.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS, MIN_WAIT_TIMEOUT_MS),
    MAX_WAIT_TIMEOUT_MS,
  )
  const pollMs = Math.max(opts?.pollMs ?? DEFAULT_WAIT_POLL_MS, 500)
  const returnOnNeedsInput = opts?.returnOnNeedsInput !== false
  const deadline = Date.now() + timeoutMs

  let latest: DelegationApiItem[] = []

  while (true) {
    const rows = await db.select().from(taskDelegations).where(inArray(taskDelegations.id, uniqueIds))
    const refreshed = await Promise.all(rows.map((r) => refreshDelegationRow(r)))
    const rowMap = new Map(refreshed.map((r) => [r.id, toApiItem(r)]))
    latest = uniqueIds.map((id) => rowMap.get(id)).filter((x): x is DelegationApiItem => Boolean(x))

    if (latest.length === 0) {
      throw new DelegationError(`未找到指定的委派任务: ${uniqueIds.join(", ")}`, 404)
    }

    const allDone = latest.every((t) => isTerminalDelegationStatus(t.status))
    const waitingForHuman = latest.some((t) => t.status === "needs_input")

    if (allDone || (returnOnNeedsInput && waitingForHuman)) {
      // Mark finished tasks as woken so the background monitor won't send a duplicate wake-up prompt.
      const finishedIds = latest.filter((t) => isTerminalDelegationStatus(t.status)).map((t) => t.id)
      if (finishedIds.length > 0) {
        await db
          .update(taskDelegations)
          .set({ parentWokenAt: Date.now() })
          .where(and(inArray(taskDelegations.id, finishedIds), isNull(taskDelegations.parentWokenAt)))
      }
      return { tasks: latest, allDone, waitingForHuman, timedOut: false }
    }

    if (Date.now() >= deadline || opts?.signal?.aborted) {
      return { tasks: latest, allDone: false, waitingForHuman: false, timedOut: true }
    }

    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, Math.min(pollMs, Math.max(200, deadline - Date.now())))
      opts?.signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer)
          resolve()
        },
        { once: true },
      )
    })
  }
}

export function buildPhaseTransitionPrompt(params: {
  message: string
  newPhase?: boolean
  previousRiskLevel: RiskLevel
  nextRiskLevel: RiskLevel
  title: string
  acceptanceCriteria: string[]
  maxRounds: number
  upstreamHandoffsBlock?: string
}): string {
  const hasContractUpdate =
    params.newPhase || params.nextRiskLevel !== params.previousRiskLevel || params.acceptanceCriteria.length > 0
  const blocks: string[] = []
  if (hasContractUpdate) {
    const lines = [
      "[PHASE TRANSITION — UPDATED CONTRACT]",
      `Phase: ${params.title}`,
      `Risk Level: ${params.previousRiskLevel} -> ${params.nextRiskLevel} | Max Follow-up Rounds: ${params.maxRounds}${params.newPhase ? " (reset for new phase)" : ""}`,
    ]
    if (params.previousRiskLevel === "L0" && params.nextRiskLevel !== "L0") {
      lines.push(
        "You are continuing in the same warm session so you do NOT need to re-read files already in context. Previous read-only L0 restrictions are now lifted per the new contract below.",
      )
    }
    if (params.acceptanceCriteria.length > 0) {
      lines.push("Updated Acceptance Criteria (MUST verify and report objective evidence for each):")
      for (const criterion of params.acceptanceCriteria) {
        lines.push(`- ${criterion}`)
      }
    }
    lines.push("[/PHASE TRANSITION — UPDATED CONTRACT]")
    blocks.push(lines.join("\n"))
  }
  if (params.upstreamHandoffsBlock) blocks.push(params.upstreamHandoffsBlock)
  blocks.push(params.message)
  return blocks.join("\n\n")
}

export async function followupDelegatedTask(
  id: string,
  message: string,
  opts?: FollowupDelegationOptions,
): Promise<DelegationApiItem> {
  const cleaned = message.trim()
  if (!cleaned) {
    throw new DelegationError("追加指令 message 不能为空", 400)
  }

  const [row] = await db.select().from(taskDelegations).where(eq(taskDelegations.id, id))
  if (!row) {
    throw new DelegationError(`未找到委派任务 (${id})`, 404)
  }
  if (!row.childSessionId) {
    throw new DelegationError(`委派任务 (${id}) 尚未关联子会话`, 400)
  }

  const isNewPhase = opts?.newPhase === true
  const currentRounds = row.followupCount ?? 0
  const maxRounds =
    typeof opts?.maxRounds === "number" && Number.isFinite(opts.maxRounds)
      ? Math.min(Math.max(Math.trunc(opts.maxRounds), 1), 10)
      : (row.maxRounds ?? 3)

  if (!opts?.force && !isNewPhase && currentRounds >= maxRounds) {
    throw new DelegationError(
      `熔断触发：任务 "${row.title}" (${id}) 已达最大追加轮次上限 (${currentRounds}/${maxRounds})。请停止继续重试，改用 request_human_approval(gate_type="escalation") 升级给人类决策。`,
      429,
    )
  }

  const prevRiskLevel = normalizeRiskLevel(row.riskLevel, "L1")
  const nextRiskLevel = opts?.riskLevel ? normalizeRiskLevel(opts.riskLevel, prevRiskLevel) : prevRiskLevel
  const nextTitle = opts?.title?.trim() || row.title
  const nextCriteria =
    opts?.acceptanceCriteria !== undefined
      ? opts.acceptanceCriteria
          .map((s) => s.trim())
          .filter(Boolean)
          .slice(0, 20)
      : Array.isArray(row.acceptanceCriteria)
        ? row.acceptanceCriteria
        : []
  const nextWakeMode = opts?.wakeMode ? normalizeWakeMode(opts.wakeMode) : normalizeWakeMode(row.wakeMode)

  const { refs: upstreamRefs } = await resolveUpstreamHandoffs(opts?.contextFrom, Boolean(row.targetPeerId))
  const upstreamHandoffsBlock = formatUpstreamHandoffsBlock(upstreamRefs)

  const promptContent = buildPhaseTransitionPrompt({
    message: cleaned,
    newPhase: isNewPhase,
    previousRiskLevel: prevRiskLevel,
    nextRiskLevel,
    title: nextTitle,
    acceptanceCriteria: opts?.acceptanceCriteria !== undefined ? nextCriteria : [],
    maxRounds,
    upstreamHandoffsBlock,
  })

  if (!row.targetPeerId) {
    const client = await requireSessionClient(row.targetRepoId, row.childSessionId)
    const runtimeType = await getSessionRuntimeType(row.childSessionId)
    await client.prompt(
      row.childSessionId,
      promptContent,
      isSessionConfigRuntime(runtimeType) ? {} : { variant: DEFAULT_VARIANT },
    )
    await db.update(sessionsTable).set({ completedAt: null }).where(eq(sessionsTable.id, row.childSessionId))
  } else {
    const peer = await peerManager.getPeerRow(row.targetPeerId)
    if (peer?.enabled !== 1) {
      throw new DelegationError(`目标设备 "${row.targetPeerName}" 当前不可用`, 503)
    }
    const res = await peerManager.fetchPeerJson(
      peer,
      `/api/repos/${encodeURIComponent(row.targetRepoId)}/sessions/${encodeURIComponent(row.childSessionId)}/actions/prompt`,
      {
        method: "POST",
        body: JSON.stringify({ content: promptContent }),
        timeoutMs: 20_000,
      },
    )
    if (!res.ok) {
      throw new DelegationError(`向远程子任务发送追加指令失败：${res.error}`, res.status ?? 502)
    }
  }

  const now = Date.now()
  const nextFollowupCount = isNewPhase ? 0 : currentRounds + 1
  const nextPhaseHistory = advancePhaseHistory(normalizePhaseHistory(row), {
    isNewPhase,
    title: nextTitle,
    riskLevel: nextRiskLevel,
    maxRounds,
    previousStatus: row.status,
    previousFollowupCount: currentRounds,
    previousSummary: row.resultSummary ?? null,
    now,
  })
  if (row.childSessionId) {
    reapedChildSessions.delete(row.childSessionId)
  }
  await db
    .delete(delegationOutputs)
    .where(eq(delegationOutputs.delegationId, row.id))
    .catch(() => {})
  await db
    .update(taskDelegations)
    .set({
      title: nextTitle,
      riskLevel: nextRiskLevel,
      acceptanceCriteria: nextCriteria.length > 0 ? nextCriteria : null,
      maxRounds,
      wakeMode: nextWakeMode,
      status: "running",
      followupCount: nextFollowupCount,
      phaseHistory: nextPhaseHistory,
      resultSummary: null,
      error: null,
      finishedAt: null,
      parentWokenAt: null,
      updatedAt: now,
    })
    .where(eq(taskDelegations.id, row.id))

  return toApiItem({
    ...row,
    title: nextTitle,
    riskLevel: nextRiskLevel,
    acceptanceCriteria: nextCriteria.length > 0 ? nextCriteria : null,
    maxRounds,
    wakeMode: nextWakeMode,
    status: "running",
    followupCount: nextFollowupCount,
    phaseHistory: nextPhaseHistory,
    resultSummary: null,
    error: null,
    finishedAt: null,
    parentWokenAt: null,
    updatedAt: now,
  })
}

export interface RespondDelegatedInputParams {
  id: string
  requestId?: string
  action: DelegatedInputAction
  option?: string
  answers?: string[][]
  followupMessage?: string
  approvalId?: string
  callerIsCommander?: boolean
}

export interface RespondDelegatedInputResult {
  delegation: DelegationApiItem
  resolvedRequest: DelegationPendingRequest
  action: DelegatedInputAction
  followupSent: boolean
  followupError?: string
}

/**
 * Inspect and adjudicate a pending permission gate or clarifying question on a
 * delegated child session (local or remote peer).
 */
export async function respondToDelegatedInput(
  params: RespondDelegatedInputParams,
): Promise<RespondDelegatedInputResult> {
  const [row] = await db.select().from(taskDelegations).where(eq(taskDelegations.id, params.id))
  if (!row) {
    throw new DelegationError(`未找到委派任务 (${params.id})`, 404)
  }
  if (!row.childSessionId) {
    throw new DelegationError(`委派任务 (${params.id}) 尚未关联子会话`, 400)
  }

  let matchedClient: RuntimeClient | null = null
  let pendingList: PendingQuestion[] = []
  let remotePeer: Awaited<ReturnType<typeof peerManager.getPeerRow>> = null

  if (!row.targetPeerId) {
    const primary = await getSessionClient(row.targetRepoId, row.childSessionId, { load: false })
    const clients = await collectSessionProbeClients(row.targetRepoId, row.childSessionId, primary)
    for (const c of clients) {
      const qs = await c.listQuestions().catch(() => [])
      const own = qs.filter((q) => q.sessionID === row.childSessionId)
      if (own.length > 0) {
        matchedClient = c
        pendingList = own
        break
      }
    }
  } else {
    remotePeer = await peerManager.getPeerRow(row.targetPeerId)
    if (remotePeer?.enabled !== 1) {
      throw new DelegationError(`目标设备 "${row.targetPeerName}" 当前不可用`, 503)
    }
    const snapRes = await peerManager.fetchPeerJson<{ pendingQuestions?: PendingQuestion[] }>(
      remotePeer,
      `/api/repos/${encodeURIComponent(row.targetRepoId)}/sessions/snapshot/${encodeURIComponent(row.childSessionId)}`,
      { timeoutMs: 8_000 },
    )
    if (!snapRes.ok) {
      throw new DelegationError(`获取远程子任务挂起请求失败：${snapRes.error}`, snapRes.status ?? 502)
    }
    pendingList = Array.isArray(snapRes.data?.pendingQuestions) ? snapRes.data.pendingQuestions : []
  }

  const reqId = params.requestId?.trim()
  const match = reqId
    ? pendingList.find((q) => q.id === reqId || q.requestId === reqId || q.tool?.callID === reqId)
    : pendingList.length === 1
      ? pendingList[0]
      : undefined

  if (!match) {
    if (!reqId && pendingList.length > 1) {
      throw new DelegationError(
        `子任务当前有 ${pendingList.length} 个挂起请求，请指定 request_id（可先调用 get_delegated_task 查看列表）。`,
        409,
      )
    }
    throw new DelegationError(`子任务 "${row.title}" (${row.id}) 当前没有待处理的权限或提问请求。`, 404)
  }

  const summarized = summarizePendingQuestions([match], row.childSessionId)[0]
  if (!summarized) {
    throw new DelegationError(`无法解析挂起请求 (${match.id})`, 500)
  }

  let hasApprovedHumanGate = false
  if (params.approvalId?.trim()) {
    const [approval] = await db
      .select({ id: commanderApprovals.id, sessionId: commanderApprovals.sessionId, status: commanderApprovals.status })
      .from(commanderApprovals)
      .where(eq(commanderApprovals.id, params.approvalId.trim()))
      .limit(1)
    if (approval && approval.sessionId === row.parentSessionId && approval.status === "approved") {
      hasApprovedHumanGate = true
    }
  }

  const decision = evaluateDelegatedInputPolicy({
    request: summarized,
    action: params.action,
    option: params.option,
    answers: params.answers,
    callerIsCommander: params.callerIsCommander,
    hasApprovedHumanGate,
  })
  if (!decision.allowed) {
    throw new DelegationError(decision.reason ?? "权限裁决被安全策略拒绝", 403)
  }

  if (!row.targetPeerId) {
    if (!matchedClient) {
      throw new DelegationError(`子任务运行实例不可用，无法响应请求 (${match.id})`, 409)
    }
    if (decision.resolvedMode === "reject") {
      await matchedClient.rejectQuestion(match.id)
    } else {
      await matchedClient.replyQuestion(match.id, decision.resolvedAnswers ?? [["allow"]])
    }
  } else if (remotePeer) {
    const endpoint =
      decision.resolvedMode === "reject"
        ? `/api/repos/${encodeURIComponent(row.targetRepoId)}/sessions/${encodeURIComponent(row.childSessionId)}/questions/reject`
        : `/api/repos/${encodeURIComponent(row.targetRepoId)}/sessions/${encodeURIComponent(row.childSessionId)}/questions/reply`
    const payload =
      decision.resolvedMode === "reject"
        ? { requestId: match.id }
        : { requestId: match.id, answers: decision.resolvedAnswers ?? [["allow"]] }
    const res = await peerManager.fetchPeerJson(remotePeer, endpoint, {
      method: "POST",
      body: JSON.stringify(payload),
      timeoutMs: 15_000,
    })
    if (!res.ok) {
      throw new DelegationError(`响应远程子任务权限/提问失败：${res.error}`, res.status ?? 502)
    }
  }

  const remaining = summarizePendingQuestions(
    pendingList.filter((q) => q.id !== match.id),
    row.childSessionId,
  )
  if (remaining.length > 0) {
    pendingRequestsCache.set(row.id, remaining)
  } else {
    pendingRequestsCache.delete(row.id)
    lastWokenPendingKey.delete(row.id)
  }

  const now = Date.now()
  const nextStatus: DelegationStatus = remaining.length > 0 ? "needs_input" : "running"
  await db
    .update(taskDelegations)
    .set({
      status: nextStatus,
      parentWokenAt: null,
      updatedAt: now,
    })
    .where(eq(taskDelegations.id, row.id))

  logger.info(
    {
      delegationId: row.id,
      childSessionId: row.childSessionId,
      requestId: summarized.requestId,
      kind: summarized.kind,
      blacklistRule: summarized.blacklistRule,
      action: params.action,
      resolvedMode: decision.resolvedMode,
    },
    "Resolved delegated child pending input/permission",
  )

  let delegationItem = toApiItem({ ...row, status: nextStatus, parentWokenAt: null, updatedAt: now })

  let followupSent = false
  let followupError: string | undefined
  const followupText = params.followupMessage?.trim()
  if (followupText) {
    try {
      delegationItem = await followupDelegatedTask(row.id, followupText)
      followupSent = true
    } catch (err) {
      followupError = err instanceof Error ? err.message : String(err)
    }
  }

  return {
    delegation: delegationItem,
    resolvedRequest: summarized,
    action: params.action,
    followupSent,
    ...(followupError ? { followupError } : {}),
  }
}

export async function cancelDelegatedTask(id: string): Promise<DelegationApiItem> {
  const [row] = await db.select().from(taskDelegations).where(eq(taskDelegations.id, id))
  if (!row) {
    throw new DelegationError(`未找到委派任务 (${id})`, 404)
  }

  if (!isTerminalDelegationStatus(row.status) && row.childSessionId) {
    if (!row.targetPeerId) {
      sessionMonitor.markAborted(row.childSessionId)
      const client = await getSessionClient(row.targetRepoId, row.childSessionId, { load: false })
      if (client) {
        await client.abort(row.childSessionId).catch((err) => {
          logger.warn({ err, delegationId: id }, "Failed to abort local child session")
        })
      }
    } else {
      const peer = await peerManager.getPeerRow(row.targetPeerId)
      if (peer?.enabled === 1) {
        await peerManager
          .fetchPeerJson(
            peer,
            `/api/repos/${encodeURIComponent(row.targetRepoId)}/sessions/${encodeURIComponent(row.childSessionId)}/actions/abort`,
            { method: "POST", timeoutMs: 8_000 },
          )
          .catch(() => {})
      }
    }
  }

  const now = Date.now()
  const cancelledFinishedAt = row.finishedAt ?? now
  const nextPhaseHistory = syncLatestPhaseEntry(normalizePhaseHistory(row), {
    status: "cancelled",
    finishedAt: cancelledFinishedAt,
  })
  await db
    .update(taskDelegations)
    .set({
      status: "cancelled",
      finishedAt: cancelledFinishedAt,
      phaseHistory: nextPhaseHistory,
      updatedAt: now,
    })
    .where(eq(taskDelegations.id, row.id))

  return toApiItem({
    ...row,
    status: "cancelled",
    finishedAt: cancelledFinishedAt,
    phaseHistory: nextPhaseHistory,
    updatedAt: now,
  })
}

// ---------------------------------------------------------------------------
// Background delegation monitor & parent auto-wake
// ---------------------------------------------------------------------------

let monitorTimer: ReturnType<typeof setInterval> | null = null
let monitorTicking = false

export type DelegationWakePlan<T extends { status: string }> =
  | { mode: "wait"; ready: []; stillRunning: T[] }
  | { mode: "batch_complete"; ready: T[]; stillRunning: [] }
  | { mode: "partial_complete"; ready: T[]; stillRunning: T[] }
  | { mode: "urgent_interrupt"; ready: T[]; stillRunning: T[] }

/**
 * Decides whether pending `auto_wake_parent` delegations for a parent session
 * should trigger an immediate wake-up:
 * 1. If ALL pending delegations are terminal, wake once with the full batch (`batch_complete`).
 * 2. Fail-fast on any `failed` or `needs_input` delegations (`urgent_interrupt`).
 * 3. Decouple fast vs slow tasks (`partial_complete`) when some tasks are terminal and
 *    siblings are still running AND any terminal task qualifies:
 *    - `wakeMode === "immediate"`, OR
 *    - `wakeMode === "auto"` (default) AND either:
 *      (a) mixed risk tiers: a completed L0 task while an L1/L2/L3 coding task is still running, OR
 *      (b) anti-starvation window: finished >= `PARTIAL_WAKE_MERGE_WINDOW_MS` (90s) ago.
 */
export function selectDelegationsReadyToWake<
  T extends {
    status: string
    wakeMode?: string | null
    riskLevel?: string | null
    finishedAt?: number | null
  },
>(rows: readonly T[], now = Date.now()): DelegationWakePlan<T> {
  if (rows.length === 0) {
    return { mode: "wait", ready: [], stillRunning: [] }
  }
  if (rows.every((r) => isTerminalDelegationStatus(r.status))) {
    return { mode: "batch_complete", ready: [...rows], stillRunning: [] }
  }
  const urgent = rows.filter((r) => r.status === "failed" || r.status === "needs_input")
  const stillRunning = rows.filter((r) => r.status === "running")
  if (urgent.length > 0) {
    return { mode: "urgent_interrupt", ready: urgent, stillRunning }
  }

  const completed = rows.filter((r) => isTerminalDelegationStatus(r.status))
  if (completed.length > 0 && stillRunning.length > 0) {
    const hasHeavySiblingRunning = stillRunning.some((r) => {
      const rl = r.riskLevel?.toUpperCase()
      return rl === "L1" || rl === "L2" || rl === "L3"
    })
    const shouldWakePartially = completed.some((r) => {
      const mode = normalizeWakeMode(r.wakeMode)
      if (mode === "immediate") return true
      if (mode === "batch") return false
      // mode === "auto"
      if (r.riskLevel?.toUpperCase() === "L0" && hasHeavySiblingRunning) return true
      if (typeof r.finishedAt === "number" && r.finishedAt > 0 && now - r.finishedAt >= PARTIAL_WAKE_MERGE_WINDOW_MS) {
        return true
      }
      return false
    })
    if (shouldWakePartially) {
      return { mode: "partial_complete", ready: completed, stillRunning }
    }
  }

  return { mode: "wait", ready: [], stillRunning }
}

function formatDelegationWakeDetail(
  d: Pick<DelegationRow, "id" | "status" | "error" | "resultSummary"> & {
    pendingRequests?: readonly DelegationPendingRequest[]
  },
): string {
  if (d.status === "needs_input" && d.pendingRequests && d.pendingRequests.length > 0) {
    const reqLines = d.pendingRequests.map((req) => {
      const optStr =
        req.options.length > 0
          ? req.options.map((o) => `${o.id ?? o.label}${o.kind ? ` (${o.kind})` : ""}`).join(", ")
          : "free-text"
      const riskBadge = req.blacklistRule ? ` | BLACKLISTED (rule: \`${req.blacklistRule}\`)` : ""
      const guidance = req.blacklistRule
        ? `Call \`respond_delegated_input(id="${d.id}", request_id="${req.requestId}", action="reject", followup_message="...")\` to deny and steer the worker; blacklisted commands CANNOT be silently approved — escalate via \`request_human_approval\` if truly required.`
        : `Review and call \`respond_delegated_input(id="${d.id}", request_id="${req.requestId}", action="approve"|"reject"|"answer", ...)\`.`
      return [
        `- request_id: \`${req.requestId}\` | kind: ${req.kind}${riskBadge}`,
        `  prompt: ${req.question}`,
        `  options: ${optStr}`,
        `  action: ${guidance}`,
      ].join("\n")
    })
    const summaryPart = d.resultSummary?.trim() ? `\nLatest output:\n${d.resultSummary.trim()}` : ""
    return `Pending Input / Permission Requests (${d.pendingRequests.length}):\n${reqLines.join("\n")}${summaryPart}`
  }
  if (d.status === "failed") {
    const err = d.error?.trim() || "unknown"
    const summary = d.resultSummary?.trim()
    if (summary && summary !== err && !err.includes(summary)) {
      return `Error: ${err}\nOutput:\n${summary}`
    }
    return `Error: ${err}`
  }
  return d.resultSummary?.trim() || "(no text summary)"
}

export function buildParentWakePrompt(params: {
  mode: "batch_complete" | "partial_complete" | "urgent_interrupt"
  batch: ReadonlyArray<
    Pick<
      DelegationRow,
      | "id"
      | "title"
      | "status"
      | "targetRepoName"
      | "targetPeerName"
      | "runtimeType"
      | "riskLevel"
      | "followupCount"
      | "maxRounds"
      | "acceptanceCriteria"
      | "error"
      | "resultSummary"
    > & { pendingRequests?: readonly DelegationPendingRequest[] }
  >
  stillRunning?: ReadonlyArray<Pick<DelegationRow, "id" | "title" | "runtimeType" | "targetRepoName">>
}): string {
  const { mode, batch } = params
  const stillRunning = params.stillRunning ?? []
  const summaryLines = batch.map((d) => {
    const location = `${d.targetRepoName} @ ${d.targetPeerName}`
    const runtime = d.runtimeType ? `, runtime=${d.runtimeType}` : ""
    const meta = `risk=${d.riskLevel ?? "L1"}, rounds=${d.followupCount ?? 0}/${d.maxRounds ?? 3}${runtime}`
    const criteria =
      Array.isArray(d.acceptanceCriteria) && d.acceptanceCriteria.length > 0
        ? `\nAcceptance Criteria:\n${d.acceptanceCriteria.map((c) => `- ${c}`).join("\n")}\n`
        : ""
    const detail = formatDelegationWakeDetail(d)
    return `### [${d.status.toUpperCase()}] ${d.title} (${location}, ${meta}, id=${d.id})${criteria}\n${detail}`
  })

  const completedCount = batch.filter((d) => d.status === "completed").length
  const failedCount = batch.filter((d) => d.status === "failed").length
  const needsInputCount = batch.filter((d) => d.status === "needs_input").length

  if (mode === "urgent_interrupt") {
    const runningLines =
      stillRunning.length > 0
        ? [
            "",
            `Still running in parallel (${stillRunning.length}) — they will also wake you once finished:`,
            ...stillRunning.map(
              (r) =>
                `- ${r.title} (id=${r.id}, repo=${r.targetRepoName}${r.runtimeType ? `, runtime=${r.runtimeType}` : ""})`,
            ),
          ]
        : []
    return [
      "[DELEGATED TASK ALERT — IMMEDIATE ATTENTION]",
      `${batch.length} delegated sub-task(s) require immediate attention (${failedCount} failed, ${needsInputCount} needs_input) while ${stillRunning.length} sibling task(s) are still running.`,
      "Inspect the failure/input request below and decide whether to retry (preferring default/healthy runtimes), follow up, cancel dependent tasks, or escalate to the user.",
      "After handling this (or dispatching follow-ups/retries), end your turn immediately — NEVER run sleep, timers, or polling loops.",
      "",
      ...summaryLines,
      ...runningLines,
      "[/DELEGATED TASK ALERT — IMMEDIATE ATTENTION]",
    ].join("\n")
  }

  if (mode === "partial_complete") {
    const runningLines =
      stillRunning.length > 0
        ? [
            "",
            `Still running in parallel (${stillRunning.length}) — DO NOT re-dispatch or poll them; they will wake you automatically when finished:`,
            ...stillRunning.map(
              (r) =>
                `- ${r.title} (id=${r.id}, repo=${r.targetRepoName}${r.runtimeType ? `, runtime=${r.runtimeType}` : ""})`,
            ),
          ]
        : []
    return [
      "[DELEGATED TASK COMPLETED — SIBLINGS STILL RUNNING]",
      `${batch.length} delegated sub-task(s) have finished while ${stillRunning.length} slower sibling task(s) are still running.`,
      "You can act on the completed result(s) right now (e.g. dispatch dependent next steps with `context_from`, request human approval, or report interim findings) without waiting for the slower sibling(s).",
      "Once done with this turn, end your turn immediately — NEVER run sleep, timers, or polling loops.",
      "",
      ...summaryLines,
      ...runningLines,
      "[/DELEGATED TASK COMPLETED — SIBLINGS STILL RUNNING]",
    ].join("\n")
  }

  return [
    "[DELEGATED TASKS COMPLETED]",
    `All ${batch.length} delegated sub-task(s) have finished (${completedCount} completed, ${failedCount} failed).`,
    "Review the results below, perform any needed follow-up or integration, and report back concisely to the user.",
    "If you dispatch follow-up or new sub-tasks, end your turn right after dispatching — NEVER run sleep, timers, or polling loops.",
    "",
    ...summaryLines,
    "[/DELEGATED TASKS COMPLETED]",
  ].join("\n")
}

export type WakeParentOutcome = "woken" | "deferred" | "inbox_fallback" | "already_claimed"

export interface WakeParentSessionDeps {
  getSessionClient: (
    repoId: string | undefined,
    sessionId: string,
    opts?: { load?: boolean },
  ) => Promise<RuntimeClient | null>
  collectProbeClients: (
    repoId: string,
    sessionId: string,
    primaryClient: RuntimeClient | null,
  ) => Promise<RuntimeClient[]>
  getSessionRuntimeType: (sessionId: string) => Promise<string | undefined>
  claimBatch: (batchIds: string[], now: number) => Promise<string[]>
  releaseClaim: (claimedIds: string[], now: number) => Promise<void>
  markSessionActive: (sessionId: string, now: number) => Promise<void>
  recordInbox: (params: {
    sessionId: string
    repoId: string
    eventType: "running" | "completed" | "error" | "needs_input"
    previewText: string
    eventAt: number
  }) => Promise<void> | void
  now?: () => number
}

const DEFAULT_WAKE_PARENT_DEPS: WakeParentSessionDeps = {
  getSessionClient,
  collectProbeClients: collectSessionProbeClients,
  getSessionRuntimeType,
  async claimBatch(batchIds, now) {
    const claimed = await db
      .update(taskDelegations)
      .set({ parentWokenAt: now })
      .where(and(inArray(taskDelegations.id, batchIds), isNull(taskDelegations.parentWokenAt)))
      .returning({ id: taskDelegations.id })
    return claimed.map((c) => c.id)
  },
  async releaseClaim(claimedIds, now) {
    if (claimedIds.length === 0) return
    await db
      .update(taskDelegations)
      .set({ parentWokenAt: null })
      .where(and(inArray(taskDelegations.id, claimedIds), eq(taskDelegations.parentWokenAt, now)))
  },
  async markSessionActive(sessionId, now) {
    await db.update(sessionsTable).set({ completedAt: null, timeUpdated: now }).where(eq(sessionsTable.id, sessionId))
  },
  recordInbox(params) {
    return recordInboxEvent(params)
  },
}

export async function wakeParentSessionWithDeps(
  parentRepoId: string,
  parentSessionId: string,
  batch: DelegationRow[],
  mode: "batch_complete" | "partial_complete" | "urgent_interrupt" = "batch_complete",
  stillRunning: DelegationRow[] = [],
  deps: WakeParentSessionDeps = DEFAULT_WAKE_PARENT_DEPS,
): Promise<WakeParentOutcome> {
  const completedCount = batch.filter((d) => d.status === "completed").length
  const failedCount = batch.filter((d) => d.status === "failed").length
  const needsInputCount = batch.filter((d) => d.status === "needs_input").length

  const liveClient = await deps.getSessionClient(parentRepoId, parentSessionId, { load: false })
  const probeClients = await deps.collectProbeClients(parentRepoId, parentSessionId, liveClient)

  // If parent is currently busy or has pending questions/permissions, defer wake-up to next tick.
  for (const probeClient of probeClients) {
    const [statuses, questions] = await Promise.all([
      probeClient.getSessionStatus().catch(() => ({}) as Record<string, SessionStatus>),
      probeClient.listQuestions().catch(() => []),
    ])
    const parentStatus = statuses[parentSessionId]
    if (parentStatus && (parentStatus.type === "busy" || parentStatus.type === "retry")) {
      return "deferred"
    }
    if (questions.some((q) => q.sessionID === parentSessionId)) {
      return "deferred"
    }
  }

  const now = deps.now ? deps.now() : Date.now()
  const batchIds = batch.map((b) => b.id)
  const claimedIds = await deps.claimBatch(batchIds, now)

  // Another caller (e.g. waitForDelegations) already claimed this batch while we checked status.
  if (claimedIds.length === 0) return "already_claimed"

  // Explicit auto_wake_parent delegation callbacks must wake the parent session across
  // ALL runtimes (including Antigravity / Codex / Claude Code), matching commander approval wake-ups.
  const client = liveClient ?? (await deps.getSessionClient(parentRepoId, parentSessionId, { load: true }))
  if (client) {
    const enrichedBatch = batch.map((item) => {
      const pending = pendingRequestsCache.get(item.id)
      if (item.status === "needs_input" && pending && pending.length > 0) {
        lastWokenPendingKey.set(item.id, pendingRequestsFingerprint(pending))
      }
      return pending && pending.length > 0 ? { ...item, pendingRequests: pending } : item
    })
    const wakePrompt = buildParentWakePrompt({ mode, batch: enrichedBatch, stillRunning })

    try {
      const runtimeType = await deps.getSessionRuntimeType(parentSessionId)
      await client.prompt(
        parentSessionId,
        wakePrompt,
        isSessionConfigRuntime(runtimeType) ? {} : { variant: DEFAULT_VARIANT },
      )
      await deps.markSessionActive(parentSessionId, now).catch(() => {})
      void Promise.resolve(
        deps.recordInbox({
          sessionId: parentSessionId,
          repoId: parentRepoId,
          eventType: "running",
          previewText: truncatePreview(
            mode === "urgent_interrupt"
              ? `子任务异常，正在介入处理（${failedCount} 失败${needsInputCount > 0 ? `，${needsInputCount} 待输入` : ""}）`
              : mode === "partial_complete"
                ? `部分子任务已完成（${completedCount} 完成，${stillRunning.length} 运行中），正在先行推进`
                : `子任务已结束，正在验收汇报（${completedCount} 完成${failedCount > 0 ? `，${failedCount} 失败` : ""}）`,
          ),
          eventAt: now,
        }),
      ).catch(() => {})
      logger.info(
        { parentSessionId, mode, count: batch.length },
        "Auto-woke parent session with delegated task results",
      )
      return "woken"
    } catch (err) {
      if (err instanceof RuntimeError && err.status === 409) {
        await deps.releaseClaim(claimedIds, now).catch(() => {})
        logger.debug(
          { err, parentSessionId, mode },
          "Parent session busy/blocked (409) during wake-up; released claim for next tick",
        )
        return "deferred"
      }
      logger.warn(
        { err, parentSessionId, mode },
        "Failed to auto-wake parent session, falling back to inbox notification",
      )
    }
  }

  // Fallback when the parent session cannot be loaded/prompted: notify Inbox
  void Promise.resolve(
    deps.recordInbox({
      sessionId: parentSessionId,
      repoId: parentRepoId,
      eventType: failedCount > 0 ? "error" : needsInputCount > 0 ? "needs_input" : "completed",
      previewText: truncatePreview(
        mode === "urgent_interrupt"
          ? `委派子任务异常需处理（${failedCount} 失败${needsInputCount > 0 ? `，${needsInputCount} 待输入` : ""}）：${batch.map((b) => b.title).join("、")}`
          : `委派子任务已结束（${completedCount} 完成${failedCount > 0 ? `，${failedCount} 失败` : ""}）：${batch.map((b) => b.title).join("、")}`,
      ),
      eventAt: now,
    }),
  ).catch(() => {})
  return "inbox_fallback"
}

async function wakeParentSession(
  parentRepoId: string,
  parentSessionId: string,
  batch: DelegationRow[],
  mode: "batch_complete" | "partial_complete" | "urgent_interrupt" = "batch_complete",
  stillRunning: DelegationRow[] = [],
): Promise<void> {
  await wakeParentSessionWithDeps(parentRepoId, parentSessionId, batch, mode, stillRunning)
}

async function reapIdleTerminalDelegationProcesses(now = Date.now()): Promise<number> {
  const idleReapMs = resolveDelegationChildIdleReapMs()
  if (idleReapMs <= 0) return 0
  const cutoff = now - idleReapMs
  const rows = await db
    .select({
      id: taskDelegations.id,
      targetRepoId: taskDelegations.targetRepoId,
      childSessionId: taskDelegations.childSessionId,
    })
    .from(taskDelegations)
    .where(
      and(
        isNull(taskDelegations.targetPeerId),
        inArray(taskDelegations.status, ["completed", "failed", "cancelled"]),
        lte(taskDelegations.finishedAt, cutoff),
      ),
    )
    .orderBy(desc(taskDelegations.finishedAt))
    .limit(40)

  let closed = 0
  for (const row of rows) {
    if (!row.childSessionId || reapedChildSessions.has(row.childSessionId)) continue
    const client = await getSessionClient(row.targetRepoId, row.childSessionId, { load: false }).catch(() => null)
    if (!client?.closeIdleProcess) {
      reapedChildSessions.add(row.childSessionId)
      continue
    }
    const didClose = await client.closeIdleProcess(row.childSessionId).catch(() => false)
    if (didClose) {
      closed += 1
      reapedChildSessions.add(row.childSessionId)
      logger.debug(
        { delegationId: row.id, childSessionId: row.childSessionId, repoId: row.targetRepoId },
        "Reaped idle terminal delegated child process",
      )
    } else if (!client.hasLoadedSession?.(row.childSessionId)) {
      reapedChildSessions.add(row.childSessionId)
    }
  }
  return closed
}

async function runDelegationMonitorTick(): Promise<void> {
  if (monitorTicking) return
  monitorTicking = true
  try {
    // 1. Refresh all active delegations
    const activeRows = await db
      .select()
      .from(taskDelegations)
      .where(inArray(taskDelegations.status, ["running", "needs_input"]))

    for (const row of activeRows) {
      await refreshDelegationRow(row).catch((err) => {
        logger.debug({ err, delegationId: row.id }, "Delegation refresh failed")
      })
    }

    // 2. Reclaim idle CLI subprocesses from terminal delegated child sessions so
    //    long-running Commander projects never exhaust per-repo process slots.
    await reapIdleTerminalDelegationProcesses().catch((err) => {
      logger.debug({ err }, "Idle terminal delegation process reap failed")
    })

    // 3. Check autoWakeParent batches ready to notify
    const pendingWake = await db
      .select()
      .from(taskDelegations)
      .where(and(eq(taskDelegations.autoWakeParent, 1), isNull(taskDelegations.parentWokenAt)))

    if (pendingWake.length === 0) return

    const byParent = new Map<string, DelegationRow[]>()
    for (const row of pendingWake) {
      const list = byParent.get(row.parentSessionId) ?? []
      list.push(row)
      byParent.set(row.parentSessionId, list)
    }

    for (const [parentSessionId, rows] of byParent) {
      const plan = selectDelegationsReadyToWake(rows)
      if (plan.mode === "batch_complete" || plan.mode === "partial_complete" || plan.mode === "urgent_interrupt") {
        await wakeParentSession(
          plan.ready[0].parentRepoId,
          parentSessionId,
          plan.ready,
          plan.mode,
          plan.stillRunning,
        ).catch((err) => {
          logger.warn({ err, parentSessionId, mode: plan.mode }, "Failed during delegation parent wake-up")
        })
      }
    }
  } finally {
    monitorTicking = false
  }
}

export function startDelegationMonitor(): void {
  if (monitorTimer) return
  monitorTimer = setInterval(() => {
    void runDelegationMonitorTick()
  }, DELEGATION_MONITOR_INTERVAL_MS)
  logger.info("Delegation monitor started")
}

export function stopDelegationMonitor(): void {
  if (monitorTimer) {
    clearInterval(monitorTimer)
    monitorTimer = null
  }
}
