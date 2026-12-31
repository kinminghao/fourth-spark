import { RUNTIME_IDS } from "../core/runtime-capabilities"
import type { RuntimeCatalogResponse } from "../core/runtime-discovery"
import type { RuntimeHealthEntry, RuntimeHealthLevel } from "../db/schema"
import { type RuntimeDeepProbeSnapshot, runtimeDeepProbe } from "./runtime-deep-probe"

export const LOCAL_NODE_KEY = "local"
export const DEFAULT_RUNTIME_COOLDOWN_MS = 15 * 60_000
export const SILENT_EMPTY_DURATION_THRESHOLD_MS = 15_000
export const SILENT_EMPTY_BREAKER_THRESHOLD = 2
export const GENERIC_FAILURE_BREAKER_THRESHOLD = 2

export type PassiveFailureKind = "error" | "silent_empty"

export type RecordFailureInput =
  | string
  | {
      error?: string | null
      kind?: PassiveFailureKind
      durationMs?: number
      delegationId?: string | null
      now?: number
    }

export interface NodeHealthSource {
  peerId: string
  isLocal: boolean
  runtimes?: readonly string[]
  runtimeHealth?: Record<string, RuntimeHealthEntry> | null
}

interface PassiveRuntimeState {
  health: RuntimeHealthLevel
  reason: string
  consecutiveEmptyCount: number
  consecutiveFailureCount: number
  updatedAt: number
  cooldownUntil?: number
}

interface FatalPatternRule {
  category: "subscription" | "cli_missing" | "auth" | "quota"
  label: string
  patterns: RegExp[]
}

const FATAL_PATTERN_RULES: readonly FatalPatternRule[] = [
  {
    category: "subscription",
    label: "订阅/账单异常",
    patterns: [
      /subscription[\s\S]*ended/i,
      /subscription[\s\S]*expired/i,
      /no\s+active\s+subscription/i,
      /payment\s+method/i,
      /billing[\s\S]*(?:inactive|disabled|expired|required)/i,
    ],
  },
  {
    category: "quota",
    label: "额度已耗尽",
    patterns: [
      /usage\s+limit\s+(?:reached|exceeded)/i,
      /quota\s+(?:exceeded|exhausted)/i,
      /credit\s+balance\s+is\s+too\s+low/i,
      /insufficient_quota/i,
      /out\s+of\s+(?:quota|credits)/i,
      /hit\s+your\s+(?:usage|rate)\s+limit/i,
    ],
  },
  {
    category: "cli_missing",
    label: "CLI 未安装或不在 PATH 中",
    patterns: [
      /not\s+installed/i,
      /not\s+(?:found\s+)?on\s+PATH/i,
      /command\s+not\s+found/i,
      /\bENOENT\b/i,
      /尚未安装/,
    ],
  },
  {
    category: "auth",
    label: "鉴权失败",
    patterns: [
      /authentication\s+required/i,
      /\bunauthorized\b/i,
      /invalid\s+api\s+key/i,
      /api\s+key[\s\S]*(?:invalid|expired|missing)/i,
      /not\s+authenticated/i,
      /not\s+logged\s+in/i,
      /please\s+run\s+\/login/i,
      /login\s+required/i,
      /sign\s+in\s+required/i,
    ],
  },
]

const HEALTH_SEVERITY: Record<RuntimeHealthLevel, number> = {
  healthy: 0,
  degraded: 1,
  unavailable: 2,
}

export function normalizeNodeKey(peerId: string | null | undefined): string {
  const trimmed = peerId?.trim()
  if (!trimmed || trimmed === LOCAL_NODE_KEY || trimmed === "self") {
    return LOCAL_NODE_KEY
  }
  return trimmed
}

export function matchFatalRuntimeError(message: string | null | undefined): {
  category: FatalPatternRule["category"]
  label: string
} | null {
  const text = message?.trim()
  if (!text) return null
  for (const rule of FATAL_PATTERN_RULES) {
    if (rule.patterns.some((re) => re.test(text))) {
      return { category: rule.category, label: rule.label }
    }
  }
  return null
}

export function isSilentEmptyCompletion(params: {
  status: string
  resultSummary: string | null | undefined
  durationMs: number
}): boolean {
  if (params.status !== "completed") return false
  const hasSummary = Boolean(params.resultSummary && params.resultSummary.trim().length > 0)
  if (hasSummary) return false
  return (
    Number.isFinite(params.durationMs) &&
    params.durationMs >= 0 &&
    params.durationMs < SILENT_EMPTY_DURATION_THRESHOLD_MS
  )
}

function formatErrorSnippet(raw: string, maxLen = 220): string {
  const compact = raw.replace(/\s+/g, " ").trim()
  if (compact.length <= maxLen) return compact
  return `${compact.slice(0, maxLen - 1)}…`
}

function pickDeepMetadata(entry: RuntimeHealthEntry): Partial<RuntimeHealthEntry> {
  return {
    ...(entry.authStatus ? { authStatus: entry.authStatus } : {}),
    ...(entry.authMethod ? { authMethod: entry.authMethod } : {}),
    ...(entry.quotaStatus ? { quotaStatus: entry.quotaStatus } : {}),
    ...(entry.quotaMinRemainingPercent !== undefined
      ? { quotaMinRemainingPercent: entry.quotaMinRemainingPercent }
      : {}),
    ...(entry.quotaResetAt !== undefined ? { quotaResetAt: entry.quotaResetAt } : {}),
    ...(entry.quotaSummary ? { quotaSummary: entry.quotaSummary } : {}),
  }
}

function normalizeRemoteHealthEntry(entry: RuntimeHealthEntry, now: number): RuntimeHealthEntry {
  if (!entry.installed || !entry.enabled) {
    return { ...entry }
  }

  // If a quota exhaustion window has already reset, allow recovery until next probe refreshes it
  if (
    entry.health === "unavailable" &&
    entry.quotaStatus === "exhausted" &&
    entry.quotaResetAt !== undefined &&
    now >= entry.quotaResetAt &&
    entry.authStatus !== "unauthenticated" &&
    entry.authStatus !== "expired" &&
    (entry.cooldownUntil === undefined || now >= entry.cooldownUntil)
  ) {
    return {
      installed: entry.installed,
      enabled: entry.enabled,
      ...(entry.version ? { version: entry.version } : {}),
      ...(entry.authStatus ? { authStatus: entry.authStatus } : {}),
      ...(entry.authMethod ? { authMethod: entry.authMethod } : {}),
      quotaStatus: "unknown",
      health: "healthy",
      checkedAt: entry.checkedAt,
    }
  }

  // Respect expired passive cooldown on statically installed & enabled runtimes
  // unless deep probe still reports unauthenticated/expired or unexpired quota exhaustion
  const deepBlocked =
    entry.authStatus === "unauthenticated" ||
    entry.authStatus === "expired" ||
    (entry.quotaStatus === "exhausted" && (entry.quotaResetAt === undefined || now < entry.quotaResetAt))
  if (
    !deepBlocked &&
    entry.health === "unavailable" &&
    entry.cooldownUntil !== undefined &&
    now >= entry.cooldownUntil
  ) {
    return {
      installed: entry.installed,
      enabled: entry.enabled,
      ...(entry.version ? { version: entry.version } : {}),
      ...pickDeepMetadata(entry),
      health: entry.quotaStatus === "low" ? "degraded" : "healthy",
      checkedAt: entry.checkedAt,
    }
  }
  return { ...entry }
}

/**
 * Pure snapshot helper that normalizes a node's runtimeHealth map without mutating
 * or reading global passive tracker state. Backward-compatible with legacy peers
 * that only report `runtimes: string[]`.
 */
export function resolveStaticNodeRuntimeHealth(
  node: NodeHealthSource,
  now = Date.now(),
): Record<string, RuntimeHealthEntry> {
  const reported = node.runtimeHealth ?? null
  const reportedKeys = reported ? Object.keys(reported) : []
  const hasReportedHealth = reportedKeys.length > 0
  const reportedRuntimesSet = new Set((node.runtimes ?? []).map((r) => r.trim()).filter(Boolean))

  const allRuntimeIds = new Set<string>([...RUNTIME_IDS, ...reportedRuntimesSet, ...reportedKeys])
  const result: Record<string, RuntimeHealthEntry> = {}

  for (const rtId of allRuntimeIds) {
    const reportedEntry = hasReportedHealth ? reported?.[rtId] : undefined
    if (reportedEntry) {
      result[rtId] = normalizeRemoteHealthEntry(reportedEntry, now)
      continue
    }

    const available = reportedRuntimesSet.has(rtId)
    result[rtId] = available
      ? {
          installed: true,
          enabled: true,
          health: "healthy",
          checkedAt: now,
        }
      : {
          installed: false,
          enabled: false,
          health: "unavailable",
          reason: hasReportedHealth ? "节点未上报该引擎状态" : "节点未上报该引擎为可用",
          checkedAt: now,
        }
  }

  return result
}

export interface RuntimeHealthTrackerOptions {
  cooldownMs?: number
  now?: () => number
  getDeepProbes?: () => Record<string, RuntimeDeepProbeSnapshot>
}

export class RuntimeHealthTracker {
  private static readonly MAX_RECORDED_DELEGATION_IDS = 2_048
  private readonly cooldownMs: number
  private readonly nowFn: () => number
  private readonly getDeepProbesFn?: () => Record<string, RuntimeDeepProbeSnapshot>
  private readonly states = new Map<string, Map<string, PassiveRuntimeState>>()
  private readonly recordedFailureDelegations = new Set<string>()

  constructor(options: RuntimeHealthTrackerOptions = {}) {
    this.cooldownMs = options.cooldownMs ?? DEFAULT_RUNTIME_COOLDOWN_MS
    this.nowFn = options.now ?? (() => Date.now())
    this.getDeepProbesFn = options.getDeepProbes
  }

  private rememberFailureDelegation(key: string): void {
    this.recordedFailureDelegations.add(key)
    if (this.recordedFailureDelegations.size > RuntimeHealthTracker.MAX_RECORDED_DELEGATION_IDS) {
      const oldest = this.recordedFailureDelegations.values().next().value
      if (oldest !== undefined) {
        this.recordedFailureDelegations.delete(oldest)
      }
    }
  }

  private getActivePassiveState(nodeKey: string, runtimeType: string, now: number): PassiveRuntimeState | null {
    const nodeMap = this.states.get(nodeKey)
    if (!nodeMap) return null
    const state = nodeMap.get(runtimeType)
    if (!state) return null
    if (state.cooldownUntil !== undefined && now >= state.cooldownUntil) {
      nodeMap.delete(runtimeType)
      if (nodeMap.size === 0) this.states.delete(nodeKey)
      return null
    }
    return state
  }

  private setPassiveState(nodeKey: string, runtimeType: string, state: PassiveRuntimeState): void {
    let nodeMap = this.states.get(nodeKey)
    if (!nodeMap) {
      nodeMap = new Map()
      this.states.set(nodeKey, nodeMap)
    }
    nodeMap.set(runtimeType, state)
  }

  private overlayPassiveState(base: RuntimeHealthEntry, passive: PassiveRuntimeState | null): RuntimeHealthEntry {
    if (!passive) return base
    // Never elevate a statically uninstalled/disabled runtime above unavailable
    if (!base.installed || !base.enabled) return base

    if (HEALTH_SEVERITY[passive.health] >= HEALTH_SEVERITY[base.health]) {
      return {
        ...base,
        health: passive.health,
        reason: passive.reason,
        checkedAt: Math.max(base.checkedAt, passive.updatedAt),
        ...(passive.cooldownUntil !== undefined ? { cooldownUntil: passive.cooldownUntil } : {}),
      }
    }
    return base
  }

  recordSuccess(nodeKey: string | null | undefined, runtimeType: string): void {
    const normalizedNode = normalizeNodeKey(nodeKey)
    const rt = runtimeType.trim()
    if (!rt) return
    const nodeMap = this.states.get(normalizedNode)
    if (!nodeMap) return
    nodeMap.delete(rt)
    if (nodeMap.size === 0) this.states.delete(normalizedNode)
  }

  recordFailure(
    nodeKey: string | null | undefined,
    runtimeType: string,
    input: RecordFailureInput,
  ): RuntimeHealthEntry {
    const normalizedNode = normalizeNodeKey(nodeKey)
    const rt = runtimeType.trim()
    const opts = typeof input === "string" ? { error: input } : input
    const now = opts.now ?? this.nowFn()
    const prev = this.getActivePassiveState(normalizedNode, rt, now)

    const rawDelegationId = opts.delegationId?.trim()
    const dedupeKey = rawDelegationId ? `${normalizedNode}:${rt}:${rawDelegationId}` : null
    if (dedupeKey && this.recordedFailureDelegations.has(dedupeKey)) {
      if (prev) {
        return {
          installed: true,
          enabled: true,
          health: prev.health,
          reason: prev.reason,
          checkedAt: prev.updatedAt,
          ...(prev.cooldownUntil !== undefined ? { cooldownUntil: prev.cooldownUntil } : {}),
        }
      }
      return {
        installed: true,
        enabled: true,
        health: "healthy",
        checkedAt: now,
      }
    }
    if (dedupeKey) {
      this.rememberFailureDelegation(dedupeKey)
    }

    if (opts.kind === "silent_empty") {
      const consecutiveEmptyCount = (prev?.consecutiveEmptyCount ?? 0) + 1
      const durationSec =
        opts.durationMs !== undefined && Number.isFinite(opts.durationMs)
          ? `（耗时 ${(opts.durationMs / 1000).toFixed(1)}s）`
          : ""
      if (consecutiveEmptyCount >= SILENT_EMPTY_BREAKER_THRESHOLD) {
        const cooldownUntil = now + this.cooldownMs
        const reason = `连续 ${consecutiveEmptyCount} 次静默空返${durationSec}，已自动熔断`
        const next: PassiveRuntimeState = {
          health: "unavailable",
          reason,
          consecutiveEmptyCount,
          consecutiveFailureCount: prev?.consecutiveFailureCount ?? 0,
          updatedAt: now,
          cooldownUntil,
        }
        this.setPassiveState(normalizedNode, rt, next)
        return {
          installed: true,
          enabled: true,
          health: next.health,
          reason: next.reason,
          checkedAt: now,
          cooldownUntil,
        }
      }

      const reason = `最近 1 次任务静默空返${durationSec}，降级观察中`
      const next: PassiveRuntimeState = {
        health: "degraded",
        reason,
        consecutiveEmptyCount,
        consecutiveFailureCount: prev?.consecutiveFailureCount ?? 0,
        updatedAt: now,
      }
      this.setPassiveState(normalizedNode, rt, next)
      return {
        installed: true,
        enabled: true,
        health: next.health,
        reason: next.reason,
        checkedAt: now,
      }
    }

    const rawError = opts.error?.trim() || "执行失败"
    const fatalMatch = matchFatalRuntimeError(rawError)
    if (fatalMatch) {
      const cooldownUntil = now + this.cooldownMs
      const reason = `${fatalMatch.label}: ${formatErrorSnippet(rawError)}`
      const next: PassiveRuntimeState = {
        health: "unavailable",
        reason,
        consecutiveEmptyCount: prev?.consecutiveEmptyCount ?? 0,
        consecutiveFailureCount: (prev?.consecutiveFailureCount ?? 0) + 1,
        updatedAt: now,
        cooldownUntil,
      }
      this.setPassiveState(normalizedNode, rt, next)
      return {
        installed: true,
        enabled: true,
        health: "unavailable",
        reason,
        checkedAt: now,
        cooldownUntil,
      }
    }

    const consecutiveFailureCount = (prev?.consecutiveFailureCount ?? 0) + 1
    if (consecutiveFailureCount >= GENERIC_FAILURE_BREAKER_THRESHOLD) {
      const cooldownUntil = now + this.cooldownMs
      const reason = `连续 ${consecutiveFailureCount} 次执行失败: ${formatErrorSnippet(rawError)}`
      const next: PassiveRuntimeState = {
        health: "unavailable",
        reason,
        consecutiveEmptyCount: prev?.consecutiveEmptyCount ?? 0,
        consecutiveFailureCount,
        updatedAt: now,
        cooldownUntil,
      }
      this.setPassiveState(normalizedNode, rt, next)
      return {
        installed: true,
        enabled: true,
        health: "unavailable",
        reason,
        checkedAt: now,
        cooldownUntil,
      }
    }

    const reason = `最近一次执行失败: ${formatErrorSnippet(rawError)}`
    const next: PassiveRuntimeState = {
      health: "degraded",
      reason,
      consecutiveEmptyCount: prev?.consecutiveEmptyCount ?? 0,
      consecutiveFailureCount,
      updatedAt: now,
    }
    this.setPassiveState(normalizedNode, rt, next)
    return {
      installed: true,
      enabled: true,
      health: "degraded",
      reason,
      checkedAt: now,
    }
  }

  resetNodeHealth(peerId: string | null | undefined, runtimeType?: string): void {
    const normalizedNode = normalizeNodeKey(peerId)
    const rt = runtimeType?.trim()
    if (!rt) {
      this.states.delete(normalizedNode)
      return
    }
    const nodeMap = this.states.get(normalizedNode)
    if (!nodeMap) return
    nodeMap.delete(rt)
    if (nodeMap.size === 0) this.states.delete(normalizedNode)
  }

  private overlayDeepProbe(
    base: RuntimeHealthEntry,
    deep: RuntimeDeepProbeSnapshot | undefined,
    now: number,
  ): RuntimeHealthEntry {
    if (!deep || !base.installed || !base.enabled) return base

    // If a cached exhaustion snapshot has passed its reset window, do not keep blocking on stale exhaustion
    const exhaustionExpired =
      deep.quotaStatus === "exhausted" && deep.quotaResetAt !== undefined && now >= deep.quotaResetAt

    const enriched: RuntimeHealthEntry = {
      ...base,
      authStatus: deep.authStatus,
      ...(deep.authMethod ? { authMethod: deep.authMethod } : {}),
      quotaStatus: exhaustionExpired ? "unknown" : deep.quotaStatus,
      ...(!exhaustionExpired && deep.quotaMinRemainingPercent !== undefined
        ? { quotaMinRemainingPercent: deep.quotaMinRemainingPercent }
        : {}),
      ...(!exhaustionExpired && deep.quotaResetAt !== undefined ? { quotaResetAt: deep.quotaResetAt } : {}),
      ...(!exhaustionExpired && deep.quotaSummary ? { quotaSummary: deep.quotaSummary } : {}),
      checkedAt: Math.max(base.checkedAt, deep.checkedAt),
    }

    if (exhaustionExpired) {
      return enriched
    }

    if (deep.healthOverride && HEALTH_SEVERITY[deep.healthOverride] >= HEALTH_SEVERITY[enriched.health]) {
      return {
        ...enriched,
        health: deep.healthOverride,
        ...(deep.reason ? { reason: deep.reason } : {}),
      }
    }

    return enriched
  }

  buildLocalRuntimeHealth(
    catalog: RuntimeCatalogResponse,
    localPeerId?: string,
    deepProbesOverride?: Record<string, RuntimeDeepProbeSnapshot>,
  ): Record<string, RuntimeHealthEntry> {
    const now = this.nowFn()
    const deepProbes = deepProbesOverride ?? this.getDeepProbesFn?.() ?? {}
    const result: Record<string, RuntimeHealthEntry> = {}

    for (const rt of catalog.runtimes) {
      let base: RuntimeHealthEntry
      if (!rt.installed) {
        base = {
          installed: false,
          enabled: false,
          ...(rt.version ? { version: rt.version } : {}),
          health: "unavailable",
          reason: `${rt.name} CLI 未安装`,
          checkedAt: now,
        }
      } else if (!rt.versionSupported) {
        base = {
          installed: true,
          enabled: false,
          ...(rt.version ? { version: rt.version } : {}),
          health: "unavailable",
          reason: rt.versionWarning ?? `${rt.name} 版本不满足最低要求`,
          checkedAt: now,
        }
      } else if (!rt.enabled) {
        base = {
          installed: true,
          enabled: false,
          ...(rt.version ? { version: rt.version } : {}),
          health: "unavailable",
          reason: `${rt.name} 已被停用`,
          checkedAt: now,
        }
      } else {
        base = {
          installed: true,
          enabled: true,
          ...(rt.version ? { version: rt.version } : {}),
          health: "healthy",
          checkedAt: now,
        }
      }

      const withDeep = this.overlayDeepProbe(base, deepProbes[rt.id], now)
      const passiveLocal = this.getActivePassiveState(LOCAL_NODE_KEY, rt.id, now)
      const passiveByPeerId = localPeerId ? this.getActivePassiveState(normalizeNodeKey(localPeerId), rt.id, now) : null
      let merged = this.overlayPassiveState(withDeep, passiveLocal)
      merged = this.overlayPassiveState(merged, passiveByPeerId)
      result[rt.id] = merged
    }

    return result
  }

  resolveNodeRuntimeHealth(node: NodeHealthSource): Record<string, RuntimeHealthEntry> {
    const now = this.nowFn()
    const baseMap = resolveStaticNodeRuntimeHealth(node, now)
    const primaryKey = node.isLocal ? LOCAL_NODE_KEY : normalizeNodeKey(node.peerId)
    const altKey = node.isLocal && node.peerId ? normalizeNodeKey(node.peerId) : null

    const result: Record<string, RuntimeHealthEntry> = {}
    for (const [rtId, baseEntry] of Object.entries(baseMap)) {
      const passivePrimary = this.getActivePassiveState(primaryKey, rtId, now)
      const passiveAlt = altKey && altKey !== primaryKey ? this.getActivePassiveState(altKey, rtId, now) : null
      let merged = this.overlayPassiveState(baseEntry, passivePrimary)
      merged = this.overlayPassiveState(merged, passiveAlt)
      result[rtId] = merged
    }
    return result
  }
}

export const runtimeHealthTracker = new RuntimeHealthTracker({
  getDeepProbes: () => runtimeDeepProbe.getCachedSnapshots(),
})
