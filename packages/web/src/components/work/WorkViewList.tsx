import clsx from "clsx"
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  Box,
  CheckCircle2,
  CircleDot,
  Flag,
  GitPullRequest,
  Layers,
  ListTodo,
  Loader2,
  MessageSquare,
  Plus,
  RefreshCw,
  Send,
} from "lucide-react"
import { useEffect, useState } from "react"
import type {
  CustomAgent,
  Repo,
  WorkIssueItem,
  WorkListItem,
  WorkPrItem,
  WorkSessionItem,
  WorkViewId,
  WorkViewResponse,
} from "../../lib/api-client"
import { relativeTime } from "../../lib/date-utils"
import type { WorkViewFilters } from "../../stores/work-store"
import { WORK_VIEW_LABELS } from "../../stores/work-store"
import { AgentBadge } from "../AgentBadge"
import { PeerBadge } from "../PeerBadge"
import { Button, CountBadge, EmptyState, IconButton, SearchInput, SegmentedControl, StatusPill } from "../ui"

function shortRepo(name: string): string {
  const idx = name.lastIndexOf("/")
  return idx >= 0 ? name.slice(idx + 1) : name
}

function ViewIcon({ viewId }: { viewId: WorkViewId }) {
  switch (viewId) {
    case "running":
      return <Activity className="h-4 w-4 text-status-running-fg" />
    case "attention":
      return <AlertTriangle className="h-4 w-4 text-status-warning-fg" />
    case "issues":
      return <CircleDot className="h-4 w-4 text-status-success-fg" />
    case "pulls":
      return <GitPullRequest className="h-4 w-4 text-status-running-fg" />
    default:
      return <Layers className="h-4 w-4 text-fg-3" />
  }
}

export function SessionListRow({
  item,
  hideRepoBadge = false,
  onSelect,
}: {
  item: WorkSessionItem
  hideRepoBadge?: boolean
  onSelect: () => void
}) {
  const isBusy = item.liveStatus === "busy" || item.liveStatus === "retry"
  const agentLabel = item.customAgentName ?? item.agent

  return (
    <li>
      <button
        type="button"
        onClick={onSelect}
        className="fs-card-interactive flex w-full flex-col gap-1.5 rounded-xl px-4 py-3 text-left"
      >
        <div className="flex items-center gap-2">
          {isBusy ? (
            <StatusPill tone="running" icon={<Loader2 className="h-2.5 w-2.5 animate-spin" />}>
              运行中
            </StatusPill>
          ) : item.eventType === "needs_input" ? (
            <StatusPill tone="warn" icon={<AlertTriangle className="h-2.5 w-2.5" />}>
              需确认
            </StatusPill>
          ) : item.eventType === "error" ? (
            <StatusPill tone="danger" icon={<AlertTriangle className="h-2.5 w-2.5" />}>
              出错
            </StatusPill>
          ) : item.completedAt ? (
            <StatusPill tone="neutral" icon={<CheckCircle2 className="h-2.5 w-2.5" />}>
              已完成
            </StatusPill>
          ) : (
            <StatusPill tone="success" icon={<CheckCircle2 className="h-2.5 w-2.5" />}>
              会话
            </StatusPill>
          )}

          <span className="min-w-0 flex-1 truncate text-sm font-medium text-fg">{item.title}</span>

          <span className="shrink-0 font-mono text-[11px] tabular-nums text-fg-4">{relativeTime(item.updatedAt)}</span>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-[11px] text-fg-4">
          {!hideRepoBadge && (
            <>
              <span className="inline-flex items-center gap-1 rounded-md border border-line/70 bg-base px-1.5 py-0.5 font-mono text-[10px] text-fg-3">
                <Box className="h-2.5 w-2.5" />
                {shortRepo(item.repoName)}
              </span>
              <PeerBadge peerName={item.peerName} isLocal={item.isLocal} />
            </>
          )}
          {agentLabel && (
            <AgentBadge name={agentLabel} agentId={item.customAgentId} size="xs" running={isBusy} clickable={false} />
          )}
          {item.todoTotal > 0 && (
            <span className="inline-flex items-center gap-1 rounded-md bg-elevated px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-fg-3">
              <ListTodo className="h-3 w-3" />
              {item.todoDone}/{item.todoTotal}
            </span>
          )}
          {item.previewText && <span className="min-w-0 flex-1 truncate text-fg-4">{item.previewText}</span>}
        </div>
      </button>
    </li>
  )
}

export function IssueListRow({
  item,
  canAssign,
  hideRepoBadge = false,
  onSelect,
  onQuickAssign,
}: {
  item: WorkIssueItem
  canAssign: boolean
  hideRepoBadge?: boolean
  onSelect: () => void
  onQuickAssign: () => void
}) {
  return (
    <li>
      <div
        role="button"
        tabIndex={0}
        onClick={onSelect}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault()
            onSelect()
          }
        }}
        className="fs-card-interactive group flex w-full cursor-pointer flex-col gap-1.5 rounded-xl px-4 py-3 text-left"
      >
        <div className="flex items-center gap-2">
          <span
            className={clsx(
              "shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold",
              item.state === "open"
                ? "bg-status-success-bg text-status-success-fg"
                : "bg-status-running-bg text-status-running-fg",
            )}
          >
            #{item.number}
          </span>
          <span className="min-w-0 flex-1 truncate text-sm font-medium text-fg">{item.title}</span>

          {canAssign && item.state === "open" && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation()
                onQuickAssign()
              }}
              className="hidden shrink-0 items-center gap-1 rounded-md border border-selected/40 bg-brand-tint px-2 py-0.5 text-[11px] font-medium text-selected transition-colors hover:border-selected/70 group-hover:inline-flex"
            >
              <Send className="h-3 w-3" />
              派活
            </button>
          )}
          <span className="shrink-0 font-mono text-[11px] tabular-nums text-fg-4">{relativeTime(item.updatedAt)}</span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-fg-4">
          {!hideRepoBadge && (
            <>
              <span className="inline-flex items-center gap-1 rounded-md border border-line/70 bg-base px-1.5 py-0.5 font-mono text-[10px] text-fg-3">
                <Box className="h-2.5 w-2.5" />
                {shortRepo(item.repoName)}
              </span>
              <PeerBadge peerName={item.peerName} isLocal={item.isLocal} />
            </>
          )}
          {item.activeAgentName && (
            <AgentBadge name={item.activeAgentName} size="xs" running={item.activeAgentRunning} clickable={false} />
          )}
          {item.milestoneTitle && (
            <span className="inline-flex items-center gap-1 rounded bg-status-info-bg px-1.5 py-0.5 text-[10px] text-status-info-fg">
              <Flag className="h-2.5 w-2.5" />
              {item.milestoneTitle}
            </span>
          )}
          {item.labels.slice(0, 3).map((l) => (
            <span
              key={l.id}
              className="rounded px-1.5 py-0.5 text-[10px] font-medium"
              style={{ backgroundColor: `#${l.color}20`, color: `#${l.color}` }}
            >
              {l.name}
            </span>
          ))}
          <span className="ml-auto flex items-center gap-2 font-mono text-[10px] text-fg-5">
            {item.sessionCount > 0 && <span>{item.sessionCount} 会话</span>}
            {item.commentCount > 0 && (
              <span className="inline-flex items-center gap-0.5">
                <MessageSquare className="h-2.5 w-2.5" />
                {item.commentCount}
              </span>
            )}
          </span>
        </div>
      </div>
    </li>
  )
}

export function PrListRow({
  item,
  hideRepoBadge = false,
  onSelect,
}: {
  item: WorkPrItem
  hideRepoBadge?: boolean
  onSelect: () => void
}) {
  const isConflict = item.state === "open" && item.mergeable === "false"
  return (
    <li>
      <button
        type="button"
        onClick={onSelect}
        className="fs-card-interactive flex w-full flex-col gap-1.5 rounded-xl px-4 py-3 text-left"
      >
        <div className="flex items-center gap-2">
          <span
            className={clsx(
              "shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold",
              item.state === "open"
                ? "bg-status-success-bg text-status-success-fg"
                : item.state === "merged"
                  ? "bg-status-running-bg text-status-running-fg"
                  : "bg-status-error-bg text-status-error-fg",
            )}
          >
            PR #{item.number}
          </span>
          {isConflict && (
            <StatusPill tone="danger" icon={<AlertTriangle className="h-2.5 w-2.5" />}>
              Conflict
            </StatusPill>
          )}
          {item.draft === 1 && (
            <span className="shrink-0 rounded bg-elevated px-1.5 py-0.5 font-mono text-[10px] text-fg-4">DRAFT</span>
          )}
          <span className="min-w-0 flex-1 truncate text-sm font-medium text-fg">{item.title}</span>
          <span className="shrink-0 font-mono text-[11px] tabular-nums text-fg-4">{relativeTime(item.updatedAt)}</span>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-[11px] text-fg-4">
          {!hideRepoBadge && (
            <>
              <span className="inline-flex items-center gap-1 rounded-md border border-line/70 bg-base px-1.5 py-0.5 font-mono text-[10px] text-fg-3">
                <Box className="h-2.5 w-2.5" />
                {shortRepo(item.repoName)}
              </span>
              <PeerBadge peerName={item.peerName} isLocal={item.isLocal} />
            </>
          )}
          <span className="truncate font-mono text-[10px] text-fg-5">
            {item.headBranch} → {item.baseBranch}
          </span>
          {(item.additions != null || item.deletions != null) && (
            <span className="font-mono text-[10px]">
              <span className="text-status-success-fg">+{item.additions ?? 0}</span>
              {" / "}
              <span className="text-status-error-fg">-{item.deletions ?? 0}</span>
            </span>
          )}
          <span className="ml-auto flex items-center gap-2 font-mono text-[10px] text-fg-5">
            {item.sessionCount > 0 && <span>{item.sessionCount} 会话</span>}
            {item.commentCount > 0 && (
              <span className="inline-flex items-center gap-0.5">
                <MessageSquare className="h-2.5 w-2.5" />
                {item.commentCount}
              </span>
            )}
          </span>
        </div>
      </button>
    </li>
  )
}

export interface WorkViewListProps {
  viewId: WorkViewId
  title?: string
  filters: WorkViewFilters
  data: WorkViewResponse | null
  loading: boolean
  repos: Repo[]
  collaborators: CustomAgent[]
  onBackMobile?: () => void
  onChangeFilters: (patch: Partial<WorkViewFilters>) => void
  onRefresh: () => void
  onOpenAssign: (opts?: { repoId?: string | null; issueId?: string | null; instruction?: string }) => void
  onSelectItem: (item: WorkListItem) => void
}

export function WorkViewList({
  viewId,
  title,
  filters,
  data,
  loading,
  repos,
  collaborators,
  onBackMobile,
  onChangeFilters,
  onRefresh,
  onOpenAssign,
  onSelectItem,
}: WorkViewListProps) {
  const [searchDraft, setSearchDraft] = useState(filters.q)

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

  const heading = title || WORK_VIEW_LABELS[viewId]
  const items = data?.items ?? []
  const total = data?.total ?? items.length
  const showStateControl = viewId === "issues" || viewId === "pulls" || viewId === "recent"
  const showAgentFilter = viewId !== "pulls" && collaborators.length > 0

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-base">
      {/* View Header */}
      <header className="fs-glass-base flex min-h-12 flex-wrap items-center gap-2 border-b border-line px-4 py-2">
        {onBackMobile && (
          <IconButton onClick={onBackMobile} aria-label="返回工作台侧栏" className="-ml-1 md:hidden">
            <ArrowLeft className="h-4 w-4" />
          </IconButton>
        )}
        <ViewIcon viewId={viewId} />
        <h2 className="text-sm font-semibold tracking-tight text-fg">{heading}</h2>
        <CountBadge count={total} />

        <div className="ml-auto flex items-center gap-1.5">
          {repos.length > 0 && collaborators.length > 0 && (
            <Button variant="primary" size="xs" onClick={() => onOpenAssign({ repoId: filters.repoId })}>
              <Plus className="h-3 w-3" />
              <span>派活</span>
            </Button>
          )}
          <IconButton size="sm" onClick={onRefresh} disabled={loading} title="刷新列表" aria-label="刷新列表">
            <RefreshCw className={clsx("h-3.5 w-3.5", loading && "animate-spin")} />
          </IconButton>
        </div>
      </header>

      {/* Filter Bar */}
      <div className="flex flex-wrap items-center gap-2 border-b border-line bg-surface/60 px-4 py-2">
        <select
          aria-label="按仓库筛选"
          value={filters.repoId ?? ""}
          onChange={(e) => onChangeFilters({ repoId: e.target.value || null })}
          className="fs-input h-7 max-w-[180px] truncate px-2 text-xs text-fg-2"
        >
          <option value="">全部仓库 ({repos.length})</option>
          {repos.map((r) => (
            <option key={r.id} value={r.id}>
              {shortRepo(r.name)}
            </option>
          ))}
        </select>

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

        {showStateControl && (
          <SegmentedControl
            ariaLabel="状态筛选"
            size="xs"
            value={filters.state}
            onChange={(state) => onChangeFilters({ state })}
            options={
              viewId === "recent"
                ? [
                    { value: "all", label: "全部" },
                    { value: "session", label: "会话" },
                    { value: "issue", label: "Issues" },
                    { value: "pr", label: "PRs" },
                  ]
                : [
                    { value: "open", label: "开放" },
                    { value: "closed", label: "已关闭" },
                    { value: "all", label: "全部" },
                  ]
            }
          />
        )}

        <div className="min-w-[180px] flex-1 sm:max-w-xs sm:ml-auto">
          <SearchInput value={searchDraft} onChange={setSearchDraft} placeholder="搜索标题、#编号、仓库、分支…" />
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
            icon={<ViewIcon viewId={viewId} />}
            title={`「${heading}」暂无匹配项`}
            description={
              filters.repoId || filters.agentId || filters.q
                ? "尝试放宽上方的仓库、协作者或搜索筛选条件"
                : "所有跨仓库状态都将实时汇总展示在这里"
            }
          />
        ) : (
          <ul className="mx-auto max-w-4xl space-y-2">
            {items.map((item) => {
              if (item.kind === "session") {
                return <SessionListRow key={`session:${item.id}`} item={item} onSelect={() => onSelectItem(item)} />
              }
              if (item.kind === "issue") {
                return (
                  <IssueListRow
                    key={`issue:${item.id}`}
                    item={item}
                    canAssign={collaborators.length > 0}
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
              return <PrListRow key={`pr:${item.id}`} item={item} onSelect={() => onSelectItem(item)} />
            })}
          </ul>
        )}
      </div>
    </div>
  )
}
