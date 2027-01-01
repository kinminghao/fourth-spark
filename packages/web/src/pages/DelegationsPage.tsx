import clsx from "clsx"
import {
  AlertTriangle,
  ArrowRight,
  Bot,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  FolderGit2,
  GitFork,
  HelpCircle,
  Laptop,
  Layers,
  List,
  Loader2,
  MessageSquarePlus,
  Monitor,
  Play,
  RefreshCw,
  Repeat2,
  Search,
  Send,
  Settings2,
  Square,
  XCircle,
} from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useNavigate } from "react-router-dom"
import { OrchestrationRoundsBar } from "../components/OrchestrationRoundsBar"
import { PeerBadge } from "../components/PeerBadge"
import {
  type ClusterNodeInfo,
  cancelDelegation,
  type DelegationStatus,
  followupDelegation,
  listClusterNodes,
  listDelegations,
  type TaskDelegation,
} from "../lib/api-client"
import { buildDelegationOrchestrationView, formatRoundRange } from "../lib/delegation-clusters"
import { useToastStore } from "../stores/toast-store"

const POLL_INTERVAL_MS = 5_000

const EXAMPLE_AI_PROMPT =
  "请先查看当前集群中在线的设备和仓库，把接下来的需求拆分为独立的子任务，分别委派给对应的仓库或带有合适标签的设备并行执行，完成后帮我汇总所有结果。"

type FilterStatus = "all" | DelegationStatus

const STATUS_TABS: Array<{ key: FilterStatus; label: string }> = [
  { key: "all", label: "全部" },
  { key: "running", label: "运行中" },
  { key: "needs_input", label: "需确认" },
  { key: "completed", label: "已完成" },
  { key: "failed", label: "失败" },
  { key: "cancelled", label: "已中止" },
]

function statusMeta(status: DelegationStatus): {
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

function formatRelative(ts: number | null | undefined): string {
  if (!ts) return ""
  const diff = Math.max(0, Date.now() - ts)
  const sec = Math.floor(diff / 1000)
  if (sec < 10) return "刚刚"
  if (sec < 60) return `${sec} 秒前`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min} 分钟前`
  const hr = Math.floor(min / 60)
  if (hr < 24) return `${hr} 小时前`
  return new Date(ts).toLocaleDateString()
}

export function DelegationsPage() {
  const navigate = useNavigate()
  const addToast = useToastStore((s) => s.addToast)

  const [nodes, setNodes] = useState<ClusterNodeInfo[]>([])
  const [items, setItems] = useState<TaskDelegation[]>([])
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [statusFilter, setStatusFilter] = useState<FilterStatus>("all")
  const [viewMode, setViewMode] = useState<"clustered" | "flat">("clustered")
  const [selectedWave, setSelectedWave] = useState<number | null>(null)
  const [search, setSearch] = useState("")
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({})
  const [followupTargetId, setFollowupTargetId] = useState<string | null>(null)
  const [followupDraft, setFollowupDraft] = useState("")
  const [sendingFollowup, setSendingFollowup] = useState(false)
  const [cancellingId, setCancellingId] = useState<string | null>(null)
  const [copiedPrompt, setCopiedPrompt] = useState(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const loadAll = useCallback(async (manual = false) => {
    if (manual) setRefreshing(true)
    try {
      const [nodeRes, delRes] = await Promise.all([
        listClusterNodes().catch(() => ({ nodes: [] as ClusterNodeInfo[] })),
        listDelegations({ scope: "all", refresh: true }).catch(() => ({ items: [] as TaskDelegation[] })),
      ])
      if (!mountedRef.current) return
      setNodes(nodeRes.nodes ?? [])
      setItems(delRes.items ?? [])
    } finally {
      if (mountedRef.current) {
        setLoading(false)
        setRefreshing(false)
      }
    }
  }, [])

  useEffect(() => {
    void loadAll(false)
  }, [loadAll])

  const hasActive = items.some((i) => i.status === "running" || i.status === "needs_input")

  useEffect(() => {
    if (!hasActive) return
    const timer = setInterval(() => {
      void loadAll(false)
    }, POLL_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [hasActive, loadAll])

  const statusCounts = useMemo(() => {
    const counts: Record<FilterStatus, number> = {
      all: items.length,
      running: 0,
      needs_input: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
    }
    for (const item of items) {
      counts[item.status] += 1
    }
    return counts
  }, [items])

  const filteredItems = useMemo(() => {
    const q = search.trim().toLowerCase()
    return items.filter((item) => {
      if (statusFilter !== "all" && item.status !== statusFilter) return false
      if (!q) return true
      const phaseTitleMatch = (item.phaseHistory ?? []).some((p) => p.title.toLowerCase().includes(q))
      return (
        item.title.toLowerCase().includes(q) ||
        phaseTitleMatch ||
        item.prompt.toLowerCase().includes(q) ||
        item.targetRepoName.toLowerCase().includes(q) ||
        item.targetPeerName.toLowerCase().includes(q) ||
        (item.customAgentName ?? "").toLowerCase().includes(q)
      )
    })
  }, [items, statusFilter, search])

  const orchestration = useMemo(() => buildDelegationOrchestrationView(filteredItems), [filteredItems])
  const visibleClusters = useMemo(() => {
    const base =
      selectedWave == null
        ? orchestration.clusters
        : orchestration.clusters.filter((c) => c.steps.some((s) => s.globalRound === selectedWave))
    // Keep most recently updated session clusters at the top while retaining chronological 会话 #N numbering
    return [...base].sort((a, b) => b.lastUpdatedAt - a.lastUpdatedAt)
  }, [orchestration.clusters, selectedWave])

  const handleCancel = async (item: TaskDelegation) => {
    setCancellingId(item.id)
    try {
      const updated = await cancelDelegation(item.id, item.qualifiedParentRepoId ?? item.parentRepoId)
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
      const updated = await followupDelegation(item.id, msg, item.qualifiedParentRepoId ?? item.parentRepoId)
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

  const handleCopyPrompt = () => {
    void navigator.clipboard?.writeText(EXAMPLE_AI_PROMPT)
    setCopiedPrompt(true)
    setTimeout(() => setCopiedPrompt(false), 1800)
  }

  return (
    <div className="flex h-full flex-col overflow-hidden bg-base">
      {/* Top Bar */}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-line bg-surface/80 px-5 py-3.5">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <GitFork className="h-4 w-4 text-link" />
            <h1 className="text-base font-semibold tracking-tight text-fg">集群委派</h1>
            <span className="rounded-full bg-status-running-bg px-2 py-0.5 font-mono text-[11px] font-medium text-status-running-fg">
              {nodes.length} 节点在线
            </span>
          </div>
          <p className="mt-0.5 text-xs text-fg-4">
            查看本机与互联设备的能力画像与负载，统一追踪跨仓库、跨设备并行委派的 AI 子任务
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void loadAll(true)}
            disabled={refreshing}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-line bg-base px-3 text-xs font-medium text-fg-2 transition-colors hover:border-line-hard hover:bg-elevated hover:text-fg disabled:opacity-50"
          >
            <RefreshCw className={clsx("h-3.5 w-3.5", refreshing && "animate-spin")} />
            刷新
          </button>
          <button
            type="button"
            onClick={() => navigate("/settings?tab=peers")}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-line bg-base px-3 text-xs font-medium text-fg-2 transition-colors hover:border-line-hard hover:bg-elevated hover:text-fg"
          >
            <Settings2 className="h-3.5 w-3.5" />
            节点标签与设备互联
          </button>
        </div>
      </header>

      {/* Main Content */}
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5">
        <div className="mx-auto max-w-6xl space-y-6">
          {/* Section 1: Online Cluster Nodes */}
          <section className="space-y-2.5">
            <div className="flex items-center justify-between">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-fg-4">在线执行节点</h2>
              <span className="text-[11px] text-fg-4">AI 会根据节点标签、说明、仓库与实时负载自动选路</span>
            </div>

            {loading && nodes.length === 0 ? (
              <div className="flex items-center gap-2 rounded-xl border border-line bg-surface px-4 py-5 text-xs text-fg-4">
                <Loader2 className="h-4 w-4 animate-spin" />
                正在加载集群节点…
              </div>
            ) : (
              <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">
                {nodes.map((node) => {
                  const Icon = node.isLocal ? Laptop : Monitor
                  return (
                    <div
                      key={node.peerId}
                      className="flex flex-col justify-between rounded-xl border border-line bg-surface p-3.5 transition-colors hover:border-line-hard"
                    >
                      <div className="space-y-2">
                        <div className="flex items-start justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2">
                            <Icon
                              className={clsx(
                                "h-4 w-4 shrink-0",
                                node.isLocal ? "text-status-success-fg" : "text-status-running-fg",
                              )}
                            />
                            <span className="truncate text-sm font-semibold text-fg">{node.peerName}</span>
                            <span
                              className={clsx(
                                "shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium",
                                node.isLocal
                                  ? "bg-status-success-bg text-status-success-fg"
                                  : "bg-status-running-bg text-status-running-fg",
                              )}
                            >
                              {node.isLocal ? "本机" : node.latencyMs != null ? `${node.latencyMs}ms` : "远端"}
                            </span>
                          </div>
                          <span
                            className={clsx(
                              "shrink-0 rounded-full px-2 py-0.5 font-mono text-[10px]",
                              node.runningCount > 0
                                ? "bg-status-running-bg text-status-running-fg"
                                : "bg-elevated text-fg-4",
                            )}
                          >
                            {node.runningCount > 0 ? `${node.runningCount} 运行中` : "空闲"}
                          </span>
                        </div>

                        {node.description && <p className="text-xs leading-relaxed text-fg-3">{node.description}</p>}

                        <div className="flex flex-wrap items-center gap-1">
                          <span className="rounded bg-elevated px-1.5 py-0.5 font-mono text-[10px] text-fg-4">
                            {node.platform}
                          </span>
                          {node.tags.map((tag) => (
                            <span
                              key={tag}
                              className="rounded bg-status-info-bg px-1.5 py-0.5 font-mono text-[10px] text-status-info-fg ring-1 ring-inset ring-status-info-border/30"
                            >
                              #{tag}
                            </span>
                          ))}
                          {node.runtimes.map((rt) => (
                            <span
                              key={rt}
                              className="rounded bg-elevated/80 px-1.5 py-0.5 font-mono text-[10px] text-fg-4"
                            >
                              {rt}
                            </span>
                          ))}
                        </div>
                      </div>

                      <div className="mt-3 flex items-center justify-between border-t border-line/60 pt-2 text-[11px] text-fg-4">
                        <span className="truncate">
                          {node.repoCount > 0
                            ? `${node.repoCount} 个仓库：${node.repos
                                .slice(0, 3)
                                .map((r) => r.name)
                                .join("、")}${node.repoCount > 3 ? "…" : ""}`
                            : "暂无已注册仓库"}
                        </span>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </section>

          {/* Section 2: Delegated Tasks */}
          <section className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1">
                {STATUS_TABS.map((tab) => {
                  const active = statusFilter === tab.key
                  return (
                    <button
                      key={tab.key}
                      type="button"
                      onClick={() => setStatusFilter(tab.key)}
                      className={clsx(
                        "inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors",
                        active
                          ? "bg-brand-tint text-selected ring-1 ring-inset ring-selected/35"
                          : "text-fg-3 hover:bg-elevated hover:text-fg",
                      )}
                    >
                      <span>{tab.label}</span>
                      <span className="font-mono text-[10px] opacity-80">{statusCounts[tab.key]}</span>
                    </button>
                  )
                })}
              </div>

              <div className="flex w-full flex-wrap items-center justify-end gap-2 sm:w-auto">
                <div className="inline-flex rounded-lg border border-line bg-surface p-0.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setViewMode("clustered")}
                    className={clsx(
                      "inline-flex items-center gap-1 rounded-md px-2 py-1 font-medium transition-colors",
                      viewMode === "clustered" ? "bg-brand-tint text-selected" : "text-fg-4 hover:text-fg",
                    )}
                  >
                    <Layers className="h-3 w-3" />
                    按会话聚类
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setViewMode("flat")
                      setSelectedWave(null)
                    }}
                    className={clsx(
                      "inline-flex items-center gap-1 rounded-md px-2 py-1 font-medium transition-colors",
                      viewMode === "flat" ? "bg-brand-tint text-selected" : "text-fg-4 hover:text-fg",
                    )}
                  >
                    <List className="h-3 w-3" />
                    平铺列表
                  </button>
                </div>

                <div className="relative w-full sm:w-64">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-fg-4" />
                  <input
                    type="text"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="搜索任务、阶段名、仓库或 Agent…"
                    className="h-8 w-full rounded-lg border border-strong bg-surface pl-8 pr-3 text-xs text-fg outline-none focus:border-focus"
                  />
                </div>
              </div>
            </div>

            {loading ? (
              <div className="flex items-center justify-center py-14 text-xs text-fg-4">
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                正在加载委派记录…
              </div>
            ) : filteredItems.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-line bg-surface/60 px-6 py-10 text-center">
                <GitFork className="mx-auto mb-3 h-7 w-7 text-link/80" />
                <h3 className="text-sm font-semibold text-fg">
                  {items.length === 0 ? "还没有委派子任务记录" : "当前筛选条件下没有匹配记录"}
                </h3>
                <p className="mx-auto mt-1.5 max-w-lg text-xs leading-relaxed text-fg-4">
                  你可以在任意会话顶部点击「委派」按钮手动分发子任务，或者在新建对话中直接让 AI 自动拆分任务并调用{" "}
                  <code className="rounded bg-elevated px-1 py-0.5 font-mono text-[11px] text-fg-2">dispatch_task</code>{" "}
                  并行派发到本机其他仓库或互联设备。
                </p>

                {items.length === 0 && (
                  <div className="mx-auto mt-4 max-w-xl space-y-3">
                    <div className="rounded-xl border border-line bg-base/80 p-3 text-left">
                      <div className="mb-1.5 flex items-center justify-between">
                        <span className="text-[11px] font-medium text-fg-3">对话触发示例（需新建会话）</span>
                        <button
                          type="button"
                          onClick={handleCopyPrompt}
                          className="inline-flex items-center gap-1 rounded-md border border-line bg-surface px-2 py-0.5 text-[10px] text-fg-3 hover:text-fg"
                        >
                          {copiedPrompt ? (
                            <Check className="h-3 w-3 text-status-success-fg" />
                          ) : (
                            <Copy className="h-3 w-3" />
                          )}
                          {copiedPrompt ? "已复制" : "复制示例"}
                        </button>
                      </div>
                      <p className="text-xs leading-relaxed text-fg-2">{EXAMPLE_AI_PROMPT}</p>
                    </div>

                    <div className="flex justify-center">
                      <button
                        type="button"
                        onClick={() => navigate("/run")}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-action-primary px-3.5 py-1.5 text-xs font-medium text-action-on-primary transition-colors hover:bg-action-primary-hover"
                      >
                        <Play className="h-3.5 w-3.5" />
                        前往运行面板
                      </button>
                    </div>
                  </div>
                )}
              </div>
            ) : viewMode === "clustered" ? (
              <div className="space-y-2.5">
                {orchestration.waves.length > 1 && (
                  <div className="overflow-hidden rounded-xl border border-line bg-surface">
                    <OrchestrationRoundsBar
                      waves={orchestration.waves}
                      totalSessions={orchestration.clusters.length}
                      reusedSessionCount={orchestration.reusedSessionCount}
                      selectedWave={selectedWave}
                      onSelectWave={setSelectedWave}
                    />
                  </div>
                )}

                {visibleClusters.map((cluster) => {
                  const item = cluster.primaryDelegation
                  const meta = statusMeta(cluster.overallStatus)
                  const StatusIcon = meta.icon
                  const isExpanded = Boolean(expandedIds[item.id])
                  const canCancel = item.status === "running" || item.status === "needs_input"
                  const childHref = `/run?repo=${encodeURIComponent(cluster.qualifiedRepoId)}&session=${encodeURIComponent(cluster.childSessionId)}`
                  const parentHref = `/run?repo=${encodeURIComponent(item.qualifiedParentRepoId ?? item.parentRepoId)}&session=${encodeURIComponent(item.parentSessionId)}`
                  const shownSteps =
                    selectedWave == null ? cluster.steps : cluster.steps.filter((s) => s.globalRound === selectedWave)

                  return (
                    <div
                      key={`${item.ownerPeerId ?? "local"}:${cluster.sessionKey}`}
                      className="rounded-xl border border-line bg-surface p-3.5 transition-colors hover:border-line-hard"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0 flex-1 space-y-1.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <span
                              className={clsx(
                                "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium ring-1 ring-inset",
                                meta.className,
                              )}
                            >
                              <StatusIcon className={clsx("h-2.5 w-2.5", meta.spin && "animate-spin")} />
                              {meta.label}
                            </span>

                            <span className="rounded bg-elevated px-1.5 py-0.5 font-mono text-[10px] font-semibold text-fg-3">
                              会话 #{cluster.sessionIndex}
                            </span>

                            <span className="rounded bg-status-running-bg px-1.5 py-0.5 font-mono text-[10px] text-status-running-fg">
                              {formatRoundRange(cluster.roundRange)}
                            </span>

                            {cluster.isReused ? (
                              <span className="inline-flex items-center gap-1 rounded bg-status-running-bg px-1.5 py-0.5 text-[10px] font-medium text-status-running-fg ring-1 ring-inset ring-status-running-border/35">
                                <Repeat2 className="h-2.5 w-2.5" />
                                复用 {cluster.steps.length} 阶段
                              </span>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setExpandedIds((prev) => ({ ...prev, [item.id]: !prev[item.id] }))}
                                className="min-w-0 truncate text-left text-sm font-semibold text-fg hover:text-link"
                              >
                                {item.title}
                              </button>
                            )}

                            <span className="text-[11px] text-fg-5">{formatRelative(cluster.lastUpdatedAt)}</span>
                          </div>

                          <div className="flex flex-wrap items-center gap-2 text-xs text-fg-3">
                            {item.ownerPeerName && (
                              <span className="text-[11px] text-fg-4">发起方：{item.ownerPeerName}</span>
                            )}
                            <ArrowRight className="h-3 w-3 text-fg-5" />
                            <span className="inline-flex items-center gap-1 rounded bg-elevated px-1.5 py-0.5 font-mono text-[11px] text-fg-2">
                              <FolderGit2 className="h-3 w-3 text-fg-4" />
                              {cluster.targetRepoName}
                            </span>
                            <PeerBadge peerName={cluster.targetPeerName} isLocal={!cluster.isRemote} forceShow />
                            {cluster.customAgentName && (
                              <span className="inline-flex items-center gap-1 rounded bg-elevated px-1.5 py-0.5 text-[11px] text-fg-3">
                                <Bot className="h-3 w-3 text-fg-4" />
                                {cluster.customAgentName}
                              </span>
                            )}
                            {item.todoTotal > 0 && (
                              <span className="font-mono text-[11px] text-fg-4">
                                Todo {item.todoDone}/{item.todoTotal}
                              </span>
                            )}
                          </div>
                        </div>

                        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => setExpandedIds((prev) => ({ ...prev, [item.id]: !prev[item.id] }))}
                            className="rounded-md px-2 py-1 text-[11px] text-fg-4 transition-colors hover:bg-elevated hover:text-fg"
                          >
                            {isExpanded ? "收起详情" : "详情"}
                          </button>

                          {!canCancel && (
                            <button
                              type="button"
                              onClick={() => {
                                setFollowupTargetId((prev) => (prev === item.id ? null : item.id))
                                setFollowupDraft("")
                              }}
                              className="inline-flex items-center gap-1 rounded-md border border-line bg-base px-2 py-1 text-[11px] text-fg-3 transition-colors hover:border-line-hard hover:bg-elevated hover:text-fg"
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
                              className="inline-flex items-center gap-1 rounded-md border border-status-error-border/40 bg-status-error-bg px-2 py-1 text-[11px] text-status-error-fg transition-colors hover:border-status-error-border disabled:opacity-50"
                            >
                              {cancellingId === item.id ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <Square className="h-2.5 w-2.5 fill-current" />
                              )}
                              中止
                            </button>
                          )}

                          <button
                            type="button"
                            onClick={() => navigate(parentHref)}
                            className="inline-flex items-center gap-1 rounded-md border border-line bg-base px-2 py-1 text-[11px] text-fg-3 transition-colors hover:border-line-hard hover:bg-elevated hover:text-fg"
                          >
                            父会话
                          </button>

                          <button
                            type="button"
                            onClick={() => navigate(childHref)}
                            className="inline-flex items-center gap-1 rounded-md border border-selected/40 bg-brand-tint px-2.5 py-1 text-[11px] font-medium text-selected transition-colors hover:border-selected"
                          >
                            <ExternalLink className="h-3 w-3" />
                            查看子会话
                          </button>
                        </div>
                      </div>

                      {cluster.isReused && (
                        <div className="mt-2.5 ml-2 space-y-1.5 border-l border-status-running-border/40 pl-3">
                          {shownSteps.map((step) => {
                            const sMeta = statusMeta(step.status)
                            const StepIcon = sMeta.icon
                            return (
                              <div
                                key={step.key}
                                className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-base/65 px-2.5 py-1.5 text-xs"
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
                                  <span className="rounded bg-status-running-bg px-1.5 py-0.5 font-mono text-[10px] text-status-running-fg">
                                    第 {step.globalRound} 轮
                                  </span>
                                  <span className="font-mono text-[10px] text-fg-4">阶段 {step.phase}</span>
                                  <span className="rounded bg-status-info-bg px-1.5 py-0.5 font-mono text-[10px] text-status-info-fg">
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
                          className="mt-3 flex items-center gap-2 border-t border-line/60 pt-2.5"
                        >
                          <input
                            type="text"
                            value={followupDraft}
                            onChange={(e) => setFollowupDraft(e.target.value)}
                            placeholder={`向「${item.title}」发送追加指令或 Review 意见…`}
                            className="h-8 min-w-0 flex-1 rounded-lg border border-strong bg-base px-3 text-xs text-fg outline-none focus:border-focus"
                          />
                          <button
                            type="submit"
                            disabled={sendingFollowup || !followupDraft.trim()}
                            className="inline-flex h-8 items-center gap-1 rounded-lg bg-action-primary px-3 text-xs font-medium text-action-on-primary hover:bg-action-primary-hover disabled:opacity-50"
                          >
                            {sendingFollowup ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Send className="h-3.5 w-3.5" />
                            )}
                            发送追问
                          </button>
                        </form>
                      )}

                      {isExpanded && (
                        <div className="mt-3 space-y-2.5 border-t border-line/60 pt-3 text-xs">
                          <div>
                            <div className="mb-1 text-[11px] font-medium text-fg-4">委派指令</div>
                            <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-line/70 bg-base/70 p-2.5 font-sans text-[11px] text-fg-2">
                              {item.prompt}
                            </pre>
                          </div>

                          {item.error && (
                            <div className="flex items-start gap-1.5 rounded-lg border border-status-error-border/35 bg-status-error-bg p-2.5 text-[11px] text-status-error-fg">
                              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                              <span className="whitespace-pre-wrap break-words">{item.error}</span>
                            </div>
                          )}

                          {item.resultSummary && (
                            <div>
                              <div className="mb-1 text-[11px] font-medium text-fg-4">子任务交付摘要</div>
                              <pre className="max-h-64 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-line/70 bg-base/70 p-2.5 font-sans text-[11px] text-fg-2">
                                {item.resultSummary}
                              </pre>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            ) : (
              <div className="space-y-2.5">
                {filteredItems.map((item) => {
                  const meta = statusMeta(item.status)
                  const StatusIcon = meta.icon
                  const isExpanded = Boolean(expandedIds[item.id])
                  const canCancel = item.status === "running" || item.status === "needs_input"
                  const childHref = `/run?repo=${encodeURIComponent(item.qualifiedRepoId)}&session=${encodeURIComponent(item.childSessionId)}`
                  const parentHref = `/run?repo=${encodeURIComponent(item.qualifiedParentRepoId ?? item.parentRepoId)}&session=${encodeURIComponent(item.parentSessionId)}`

                  return (
                    <div
                      key={`${item.ownerPeerId ?? "local"}:${item.id}`}
                      className="rounded-xl border border-line bg-surface p-3.5 transition-colors hover:border-line-hard"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0 flex-1 space-y-1.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <span
                              className={clsx(
                                "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium ring-1 ring-inset",
                                meta.className,
                              )}
                            >
                              <StatusIcon className={clsx("h-2.5 w-2.5", meta.spin && "animate-spin")} />
                              {meta.label}
                            </span>

                            <button
                              type="button"
                              onClick={() => setExpandedIds((prev) => ({ ...prev, [item.id]: !prev[item.id] }))}
                              className="min-w-0 truncate text-left text-sm font-semibold text-fg hover:text-link"
                            >
                              {item.title}
                            </button>

                            <span className="rounded bg-elevated px-1.5 py-0.5 font-mono text-[10px] text-fg-4">
                              L{item.depth}
                            </span>

                            <span className="text-[11px] text-fg-5">{formatRelative(item.createdAt)}</span>
                          </div>

                          <div className="flex flex-wrap items-center gap-2 text-xs text-fg-3">
                            {item.ownerPeerName && (
                              <span className="text-[11px] text-fg-4">发起方：{item.ownerPeerName}</span>
                            )}
                            <ArrowRight className="h-3 w-3 text-fg-5" />
                            <span className="inline-flex items-center gap-1 rounded bg-elevated px-1.5 py-0.5 font-mono text-[11px] text-fg-2">
                              <FolderGit2 className="h-3 w-3 text-fg-4" />
                              {item.targetRepoName}
                            </span>
                            <PeerBadge peerName={item.targetPeerName} isLocal={!item.isRemote} forceShow />
                            {item.customAgentName && (
                              <span className="inline-flex items-center gap-1 rounded bg-elevated px-1.5 py-0.5 text-[11px] text-fg-3">
                                <Bot className="h-3 w-3 text-fg-4" />
                                {item.customAgentName}
                              </span>
                            )}
                            {item.todoTotal > 0 && (
                              <span className="font-mono text-[11px] text-fg-4">
                                Todo {item.todoDone}/{item.todoTotal}
                              </span>
                            )}
                          </div>
                        </div>

                        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => setExpandedIds((prev) => ({ ...prev, [item.id]: !prev[item.id] }))}
                            className="rounded-md px-2 py-1 text-[11px] text-fg-4 transition-colors hover:bg-elevated hover:text-fg"
                          >
                            {isExpanded ? "收起详情" : "详情"}
                          </button>

                          {!canCancel && (
                            <button
                              type="button"
                              onClick={() => {
                                setFollowupTargetId((prev) => (prev === item.id ? null : item.id))
                                setFollowupDraft("")
                              }}
                              className="inline-flex items-center gap-1 rounded-md border border-line bg-base px-2 py-1 text-[11px] text-fg-3 transition-colors hover:border-line-hard hover:bg-elevated hover:text-fg"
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
                              className="inline-flex items-center gap-1 rounded-md border border-status-error-border/40 bg-status-error-bg px-2 py-1 text-[11px] text-status-error-fg transition-colors hover:border-status-error-border disabled:opacity-50"
                            >
                              {cancellingId === item.id ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <Square className="h-2.5 w-2.5 fill-current" />
                              )}
                              中止
                            </button>
                          )}

                          <button
                            type="button"
                            onClick={() => navigate(parentHref)}
                            className="inline-flex items-center gap-1 rounded-md border border-line bg-base px-2 py-1 text-[11px] text-fg-3 transition-colors hover:border-line-hard hover:bg-elevated hover:text-fg"
                          >
                            父会话
                          </button>

                          <button
                            type="button"
                            onClick={() => navigate(childHref)}
                            className="inline-flex items-center gap-1 rounded-md border border-selected/40 bg-brand-tint px-2.5 py-1 text-[11px] font-medium text-selected transition-colors hover:border-selected"
                          >
                            <ExternalLink className="h-3 w-3" />
                            查看子会话
                          </button>
                        </div>
                      </div>

                      {followupTargetId === item.id && (
                        <form
                          onSubmit={(e) => {
                            e.preventDefault()
                            void handleSendFollowup(item)
                          }}
                          className="mt-3 flex items-center gap-2 border-t border-line/60 pt-2.5"
                        >
                          <input
                            type="text"
                            value={followupDraft}
                            onChange={(e) => setFollowupDraft(e.target.value)}
                            placeholder={`向「${item.title}」发送追加指令或 Review 意见…`}
                            className="h-8 min-w-0 flex-1 rounded-lg border border-strong bg-base px-3 text-xs text-fg outline-none focus:border-focus"
                          />
                          <button
                            type="submit"
                            disabled={sendingFollowup || !followupDraft.trim()}
                            className="inline-flex h-8 items-center gap-1 rounded-lg bg-action-primary px-3 text-xs font-medium text-action-on-primary hover:bg-action-primary-hover disabled:opacity-50"
                          >
                            {sendingFollowup ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Send className="h-3.5 w-3.5" />
                            )}
                            发送追问
                          </button>
                        </form>
                      )}

                      {isExpanded && (
                        <div className="mt-3 space-y-2.5 border-t border-line/60 pt-3 text-xs">
                          <div>
                            <div className="mb-1 text-[11px] font-medium text-fg-4">委派指令</div>
                            <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-line/70 bg-base/70 p-2.5 font-sans text-[11px] text-fg-2">
                              {item.prompt}
                            </pre>
                          </div>

                          {item.error && (
                            <div className="flex items-start gap-1.5 rounded-lg border border-status-error-border/35 bg-status-error-bg p-2.5 text-[11px] text-status-error-fg">
                              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                              <span className="whitespace-pre-wrap break-words">{item.error}</span>
                            </div>
                          )}

                          {item.resultSummary && (
                            <div>
                              <div className="mb-1 text-[11px] font-medium text-fg-4">子任务交付摘要</div>
                              <pre className="max-h-64 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-line/70 bg-base/70 p-2.5 font-sans text-[11px] text-fg-2">
                                {item.resultSummary}
                              </pre>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  )
}
