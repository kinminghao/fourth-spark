import clsx from "clsx"
import {
  ArrowLeft,
  ArrowUpRight,
  CircleDot,
  FolderGit2,
  GitBranch,
  GitPullRequest,
  Loader2,
  MessageSquare,
  Plus,
  RefreshCw,
} from "lucide-react"
import { useEffect, useMemo, useState } from "react"
import type { CustomAgent, WorkListItem, WorkProjectSummary, WorkViewResponse } from "../../lib/api-client"
import type { ProjectWorkTab, WorkViewFilters } from "../../stores/work-store"
import { PeerBadge } from "../PeerBadge"
import { Button, EmptyState, IconButton, SearchInput, SegmentedControl } from "../ui"
import { IssueListRow, PrListRow, SessionListRow } from "./WorkViewList"

function shortRepo(name: string): string {
  const idx = name.lastIndexOf("/")
  return idx >= 0 ? name.slice(idx + 1) : name
}

type SessionStatusFilter = "all" | "active" | "running"

export interface WorkProjectViewProps {
  repoId: string
  repoName: string
  projectSummary?: WorkProjectSummary
  tab: ProjectWorkTab
  filters: WorkViewFilters
  data: WorkViewResponse | null
  loading: boolean
  collaborators: CustomAgent[]
  onBackMobile?: () => void
  onSwitchTab: (tab: ProjectWorkTab) => void
  onChangeFilters: (patch: Partial<WorkViewFilters>) => void
  onRefresh: () => void
  onOpenAssign: (opts?: { repoId?: string | null; issueId?: string | null; instruction?: string }) => void
  onOpenWorkspace: () => void
  onSelectItem: (item: WorkListItem) => void
}

export function WorkProjectView({
  repoId,
  repoName,
  projectSummary,
  tab,
  filters,
  data,
  loading,
  collaborators,
  onBackMobile,
  onSwitchTab,
  onChangeFilters,
  onRefresh,
  onOpenAssign,
  onOpenWorkspace,
  onSelectItem,
}: WorkProjectViewProps) {
  const [searchDraft, setSearchDraft] = useState(filters.q)
  const [sessionFilterState, setSessionFilterState] = useState<{ key: string; value: SessionStatusFilter }>({
    key: `${repoId}:${tab}`,
    value: "all",
  })
  const scopeKey = `${repoId}:${tab}`
  const sessionStatusFilter: SessionStatusFilter =
    sessionFilterState.key === scopeKey ? sessionFilterState.value : "all"

  useEffect(() => {
    setSearchDraft(filters.q)
  }, [filters.q])

  useEffect(() => {
    if (searchDraft === filters.q) return
    const timer = setTimeout(() => {
      onChangeFilters({ q: searchDraft })
    }, 180)
    return () => clearTimeout(timer)
  }, [searchDraft, filters.q, onChangeFilters])

  const rawItems = data?.items ?? []
  const items = useMemo(() => {
    if (tab !== "sessions" || sessionStatusFilter === "all") return rawItems
    return rawItems.filter((item) => {
      if (item.kind !== "session") return false
      const isBusy = item.liveStatus === "busy" || item.liveStatus === "retry"
      if (sessionStatusFilter === "running") return isBusy
      return isBusy || item.completedAt === null
    })
  }, [tab, sessionStatusFilter, rawItems])

  const sessionsCount =
    tab === "sessions" && !filters.q && !filters.agentId && data
      ? data.total
      : (projectSummary?.activeSessionCount ?? 0)
  const issuesCount =
    tab === "issues" && !filters.q && !filters.agentId && filters.state === "open" && data
      ? data.total
      : (projectSummary?.openIssueCount ?? 0)
  const pullsCount =
    tab === "pulls" && !filters.q && !filters.agentId && filters.state === "open" && data
      ? data.total
      : (projectSummary?.openPrCount ?? 0)

  const tabs: Array<{
    id: ProjectWorkTab
    label: string
    icon: React.ReactNode
    count: number
    runningCount?: number
  }> = [
    {
      id: "sessions",
      label: "会话",
      icon: <MessageSquare className="h-3.5 w-3.5" />,
      count: sessionsCount,
      runningCount: projectSummary?.runningCount,
    },
    {
      id: "issues",
      label: "Issues",
      icon: <CircleDot className="h-3.5 w-3.5" />,
      count: issuesCount,
    },
    {
      id: "pulls",
      label: "PRs",
      icon: <GitPullRequest className="h-3.5 w-3.5" />,
      count: pullsCount,
    },
  ]

  const showAgentFilter = tab !== "pulls" && collaborators.length > 0

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-base">
      {/* Project Header */}
      <header className="fs-glass-base flex min-h-12 flex-wrap items-center gap-2 border-b border-line px-4 py-2">
        {onBackMobile && (
          <IconButton onClick={onBackMobile} aria-label="返回工作台侧栏" className="-ml-1 md:hidden">
            <ArrowLeft className="h-4 w-4" />
          </IconButton>
        )}
        <FolderGit2 className="h-4 w-4 shrink-0 text-fg-3" />
        <h2 className="min-w-0 truncate text-sm font-semibold tracking-tight text-fg" title={repoName}>
          {shortRepo(repoName)}
        </h2>
        <PeerBadge peerName={projectSummary?.peerName} isLocal={projectSummary?.isLocal} />
        {projectSummary?.branch && (
          <span className="hidden items-center gap-1 rounded-md border border-line/70 bg-surface px-1.5 py-0.5 font-mono text-[10px] text-fg-4 sm:inline-flex">
            <GitBranch className="h-2.5 w-2.5" />
            <span className="max-w-[120px] truncate">{projectSummary.branch}</span>
          </span>
        )}

        <div className="ml-auto flex items-center gap-1.5">
          {collaborators.length > 0 && (
            <Button variant="primary" size="xs" onClick={() => onOpenAssign({ repoId })}>
              <Plus className="h-3 w-3" />
              <span>派活</span>
            </Button>
          )}
          <Button variant="secondary" size="xs" onClick={onOpenWorkspace} title="在完整仓库工作区打开">
            <span className="hidden sm:inline">工作区</span>
            <ArrowUpRight className="h-3 w-3" />
          </Button>
          <IconButton size="sm" onClick={onRefresh} disabled={loading} title="刷新列表" aria-label="刷新列表">
            <RefreshCw className={clsx("h-3.5 w-3.5", loading && "animate-spin")} />
          </IconButton>
        </div>
      </header>

      {/* Primary 3-Tab Strip: 会话 (default) / Issues / PRs */}
      <div
        role="tablist"
        aria-label={`${shortRepo(repoName)} 项目视图切换`}
        className="flex items-center gap-1 border-b border-line bg-surface/80 px-4"
      >
        {tabs.map((t) => {
          const active = tab === t.id
          return (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => onSwitchTab(t.id)}
              className={clsx(
                "relative flex items-center gap-1.5 px-3 py-2.5 text-xs font-medium transition-colors",
                active ? "text-fg" : "text-fg-4 hover:text-fg-2",
              )}
            >
              <span
                className={clsx(
                  active
                    ? t.id === "sessions"
                      ? "text-status-info-fg"
                      : t.id === "issues"
                        ? "text-status-success-fg"
                        : "text-status-running-fg"
                    : "text-fg-5",
                )}
              >
                {t.icon}
              </span>
              <span>{t.label}</span>
              {t.count > 0 && (
                <span
                  className={clsx(
                    "rounded-full px-1.5 py-0.25 font-mono text-[10px] tabular-nums",
                    active ? "bg-elevated text-fg-2" : "bg-elevated/60 text-fg-4",
                  )}
                >
                  {t.count}
                </span>
              )}
              {t.runningCount != null && t.runningCount > 0 && (
                <span
                  title={`${t.runningCount} 个任务运行中`}
                  className="inline-flex items-center gap-1 rounded-full bg-status-running-bg px-1.5 py-0.25 font-mono text-[10px] text-status-running-fg"
                >
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-status-running-solid" />
                  {t.runningCount}
                </span>
              )}
              {active && <span className="absolute inset-x-2 bottom-0 h-0.5 rounded-full bg-action-primary" />}
            </button>
          )
        })}
      </div>

      {/* Filter Bar */}
      <div className="flex flex-wrap items-center gap-2 border-b border-line bg-surface/40 px-4 py-2">
        {tab === "sessions" ? (
          <SegmentedControl
            ariaLabel="会话状态筛选"
            size="xs"
            value={sessionStatusFilter}
            onChange={(v) => setSessionFilterState({ key: scopeKey, value: v as SessionStatusFilter })}
            options={[
              { value: "all", label: "全部" },
              { value: "active", label: "未完成" },
              { value: "running", label: "运行中" },
            ]}
          />
        ) : (
          <SegmentedControl
            ariaLabel="状态筛选"
            size="xs"
            value={filters.state}
            onChange={(state) => onChangeFilters({ state })}
            options={[
              { value: "open", label: "开放" },
              { value: "closed", label: "已关闭" },
              { value: "all", label: "全部" },
            ]}
          />
        )}

        {showAgentFilter && (
          <select
            aria-label="按协作者筛选"
            value={filters.agentId ?? ""}
            onChange={(e) => onChangeFilters({ agentId: e.target.value || null })}
            className="fs-input h-7 max-w-[160px] truncate px-2 text-xs text-fg-2"
          >
            <option value="">全部协作者</option>
            {collaborators.map((ag) => (
              <option key={ag.id} value={ag.id}>
                {ag.name}
              </option>
            ))}
          </select>
        )}

        <div className="min-w-[180px] flex-1 sm:ml-auto sm:max-w-xs">
          <SearchInput
            value={searchDraft}
            onChange={setSearchDraft}
            placeholder={
              tab === "sessions"
                ? "搜索会话标题、协作者…"
                : tab === "issues"
                  ? "搜索 Issue 标题、#编号、标签…"
                  : "搜索 PR 标题、#编号、分支…"
            }
          />
        </div>
      </div>

      {/* Main List Area */}
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {loading && items.length === 0 ? (
          <div className="flex items-center justify-center py-16">
            <Loader2 className="h-5 w-5 animate-spin text-fg-4" />
          </div>
        ) : items.length === 0 ? (
          <EmptyState
            className="py-16"
            icon={
              tab === "sessions" ? (
                <MessageSquare className="h-5 w-5 text-status-info-fg" />
              ) : tab === "issues" ? (
                <CircleDot className="h-5 w-5 text-status-success-fg" />
              ) : (
                <GitPullRequest className="h-5 w-5 text-status-running-fg" />
              )
            }
            title={tab === "sessions" ? "暂无匹配会话" : tab === "issues" ? "暂无匹配 Issue" : "暂无匹配 PR"}
            description={
              filters.agentId || filters.q || sessionStatusFilter !== "all"
                ? "尝试放宽上方的筛选条件或清空搜索关键词"
                : tab === "sessions"
                  ? "点击右上角「派活」即可在该仓库发起新的 AI 会话"
                  : "同步仓库数据后将自动展示最新动态"
            }
          />
        ) : (
          <ul className="mx-auto max-w-4xl space-y-2">
            {items.map((item) => {
              if (item.kind === "session") {
                return (
                  <SessionListRow
                    key={`session:${item.id}`}
                    item={item}
                    hideRepoBadge
                    onSelect={() => onSelectItem(item)}
                  />
                )
              }
              if (item.kind === "issue") {
                return (
                  <IssueListRow
                    key={`issue:${item.id}`}
                    item={item}
                    canAssign={collaborators.length > 0}
                    hideRepoBadge
                    onSelect={() => onSelectItem(item)}
                    onQuickAssign={() =>
                      onOpenAssign({
                        repoId: item.repoId,
                        issueId: item.id,
                        instruction: `请处理 Issue #${item.number}: ${item.title}`,
                      })
                    }
                  />
                )
              }
              return <PrListRow key={`pr:${item.id}`} item={item} hideRepoBadge onSelect={() => onSelectItem(item)} />
            })}
          </ul>
        )}
      </div>
    </div>
  )
}
