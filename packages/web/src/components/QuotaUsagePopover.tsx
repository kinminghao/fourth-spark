import clsx from "clsx"
import { Clock, Gauge, Loader2, RefreshCw, Settings2, Sparkles, Terminal } from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useNavigate } from "react-router-dom"
import type { AntigravityUsageResult, ClaudeCodeUsageResult, CodexUsageResult } from "../lib/api-client"
import * as api from "../lib/api-client"
import {
  formatAntigravityBucketLabel,
  formatAntigravityModels,
  formatAntigravityReset,
  remainingBarColor,
} from "./AntigravityUsageSection"
import { formatClaudeExtraUsageSummary } from "./ClaudeCodeUsageSection"
import { RailLabel, railIconBoxClass, railRowClass } from "./rail-ui"

const CACHE_TTL_MS = 60_000
const HOVER_CLOSE_DELAY_MS = 180

export interface QuotaSnapshot {
  claude: ClaudeCodeUsageResult | null
  claudeError: string | null
  antigravity: AntigravityUsageResult | null
  antigravityError: string | null
  codex: CodexUsageResult | null
  codexError: string | null
  fetchedAt: number
}

let cachedSnapshot: QuotaSnapshot | null = null

export function clearQuotaPopoverCache(): void {
  cachedSnapshot = null
}

export interface CompactQuotaBarItem {
  id: string
  label: string
  remainingPercent: number
  usedPercent: number
  resetTime?: string
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(100, Math.max(0, Math.round(value)))
}

export function computeLowestRemainingPercent(
  snapshot: Pick<QuotaSnapshot, "claude" | "antigravity" | "codex">,
): number | null {
  let lowest: number | null = null
  const consider = (remaining: number) => {
    const pct = clampPercent(remaining)
    if (lowest === null || pct < lowest) lowest = pct
  }

  if (snapshot.claude?.available) {
    for (const g of snapshot.claude.groups) {
      for (const b of g.buckets) {
        consider(b.remainingPercent)
      }
    }
  }

  if (snapshot.antigravity?.available) {
    for (const g of snapshot.antigravity.groups) {
      for (const b of g.buckets) {
        consider(b.remainingPercent)
      }
    }
  }

  if (snapshot.codex?.available) {
    for (const g of snapshot.codex.groups) {
      for (const b of g.buckets) {
        consider(b.remainingPercent)
      }
    }
  }

  return lowest
}

export async function fetchAllBaseQuotas(options?: { refresh?: boolean }): Promise<QuotaSnapshot> {
  const refresh = Boolean(options?.refresh)
  // Strictly query only the three local external CLI quotas: Claude Code, Antigravity, and Codex.
  const [claudeRes, agyRes, codexRes] = await Promise.allSettled([
    api.fetchClaudeCodeUsage({ refresh }),
    api.fetchAntigravityUsage({ refresh }),
    api.fetchCodexUsage({ refresh }),
  ])

  const snapshot: QuotaSnapshot = {
    claude: claudeRes.status === "fulfilled" ? claudeRes.value : null,
    claudeError: claudeRes.status === "rejected" ? String(claudeRes.reason?.message ?? claudeRes.reason) : null,
    antigravity: agyRes.status === "fulfilled" ? agyRes.value : null,
    antigravityError: agyRes.status === "rejected" ? String(agyRes.reason?.message ?? agyRes.reason) : null,
    codex: codexRes.status === "fulfilled" ? codexRes.value : null,
    codexError: codexRes.status === "rejected" ? String(codexRes.reason?.message ?? codexRes.reason) : null,
    fetchedAt: Date.now(),
  }
  cachedSnapshot = snapshot
  return snapshot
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
  const d = new Date(resetTime)
  if (Number.isNaN(d.getTime()) || d.getTime() <= 0) return undefined
  return `重置时间：${d.toLocaleString()}`
}

function CompactQuotaBar({ bar }: { bar: CompactQuotaBarItem }) {
  const remaining = clampPercent(bar.remainingPercent)
  const reset = formatAntigravityReset(bar.resetTime)
  const resetTooltip = formatResetTooltip(bar.resetTime)
  const danger = remaining <= 10
  const warn = !danger && remaining <= 30

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2 text-[11px]">
        <span className="min-w-0 truncate text-fg-3">{bar.label}</span>
        <div className="flex shrink-0 items-center gap-1.5">
          {reset && (
            <span
              title={resetTooltip}
              className="inline-flex items-center gap-0.5 rounded bg-elevated px-1 py-0.25 text-[10px] tabular-nums text-fg-4"
            >
              <Clock className="h-2.5 w-2.5" />
              {reset}
            </span>
          )}
          <span
            title={`已用 ${bar.usedPercent}% / 剩余 ${remaining}%`}
            className={clsx(
              "font-mono text-[11px] font-semibold tabular-nums",
              danger ? "text-status-error-fg" : warn ? "text-status-warning-fg" : "text-fg",
            )}
          >
            剩余 {remaining}%
          </span>
        </div>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-elevated ring-1 ring-inset ring-line/50">
        <div
          className={clsx("h-full rounded-full transition-all duration-300", remainingBarColor(remaining))}
          style={{ width: `${remaining}%` }}
        />
      </div>
    </div>
  )
}

export function unavailableLabel(errorCode?: string, fallback?: string): string {
  if (errorCode === "not_installed") return "未安装"
  if (errorCode === "not_authenticated") return "未登录"
  if (errorCode === "unsupported_auth") return "不支持当前认证"
  if (errorCode === "token_expired") return "凭证已过期"
  if (errorCode === "rate_limited") return "请求限流"
  if (errorCode === "timeout") return "超时"
  return fallback || "不可用"
}

export interface QuotaUsagePopoverProps {
  expanded: boolean
  dockIndex: number
  hoveredIndex: number | null
  onHover: (idx: number) => void
  onOpenChange: (open: boolean) => void
}

export function QuotaUsagePopover({
  expanded,
  dockIndex,
  hoveredIndex,
  onHover,
  onOpenChange,
}: QuotaUsagePopoverProps) {
  const navigate = useNavigate()
  const [hoverOpen, setHoverOpen] = useState(false)
  const [pinnedOpen, setPinnedOpen] = useState(false)
  const [snapshot, setSnapshot] = useState<QuotaSnapshot | null>(cachedSnapshot)
  const [loading, setLoading] = useState(false)
  const [, setTick] = useState(0)

  const ref = useRef<HTMLDivElement>(null)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const reqSeqRef = useRef(0)

  const isOpen = hoverOpen || pinnedOpen

  useEffect(() => {
    onOpenChange(isOpen)
  }, [isOpen, onOpenChange])

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }, [])

  useEffect(() => clearCloseTimer, [clearCloseTimer])

  const loadQuotas = useCallback((refresh = false) => {
    if (!refresh && cachedSnapshot && Date.now() - cachedSnapshot.fetchedAt < CACHE_TTL_MS) {
      setSnapshot(cachedSnapshot)
      return
    }
    const seq = ++reqSeqRef.current
    setLoading(true)
    void fetchAllBaseQuotas({ refresh })
      .then((next) => {
        if (seq !== reqSeqRef.current) return
        setSnapshot(next)
      })
      .finally(() => {
        if (seq === reqSeqRef.current) setLoading(false)
      })
  }, [])

  // Fetch lazily when opened; also keep relative timestamps fresh while open
  useEffect(() => {
    if (!isOpen) return
    loadQuotas(false)
    const id = setInterval(() => setTick((t) => t + 1), 30_000)
    return () => clearInterval(id)
  }, [isOpen, loadQuotas])

  // Close when clicking outside or pressing Escape
  useEffect(() => {
    if (!isOpen) return
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        clearCloseTimer()
        setPinnedOpen(false)
        setHoverOpen(false)
      }
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        clearCloseTimer()
        setPinnedOpen(false)
        setHoverOpen(false)
      }
    }
    document.addEventListener("mousedown", onDown)
    document.addEventListener("keydown", onKey)
    return () => {
      document.removeEventListener("mousedown", onDown)
      document.removeEventListener("keydown", onKey)
    }
  }, [isOpen, clearCloseTimer])

  const handleMouseEnter = () => {
    clearCloseTimer()
    onHover(dockIndex)
    setHoverOpen(true)
  }

  const handleMouseLeave = () => {
    clearCloseTimer()
    closeTimerRef.current = setTimeout(() => {
      setHoverOpen(false)
    }, HOVER_CLOSE_DELAY_MS)
  }

  const handleTriggerClick = () => {
    clearCloseTimer()
    if (pinnedOpen) {
      setPinnedOpen(false)
      setHoverOpen(false)
    } else {
      setPinnedOpen(true)
    }
  }

  const lowestRemaining = useMemo(() => (snapshot ? computeLowestRemainingPercent(snapshot) : null), [snapshot])

  const hasClaude = Boolean(snapshot?.claude?.available)
  const hasAntigravity = Boolean(snapshot?.antigravity?.available)
  const hasCodex = Boolean(snapshot?.codex?.available)
  const anyAvailable = hasClaude || hasAntigravity || hasCodex

  const unavailableNotes: Array<{ name: string; reason: string }> = []
  if (snapshot) {
    if (!hasClaude) {
      unavailableNotes.push({
        name: "Claude Code",
        reason: snapshot.claudeError
          ? "查询失败"
          : unavailableLabel(snapshot.claude?.errorCode, snapshot.claude?.error),
      })
    }
    if (!hasAntigravity) {
      unavailableNotes.push({
        name: "Antigravity",
        reason: snapshot.antigravityError
          ? "查询失败"
          : unavailableLabel(snapshot.antigravity?.errorCode, snapshot.antigravity?.error),
      })
    }
    if (!hasCodex) {
      unavailableNotes.push({
        name: "Codex",
        reason: snapshot.codexError ? "查询失败" : unavailableLabel(snapshot.codex?.errorCode, snapshot.codex?.error),
      })
    }
  }

  const claudeExtraUsageSummary = formatClaudeExtraUsageSummary(snapshot?.claude?.extraUsage)

  const focused = hoveredIndex === dockIndex || isOpen
  const statusDotColor =
    lowestRemaining === null
      ? null
      : lowestRemaining <= 10
        ? "bg-status-error-solid"
        : lowestRemaining <= 30
          ? "bg-status-warning-solid"
          : "bg-status-success-solid"

  const descriptionText = lowestRemaining !== null ? `最低余量 ${lowestRemaining}%` : "Claude · AGY · Codex"

  return (
    <div ref={ref} className="relative w-full" onMouseEnter={handleMouseEnter} onMouseLeave={handleMouseLeave}>
      <button
        type="button"
        onClick={handleTriggerClick}
        onFocus={() => onHover(dockIndex)}
        aria-label="套餐 Token 额度检查"
        aria-expanded={isOpen}
        aria-haspopup="dialog"
        title={expanded ? undefined : "套餐额度检查 (Claude Code · Antigravity · Codex)"}
        className={railRowClass({ active: isOpen, focused })}
      >
        <span className={railIconBoxClass({ dockIndex, hoveredIndex, active: isOpen, focused })}>
          <Gauge className="h-4 w-4 shrink-0" />
          {statusDotColor && (
            <span
              aria-hidden="true"
              className={clsx("absolute right-1 top-1 h-2 w-2 rounded-full ring-2 ring-surface", statusDotColor)}
            />
          )}
        </span>
        <RailLabel
          expanded={expanded}
          focused={focused}
          label="套餐额度"
          description={descriptionText}
          descriptionClassName={
            lowestRemaining !== null && lowestRemaining <= 10
              ? "text-status-error-fg"
              : lowestRemaining !== null && lowestRemaining <= 30
                ? "text-status-warning-fg"
                : "text-fg-4"
          }
          highlight={isOpen}
          alwaysShowDescription={lowestRemaining !== null}
        />
      </button>

      {isOpen && (
        // Outer pl-2 acts as a seamless hover bridge between the rail and the floating card
        <div role="dialog" aria-label="套餐 Token 额度检查" className="absolute bottom-0 left-full z-50 pl-2">
          <div className="fs-popover flex max-h-[min(78vh,620px)] w-[360px] max-w-[calc(100vw-4rem)] flex-col overflow-hidden rounded-xl border border-line bg-surface shadow-2xl">
            {/* Header */}
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line px-3.5 py-2.5">
              <div className="flex min-w-0 items-center gap-2">
                <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-brand-tint text-selected">
                  <Gauge className="h-3.5 w-3.5" />
                </div>
                <div className="min-w-0">
                  <p className="truncate text-xs font-semibold text-fg">套餐 Token 额度</p>
                  <p className="truncate text-[10px] text-fg-4">Claude Code · Antigravity · Codex</p>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {snapshot && (
                  <span className="text-[10px] tabular-nums text-fg-5">{formatElapsed(snapshot.fetchedAt)}</span>
                )}
                <button
                  type="button"
                  disabled={loading}
                  onClick={() => loadQuotas(true)}
                  title="立即刷新所有套餐额度"
                  aria-label="刷新套餐额度"
                  className="flex h-6 w-6 items-center justify-center rounded-md text-fg-4 transition-colors hover:bg-elevated hover:text-fg disabled:opacity-40"
                >
                  <RefreshCw className={clsx("h-3.5 w-3.5", loading && "animate-spin")} />
                </button>
              </div>
            </div>

            {/* Scrollable Body */}
            <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto p-3">
              {loading && !snapshot ? (
                <div className="flex flex-col items-center gap-2 py-10 text-fg-4">
                  <Loader2 className="h-5 w-5 animate-spin" />
                  <p className="text-xs">正在查询已启用套餐额度…</p>
                </div>
              ) : !anyAvailable ? (
                <div className="rounded-lg border border-dashed border-line px-3 py-6 text-center">
                  <p className="text-xs font-medium text-fg-3">暂未检测到可用的本地 CLI 套餐</p>
                  <p className="mt-1 text-[11px] text-fg-5">
                    请在终端登录 Claude Code / Antigravity / Codex CLI 后刷新查看余量。
                  </p>
                </div>
              ) : (
                <>
                  {/* 1. Claude Code CLI */}
                  {hasClaude && snapshot?.claude && (
                    <div className="rounded-xl border border-line bg-base p-3">
                      <div className="mb-2 flex items-center gap-1.5">
                        <Sparkles className="h-3.5 w-3.5 shrink-0 text-link" />
                        <span className="text-xs font-semibold text-fg">Claude Code</span>
                        {snapshot.claude.subscriptionType && (
                          <span className="rounded bg-brand-tint px-1.5 py-0.25 font-mono text-[10px] uppercase text-selected">
                            {snapshot.claude.subscriptionType}
                          </span>
                        )}
                        {snapshot.claude.email && (
                          <span className="ml-auto min-w-0 truncate text-[10px] text-fg-5">
                            {snapshot.claude.email}
                          </span>
                        )}
                      </div>
                      {snapshot.claude.groups.length > 0 ? (
                        <div className="space-y-2.5">
                          {snapshot.claude.groups.map((group) => (
                            <div
                              key={group.name}
                              className="rounded-lg border border-line/70 bg-surface/60 px-2.5 py-2"
                            >
                              <div className="truncate text-[11px] font-medium text-fg">{group.name}</div>
                              {group.buckets.length > 0 ? (
                                <div className="mt-2 space-y-2">
                                  {group.buckets.map((bucket) => (
                                    <CompactQuotaBar
                                      key={bucket.id}
                                      bar={{
                                        id: bucket.id,
                                        label: formatAntigravityBucketLabel(bucket),
                                        remainingPercent: bucket.remainingPercent,
                                        usedPercent: bucket.usedPercent,
                                        resetTime: bucket.resetTime,
                                      }}
                                    />
                                  ))}
                                </div>
                              ) : (
                                <p className="mt-1 text-[10px] text-fg-5">暂无额度窗口数据</p>
                              )}
                            </div>
                          ))}
                        </div>
                      ) : (
                        <p className="text-[11px] text-fg-5">当前账号无按窗口限流配额</p>
                      )}
                      {claudeExtraUsageSummary && (
                        <p className="mt-2 text-[10px] text-fg-4">额外用量：{claudeExtraUsageSummary}</p>
                      )}
                    </div>
                  )}

                  {/* 2. Antigravity */}
                  {hasAntigravity && snapshot?.antigravity && (
                    <div className="rounded-xl border border-line bg-base p-3">
                      <div className="mb-2 flex items-center gap-1.5">
                        <Gauge className="h-3.5 w-3.5 shrink-0 text-status-success-fg" />
                        <span className="text-xs font-semibold text-fg">Antigravity</span>
                        <span className="ml-auto rounded bg-elevated px-1.5 py-0.25 font-mono text-[10px] text-fg-4">
                          /usage
                        </span>
                      </div>
                      {snapshot.antigravity.groups.length > 0 ? (
                        <div className="space-y-2.5">
                          {snapshot.antigravity.groups.map((group) => {
                            const models = formatAntigravityModels(group.description)
                            return (
                              <div
                                key={group.name}
                                className="rounded-lg border border-line/70 bg-surface/60 px-2.5 py-2"
                              >
                                <div className="truncate text-[11px] font-medium text-fg">{group.name}</div>
                                {models && <p className="mt-0.5 line-clamp-1 text-[10px] text-fg-5">{models}</p>}
                                {group.buckets.length > 0 ? (
                                  <div className="mt-2 space-y-2">
                                    {group.buckets.map((bucket) => (
                                      <CompactQuotaBar
                                        key={bucket.id}
                                        bar={{
                                          id: bucket.id,
                                          label: formatAntigravityBucketLabel(bucket),
                                          remainingPercent: bucket.remainingPercent,
                                          usedPercent: bucket.usedPercent,
                                          resetTime: bucket.resetTime,
                                        }}
                                      />
                                    ))}
                                  </div>
                                ) : (
                                  <p className="mt-1 text-[10px] text-fg-5">暂无额度窗口数据</p>
                                )}
                              </div>
                            )
                          })}
                        </div>
                      ) : (
                        <p className="text-[11px] text-fg-5">暂无配额分组数据</p>
                      )}
                    </div>
                  )}

                  {/* 3. Codex */}
                  {hasCodex && snapshot?.codex && (
                    <div className="rounded-xl border border-line bg-base p-3">
                      <div className="mb-2 flex items-center gap-1.5">
                        <Terminal className="h-3.5 w-3.5 shrink-0 text-status-warning-fg" />
                        <span className="text-xs font-semibold text-fg">Codex</span>
                        {snapshot.codex.planType && (
                          <span className="rounded bg-status-warning-bg px-1.5 py-0.25 font-mono text-[10px] uppercase text-status-warning-fg">
                            {snapshot.codex.planType}
                          </span>
                        )}
                      </div>
                      {snapshot.codex.groups.length > 0 ? (
                        <div className="space-y-2.5">
                          {snapshot.codex.groups.map((group) => (
                            <div
                              key={group.name}
                              className="rounded-lg border border-line/70 bg-surface/60 px-2.5 py-2"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="truncate text-[11px] font-medium text-fg">{group.name}</span>
                                {group.planType && group.planType !== snapshot.codex?.planType && (
                                  <span className="rounded bg-elevated px-1 py-0.25 font-mono text-[9px] uppercase text-fg-4">
                                    {group.planType}
                                  </span>
                                )}
                              </div>
                              {group.buckets.length > 0 ? (
                                <div className="mt-2 space-y-2">
                                  {group.buckets.map((bucket) => (
                                    <CompactQuotaBar
                                      key={bucket.id}
                                      bar={{
                                        id: bucket.id,
                                        label: formatAntigravityBucketLabel(bucket),
                                        remainingPercent: bucket.remainingPercent,
                                        usedPercent: bucket.usedPercent,
                                        resetTime: bucket.resetTime,
                                      }}
                                    />
                                  ))}
                                </div>
                              ) : (
                                <p className="mt-1 text-[10px] text-fg-5">暂无额度窗口数据</p>
                              )}
                            </div>
                          ))}
                        </div>
                      ) : (
                        <p className="text-[11px] text-fg-5">当前账号无按窗口限流配额</p>
                      )}
                      {snapshot.codex.credits &&
                        (snapshot.codex.credits.unlimited || snapshot.codex.credits.hasCredits) && (
                          <p className="mt-2 text-[10px] text-fg-4">
                            Credits：
                            {snapshot.codex.credits.unlimited ? "无限制" : (snapshot.codex.credits.balance ?? "可用")}
                          </p>
                        )}
                    </div>
                  )}
                </>
              )}

              {/* Compact muted status for any unavailable provider */}
              {unavailableNotes.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 px-0.5 pt-0.5 text-[10px] text-fg-5">
                  <span>未启用：</span>
                  {unavailableNotes.map((note) => (
                    <span key={note.name} className="rounded bg-elevated px-1.5 py-0.5 text-fg-4">
                      {note.name} · {note.reason}
                    </span>
                  ))}
                </div>
              )}
            </div>

            {/* Footer */}
            <div className="shrink-0 border-t border-line p-1.5">
              <button
                type="button"
                onClick={() => {
                  clearCloseTimer()
                  setPinnedOpen(false)
                  setHoverOpen(false)
                  navigate("/settings?tab=usage")
                }}
                className="flex w-full items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-fg-3 transition-colors hover:bg-elevated hover:text-fg"
              >
                <Settings2 className="h-3.5 w-3.5" />
                管理账号与完整额度设置
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
