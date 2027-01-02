import clsx from "clsx"
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FolderGit2,
  GitFork,
  HelpCircle,
  Layers,
  Loader2,
  MessageSquarePlus,
  Plus,
  RefreshCw,
  Repeat2,
  Send,
  Square,
  XCircle,
} from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useInRouterContext, useNavigate } from "react-router-dom"
import {
  cancelDelegation,
  type DelegationStatus,
  followupDelegation,
  listDelegations,
  type TaskDelegation,
} from "../lib/api-client"
import { buildDelegationOrchestrationView, formatRoundRange } from "../lib/delegation-clusters"
import { useToastStore } from "../stores/toast-store"
import { OrchestrationRoundsBar } from "./OrchestrationRoundsBar"
import { PeerBadge } from "./PeerBadge"

const POLL_INTERVAL_MS = 4_000

function statusBadgeMeta(status: DelegationStatus): {
  label: string
  className: string
  icon: typeof Loader2
  spin?: boolean
} {
  switch (status) {
    case "running":
      return {
        label: "运行中",
        className: "bg-status-running-bg text-status-running-fg ring-status-running-border/35",
        icon: Loader2,
        spin: true,
      }
    case "needs_input":
      return {
        label: "需确认",
        className: "bg-status-warning-bg text-status-warning-fg ring-status-warning-border/35",
        icon: HelpCircle,
      }
    case "completed":
      return {
        label: "已完成",
        className: "bg-status-success-bg text-status-success-fg ring-status-success-border/35",
        icon: CheckCircle2,
      }
    case "failed":
      return {
        label: "失败",
        className: "bg-status-error-bg text-status-error-fg ring-status-error-border/35",
        icon: XCircle,
      }
    case "cancelled":
      return {
        label: "已中止",
        className: "bg-elevated text-fg-4 ring-line",
        icon: Square,
      }
  }
}

function RouterOpenButton({ href, onClick }: { href: string; onClick?: () => void }) {
  const navigate = useNavigate()
  return (
    <button
      type="button"
      onClick={() => {
        onClick?.()
        navigate(href)
      }}
      className="inline-flex items-center gap-1 rounded-md border border-line bg-surface px-2 py-0.5 text-[11px] font-medium text-fg-3 transition-colors hover:border-line-hard hover:bg-elevated hover:text-fg"
    >
      <ExternalLink className="h-3 w-3" />
      查看会话
    </button>
  )
}

function OpenSessionButton({ href }: { href: string }) {
  const inRouter = useInRouterContext()
  if (inRouter) {
    return <RouterOpenButton href={href} />
  }
  return (
    <a
      href={href}
      className="inline-flex items-center gap-1 rounded-md border border-line bg-surface px-2 py-0.5 text-[11px] font-medium text-fg-3 transition-colors hover:border-line-hard hover:bg-elevated hover:text-fg"
    >
      <ExternalLink className="h-3 w-3" />
      查看会话
    </a>
  )
}

export function DelegationPanel({
  parentSessionId,
  parentRepoId,
  parentStatus,
  refreshKey = 0,
  onOpenDispatch,
  onCountChange,
}: {
  parentSessionId: string
  parentRepoId?: string | null
  parentStatus?: string
  refreshKey?: number
  onOpenDispatch?: () => void
  onCountChange?: (count: number) => void
}) {
  const [items, setItems] = useState<TaskDelegation[]>([])
  const [collapsed, setCollapsed] = useState(false)
  const [selectedWave, setSelectedWave] = useState<number | null>(null)
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({})
  const [followupTargetId, setFollowupTargetId] = useState<string | null>(null)
  const [followupDraft, setFollowupDraft] = useState("")
  const [sendingFollowup, setSendingFollowup] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [cancellingId, setCancellingId] = useState<string | null>(null)
  const addToast = useToastStore((s) => s.addToast)
  const mountedRef = useRef(true)
  const requestSeqRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const fetchList = useCallback(
    async (manual = false) => {
      if (!parentSessionId) return
      const seq = ++requestSeqRef.current
      if (manual) setRefreshing(true)
      try {
        const res = await listDelegations({
          parentSessionId,
          parentRepoId: parentRepoId ?? undefined,
          refresh: true,
        })
        if (mountedRef.current && seq === requestSeqRef.current) {
          const next = res.items ?? []
          setItems(next)
          onCountChange?.(next.length)
        }
      } catch {
        // Silent background fetch failure — panel remains hidden if empty
      } finally {
        if (mountedRef.current && manual && seq === requestSeqRef.current) setRefreshing(false)
      }
    },
    [parentSessionId, parentRepoId, onCountChange],
  )

  // Initial load + reload when parent session changes
  useEffect(() => {
    requestSeqRef.current += 1
    setItems([])
    setSelectedWave(null)
    setExpandedIds({})
    setFollowupTargetId(null)
    setFollowupDraft("")
    onCountChange?.(0)
    void fetchList(false)
  }, [fetchList, onCountChange])

  // Explicit refresh trigger after user dispatches a task via modal
  useEffect(() => {
    if (refreshKey > 0) {
      setCollapsed(false)
      void fetchList(false)
    }
  }, [refreshKey, fetchList])

  useEffect(() => {
    if (!parentSessionId) return
    // Re-check when parent is busy (to pick up newly dispatched tasks) or just became idle
    if (parentStatus === "busy" || parentStatus === "idle") {
      const timer = setTimeout(() => {
        void fetchList(false)
      }, 1_500)
      return () => clearTimeout(timer)
    }
  }, [parentSessionId, parentStatus, fetchList])

  const hasActive = items.some((i) => i.status === "running" || i.status === "needs_input")
  const parentBusy = parentStatus === "busy" || parentStatus === "retry"

  // Poll while any delegated child is active (or while parent is actively streaming and might dispatch)
  useEffect(() => {
    if (!parentSessionId) return
    if (!hasActive && !parentBusy) return
    const interval = setInterval(
      () => {
        void fetchList(false)
      },
      hasActive ? POLL_INTERVAL_MS : 8_000,
    )
    return () => clearInterval(interval)
  }, [parentSessionId, hasActive, parentBusy, fetchList])

  const orchestration = useMemo(() => buildDelegationOrchestrationView(items), [items])
  const visibleClusters = useMemo(() => {
    if (selectedWave == null) return orchestration.clusters
    return orchestration.clusters.filter((c) => c.steps.some((s) => s.globalRound === selectedWave))
  }, [orchestration.clusters, selectedWave])

  if (items.length === 0) return null

  const runningCount = items.filter((i) => i.status === "running").length
  const needsInputCount = items.filter((i) => i.status === "needs_input").length
  const completedCount = items.filter((i) => i.status === "completed").length
  const failedCount = items.filter((i) => i.status === "failed").length

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }))
  }

  const handleCancel = async (item: TaskDelegation) => {
    setCancellingId(item.id)
    try {
      const updated = await cancelDelegation(item.id, parentRepoId)
      setItems((prev) => prev.map((it) => (it.id === item.id ? updated : it)))
      addToast(`已中止子任务「${item.title}」`, "info")
    } catch (err) {
      addToast(err instanceof Error ? err.message : "中止子任务失败", "error")
    } finally {
      setCancellingId(null)
    }
  }

  const handleSendFollowup = async (item: TaskDelegation) => {
    const msg = followupDraft.trim()
    if (!msg) return
    setSendingFollowup(true)
    try {
      const updated = await followupDelegation(item.id, msg, parentRepoId)
      setItems((prev) => prev.map((it) => (it.id === item.id ? updated : it)))
      setFollowupDraft("")
      setFollowupTargetId(null)
      addToast(`已向子任务「${item.title}」发送追问`, "success")
    } catch (err) {
      addToast(err instanceof Error ? err.message : "发送追问失败", "error")
    } finally {
      setSendingFollowup(false)
    }
  }

  return (
    <div className="mx-auto w-full max-w-4xl px-4 pt-3">
      <div className="overflow-hidden rounded-xl border border-line bg-surface/90 shadow-2xs">
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
          <button
            type="button"
            onClick={() => setCollapsed((v) => !v)}
            className="flex min-w-0 items-center gap-2 text-left text-xs font-medium text-fg-2 hover:text-fg"
          >
            {collapsed ? (
              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-fg-4" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-fg-4" />
            )}
            <GitFork className="h-3.5 w-3.5 shrink-0 text-status-running-fg" />
            <span>
              委派子任务 (
              {orchestration.totalPhases !== orchestration.clusters.length
                ? `${orchestration.totalPhases} 阶段 · ${orchestration.clusters.length} 会话`
                : items.length}
              )
            </span>
            {orchestration.waves.length > 1 && (
              <span className="inline-flex items-center gap-1 rounded-full bg-status-running-bg px-1.5 py-0.5 text-[10px] font-normal text-status-running-fg">
                <Layers className="h-2.5 w-2.5" />
                {orchestration.waves.length} 轮编排
              </span>
            )}
            <span className="flex flex-wrap items-center gap-1.5 text-[11px] font-normal">
              {runningCount > 0 && (
                <span className="inline-flex items-center gap-1 rounded-full bg-status-running-bg px-1.5 py-0.5 text-status-running-fg">
                  <Loader2 className="h-2.5 w-2.5 animate-spin" />
                  {runningCount} 运行中
                </span>
              )}
              {needsInputCount > 0 && (
                <span className="inline-flex items-center gap-1 rounded-full bg-status-warning-bg px-1.5 py-0.5 text-status-warning-fg">
                  <AlertTriangle className="h-2.5 w-2.5" />
                  {needsInputCount} 需确认
                </span>
              )}
              {completedCount > 0 && (
                <span className="inline-flex items-center gap-1 rounded-full bg-status-success-bg px-1.5 py-0.5 text-status-success-fg">
                  {completedCount} 完成
                </span>
              )}
              {failedCount > 0 && (
                <span className="inline-flex items-center gap-1 rounded-full bg-status-error-bg px-1.5 py-0.5 text-status-error-fg">
                  {failedCount} 失败
                </span>
              )}
            </span>
          </button>

          <div className="flex items-center gap-1">
            {onOpenDispatch && (
              <button
                type="button"
                onClick={onOpenDispatch}
                className="inline-flex h-6 items-center gap-1 rounded-md border border-selected/40 bg-brand-tint px-2 text-[11px] font-medium text-selected transition-colors hover:border-selected"
              >
                <Plus className="h-3 w-3" />
                派发
              </button>
            )}
            <button
              type="button"
              onClick={() => void fetchList(true)}
              disabled={refreshing}
              title="刷新子任务状态"
              className="inline-flex h-6 w-6 items-center justify-center rounded-md text-fg-4 transition-colors hover:bg-elevated hover:text-fg disabled:opacity-50"
            >
              <RefreshCw className={clsx("h-3 w-3", refreshing && "animate-spin")} />
            </button>
          </div>
        </div>

        {!collapsed && (
          <div className="border-t border-line/70">
            {(orchestration.waves.length > 1 || orchestration.reusedSessionCount > 0) && (
              <OrchestrationRoundsBar
                waves={orchestration.waves}
                totalSessions={orchestration.clusters.length}
                reusedSessionCount={orchestration.reusedSessionCount}
                selectedWave={selectedWave}
                onSelectWave={setSelectedWave}
              />
            )}

            <div className="divide-y divide-line/70">
              {visibleClusters.map((cluster) => {
                const item = cluster.primaryDelegation
                const clusterMeta = statusBadgeMeta(cluster.overallStatus)
                const ClusterStatusIcon = clusterMeta.icon
                const isExpanded = Boolean(expandedIds[item.id])
                const hasDetail = Boolean(
                  item.resultSummary || item.error || (item.acceptanceCriteria && item.acceptanceCriteria.length > 0),
                )
                const canCancel = item.status === "running" || item.status === "needs_input"
                const targetHref = `/run?repo=${encodeURIComponent(cluster.qualifiedRepoId)}&session=${encodeURIComponent(cluster.childSessionId)}`
                const shownSteps =
                  selectedWave == null ? cluster.steps : cluster.steps.filter((s) => s.globalRound === selectedWave)

                return (
                  <div key={cluster.sessionKey} className="px-3 py-2 text-xs">
                    {/* Session cluster header */}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                        <span
                          className={clsx(
                            "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium ring-1 ring-inset",
                            clusterMeta.className,
                          )}
                        >
                          <ClusterStatusIcon className={clsx("h-2.5 w-2.5", clusterMeta.spin && "animate-spin")} />
                          {clusterMeta.label}
                        </span>

                        <span
                          className="shrink-0 rounded bg-elevated px-1.5 py-0.5 font-mono text-[10px] font-semibold text-fg-3"
                          title={`子会话 ${cluster.childSessionId || cluster.sessionKey}`}
                        >
                          会话 #{cluster.sessionIndex}
                        </span>

                        <span className="shrink-0 rounded bg-status-running-bg px-1.5 py-0.5 font-mono text-[10px] text-status-running-fg">
                          {formatRoundRange(cluster.roundRange)}
                        </span>

                        {cluster.isReused ? (
                          <span className="inline-flex shrink-0 items-center gap-1 rounded bg-status-running-bg px-1.5 py-0.5 text-[10px] font-medium text-status-running-fg ring-1 ring-inset ring-status-running-border/35">
                            <Repeat2 className="h-2.5 w-2.5" />
                            复用 {cluster.steps.length} 阶段
                          </span>
                        ) : (
                          <button
                            type="button"
                            onClick={() => hasDetail && toggleExpand(item.id)}
                            className={clsx(
                              "min-w-0 truncate text-left font-medium text-fg",
                              hasDetail && "hover:text-link",
                            )}
                            title={item.title}
                          >
                            {item.title}
                          </button>
                        )}

                        {!cluster.isReused && item.riskLevel && (
                          <span className="shrink-0 rounded bg-status-info-bg px-1.5 py-0.5 font-mono text-[10px] text-status-info-fg">
                            {item.riskLevel}
                          </span>
                        )}
                        {!cluster.isReused && typeof item.maxRounds === "number" && (
                          <span
                            className={clsx(
                              "shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px]",
                              (item.followupCount ?? 0) >= item.maxRounds
                                ? "bg-status-error-bg text-status-error-fg"
                                : "bg-elevated text-fg-4",
                            )}
                            title="追问轮次 / 熔断上限"
                          >
                            轮次 {item.followupCount ?? 0}/{item.maxRounds}
                          </span>
                        )}

                        <span className="inline-flex shrink-0 items-center gap-1 rounded bg-elevated px-1.5 py-0.5 font-mono text-[10px] text-fg-3">
                          <FolderGit2 className="h-2.5 w-2.5 text-fg-4" />
                          {cluster.targetRepoName}
                        </span>

                        <PeerBadge peerName={cluster.targetPeerName} isLocal={!cluster.isRemote} forceShow />

                        {cluster.customAgentName && (
                          <span className="inline-flex shrink-0 items-center gap-1 rounded bg-elevated px-1.5 py-0.5 text-[10px] text-fg-3">
                            <Bot className="h-2.5 w-2.5 text-fg-4" />
                            {cluster.customAgentName}
                          </span>
                        )}

                        {item.todoTotal > 0 && (
                          <span className="shrink-0 font-mono text-[10px] text-fg-4">
                            {item.todoDone}/{item.todoTotal} todo
                          </span>
                        )}
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        {hasDetail && (
                          <button
                            type="button"
                            onClick={() => toggleExpand(item.id)}
                            className="rounded-md px-1.5 py-0.5 text-[11px] text-fg-4 transition-colors hover:bg-elevated hover:text-fg"
                          >
                            {isExpanded ? "收起摘要" : "查看摘要"}
                          </button>
                        )}
                        {!canCancel && (
                          <button
                            type="button"
                            onClick={() => {
                              setFollowupTargetId((prev) => (prev === item.id ? null : item.id))
                              setFollowupDraft("")
                            }}
                            className="inline-flex items-center gap-1 rounded-md border border-line bg-surface px-2 py-0.5 text-[11px] text-fg-3 transition-colors hover:border-line-hard hover:bg-elevated hover:text-fg"
                          >
                            <MessageSquarePlus className="h-3 w-3" />
                            追问
                          </button>
                        )}
                        {canCancel && (
                          <button
                            type="button"
                            disabled={cancellingId === item.id}
                            onClick={() => void handleCancel(item)}
                            className="inline-flex items-center gap-1 rounded-md border border-status-error-border/40 bg-status-error-bg px-2 py-0.5 text-[11px] text-status-error-fg transition-colors hover:border-status-error-border disabled:opacity-50"
                          >
                            {cancellingId === item.id ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <Square className="h-2.5 w-2.5 fill-current" />
                            )}
                            中止
                          </button>
                        )}
                        <OpenSessionButton href={targetHref} />
                      </div>
                    </div>

                    {/* Multi-phase timeline inside reused Session cluster */}
                    {cluster.isReused && (
                      <div className="mt-2 ml-2 space-y-1.5 border-l border-status-running-border/40 pl-3">
                        {shownSteps.map((step) => {
                          const sMeta = statusBadgeMeta(step.status)
                          const StepIcon = sMeta.icon
                          return (
                            <div
                              key={step.key}
                              className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-base/60 px-2 py-1"
                            >
                              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                                <StepIcon
                                  className={clsx(
                                    "h-3 w-3 shrink-0",
                                    step.status === "running"
                                      ? "animate-spin text-status-running-fg"
                                      : step.status === "completed"
                                        ? "text-status-success-fg"
                                        : step.status === "failed"
                                          ? "text-status-error-fg"
                                          : step.status === "needs_input"
                                            ? "text-status-warning-fg"
                                            : "text-fg-4",
                                  )}
                                />
                                <span className="shrink-0 rounded bg-status-running-bg px-1 py-0.5 font-mono text-[10px] text-status-running-fg">
                                  第 {step.globalRound} 轮
                                </span>
                                <span className="shrink-0 font-mono text-[10px] text-fg-4">阶段 {step.phase}</span>
                                <span className="shrink-0 rounded bg-status-info-bg px-1 py-0.5 font-mono text-[10px] text-status-info-fg">
                                  {step.riskLevel}
                                </span>
                                <span className="min-w-0 truncate font-medium text-fg" title={step.title}>
                                  {step.title}
                                </span>
                              </div>
                              <span className="shrink-0 font-mono text-[10px] text-fg-5">
                                追问 {step.followupCount}/{step.maxRounds}
                              </span>
                            </div>
                          )
                        })}
                      </div>
                    )}

                    {followupTargetId === item.id && (
                      <form
                        onSubmit={(e) => {
                          e.preventDefault()
                          void handleSendFollowup(item)
                        }}
                        className="mt-2 flex items-center gap-1.5"
                      >
                        <input
                          type="text"
                          value={followupDraft}
                          onChange={(e) => setFollowupDraft(e.target.value)}
                          placeholder={`向「${item.title}」发送追加指令或 Review 意见…`}
                          className="h-7 min-w-0 flex-1 rounded-md border border-strong bg-base px-2.5 text-[11px] text-fg outline-none focus:border-focus"
                        />
                        <button
                          type="submit"
                          disabled={sendingFollowup || !followupDraft.trim()}
                          className="inline-flex h-7 items-center gap-1 rounded-md bg-action-primary px-2.5 text-[11px] font-medium text-action-on-primary hover:bg-action-primary-hover disabled:opacity-50"
                        >
                          {sendingFollowup ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <Send className="h-3 w-3" />
                          )}
                          发送
                        </button>
                      </form>
                    )}

                    {isExpanded && hasDetail && (
                      <div className="mt-2 space-y-2 rounded-lg border border-line/80 bg-base/80 p-2.5 text-[11px] leading-relaxed text-fg-2">
                        {item.acceptanceCriteria && item.acceptanceCriteria.length > 0 && (
                          <div>
                            <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-fg-4">
                              验收标准
                            </div>
                            <ul className="space-y-0.5 text-fg-3">
                              {item.acceptanceCriteria.map((criterion, idx) => (
                                <li key={idx}>· {criterion}</li>
                              ))}
                            </ul>
                          </div>
                        )}
                        {item.error && (
                          <div className="mb-1.5 flex items-start gap-1.5 text-danger">
                            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                            <span className="whitespace-pre-wrap break-words">{item.error}</span>
                          </div>
                        )}
                        {item.resultSummary && (
                          <pre className="max-h-60 overflow-y-auto whitespace-pre-wrap break-words font-sans text-[11px] text-fg-2">
                            {item.resultSummary}
                          </pre>
                        )}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
