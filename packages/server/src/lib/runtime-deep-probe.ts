import type { RuntimeCatalogResponse } from "../core/runtime-discovery"
import { runtimeDiscovery } from "../core/runtime-discovery"
import type { RuntimeAuthStatus, RuntimeHealthLevel, RuntimeQuotaStatus } from "../db/schema"
import { logger } from "../middleware/logger"
import { type AntigravityUsageResult, collectAntigravityUsage } from "../runtimes/antigravity/usage"
import { type ClaudeCodeUsageResult, collectClaudeCodeUsage } from "../runtimes/claude-code/usage"
import { type CodexUsageResult, collectCodexUsage } from "../runtimes/codex/usage"

export const QUOTA_DEGRADED_THRESHOLD_PERCENT = 10
export const DEEP_PROBE_CACHE_TTL_MS = 3 * 60_000
export const DEEP_PROBE_INTERVAL_MS = 3 * 60_000

/**
 * Runtimes that support active authentication & quota probing.
 * Note: `opencode` is intentionally excluded because it supports arbitrary
 * user-configured providers and environment keys.
 */
export const DEEP_PROBE_RUNTIME_IDS = ["claude-code", "antigravity", "codex"] as const
export type DeepProbeRuntimeId = (typeof DEEP_PROBE_RUNTIME_IDS)[number]

export interface RuntimeDeepProbeSnapshot {
  authStatus: RuntimeAuthStatus
  authMethod?: string
  quotaStatus: RuntimeQuotaStatus
  quotaMinRemainingPercent?: number
  quotaResetAt?: number
  quotaSummary?: string
  healthOverride?: RuntimeHealthLevel
  reason?: string
  checkedAt: number
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(100, Math.max(0, Math.round(value)))
}

function parseFutureResetMs(resetTime: string | undefined, now: number): number | undefined {
  if (!resetTime) return undefined
  const ms = Date.parse(resetTime)
  if (!Number.isFinite(ms) || ms <= now) return undefined
  return ms
}

function pickEarliest(values: Array<number | undefined>): number | undefined {
  let min: number | undefined
  for (const v of values) {
    if (v === undefined) continue
    if (min === undefined || v < min) min = v
  }
  return min
}

function hasPositiveCredits(credits: CodexUsageResult["credits"]): { unlimited: boolean; hasUsableBalance: boolean } {
  if (!credits) return { unlimited: false, hasUsableBalance: false }
  if (credits.unlimited) return { unlimited: true, hasUsableBalance: true }
  if (!credits.hasCredits) return { unlimited: false, hasUsableBalance: false }
  if (credits.balance !== undefined) {
    const parsed = Number.parseFloat(credits.balance.replace(/[^0-9.-]/g, ""))
    if (Number.isFinite(parsed)) {
      return { unlimited: false, hasUsableBalance: parsed > 0 }
    }
  }
  return { unlimited: false, hasUsableBalance: true }
}

// ---------------------------------------------------------------------------
// Pure evaluators (unit-tested directly)
// ---------------------------------------------------------------------------

export function evaluateClaudeCodeDeepProbe(usage: ClaudeCodeUsageResult, now = Date.now()): RuntimeDeepProbeSnapshot {
  const checkedAt = usage.fetchedAt || now

  if (!usage.available) {
    if (usage.errorCode === "not_authenticated") {
      return {
        authStatus: "unauthenticated",
        ...(usage.authMethod ? { authMethod: usage.authMethod } : {}),
        quotaStatus: "unknown",
        healthOverride: "unavailable",
        reason: "Claude Code CLI 尚未登录（请运行 claude auth login）",
        checkedAt,
      }
    }
    if (usage.errorCode === "token_expired") {
      return {
        authStatus: "expired",
        ...(usage.authMethod ? { authMethod: usage.authMethod } : {}),
        quotaStatus: "unknown",
        healthOverride: "unavailable",
        reason: "Claude Code 登录凭证已过期，请重新登录",
        checkedAt,
      }
    }
    if (usage.errorCode === "unsupported_auth") {
      return {
        authStatus: "authenticated",
        ...(usage.authMethod ? { authMethod: usage.authMethod } : {}),
        quotaStatus: "unknown",
        checkedAt,
      }
    }
    // Transient errors (timeout / rate_limited / command_failed / parse_failed) must NOT false-break the runtime
    return {
      authStatus: usage.email || usage.authMethod ? "authenticated" : "unknown",
      ...(usage.authMethod ? { authMethod: usage.authMethod } : {}),
      quotaStatus: "unknown",
      checkedAt,
    }
  }

  const allBuckets = usage.groups.flatMap((g) => g.buckets)
  const authMethod = usage.authMethod ?? "claude.ai"
  if (allBuckets.length === 0) {
    return {
      authStatus: "authenticated",
      authMethod,
      quotaStatus: "unknown",
      checkedAt,
    }
  }

  const coreBuckets = allBuckets.filter((b) => b.window === "5h" || b.window === "7d")
  const primaryCheckBuckets = coreBuckets.length > 0 ? coreBuckets : allBuckets
  const exhaustedCore = primaryCheckBuckets.filter((b) => clampPercent(b.remainingPercent) <= 0)
  const allExhausted = allBuckets.every((b) => clampPercent(b.remainingPercent) <= 0)

  const summaryParts = (coreBuckets.length > 0 ? coreBuckets : allBuckets.slice(0, 2)).map(
    (b) => `${b.window} 剩余 ${clampPercent(b.remainingPercent)}%`,
  )
  const quotaSummary = summaryParts.join(" · ")
  const minRemaining = Math.min(...allBuckets.map((b) => clampPercent(b.remainingPercent)))

  if (exhaustedCore.length > 0 || allExhausted) {
    const targetBuckets = exhaustedCore.length > 0 ? exhaustedCore : allBuckets
    const quotaResetAt = pickEarliest(targetBuckets.map((b) => parseFutureResetMs(b.resetTime, now)))
    if (usage.extraUsage?.isEnabled) {
      return {
        authStatus: "authenticated",
        authMethod,
        quotaStatus: "low",
        quotaMinRemainingPercent: 0,
        ...(quotaResetAt !== undefined ? { quotaResetAt } : {}),
        quotaSummary,
        healthOverride: "degraded",
        reason: `订阅窗口额度已耗尽（${quotaSummary}），当前由额外用量兜底`,
        checkedAt,
      }
    }
    return {
      authStatus: "authenticated",
      authMethod,
      quotaStatus: "exhausted",
      quotaMinRemainingPercent: 0,
      ...(quotaResetAt !== undefined ? { quotaResetAt } : {}),
      quotaSummary,
      healthOverride: "unavailable",
      reason: `Claude Code 额度已耗尽（${quotaSummary}）`,
      checkedAt,
    }
  }

  const lowBuckets = allBuckets.filter((b) => clampPercent(b.remainingPercent) <= QUOTA_DEGRADED_THRESHOLD_PERCENT)
  if (lowBuckets.length > 0) {
    const quotaResetAt = pickEarliest(lowBuckets.map((b) => parseFutureResetMs(b.resetTime, now)))
    return {
      authStatus: "authenticated",
      authMethod,
      quotaStatus: "low",
      quotaMinRemainingPercent: minRemaining,
      ...(quotaResetAt !== undefined ? { quotaResetAt } : {}),
      quotaSummary,
      healthOverride: "degraded",
      reason: `Claude Code 额度偏低（${quotaSummary}）`,
      checkedAt,
    }
  }

  return {
    authStatus: "authenticated",
    authMethod,
    quotaStatus: "ok",
    quotaMinRemainingPercent: minRemaining,
    quotaSummary,
    checkedAt,
  }
}

export function evaluateAntigravityDeepProbe(
  usage: AntigravityUsageResult,
  now = Date.now(),
): RuntimeDeepProbeSnapshot {
  const checkedAt = usage.fetchedAt || now

  if (!usage.available) {
    if (usage.errorCode === "not_authenticated") {
      return {
        authStatus: "unauthenticated",
        quotaStatus: "unknown",
        healthOverride: "unavailable",
        reason: "Antigravity CLI 尚未登录（请先在终端完成登录）",
        checkedAt,
      }
    }
    return {
      authStatus: "unknown",
      quotaStatus: "unknown",
      checkedAt,
    }
  }

  const nonEmptyGroups = usage.groups.filter((g) => g.buckets.length > 0)
  if (nonEmptyGroups.length === 0) {
    return {
      authStatus: "authenticated",
      quotaStatus: "unknown",
      checkedAt,
    }
  }

  const groupStats = nonEmptyGroups.map((g) => {
    const minRem = Math.min(...g.buckets.map((b) => clampPercent(b.remainingPercent)))
    const exhaustedBuckets = g.buckets.filter((b) => clampPercent(b.remainingPercent) <= 0)
    const lowBuckets = g.buckets.filter((b) => clampPercent(b.remainingPercent) <= QUOTA_DEGRADED_THRESHOLD_PERCENT)
    const resetAt = pickEarliest(
      (exhaustedBuckets.length > 0 ? exhaustedBuckets : lowBuckets).map((b) => parseFutureResetMs(b.resetTime, now)),
    )
    return { name: g.name, minRem, exhausted: minRem <= 0, low: minRem <= QUOTA_DEGRADED_THRESHOLD_PERCENT, resetAt }
  })

  const minRemaining = Math.min(...groupStats.map((s) => s.minRem))
  const exhaustedGroups = groupStats.filter((s) => s.exhausted)
  const lowGroups = groupStats.filter((s) => s.low)

  if (exhaustedGroups.length === groupStats.length) {
    const quotaResetAt = pickEarliest(exhaustedGroups.map((s) => s.resetAt))
    const quotaSummary = `${exhaustedGroups.length}/${groupStats.length} 分组已耗尽`
    return {
      authStatus: "authenticated",
      quotaStatus: "exhausted",
      quotaMinRemainingPercent: 0,
      ...(quotaResetAt !== undefined ? { quotaResetAt } : {}),
      quotaSummary,
      healthOverride: "unavailable",
      reason: `Antigravity 所有模型分组额度已耗尽（${quotaSummary}）`,
      checkedAt,
    }
  }

  if (exhaustedGroups.length > 0) {
    const quotaResetAt = pickEarliest(exhaustedGroups.map((s) => s.resetAt))
    const quotaSummary = `${exhaustedGroups.length}/${groupStats.length} 分组已耗尽`
    return {
      authStatus: "authenticated",
      quotaStatus: "low",
      quotaMinRemainingPercent: 0,
      ...(quotaResetAt !== undefined ? { quotaResetAt } : {}),
      quotaSummary,
      healthOverride: "degraded",
      reason: `Antigravity 部分模型分组额度已耗尽（${exhaustedGroups.map((g) => g.name).join("、")}）`,
      checkedAt,
    }
  }

  const quotaSummary = `最低余量 ${minRemaining}%（${groupStats.length} 个分组）`
  if (lowGroups.length > 0) {
    const quotaResetAt = pickEarliest(lowGroups.map((s) => s.resetAt))
    return {
      authStatus: "authenticated",
      quotaStatus: "low",
      quotaMinRemainingPercent: minRemaining,
      ...(quotaResetAt !== undefined ? { quotaResetAt } : {}),
      quotaSummary,
      healthOverride: "degraded",
      reason: `Antigravity 额度偏低（${quotaSummary}）`,
      checkedAt,
    }
  }

  return {
    authStatus: "authenticated",
    quotaStatus: "ok",
    quotaMinRemainingPercent: minRemaining,
    quotaSummary,
    checkedAt,
  }
}

export function evaluateCodexDeepProbe(usage: CodexUsageResult, now = Date.now()): RuntimeDeepProbeSnapshot {
  const checkedAt = usage.fetchedAt || now

  if (!usage.available) {
    if (usage.errorCode === "not_authenticated") {
      return {
        authStatus: "unauthenticated",
        quotaStatus: "unknown",
        healthOverride: "unavailable",
        reason: "Codex CLI 尚未登录（请运行 codex login）",
        checkedAt,
      }
    }
    return {
      authStatus: "unknown",
      quotaStatus: "unknown",
      checkedAt,
    }
  }

  const allBuckets = usage.groups.flatMap((g) => g.buckets)
  const authMethod = usage.planType
  const creditInfo = hasPositiveCredits(usage.credits)

  if (allBuckets.length === 0) {
    return {
      authStatus: "authenticated",
      ...(authMethod ? { authMethod } : {}),
      quotaStatus: creditInfo.unlimited ? "ok" : "unknown",
      ...(creditInfo.unlimited ? { quotaMinRemainingPercent: 100, quotaSummary: "Credits 无限制" } : {}),
      checkedAt,
    }
  }

  const summaryParts = allBuckets.slice(0, 2).map((b) => `${b.window} 剩余 ${clampPercent(b.remainingPercent)}%`)
  const quotaSummary = summaryParts.join(" · ")
  const minRemaining = Math.min(...allBuckets.map((b) => clampPercent(b.remainingPercent)))
  const exhaustedBuckets = allBuckets.filter((b) => clampPercent(b.remainingPercent) <= 0)

  if (exhaustedBuckets.length > 0) {
    const quotaResetAt = pickEarliest(exhaustedBuckets.map((b) => parseFutureResetMs(b.resetTime, now)))
    if (creditInfo.unlimited) {
      return {
        authStatus: "authenticated",
        ...(authMethod ? { authMethod } : {}),
        quotaStatus: "ok",
        quotaMinRemainingPercent: 0,
        ...(quotaResetAt !== undefined ? { quotaResetAt } : {}),
        quotaSummary: `${quotaSummary} · Credits 无限制`,
        checkedAt,
      }
    }
    if (creditInfo.hasUsableBalance) {
      return {
        authStatus: "authenticated",
        ...(authMethod ? { authMethod } : {}),
        quotaStatus: "low",
        quotaMinRemainingPercent: 0,
        ...(quotaResetAt !== undefined ? { quotaResetAt } : {}),
        quotaSummary,
        healthOverride: "degraded",
        reason: `Codex 窗口额度已耗尽（${quotaSummary}），当前由 Credits 兜底`,
        checkedAt,
      }
    }
    return {
      authStatus: "authenticated",
      ...(authMethod ? { authMethod } : {}),
      quotaStatus: "exhausted",
      quotaMinRemainingPercent: 0,
      ...(quotaResetAt !== undefined ? { quotaResetAt } : {}),
      quotaSummary,
      healthOverride: "unavailable",
      reason: `Codex 额度窗口已耗尽（${quotaSummary}）`,
      checkedAt,
    }
  }

  const lowBuckets = allBuckets.filter((b) => clampPercent(b.remainingPercent) <= QUOTA_DEGRADED_THRESHOLD_PERCENT)
  if (lowBuckets.length > 0) {
    const quotaResetAt = pickEarliest(lowBuckets.map((b) => parseFutureResetMs(b.resetTime, now)))
    return {
      authStatus: "authenticated",
      ...(authMethod ? { authMethod } : {}),
      quotaStatus: "low",
      quotaMinRemainingPercent: minRemaining,
      ...(quotaResetAt !== undefined ? { quotaResetAt } : {}),
      quotaSummary,
      healthOverride: "degraded",
      reason: `Codex 额度偏低（${quotaSummary}）`,
      checkedAt,
    }
  }

  return {
    authStatus: "authenticated",
    ...(authMethod ? { authMethod } : {}),
    quotaStatus: "ok",
    quotaMinRemainingPercent: minRemaining,
    quotaSummary,
    checkedAt,
  }
}

// ---------------------------------------------------------------------------
// Cached background deep-probe service (non-blocking for heartbeats)
// ---------------------------------------------------------------------------

export interface RuntimeDeepProbeServiceDeps {
  collectClaudeCode?: (opts: { forceRefresh?: boolean }) => Promise<ClaudeCodeUsageResult>
  collectAntigravity?: (opts: { forceRefresh?: boolean }) => Promise<AntigravityUsageResult>
  collectCodex?: (opts: { forceRefresh?: boolean }) => Promise<CodexUsageResult>
  getCatalog?: () => Promise<RuntimeCatalogResponse>
  now?: () => number
  cacheTtlMs?: number
}

export interface RuntimeDeepProbeService {
  getCachedSnapshots(): Record<string, RuntimeDeepProbeSnapshot>
  refresh(options?: {
    catalog?: RuntimeCatalogResponse | null
    runtimeType?: string
    forceRefresh?: boolean
  }): Promise<Record<string, RuntimeDeepProbeSnapshot>>
  start(): void
  stop(): void
  clearCache(): void
}

export function isDeepProbeRuntime(runtimeId: string): runtimeId is DeepProbeRuntimeId {
  return (DEEP_PROBE_RUNTIME_IDS as readonly string[]).includes(runtimeId)
}

export function createRuntimeDeepProbeService(deps: RuntimeDeepProbeServiceDeps = {}): RuntimeDeepProbeService {
  const collectClaude = deps.collectClaudeCode ?? ((opts) => collectClaudeCodeUsage(opts))
  const collectAgy = deps.collectAntigravity ?? ((opts) => collectAntigravityUsage(opts))
  const collectCdx = deps.collectCodex ?? ((opts) => collectCodexUsage(opts))
  const getCatalog = deps.getCatalog ?? (() => runtimeDiscovery.getCatalog())
  const nowFn = deps.now ?? (() => Date.now())
  const cacheTtlMs = deps.cacheTtlMs ?? DEEP_PROBE_CACHE_TTL_MS

  const cache = new Map<string, RuntimeDeepProbeSnapshot>()
  const inflight = new Map<string, Promise<RuntimeDeepProbeSnapshot | null>>()
  let timer: ReturnType<typeof setInterval> | null = null

  async function probeSingle(
    runtimeId: DeepProbeRuntimeId,
    forceRefresh: boolean,
  ): Promise<RuntimeDeepProbeSnapshot | null> {
    const now = nowFn()
    const cached = cache.get(runtimeId)
    if (!forceRefresh && cached && now - cached.checkedAt < cacheTtlMs) {
      return cached
    }
    if (!forceRefresh) {
      const running = inflight.get(runtimeId)
      if (running) return running
    }

    const task = (async (): Promise<RuntimeDeepProbeSnapshot | null> => {
      try {
        let snapshot: RuntimeDeepProbeSnapshot
        if (runtimeId === "claude-code") {
          const res = await collectClaude({ forceRefresh })
          snapshot = evaluateClaudeCodeDeepProbe(res, nowFn())
        } else if (runtimeId === "antigravity") {
          const res = await collectAgy({ forceRefresh })
          snapshot = evaluateAntigravityDeepProbe(res, nowFn())
        } else {
          const res = await collectCdx({ forceRefresh })
          snapshot = evaluateCodexDeepProbe(res, nowFn())
        }
        cache.set(runtimeId, snapshot)
        return snapshot
      } catch (err) {
        logger.debug({ err, runtimeId }, "runtime deep probe failed")
        return cache.get(runtimeId) ?? null
      }
    })()

    inflight.set(runtimeId, task)
    try {
      return await task
    } finally {
      if (inflight.get(runtimeId) === task) {
        inflight.delete(runtimeId)
      }
    }
  }

  function getCachedSnapshots(): Record<string, RuntimeDeepProbeSnapshot> {
    const out: Record<string, RuntimeDeepProbeSnapshot> = {}
    for (const [id, snap] of cache.entries()) {
      out[id] = { ...snap }
    }
    return out
  }

  async function refresh(options?: {
    catalog?: RuntimeCatalogResponse | null
    runtimeType?: string
    forceRefresh?: boolean
  }): Promise<Record<string, RuntimeDeepProbeSnapshot>> {
    const forceRefresh = options?.forceRefresh === true
    const catalog = options?.catalog ?? (await getCatalog().catch(() => null))
    const targetRuntime = options?.runtimeType?.trim()

    const enabledIds = catalog
      ? new Set(catalog.runtimes.filter((r) => r.installed && r.enabled).map((r) => r.id))
      : null

    const candidates: DeepProbeRuntimeId[] = targetRuntime
      ? isDeepProbeRuntime(targetRuntime)
        ? [targetRuntime]
        : []
      : [...DEEP_PROBE_RUNTIME_IDS]

    const toProbe = candidates.filter((id) => {
      if (enabledIds && !enabledIds.has(id)) {
        cache.delete(id)
        return false
      }
      return true
    })

    if (toProbe.length > 0) {
      await Promise.allSettled(toProbe.map((id) => probeSingle(id, forceRefresh)))
    }

    return getCachedSnapshots()
  }

  return {
    getCachedSnapshots,
    refresh,
    start() {
      if (timer) return
      // Non-blocking warmup shortly after server startup
      void refresh({ forceRefresh: false }).catch((err) => {
        logger.debug({ err }, "initial runtime deep probe warmup failed")
      })
      timer = setInterval(() => {
        void refresh({ forceRefresh: true }).catch((err) => {
          logger.debug({ err }, "periodic runtime deep probe failed")
        })
      }, DEEP_PROBE_INTERVAL_MS)
    },
    stop() {
      if (timer) {
        clearInterval(timer)
        timer = null
      }
    },
    clearCache() {
      cache.clear()
      inflight.clear()
    },
  }
}

export const runtimeDeepProbe = createRuntimeDeepProbeService()
