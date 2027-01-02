import clsx from "clsx"
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Compass,
  FolderGit2,
  GitBranch,
  GitCommit,
  Laptop,
  LayoutGrid,
  Loader2,
  Lock,
  MessageSquareText,
  Monitor,
  Network,
  RefreshCw,
  ScanSearch,
  Sparkles,
  X,
} from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type {
  CommanderProfileRefreshMode,
  CommanderRefreshJobSnapshot,
  CommanderRepoProfile,
  CommanderRepoProfileStatus,
} from "../../lib/api-client"
import * as api from "../../lib/api-client"
import { usePeerStore } from "../../stores/peer-store"
import { useToastStore } from "../../stores/toast-store"
import { Button, CountBadge, EmptyState, SearchInput, SegmentedControl, SelectInput, StatusPill } from "../ui"
import { CommanderProfileDrawer } from "./CommanderProfileDrawer"
import { CommanderTopologyView } from "./CommanderTopologyView"
import {
  DEFAULT_DOMAIN_GROUP,
  formatDomainGroupLabel,
  formatRelativeTime,
  PROFILE_STATUS_META,
  REFRESH_MODE_LABELS,
} from "./commander-helpers"

const JOB_POLL_MS = 2_000

export interface CommanderFleetSummary {
  total: number
  ready: number
  stale: number
  empty: number
  failed: number
  refreshing: number
}

export interface CommanderFleetPanelProps {
  onSummaryChange?: (summary: CommanderFleetSummary) => void
  pollIntervalMs?: number
}

function computeFleetSummary(profiles: readonly CommanderRepoProfile[]): CommanderFleetSummary {
  const summary: CommanderFleetSummary = {
    total: profiles.length,
    ready: 0,
    stale: 0,
    empty: 0,
    failed: 0,
    refreshing: 0,
  }
  for (const p of profiles) {
    if (p.status === "ready") summary.ready += 1
    else if (p.status === "stale") summary.stale += 1
    else if (p.status === "empty") summary.empty += 1
    else if (p.status === "failed") summary.failed += 1
    else if (p.status === "refreshing") summary.refreshing += 1
  }
  return summary
}

export function CommanderFleetPanel({ onSummaryChange, pollIntervalMs = JOB_POLL_MS }: CommanderFleetPanelProps) {
  const addToast = useToastStore((s) => s.addToast)
  const commanderProfilesSyncVersion = usePeerStore((s) => s.commanderProfilesSyncVersion)

  const [profiles, setProfiles] = useState<CommanderRepoProfile[]>([])
  const [loading, setLoading] = useState(true)
  const [reloading, setReloading] = useState(false)
  const [activeJob, setActiveJob] = useState<CommanderRefreshJobSnapshot | null>(null)
  const [launchingMode, setLaunchingMode] = useState<CommanderProfileRefreshMode | null>(null)
  const [refreshingRepoKey, setRefreshingRepoKey] = useState<string | null>(null)
  const [checkingStale, setCheckingStale] = useState(false)
  const [viewMode, setViewMode] = useState<"cards" | "topology">("cards")

  // Filters
  const [query, setQuery] = useState("")
  const [domainFilter, setDomainFilter] = useState("")
  const [statusFilter, setStatusFilter] = useState<"" | CommanderRepoProfileStatus>("")
  const [peerFilter, setPeerFilter] = useState("")

  // Group collapse & detail drawer
  const [collapsedDomains, setCollapsedDomains] = useState<Record<string, boolean>>({})
  const [selectedRepoKey, setSelectedRepoKey] = useState<string | null>(null)

  const mountedRef = useRef(true)
  const prevJobStatusRef = useRef<string | null>(null)
  const onSummaryChangeRef = useRef(onSummaryChange)
  onSummaryChangeRef.current = onSummaryChange

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const loadData = useCallback(
    async (manual = false) => {
      if (manual) setReloading(true)
      try {
        const [profileRes, jobsRes] = await Promise.all([
          api.listCommanderProfiles(),
          api.listCommanderRefreshJobs().catch(() => ({ items: [] as CommanderRefreshJobSnapshot[], total: 0 })),
        ])
        if (!mountedRef.current) return
        setProfiles(profileRes.items)
        onSummaryChangeRef.current?.(computeFleetSummary(profileRes.items))
        const runningJob = jobsRes.items.find((j) => j.status === "running") ?? null
        if (runningJob) {
          setActiveJob(runningJob)
          prevJobStatusRef.current = runningJob.status
        }
      } catch (err) {
        if (manual) {
          addToast(err instanceof Error ? err.message : "加载舰队画像失败", "error")
        }
      } finally {
        if (mountedRef.current) {
          setLoading(false)
          setReloading(false)
        }
      }
    },
    [addToast],
  )

  useEffect(() => {
    void loadData(false)
  }, [loadData])

  const lastSeenProfilesSyncVersionRef = useRef(commanderProfilesSyncVersion)
  useEffect(() => {
    if (commanderProfilesSyncVersion === lastSeenProfilesSyncVersionRef.current) return
    lastSeenProfilesSyncVersionRef.current = commanderProfilesSyncVersion
    void loadData(false)
  }, [commanderProfilesSyncVersion, loadData])

  // Poll active refresh job while running
  const activeJobId = activeJob?.id ?? null
  const activeJobStatus = activeJob?.status ?? null

  useEffect(() => {
    if (!activeJobId || activeJobStatus !== "running") return
    let cancelled = false
    let inFlight = false

    const poll = async () => {
      if (inFlight || cancelled) return
      inFlight = true
      try {
        const snapshot = await api.getCommanderRefreshJob(activeJobId)
        if (cancelled || !mountedRef.current) return
        if (snapshot.status !== "running") {
          clearInterval(timer)
          const prevStatus = prevJobStatusRef.current
          prevJobStatusRef.current = snapshot.status
          // Fetch latest profiles BEFORE transitioning activeJob out of "running",
          // so React effect cleanup (setting cancelled = true) cannot drop the terminal refresh.
          const profileRes = await api.listCommanderProfiles().catch(() => null)
          if (!mountedRef.current) return
          if (!cancelled) {
            setActiveJob(snapshot)
          }
          if (profileRes) {
            setProfiles(profileRes.items)
            onSummaryChangeRef.current?.(computeFleetSummary(profileRes.items))
          }
          if (prevStatus === "running") {
            if (snapshot.failed > 0) {
              addToast(
                `${REFRESH_MODE_LABELS[snapshot.mode]}完成：成功 ${snapshot.succeeded}，失败 ${snapshot.failed}`,
                "info",
              )
            } else {
              addToast(`${REFRESH_MODE_LABELS[snapshot.mode]}完成：成功 ${snapshot.succeeded} 个仓库`, "success")
            }
          }
        } else {
          setActiveJob(snapshot)
        }
      } catch {
        // ignore transient poll failure
      } finally {
        inFlight = false
      }
    }

    const timer = setInterval(() => void poll(), pollIntervalMs)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [activeJobId, activeJobStatus, addToast, pollIntervalMs])

  const summary = useMemo(() => computeFleetSummary(profiles), [profiles])

  const domainOptions = useMemo(() => {
    const set = new Set<string>()
    for (const p of profiles) {
      set.add(p.domainGroup || DEFAULT_DOMAIN_GROUP)
    }
    return [...set].sort((a, b) => {
      if (a === DEFAULT_DOMAIN_GROUP) return 1
      if (b === DEFAULT_DOMAIN_GROUP) return -1
      return a.localeCompare(b)
    })
  }, [profiles])

  const nodeOptions = useMemo(() => {
    const map = new Map<string, { peerId: string; label: string; isLocal: boolean }>()
    for (const p of profiles) {
      for (const inst of p.instances ?? []) {
        if (!map.has(inst.peerId)) {
          map.set(inst.peerId, {
            peerId: inst.peerId,
            label: inst.isLocal ? `[LOCAL] ${inst.peerName}` : inst.peerName,
            isLocal: inst.isLocal,
          })
        }
      }
    }
    return [...map.values()].sort((a, b) => {
      if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1
      return a.label.localeCompare(b.label)
    })
  }, [profiles])

  const filteredProfiles = useMemo(() => {
    const q = query.trim().toLowerCase()
    return profiles.filter((p) => {
      if (domainFilter && (p.domainGroup || DEFAULT_DOMAIN_GROUP) !== domainFilter) return false
      if (statusFilter && p.status !== statusFilter) return false
      if (peerFilter) {
        const hasPeer = (p.instances ?? []).some((inst) => inst.peerId === peerFilter)
        if (!hasPeer) return false
      }
      if (q) {
        const haystacks: string[] = [
          p.displayName,
          p.repoKey,
          p.domainGroup,
          p.summaryOneLiner ?? "",
          p.humanNotes,
          p.structuredData?.positioning?.summary ?? "",
          ...(p.structuredData?.techStack ?? []),
          ...(p.structuredData?.envConstraints ?? []),
          ...(p.instances ?? []).map((i) => i.peerName),
        ]
        if (!haystacks.some((h) => h.toLowerCase().includes(q))) return false
      }
      return true
    })
  }, [profiles, query, domainFilter, statusFilter, peerFilter])

  const groupedProfiles = useMemo(() => {
    const map = new Map<string, CommanderRepoProfile[]>()
    for (const p of filteredProfiles) {
      const key = p.domainGroup || DEFAULT_DOMAIN_GROUP
      const list = map.get(key) ?? []
      list.push(p)
      map.set(key, list)
    }
    const entries = [...map.entries()].sort(([a], [b]) => {
      if (a === DEFAULT_DOMAIN_GROUP && b !== DEFAULT_DOMAIN_GROUP) return 1
      if (b === DEFAULT_DOMAIN_GROUP && a !== DEFAULT_DOMAIN_GROUP) return -1
      return a.localeCompare(b)
    })
    return entries
  }, [filteredProfiles])

  const selectedProfile = useMemo(
    () => (selectedRepoKey ? (profiles.find((p) => p.repoKey === selectedRepoKey) ?? null) : null),
    [profiles, selectedRepoKey],
  )

  const handleBatchRefresh = async (mode: "missing" | "stale" | "all") => {
    if (launchingMode) return
    setLaunchingMode(mode)
    try {
      const job = await api.refreshCommanderProfiles({ mode, force: mode === "all" })
      setActiveJob(job)
      prevJobStatusRef.current = job.status
      if (job.total === 0) {
        addToast(`当前没有需要「${REFRESH_MODE_LABELS[mode]}」的仓库`, "info")
      } else {
        addToast(`已启动${REFRESH_MODE_LABELS[mode]}（共 ${job.total} 个仓库）`, "success")
      }
      await loadData(false)
    } catch (err) {
      addToast(err instanceof Error ? err.message : "启动画像刷新失败", "error")
    } finally {
      setLaunchingMode(null)
    }
  }

  const handleSingleRefresh = async (repoKey: string) => {
    if (refreshingRepoKey) return
    setRefreshingRepoKey(repoKey)
    try {
      const job = await api.refreshCommanderProfiles({ mode: "single", repo: repoKey, force: true })
      setActiveJob(job)
      prevJobStatusRef.current = job.status
      addToast("已触发单仓 L0 画像重新生成", "success")
      await loadData(false)
    } catch (err) {
      addToast(err instanceof Error ? err.message : "重新生成仓库画像失败", "error")
    } finally {
      setRefreshingRepoKey(null)
    }
  }

  const handleCheckStale = async () => {
    if (checkingStale) return
    setCheckingStale(true)
    try {
      const result = await api.checkCommanderProfilesStale()
      if (result.markedStale > 0) {
        addToast(`已检测 ${result.checked} 个本地仓，标记 ${result.markedStale} 个为过期`, "info")
        await loadData(false)
      } else {
        addToast(
          result.checked > 0
            ? `已检测 ${result.checked} 个本地仓，全部本地仓画像均保持最新`
            : "全部本地仓画像均保持最新",
          "success",
        )
      }
    } catch (err) {
      addToast(err instanceof Error ? err.message : "检测本地仓过期状态失败", "error")
    } finally {
      setCheckingStale(false)
    }
  }

  const handleProfileUpdated = useCallback((updated: CommanderRepoProfile) => {
    setProfiles((prev) => {
      const next = prev.map((item) => (item.repoKey === updated.repoKey ? updated : item))
      onSummaryChangeRef.current?.(computeFleetSummary(next))
      return next
    })
  }, [])

  const toggleDomain = (domain: string) => {
    setCollapsedDomains((prev) => ({ ...prev, [domain]: !prev[domain] }))
  }

  if (loading) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <Loader2 className="h-5 w-5 animate-spin text-fg-4" />
      </div>
    )
  }

  const jobPct = activeJob && activeJob.total > 0 ? Math.round((activeJob.completed / activeJob.total) * 100) : 0
  const runningItems = activeJob?.items.filter((i) => i.status === "running") ?? []

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-base">
      <div className="mx-auto w-full max-w-6xl space-y-4 px-4 py-5">
        {/* Overview Bar */}
        <section className="rounded-xl border border-line bg-surface p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-brand-tint text-selected">
                <FolderGit2 className="h-4 w-4" />
              </div>
              <div>
                <h2 className="text-sm font-semibold text-fg">舰队仓库画像总览</h2>
                <p className="text-xs text-fg-4">跨节点逻辑仓库去重视图 · 支持 L0 只读探索与人工治理防覆盖锁定</p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => setStatusFilter("")}
                className={clsx(
                  "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors",
                  statusFilter === ""
                    ? "border-selected/45 bg-brand-tint text-selected"
                    : "border-line bg-base text-fg-3 hover:text-fg",
                )}
              >
                总计 <span className="font-mono font-semibold">{summary.total}</span>
              </button>
              <button
                type="button"
                onClick={() => setStatusFilter((s) => (s === "ready" ? "" : "ready"))}
                className={clsx(
                  "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors",
                  statusFilter === "ready"
                    ? "border-status-success-border/45 bg-status-success-bg text-status-success-fg"
                    : "border-line bg-base text-fg-3 hover:text-fg",
                )}
              >
                Ready <span className="font-mono font-semibold text-status-success-fg">{summary.ready}</span>
              </button>
              <button
                type="button"
                onClick={() => setStatusFilter((s) => (s === "stale" ? "" : "stale"))}
                className={clsx(
                  "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors",
                  statusFilter === "stale"
                    ? "border-status-warning-border/45 bg-status-warning-bg text-status-warning-fg"
                    : "border-line bg-base text-fg-3 hover:text-fg",
                )}
              >
                Stale <span className="font-mono font-semibold text-status-warning-fg">{summary.stale}</span>
              </button>
              <button
                type="button"
                onClick={() => setStatusFilter((s) => (s === "empty" ? "" : "empty"))}
                className={clsx(
                  "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors",
                  statusFilter === "empty"
                    ? "border-line-hard bg-elevated text-fg"
                    : "border-line bg-base text-fg-3 hover:text-fg",
                )}
              >
                Missing <span className="font-mono font-semibold">{summary.empty}</span>
              </button>
              <button
                type="button"
                onClick={() => setStatusFilter((s) => (s === "failed" ? "" : "failed"))}
                className={clsx(
                  "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors",
                  statusFilter === "failed"
                    ? "border-status-error-border/45 bg-status-error-bg text-status-error-fg"
                    : "border-line bg-base text-fg-3 hover:text-fg",
                )}
              >
                Failed <span className="font-mono font-semibold text-danger">{summary.failed}</span>
              </button>
              <button
                type="button"
                onClick={() => setStatusFilter((s) => (s === "refreshing" ? "" : "refreshing"))}
                className={clsx(
                  "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors",
                  statusFilter === "refreshing"
                    ? "border-status-running-border/45 bg-status-running-bg text-status-running-fg"
                    : "border-line bg-base text-fg-3 hover:text-fg",
                )}
              >
                Refreshing <span className="font-mono font-semibold text-status-running-fg">{summary.refreshing}</span>
              </button>
            </div>
          </div>

          {/* Active Refresh Job Progress Banner */}
          {activeJob && (
            <div
              data-testid="fleet-refresh-job-banner"
              className={clsx(
                "mt-3.5 rounded-lg border px-3.5 py-2.5",
                activeJob.status === "running"
                  ? "border-status-running-border/40 bg-status-running-bg"
                  : activeJob.failed > 0
                    ? "border-status-warning-border/40 bg-status-warning-bg"
                    : "border-status-success-border/40 bg-status-success-bg",
              )}
            >
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-2 font-medium text-fg">
                  {activeJob.status === "running" ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-status-running-fg" />
                  ) : activeJob.failed > 0 ? (
                    <AlertTriangle className="h-3.5 w-3.5 text-status-warning-fg" />
                  ) : (
                    <CheckCircle2 className="h-3.5 w-3.5 text-status-success-fg" />
                  )}
                  <span>
                    {REFRESH_MODE_LABELS[activeJob.mode]} ·{" "}
                    {activeJob.status === "running" ? "执行中" : activeJob.status === "completed" ? "已完成" : "已失败"}
                  </span>
                </div>
                <div className="flex items-center gap-3 font-mono text-[11px] text-fg-3">
                  <span>
                    进度 {activeJob.completed}/{activeJob.total} ({jobPct}%)
                  </span>
                  <span className="text-status-success-fg">成功 {activeJob.succeeded}</span>
                  {activeJob.failed > 0 && <span className="text-danger">失败 {activeJob.failed}</span>}
                  {activeJob.skipped > 0 && <span className="text-fg-4">跳过 {activeJob.skipped}</span>}
                  {activeJob.status !== "running" && (
                    <button
                      type="button"
                      onClick={() => setActiveJob(null)}
                      aria-label="关闭任务进度条"
                      className="rounded p-0.5 text-fg-4 hover:bg-elevated hover:text-fg"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              </div>

              <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-elevated">
                <div
                  className={clsx(
                    "h-full transition-all duration-300",
                    activeJob.status === "running"
                      ? "bg-status-running-solid"
                      : activeJob.failed > 0
                        ? "bg-status-warning-solid"
                        : "bg-status-success-solid",
                  )}
                  style={{ width: `${activeJob.total === 0 ? 100 : Math.max(4, jobPct)}%` }}
                />
              </div>

              {runningItems.length > 0 && (
                <div className="mt-1.5 truncate text-[11px] text-fg-4">
                  正在探索：{runningItems.map((i) => i.displayName).join("、")}
                </div>
              )}
            </div>
          )}
        </section>

        {/* Toolbar */}
        <section className="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-surface p-3">
          <SearchInput
            value={query}
            onChange={setQuery}
            placeholder="搜索仓库名、定位、技术栈、环境约束…"
            ariaLabel="搜索舰队仓库"
            className="min-w-[220px] flex-1"
          />

          <SelectInput
            aria-label="按业务域筛选"
            value={domainFilter}
            onChange={(e) => setDomainFilter(e.target.value)}
            className="w-auto min-w-[128px]"
          >
            <option value="">全部业务域</option>
            {domainOptions.map((d) => (
              <option key={d} value={d}>
                {formatDomainGroupLabel(d)}
              </option>
            ))}
          </SelectInput>

          <SelectInput
            aria-label="按状态筛选"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as "" | CommanderRepoProfileStatus)}
            className="w-auto min-w-[124px]"
          >
            <option value="">全部状态</option>
            <option value="ready">已就绪 (Ready)</option>
            <option value="stale">已过期 (Stale)</option>
            <option value="empty">未建档 (Missing)</option>
            <option value="failed">失败 (Failed)</option>
            <option value="refreshing">刷新中 (Refreshing)</option>
          </SelectInput>

          <SelectInput
            aria-label="按节点筛选"
            value={peerFilter}
            onChange={(e) => setPeerFilter(e.target.value)}
            className="w-auto min-w-[140px]"
          >
            <option value="">全部节点</option>
            {nodeOptions.map((n) => (
              <option key={n.peerId} value={n.peerId}>
                {n.label}
              </option>
            ))}
          </SelectInput>

          <div className="ml-auto flex flex-wrap items-center gap-1.5">
            <SegmentedControl
              value={viewMode}
              onChange={setViewMode}
              ariaLabel="舰队视图切换"
              options={[
                {
                  value: "cards",
                  label: (
                    <>
                      <LayoutGrid className="h-3.5 w-3.5" />
                      卡片列表
                    </>
                  ),
                },
                {
                  value: "topology",
                  label: (
                    <>
                      <Network className="h-3.5 w-3.5" />
                      依赖拓扑
                    </>
                  ),
                },
              ]}
            />

            <Button variant="secondary" size="sm" disabled={checkingStale} onClick={() => void handleCheckStale()}>
              {checkingStale ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <ScanSearch className="h-3.5 w-3.5" />
              )}
              检测过期
            </Button>

            <Button
              variant="tint"
              size="sm"
              disabled={launchingMode !== null}
              onClick={() => void handleBatchRefresh("missing")}
            >
              {launchingMode === "missing" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Sparkles className="h-3.5 w-3.5" />
              )}
              探索缺失仓{summary.empty > 0 ? ` (${summary.empty})` : ""}
            </Button>

            <Button
              variant="secondary"
              size="sm"
              disabled={launchingMode !== null}
              onClick={() => void handleBatchRefresh("stale")}
            >
              {launchingMode === "stale" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" />
              )}
              刷新过期仓{summary.stale > 0 ? ` (${summary.stale})` : ""}
            </Button>

            <Button
              variant="secondary"
              size="sm"
              disabled={launchingMode !== null}
              onClick={() => void handleBatchRefresh("all")}
            >
              {launchingMode === "all" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" />
              )}
              全量刷新
            </Button>

            <Button variant="ghost" size="sm" disabled={reloading} onClick={() => void loadData(true)}>
              <RefreshCw className={clsx("h-3.5 w-3.5", reloading && "animate-spin")} />
              刷新列表
            </Button>
          </div>
        </section>

        {/* Main Content: Cards or Dependency Topology */}
        {viewMode === "topology" ? (
          <CommanderTopologyView
            profiles={filteredProfiles}
            onSelectProfile={(profile) => setSelectedRepoKey(profile.repoKey)}
            onTriggerRefreshMissing={() => void handleBatchRefresh("missing")}
          />
        ) : groupedProfiles.length === 0 ? (
          <div className="rounded-xl border border-line bg-surface py-12">
            <EmptyState
              icon={<Compass className="h-7 w-7 text-fg-4" />}
              title={profiles.length === 0 ? "舰队中尚未发现任何仓库" : "没有符合筛选条件的仓库"}
              description={
                profiles.length === 0
                  ? "请先在「仓库管理」中注册本地仓库，或配对远端 Peer 节点后再回来探索画像。"
                  : "尝试清空关键词或放宽业务域、状态与节点筛选条件。"
              }
            />
          </div>
        ) : (
          <div className="space-y-4">
            {groupedProfiles.map(([domain, items]) => {
              const collapsed = Boolean(collapsedDomains[domain])
              const readyCount = items.filter((i) => i.status === "ready").length
              const issueCount = items.filter((i) => i.status === "stale" || i.status === "failed").length

              return (
                <section
                  key={domain}
                  data-domain-group={domain}
                  className="overflow-hidden rounded-xl border border-line bg-surface"
                >
                  <button
                    type="button"
                    aria-expanded={!collapsed}
                    onClick={() => toggleDomain(domain)}
                    className="flex w-full items-center justify-between gap-3 border-b border-line/70 bg-elevated/35 px-4 py-2.5 text-left transition-colors hover:bg-elevated/65"
                  >
                    <div className="flex items-center gap-2">
                      {collapsed ? (
                        <ChevronRight className="h-4 w-4 text-fg-4" />
                      ) : (
                        <ChevronDown className="h-4 w-4 text-fg-4" />
                      )}
                      <span className="text-xs font-semibold text-fg">{formatDomainGroupLabel(domain)}</span>
                      {domain !== DEFAULT_DOMAIN_GROUP && (
                        <span className="font-mono text-[10px] text-fg-5">{domain}</span>
                      )}
                      <CountBadge count={items.length} />
                    </div>
                    <div className="flex items-center gap-2 text-[11px] text-fg-4">
                      <span>
                        已就绪 {readyCount}/{items.length}
                      </span>
                      {issueCount > 0 && <StatusPill tone="warn">需关注 {issueCount}</StatusPill>}
                    </div>
                  </button>

                  {!collapsed && (
                    <div className="grid grid-cols-1 gap-3 p-3.5 md:grid-cols-2">
                      {items.map((profile) => {
                        const meta = PROFILE_STATUS_META[profile.status]
                        const instances = profile.instances ?? []
                        const techStack = profile.structuredData?.techStack ?? []
                        const envConstraints = profile.structuredData?.envConstraints ?? []
                        const summaryText =
                          profile.summaryOneLiner || profile.structuredData?.positioning?.summary || null
                        const shortSha = profile.analyzedCommitSha ? profile.analyzedCommitSha.slice(0, 7) : null
                        const isRefreshing = refreshingRepoKey === profile.repoKey || profile.status === "refreshing"

                        return (
                          <article
                            key={profile.repoKey}
                            data-repo-profile={profile.repoKey}
                            className="flex flex-col rounded-xl border border-line bg-base p-3.5 transition-colors hover:border-selected/50"
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0 flex-1">
                                <button
                                  type="button"
                                  onClick={() => setSelectedRepoKey(profile.repoKey)}
                                  className="block max-w-full truncate text-left text-sm font-semibold text-fg hover:text-link"
                                >
                                  {profile.displayName}
                                </button>
                                <div
                                  className="mt-0.5 truncate font-mono text-[10px] text-fg-5"
                                  title={profile.repoKey}
                                >
                                  {profile.repoKey}
                                </div>
                              </div>

                              <StatusPill
                                tone={meta.tone}
                                icon={isRefreshing ? <Loader2 className="h-3 w-3 animate-spin" /> : undefined}
                              >
                                {meta.shortLabel}
                              </StatusPill>
                            </div>

                            {/* Node badges & governance markers */}
                            <div className="mt-2 flex flex-wrap items-center gap-1.5">
                              {instances.map((inst) => (
                                <span
                                  key={inst.qualifiedRepoId}
                                  className={clsx(
                                    "inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium",
                                    inst.isLocal
                                      ? "bg-status-info-bg text-status-info-fg"
                                      : "bg-status-running-bg text-status-running-fg",
                                  )}
                                >
                                  {inst.isLocal ? (
                                    <Laptop className="h-2.5 w-2.5" />
                                  ) : (
                                    <Monitor className="h-2.5 w-2.5" />
                                  )}
                                  {inst.isLocal ? `本机 · ${inst.peerName}` : inst.peerName}
                                </span>
                              ))}
                              {profile.pinnedFields.length > 0 && (
                                <span className="inline-flex items-center gap-1 rounded bg-status-running-bg px-1.5 py-0.5 text-[10px] font-medium text-status-running-fg">
                                  <Lock className="h-2.5 w-2.5" />
                                  锁定 {profile.pinnedFields.length}
                                </span>
                              )}
                              {profile.humanNotes.trim().length > 0 && (
                                <span className="inline-flex items-center gap-1 rounded bg-elevated px-1.5 py-0.5 text-[10px] font-medium text-fg-3">
                                  <MessageSquareText className="h-2.5 w-2.5" />
                                  有人工备注
                                </span>
                              )}
                            </div>

                            {/* One-liner */}
                            <p
                              className={clsx(
                                "mt-2.5 line-clamp-2 text-xs leading-relaxed",
                                summaryText ? "text-fg-2" : "italic text-fg-5",
                              )}
                            >
                              {summaryText ?? "尚未生成画像摘要，可点击「重新生成」进行 L0 只读探索。"}
                            </p>

                            {/* TechStack & EnvConstraints */}
                            {(techStack.length > 0 || envConstraints.length > 0) && (
                              <div className="mt-2.5 flex flex-wrap gap-1">
                                {techStack.slice(0, 5).map((tech) => (
                                  <span
                                    key={`tech-${tech}`}
                                    className="rounded border border-status-info-border/30 bg-status-info-bg px-1.5 py-0.5 font-mono text-[10px] text-status-info-fg"
                                  >
                                    {tech}
                                  </span>
                                ))}
                                {envConstraints.slice(0, 3).map((env) => (
                                  <span
                                    key={`env-${env}`}
                                    className="rounded border border-status-warning-border/30 bg-status-warning-bg px-1.5 py-0.5 font-mono text-[10px] text-status-warning-fg"
                                  >
                                    {env}
                                  </span>
                                ))}
                              </div>
                            )}

                            {/* Error hint */}
                            {profile.lastError && (
                              <div className="mt-2.5 flex items-start gap-1.5 rounded-lg border border-status-error-border/35 bg-status-error-bg px-2.5 py-1.5 text-[11px] text-status-error-fg">
                                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                                <span className="line-clamp-2 break-words">{profile.lastError}</span>
                              </div>
                            )}

                            {/* Footer */}
                            <div className="mt-auto flex flex-wrap items-center justify-between gap-2 border-t border-line/60 pt-3 text-[11px] text-fg-4">
                              <div className="flex flex-wrap items-center gap-2 font-mono text-[10px]">
                                {profile.analyzedBranch && (
                                  <span className="inline-flex items-center gap-0.5">
                                    <GitBranch className="h-3 w-3 text-fg-5" />
                                    {profile.analyzedBranch}
                                  </span>
                                )}
                                {shortSha && (
                                  <span className="inline-flex items-center gap-0.5">
                                    <GitCommit className="h-3 w-3 text-fg-5" />
                                    {shortSha}
                                  </span>
                                )}
                                <span>{formatRelativeTime(profile.analyzedAt)}</span>
                              </div>

                              <div className="flex items-center gap-1.5">
                                <Button variant="ghost" size="xs" onClick={() => setSelectedRepoKey(profile.repoKey)}>
                                  详情与治理
                                </Button>
                                <Button
                                  variant="secondary"
                                  size="xs"
                                  disabled={isRefreshing}
                                  onClick={() => void handleSingleRefresh(profile.repoKey)}
                                >
                                  <RefreshCw className={clsx("h-3 w-3", isRefreshing && "animate-spin")} />
                                  重新生成
                                </Button>
                              </div>
                            </div>
                          </article>
                        )
                      })}
                    </div>
                  )}
                </section>
              )
            })}
          </div>
        )}
      </div>

      {/* Detail & Human Governance Drawer */}
      <CommanderProfileDrawer
        profile={selectedProfile}
        onClose={() => setSelectedRepoKey(null)}
        onUpdated={handleProfileUpdated}
        onTriggerRefresh={handleSingleRefresh}
        refreshingRepoKey={refreshingRepoKey}
      />
    </div>
  )
}
