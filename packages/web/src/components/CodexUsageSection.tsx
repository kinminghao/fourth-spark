import clsx from "clsx"
import { AlertTriangle, Clock, Gauge, Info, Loader2, RefreshCw } from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"
import type { CodexQuotaBucket, CodexQuotaGroup, CodexUsageResult } from "../lib/api-client"
import * as api from "../lib/api-client"
import { formatAntigravityBucketLabel, formatAntigravityReset, remainingBarColor } from "./AntigravityUsageSection"

let codexUsageCache: { data: CodexUsageResult; fetchedAt: number } | null = null

export function clearCodexUsageCache(): void {
  codexUsageCache = null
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

function CodexQuotaBucketBar({ bucket }: { bucket: CodexQuotaBucket }) {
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

function CodexQuotaGroupCard({ group }: { group: CodexQuotaGroup }) {
  return (
    <div className="rounded-xl border border-line bg-base p-4 shadow-sm">
      <div className="flex items-center justify-between gap-2">
        <h3 className="truncate text-sm font-semibold text-fg">{group.name}</h3>
        {group.planType && (
          <span className="rounded-md bg-elevated px-1.5 py-0.5 font-mono text-[10px] uppercase text-fg-4">
            {group.planType}
          </span>
        )}
      </div>
      {group.buckets.length > 0 ? (
        <div className="mt-3.5 space-y-3">
          {group.buckets.map((bucket) => (
            <CodexQuotaBucketBar key={bucket.id} bucket={bucket} />
          ))}
        </div>
      ) : (
        <p className="mt-3 text-[11px] text-fg-5">暂无额度窗口数据</p>
      )}
    </div>
  )
}

export function CodexUsageSection({ localOnly = false }: { localOnly?: boolean }) {
  const [data, setData] = useState<CodexUsageResult | null>(codexUsageCache?.data ?? null)
  const [loading, setLoading] = useState(!codexUsageCache)
  const [error, setError] = useState<string | null>(null)
  const [cachedAt, setCachedAt] = useState<number | null>(codexUsageCache?.fetchedAt ?? null)
  const [, setTick] = useState(0)
  const requestSeq = useRef(0)

  const load = useCallback((refresh = false) => {
    const seq = ++requestSeq.current
    setLoading(true)
    setError(null)
    api
      .fetchCodexUsage({ refresh })
      .then((result) => {
        if (seq !== requestSeq.current) return
        const fetchedAt = result.fetchedAt || Date.now()
        if (result.available) {
          codexUsageCache = { data: result, fetchedAt }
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
    if (!codexUsageCache) load(false)
    return () => {
      requestSeq.current += 1
    }
  }, [load])

  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), 30_000)
    return () => clearInterval(id)
  }, [])

  return (
    <section className="fs-card rounded-xl p-5">
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-amber-500/12 text-warn ring-1 ring-inset ring-amber-500/20">
            <Gauge className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <h2 className="text-sm font-semibold text-fg">Codex 额度</h2>
              <span className="rounded-md bg-elevated px-1.5 py-0.5 font-mono text-[10px] text-fg-4">rateLimits</span>
              {data?.planType && (
                <span className="rounded-md bg-amber-500/12 px-1.5 py-0.5 font-mono text-[10px] uppercase text-warn">
                  {data.planType}
                </span>
              )}
              {localOnly && (
                <span className="rounded-full bg-elevated px-2 py-0.5 text-[10px] font-medium text-fg-4">仅本地</span>
              )}
            </div>
            <p className="mt-0.5 text-xs text-fg-4">来自本机 codex CLI 的账号配额余量，登录状态由官方 CLI 管理。</p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {cachedAt && data?.available && (
            <span className="text-[10px] tabular-nums text-fg-4">{formatElapsed(cachedAt)}</span>
          )}
          <button
            type="button"
            onClick={() => load(true)}
            disabled={loading}
            aria-label="刷新 Codex 额度"
            className="rounded-lg p-1.5 text-fg-4 transition-colors hover:bg-elevated hover:text-fg disabled:opacity-40"
          >
            <RefreshCw className={clsx("h-4 w-4", loading && "animate-spin")} />
          </button>
        </div>
      </div>

      <div className="mt-4 space-y-2.5">
        {loading && !data ? (
          <div className="flex flex-col items-center gap-2.5 py-8 text-fg-4">
            <Loader2 className="h-5 w-5 animate-spin" />
            <p className="text-xs">正在从 codex CLI 获取配额信息…</p>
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
                {data.error ?? "未检测到 codex CLI，安装并登录官方 Codex CLI 后可在此查看额度。"}
              </span>
            </div>
          ) : data.errorCode === "not_authenticated" ? (
            <div className="flex items-start gap-2 rounded-lg border border-amber-500/25 bg-amber-500/8 px-3 py-2.5 text-xs text-warn">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 break-words">
                {data.error ?? "Codex CLI 尚未登录，请先在终端运行 `codex login` 后刷新。"}
              </span>
            </div>
          ) : (
            <div className="flex items-start gap-2 rounded-lg bg-red-500/10 px-3 py-2.5 text-xs text-red-400">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 break-words">{data.error ?? "无法获取 Codex 额度。"}</span>
            </div>
          )
        ) : data?.available ? (
          <>
            {data.groups.length > 0 ? (
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                {data.groups.map((group) => (
                  <CodexQuotaGroupCard key={group.name} group={group} />
                ))}
              </div>
            ) : (
              <p className="text-xs text-fg-4">当前账号无按窗口限流配额。</p>
            )}
            {data.credits && (data.credits.unlimited || data.credits.hasCredits) && (
              <p className="text-[11px] text-fg-4">
                Credits：{data.credits.unlimited ? "无限制" : (data.credits.balance ?? "可用")}
              </p>
            )}
          </>
        ) : null}
      </div>
    </section>
  )
}
