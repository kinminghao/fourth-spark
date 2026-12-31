import clsx from "clsx"
import { AlertTriangle, Clock, Info, Loader2, RefreshCw, Sparkles } from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"
import type {
  ClaudeCodeExtraUsage,
  ClaudeCodeQuotaBucket,
  ClaudeCodeQuotaGroup,
  ClaudeCodeUsageResult,
} from "../lib/api-client"
import * as api from "../lib/api-client"
import { formatAntigravityBucketLabel, formatAntigravityReset, remainingBarColor } from "./AntigravityUsageSection"
import { IconButton, SectionCard } from "./ui"

const CACHE_TTL_MS = 60_000

const ZERO_DECIMAL_CURRENCIES = new Set([
  "BIF",
  "CLP",
  "DJF",
  "GNF",
  "ISK",
  "JPY",
  "KMF",
  "KRW",
  "MGA",
  "PYG",
  "RWF",
  "UGX",
  "VND",
  "VUV",
  "XAF",
  "XOF",
  "XPF",
])

const CURRENCY_SYMBOLS: Record<string, string> = {
  USD: "$",
  EUR: "€",
  GBP: "£",
  JPY: "¥",
  KRW: "₩",
  CNY: "¥",
}

let claudeCodeUsageCache: { data: ClaudeCodeUsageResult; fetchedAt: number } | null = null

export function clearClaudeCodeUsageCache(): void {
  claudeCodeUsageCache = null
}

function getFreshCache(now = Date.now()): { data: ClaudeCodeUsageResult; fetchedAt: number } | null {
  if (!claudeCodeUsageCache) return null
  if (now - claudeCodeUsageCache.fetchedAt >= CACHE_TTL_MS) {
    claudeCodeUsageCache = null
    return null
  }
  return claudeCodeUsageCache
}

function formatElapsed(ts: number, now = Date.now()): string {
  const ms = Math.max(0, now - ts)
  const m = Math.floor(ms / 60_000)
  if (m < 1) return "刚刚"
  if (m < 60) return `${m} 分钟前`
  return `${Math.floor(m / 60)} 小时前`
}

function formatResetTooltip(resetTime: string | undefined): string | undefined {
  if (!resetTime) return undefined
  const date = new Date(resetTime)
  if (Number.isNaN(date.getTime()) || date.getTime() <= 0) return undefined
  return `重置时间：${date.toLocaleString()}`
}

/**
 * Format an Anthropic `extra_usage` credit amount expressed in minor currency
 * units (e.g., USD cents `1200` -> `"$12.00"`, zero-decimal JPY `1200` -> `"¥1200"`).
 */
export function formatClaudeExtraUsageAmount(minorUnits: number, currency = "USD"): string {
  const code = currency.trim().toUpperCase() || "USD"
  const decimals = ZERO_DECIMAL_CURRENCIES.has(code) ? 0 : 2
  const major = decimals === 0 ? minorUnits : minorUnits / 10 ** decimals
  const formatted = decimals === 0 ? Math.round(major).toString() : major.toFixed(decimals)
  const symbol = CURRENCY_SYMBOLS[code]
  return symbol ? `${symbol}${formatted}` : `${formatted} ${code}`
}

export function formatClaudeExtraUsageSummary(extraUsage: ClaudeCodeExtraUsage | undefined): string | null {
  if (!extraUsage?.isEnabled) return null
  const currency = extraUsage.currency ?? "USD"
  const parts: string[] = []
  if (extraUsage.usedCredits !== undefined && extraUsage.monthlyLimit !== undefined) {
    parts.push(
      `${formatClaudeExtraUsageAmount(extraUsage.usedCredits, currency)} / ${formatClaudeExtraUsageAmount(extraUsage.monthlyLimit, currency)}`,
    )
  } else if (extraUsage.usedCredits !== undefined) {
    parts.push(`已用 ${formatClaudeExtraUsageAmount(extraUsage.usedCredits, currency)}`)
  } else if (extraUsage.monthlyLimit !== undefined) {
    parts.push(`月上限 ${formatClaudeExtraUsageAmount(extraUsage.monthlyLimit, currency)}`)
  }
  if (extraUsage.utilization !== undefined) {
    parts.push(`${Math.round(extraUsage.utilization)}%`)
  }
  return parts.length > 0 ? parts.join(" · ") : "已开启"
}

function ClaudeCodeQuotaBucketBar({ bucket }: { bucket: ClaudeCodeQuotaBucket }) {
  const remaining = Math.min(100, Math.max(0, Math.round(bucket.remainingPercent)))
  const label = formatAntigravityBucketLabel(bucket)
  const reset = formatAntigravityReset(bucket.resetTime)
  const resetTooltip = formatResetTooltip(bucket.resetTime)
  const danger = remaining <= 10
  const warn = !danger && remaining <= 30

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-3">
        <span className="min-w-0 truncate text-xs font-medium text-fg-3">{label}</span>
        <div className="flex shrink-0 items-center gap-2">
          {reset && (
            <span
              title={resetTooltip}
              className="inline-flex items-center gap-1 rounded-full bg-elevated px-1.5 py-0.5 text-[10px] font-medium text-fg-4 tabular-nums"
            >
              <Clock className="h-2.5 w-2.5" />
              {reset}
            </span>
          )}
          <span
            className={clsx(
              "text-sm font-bold leading-none tabular-nums",
              danger ? "text-red-400" : warn ? "text-amber-400" : "text-fg",
            )}
          >
            剩余 {remaining}%
          </span>
        </div>
      </div>
      <div className="h-2.5 overflow-hidden rounded-full bg-elevated ring-1 ring-inset ring-line/60">
        <div
          className={clsx(
            "h-full rounded-full transition-all duration-500 ease-out",
            remainingBarColor(remaining),
            danger ? "shadow-sm shadow-red-500/50" : warn ? "shadow-sm shadow-amber-500/40" : null,
          )}
          style={{ width: `${remaining}%` }}
        />
      </div>
    </div>
  )
}

function ClaudeCodeQuotaGroupCard({ group }: { group: ClaudeCodeQuotaGroup }) {
  return (
    <div className="rounded-xl border border-line bg-base p-4 shadow-sm">
      <div className="min-w-0">
        <h3 className="truncate text-sm font-semibold text-fg">{group.name}</h3>
        {group.description && <p className="mt-1 text-[11px] leading-relaxed text-fg-5">{group.description}</p>}
      </div>
      {group.buckets.length > 0 ? (
        <div className="mt-3.5 space-y-3">
          {group.buckets.map((bucket) => (
            <ClaudeCodeQuotaBucketBar key={bucket.id} bucket={bucket} />
          ))}
        </div>
      ) : (
        <p className="mt-3 text-[11px] text-fg-5">暂无额度窗口数据</p>
      )}
    </div>
  )
}

export function ClaudeCodeUsageSection() {
  const initialCache = getFreshCache()
  const [data, setData] = useState<ClaudeCodeUsageResult | null>(initialCache?.data ?? null)
  const [loading, setLoading] = useState(!initialCache)
  const [error, setError] = useState<string | null>(null)
  const [cachedAt, setCachedAt] = useState<number | null>(initialCache?.fetchedAt ?? null)
  const [, setTick] = useState(0)
  const requestSeq = useRef(0)

  const load = useCallback((refresh = false) => {
    const seq = ++requestSeq.current
    setLoading(true)
    setError(null)
    api
      .fetchClaudeCodeUsage({ refresh })
      .then((result) => {
        if (seq !== requestSeq.current) return
        const fetchedAt = result.fetchedAt || Date.now()
        if (result.available) {
          claudeCodeUsageCache = { data: result, fetchedAt }
        } else {
          claudeCodeUsageCache = null
        }
        setData(result)
        setCachedAt(fetchedAt)
      })
      .catch((cause) => {
        if (seq !== requestSeq.current) return
        setError(cause instanceof Error ? cause.message : String(cause))
      })
      .finally(() => {
        if (seq === requestSeq.current) setLoading(false)
      })
  }, [])

  useEffect(() => {
    if (!getFreshCache()) load(false)
    return () => {
      requestSeq.current += 1
    }
  }, [load])

  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), 30_000)
    return () => clearInterval(id)
  }, [])

  const accountSubtitle = [data?.email, data?.orgName].filter(Boolean).join(" · ")
  const extraUsageSummary = formatClaudeExtraUsageSummary(data?.extraUsage)

  return (
    <SectionCard
      title={
        <span className="inline-flex flex-wrap items-center gap-1.5">
          <span>Claude Code 额度</span>
          <span className="rounded-md bg-elevated px-1.5 py-0.5 font-mono text-[10px] font-normal text-fg-4">CLI</span>
          {data?.subscriptionType && (
            <span className="rounded-md bg-blue-500/12 px-1.5 py-0.5 font-mono text-[10px] uppercase text-accent">
              {data.subscriptionType}
            </span>
          )}
        </span>
      }
      description={
        accountSubtitle
          ? `本机 claude CLI 已登录账号：${accountSubtitle}`
          : "来自本机 claude CLI 的账号配额余量，登录状态由官方 CLI 管理。"
      }
      icon={<Sparkles className="h-4 w-4" />}
      iconTone="accent"
      actions={
        <>
          {cachedAt && data?.available && (
            <span className="text-[10px] tabular-nums text-fg-4">{formatElapsed(cachedAt)}</span>
          )}
          <IconButton
            size="sm"
            onClick={() => load(true)}
            disabled={loading}
            aria-label="刷新 Claude Code 额度"
            title="刷新 Claude Code 额度"
          >
            <RefreshCw className={clsx("h-3.5 w-3.5", loading && "animate-spin")} />
          </IconButton>
        </>
      }
    >
      <div className="space-y-2.5">
        {loading && !data ? (
          <div className="flex flex-col items-center gap-2.5 py-8 text-fg-4">
            <Loader2 className="h-5 w-5 animate-spin" />
            <p className="text-xs">正在从 claude CLI 获取账号额度…</p>
          </div>
        ) : error && !data ? (
          <div className="flex items-start gap-2 rounded-lg border border-red-500/25 bg-red-500/8 px-3 py-2.5 text-xs text-danger">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 break-words">{error}</span>
          </div>
        ) : data && !data.available ? (
          data.errorCode === "not_installed" ? (
            <div className="flex items-start gap-2 rounded-lg border border-line bg-base px-3 py-2.5 text-xs text-fg-4">
              <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-fg-4" />
              <span className="min-w-0 break-words">
                {data.error ?? "未检测到 claude CLI，安装并登录官方 Claude Code CLI 后可在此查看额度。"}
              </span>
            </div>
          ) : data.errorCode === "not_authenticated" ||
            data.errorCode === "token_expired" ||
            data.errorCode === "unsupported_auth" ? (
            <div className="flex items-start gap-2 rounded-lg border border-amber-500/25 bg-amber-500/8 px-3 py-2.5 text-xs text-warn">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 break-words">
                {data.error ?? "Claude Code CLI 尚未登录，请先在终端运行 `claude auth login` 后刷新。"}
              </span>
            </div>
          ) : (
            <div className="flex items-start gap-2 rounded-lg bg-red-500/10 px-3 py-2.5 text-xs text-red-400">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 break-words">{data.error ?? "无法获取 Claude Code 额度。"}</span>
            </div>
          )
        ) : data?.available ? (
          <>
            {data.groups.length > 0 ? (
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                {data.groups.map((group) => (
                  <ClaudeCodeQuotaGroupCard key={group.name} group={group} />
                ))}
              </div>
            ) : (
              <p className="text-xs text-fg-4">当前账号无按窗口限流配额。</p>
            )}
            {extraUsageSummary && <p className="text-[11px] text-fg-4">额外用量（Extra Usage）：{extraUsageSummary}</p>}
          </>
        ) : null}

        {error && data && (
          <div className="flex items-start gap-2 rounded-lg bg-red-500/10 px-3 py-2 text-xs text-red-400">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 break-words">{error}</span>
          </div>
        )}
      </div>
    </SectionCard>
  )
}
