import { APP_VERSION } from "../../lib/config"
import { logger } from "../../middleware/logger"
import { CodexAppServerProcess, CodexRpcError } from "./app-server-process"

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

export type CodexRateLimitsFetcher = (timeoutMs: number) => Promise<unknown>

const USAGE_CACHE_TTL_MS = 30_000
const DEFAULT_TIMEOUT_MS = 15_000
const AUTH_ERROR_RE =
  /authentication required|not signed in|unauthenticated|please sign in|login required|not logged in|unauthorized|missing.*api.?key/i

let cachedUsage: CodexUsageResult | null = null
let inflightRequest: Promise<CodexUsageResult> | null = null

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function formatWindowId(durationMins: number | undefined, fallback: string): string {
  if (!durationMins || durationMins <= 0) return fallback
  if (durationMins === 300) return "5h"
  if (durationMins === 1440) return "24h"
  if (durationMins === 10080) return "7d"
  if (durationMins === 43200) return "30d"
  if (durationMins % 1440 === 0) return `${durationMins / 1440}d`
  if (durationMins % 60 === 0) return `${durationMins / 60}h`
  return `${durationMins}m`
}

function normalizeResetEpoch(raw: unknown): string | undefined {
  const num = asFiniteNumber(raw)
  if (num === undefined || num <= 0) return undefined
  // Codex resetsAt is Unix epoch seconds (or ms if > 1e12).
  const ms = num > 1e12 ? num : num * 1000
  const date = new Date(ms)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

function parseWindowBucket(raw: unknown, idPrefix: string, fallbackName: string): CodexQuotaBucket | null {
  if (!isRecord(raw)) return null
  const usedRaw = asFiniteNumber(raw.usedPercent)
  if (usedRaw === undefined) return null
  const usedPercent = Math.min(100, Math.max(0, Math.round(usedRaw)))
  const remainingPercent = Math.min(100, Math.max(0, 100 - usedPercent))
  const durationMins = asFiniteNumber(raw.windowDurationMins)
  const windowId = formatWindowId(durationMins, idPrefix)
  const resetTime = normalizeResetEpoch(raw.resetsAt)
  return {
    id: `${idPrefix}-${windowId}`,
    name: fallbackName,
    window: windowId,
    remainingFraction: remainingPercent / 100,
    remainingPercent,
    usedPercent,
    ...(resetTime ? { resetTime } : {}),
  }
}

function parseSnapshot(
  raw: unknown,
  fallbackName: string,
): {
  group: CodexQuotaGroup
  planType?: string
  credits?: CodexUsageResult["credits"]
} | null {
  if (!isRecord(raw)) return null
  const limitName = asString(raw.limitName) ?? asString(raw.limitId) ?? fallbackName
  const planType = asString(raw.planType)
  const buckets: CodexQuotaBucket[] = []

  const primary = parseWindowBucket(raw.primary, `${limitName}-primary`, "主窗口")
  if (primary) buckets.push(primary)

  const secondary = parseWindowBucket(raw.secondary, `${limitName}-secondary`, "次窗口")
  if (secondary) buckets.push(secondary)

  let credits: CodexUsageResult["credits"]
  if (isRecord(raw.credits)) {
    credits = {
      hasCredits: raw.credits.hasCredits === true,
      unlimited: raw.credits.unlimited === true,
      ...(asString(raw.credits.balance) ? { balance: asString(raw.credits.balance) } : {}),
    }
  }

  return {
    group: {
      name: limitName,
      ...(planType ? { planType } : {}),
      buckets,
    },
    ...(planType ? { planType } : {}),
    ...(credits ? { credits } : {}),
  }
}

export function parseCodexRateLimitsResponse(raw: unknown, fetchedAt = Date.now()): CodexUsageResult {
  if (!isRecord(raw)) {
    return {
      available: false,
      fetchedAt,
      groups: [],
      errorCode: "parse_failed",
      error: "无法解析 Codex 额度返回数据。",
    }
  }

  const groups: CodexQuotaGroup[] = []
  let planType: string | undefined
  let credits: CodexUsageResult["credits"]

  if (isRecord(raw.rateLimitsByLimitId)) {
    for (const [limitId, snapshot] of Object.entries(raw.rateLimitsByLimitId)) {
      const parsed = parseSnapshot(snapshot, limitId)
      if (!parsed) continue
      if (!planType && parsed.planType) planType = parsed.planType
      if (!credits && parsed.credits) credits = parsed.credits
      if (parsed.group.buckets.length > 0) groups.push(parsed.group)
    }
  }

  if (groups.length === 0 && raw.rateLimits) {
    const parsed = parseSnapshot(raw.rateLimits, "Codex")
    if (parsed) {
      planType = parsed.planType ?? planType
      credits = parsed.credits ?? credits
      if (parsed.group.buckets.length > 0) groups.push(parsed.group)
    }
  }

  if (groups.length === 0 && !credits) {
    return {
      available: false,
      fetchedAt,
      groups: [],
      errorCode: "parse_failed",
      error: "Codex 未返回可用的额度窗口数据。",
    }
  }

  return {
    available: true,
    fetchedAt,
    ...(planType ? { planType } : {}),
    ...(credits ? { credits } : {}),
    groups,
  }
}

async function defaultRateLimitsFetcher(timeoutMs: number): Promise<unknown> {
  const proc = new CodexAppServerProcess({ cwd: process.cwd() })
  try {
    await proc.start()
    await proc.request(
      "initialize",
      {
        clientInfo: { name: "fourth-spark", title: "Fourth Spark", version: APP_VERSION },
        capabilities: { experimentalApi: true },
      },
      Math.min(timeoutMs, 10_000),
    )
    proc.notify("initialized", {})
    return await proc.request("account/rateLimits/read", undefined, timeoutMs)
  } finally {
    proc.close()
  }
}

function mapFetchError(err: unknown, fetchedAt: number): CodexUsageResult {
  const msg = err instanceof Error ? err.message : String(err)
  if (/ENOENT|not found|Failed to start Codex CLI/i.test(msg)) {
    return {
      available: false,
      fetchedAt,
      groups: [],
      errorCode: "not_installed",
      error: "未检测到 codex CLI，安装并登录官方 Codex CLI 后可在此查看额度。",
    }
  }
  if (AUTH_ERROR_RE.test(msg)) {
    return {
      available: false,
      fetchedAt,
      groups: [],
      errorCode: "not_authenticated",
      error: "Codex CLI 尚未登录，请先在终端运行 `codex login` 后刷新。",
    }
  }
  if (err instanceof CodexRpcError && err.code === -32001) {
    return {
      available: false,
      fetchedAt,
      groups: [],
      errorCode: "timeout",
      error: "查询 Codex 额度超时，请稍后重试。",
    }
  }
  return {
    available: false,
    fetchedAt,
    groups: [],
    errorCode: "command_failed",
    error: msg || "无法获取 Codex 额度。",
  }
}

export function clearCodexUsageCache(): void {
  cachedUsage = null
  inflightRequest = null
}

export async function collectCodexUsage(options?: {
  forceRefresh?: boolean
  timeoutMs?: number
  fetcher?: CodexRateLimitsFetcher
  now?: () => number
}): Promise<CodexUsageResult> {
  const now = options?.now ?? Date.now
  const currentTime = now()
  const useCustomFetcher = Boolean(options?.fetcher)

  if (
    !useCustomFetcher &&
    !options?.forceRefresh &&
    cachedUsage &&
    currentTime - cachedUsage.fetchedAt < USAGE_CACHE_TTL_MS
  ) {
    return cachedUsage
  }

  if (!useCustomFetcher && inflightRequest) {
    return inflightRequest
  }

  const run = async (): Promise<CodexUsageResult> => {
    const fetchedAt = now()
    const fetcher = options?.fetcher ?? defaultRateLimitsFetcher
    try {
      const raw = await fetcher(options?.timeoutMs ?? DEFAULT_TIMEOUT_MS)
      const parsed = parseCodexRateLimitsResponse(raw, fetchedAt)
      if (!useCustomFetcher && parsed.available) {
        cachedUsage = parsed
      }
      return parsed
    } catch (err) {
      const failed = mapFetchError(err, fetchedAt)
      logger.debug({ errorCode: failed.errorCode, error: failed.error }, "codex-usage: fetch failed")
      return failed
    }
  }

  if (useCustomFetcher) return run()

  const promise = run().finally(() => {
    if (inflightRequest === promise) inflightRequest = null
  })
  inflightRequest = promise
  return promise
}
