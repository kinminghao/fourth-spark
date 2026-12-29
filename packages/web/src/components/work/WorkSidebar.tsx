import type { DragEndEvent } from "@dnd-kit/core"
import { closestCenter, DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors } from "@dnd-kit/core"
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable"
import { CSS } from "@dnd-kit/utilities"
import clsx from "clsx"
import {
  Activity,
  AlertTriangle,
  Box,
  CalendarClock,
  Check,
  CheckCheck,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleDot,
  Clock,
  Filter,
  FolderGit2,
  GitPullRequest,
  GripVertical,
  Inbox,
  Layers,
  ListTodo,
  Loader2,
  MessageSquare,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  X,
} from "lucide-react"
import type React from "react"
import { useEffect, useMemo, useRef, useState } from "react"
import {
  ALL_INBOX_SOURCES,
  type CustomAgent,
  type InboxBucket,
  type InboxItem,
  type InboxSource,
  type Repo,
  type WorkOverviewResponse,
  type WorkProjectItemsResponse,
  type WorkProjectSummary,
  type WorkViewId,
} from "../../lib/api-client"
import { agentAvatar } from "../../lib/constants"
import { relativeTime } from "../../lib/date-utils"
import type { WorkStage } from "../../stores/work-store"
import { applyProjectOrder, WORK_VIEW_LABELS } from "../../stores/work-store"
import { AgentBadge } from "../AgentBadge"
import { PeerBadge } from "../PeerBadge"
import { ActiveIndicator, Button, CountBadge, IconButton, PanelHeader, StatusPill } from "../ui"

const INBOX_COLLAPSED_LIMIT = 6

const BUCKET_OPTIONS: Array<{ key: InboxBucket; label: string }> = [
  { key: "inbox", label: "待处理" },
  { key: "running", label: "运行中" },
  { key: "snoozed", label: "延后" },
  { key: "archived", label: "归档" },
]

const SOURCE_OPTIONS: Array<{
  key: InboxSource
  label: string
  icon: React.ComponentType<{ className?: string }>
}> = [
  { key: "session", label: "普通会话", icon: MessageSquare },
  { key: "scheduled", label: "定时任务", icon: CalendarClock },
  { key: "issue", label: "Issue", icon: CircleDot },
  { key: "pr", label: "PR", icon: GitPullRequest },
]

const HIDE_SCHEDULED_SOURCES: InboxSource[] = ["session", "issue", "pr"]
const ONLY_SCHEDULED_SOURCES: InboxSource[] = ["scheduled"]

function isSameSources(a: InboxSource[] | null, b: InboxSource[]): boolean {
  if (!a || a.length !== b.length) return false
  return b.every((s) => a.includes(s))
}

function describeSourceFilter(sourceFilter: InboxSource[] | null): string | null {
  if (!sourceFilter) return null
  if (isSameSources(sourceFilter, HIDE_SCHEDULED_SOURCES)) return "已隐藏定时"
  if (isSameSources(sourceFilter, ONLY_SCHEDULED_SOURCES)) return "仅定时任务"
  if (sourceFilter.length <= 2) {
    return sourceFilter.map((k) => SOURCE_OPTIONS.find((o) => o.key === k)?.label ?? k).join(" · ")
  }
  return `已选 ${sourceFilter.length}/${ALL_INBOX_SOURCES.length} 来源`
}

function shortRepo(name: string): string {
  const idx = name.lastIndexOf("/")
  return idx >= 0 ? name.slice(idx + 1) : name
}

function InboxEventBadge({ item }: { item: InboxItem }) {
  const type = item.itemType ?? "session"
  if (type === "issue") {
    return (
      <StatusPill tone="success" icon={<CircleDot className="h-2.5 w-2.5" />}>
        {item.eventType === "issue_comment" ? "新评论" : "Issue 更新"}
      </StatusPill>
    )
  }
  if (type === "pr") {
    if (item.eventType === "pr_conflict") {
      return (
        <StatusPill tone="danger" icon={<AlertTriangle className="h-2.5 w-2.5" />}>
          PR 冲突
        </StatusPill>
      )
    }
    return (
      <StatusPill tone="purple" icon={<GitPullRequest className="h-2.5 w-2.5" />}>
        {item.eventType === "pr_comment" ? "PR 评论" : "新 PR"}
      </StatusPill>
    )
  }
  if (item.liveStatus === "busy" || item.liveStatus === "retry" || item.eventType === "running") {
    return (
      <StatusPill tone="accent" icon={<Loader2 className="h-2.5 w-2.5 animate-spin" />}>
        运行中
      </StatusPill>
    )
  }
  if (item.eventType === "needs_input") {
    return (
      <StatusPill tone="warn" icon={<AlertTriangle className="h-2.5 w-2.5" />}>
        需确认
      </StatusPill>
    )
  }
  if (item.eventType === "error") {
    return (
      <StatusPill tone="danger" icon={<AlertTriangle className="h-2.5 w-2.5" />}>
        出错
      </StatusPill>
    )
  }
  return (
    <StatusPill tone="success" icon={<CheckCircle2 className="h-2.5 w-2.5" />}>
      已交付
    </StatusPill>
  )
}

function SidebarInboxRow({ item, selected, onSelect }: { item: InboxItem; selected: boolean; onSelect: () => void }) {
  const unread = item.readAt === null && item.triageStatus === "inbox"
  const agentLabel = item.customAgentName ?? item.agent
  const linkedIssue = item.linkedIssues?.[0]
  const linkedPr = item.linkedPrs?.[0]
  const todoTotal = item.todoTotal ?? 0
  const todoDone = item.todoDone ?? 0

  return (
    <li>
      <button
        type="button"
        onClick={onSelect}
        className={clsx(
          "group relative flex w-full flex-col gap-1 rounded-lg px-2 py-1.5 text-left transition-all duration-150",
          selected ? "bg-blue-500/12 shadow-2xs" : "hover:bg-elevated/70",
        )}
      >
        <ActiveIndicator active={selected} />
        <div className="flex items-center gap-1.5">
          <span
            className={clsx("h-1.5 w-1.5 shrink-0 rounded-full", unread ? "bg-blue-500" : "bg-transparent")}
            aria-hidden="true"
          />
          <span
            className={clsx(
              "min-w-0 flex-1 truncate text-xs",
              unread ? "font-semibold text-fg" : "font-medium text-fg-2",
            )}
          >
            {item.sessionTitle?.trim() || "未命名任务"}
          </span>
          <span className="shrink-0 font-mono text-[10px] tabular-nums text-fg-4">
            {relativeTime(item.lastEventAt)}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1 pl-3">
          <InboxEventBadge item={item} />
          {item.source === "scheduled" && (
            <span
              title={item.scheduledTaskName ? `定时任务：${item.scheduledTaskName}` : "定时任务触发"}
              className="inline-flex items-center gap-0.5 rounded bg-amber-500/12 px-1 py-0.5 text-[10px] text-amber-500"
            >
              <CalendarClock className="h-2.5 w-2.5 shrink-0" />
              <span>定时</span>
            </span>
          )}
          <span className="inline-flex max-w-[88px] items-center gap-0.5 truncate rounded border border-line/70 bg-base/80 px-1 py-0.5 font-mono text-[10px] text-fg-4">
            <Box className="h-2.5 w-2.5 shrink-0" />
            <span className="truncate">{shortRepo(item.repoName)}</span>
          </span>
          <PeerBadge peerName={item.peerName} isLocal={item.isLocal} />
          {agentLabel && (
            <AgentBadge
              name={agentLabel}
              agentId={item.customAgentId}
              size="xs"
              running={item.liveStatus === "busy" || item.liveStatus === "retry"}
              clickable={false}
            />
          )}
          {linkedIssue && (
            <span
              title={linkedIssue.title}
              className="inline-flex items-center gap-0.5 rounded bg-emerald-500/12 px-1 py-0.5 font-mono text-[10px] text-emerald-400"
            >
              #{linkedIssue.number}
            </span>
          )}
          {linkedPr && (
            <span
              title={linkedPr.title}
              className="inline-flex items-center gap-0.5 rounded bg-purple-500/12 px-1 py-0.5 font-mono text-[10px] text-purple-400"
            >
              PR#{linkedPr.number}
            </span>
          )}
          {todoTotal > 0 && (
            <span className="inline-flex items-center gap-0.5 rounded bg-elevated px-1 py-0.5 font-mono text-[10px] tabular-nums text-fg-4">
              <ListTodo className="h-2.5 w-2.5" />
              {todoDone}/{todoTotal}
            </span>
          )}
        </div>

        {item.previewText && <p className="line-clamp-1 pl-3 text-[11px] leading-snug text-fg-4">{item.previewText}</p>}
      </button>
    </li>
  )
}

function SortableProjectItem({
  proj,
  isExpanded,
  details,
  loadingProj,
  canAssign,
  stage,
  selectedSessionId,
  onToggleProject,
  onOpenAssignModal,
  onOpenProjectGroup,
  onOpenProjectSession,
  onOpenProjectIssue,
  onOpenProjectPr,
}: {
  proj: WorkProjectSummary
  isExpanded: boolean
  details?: WorkProjectItemsResponse
  loadingProj: boolean
  canAssign: boolean
  stage: WorkStage
  selectedSessionId: string | null
  onToggleProject: (repoId: string) => void
  onOpenAssignModal: (repoId: string) => void
  onOpenProjectGroup: (repoId: string, repoName: string, group: "sessions" | "issues" | "pulls") => void
  onOpenProjectSession: (repoId: string, repoName: string, item: WorkProjectItemsResponse["sessions"][number]) => void
  onOpenProjectIssue: (repoId: string, repoName: string, item: WorkProjectItemsResponse["issues"][number]) => void
  onOpenProjectPr: (repoId: string, repoName: string, item: WorkProjectItemsResponse["pulls"][number]) => void
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: proj.repoId })
  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
  }
  const totalBadge = proj.openIssueCount + proj.openPrCount + proj.activeSessionCount

  return (
    <li
      ref={setNodeRef}
      style={style}
      className={clsx(isDragging && "relative z-20 rounded-lg bg-surface/95 shadow-md ring-1 ring-blue-500/40")}
    >
      <div className="group flex items-center gap-0.5 rounded-lg pr-1 transition-colors hover:bg-elevated/70">
        <button
          type="button"
          {...attributes}
          {...listeners}
          title="拖拽调整项目顺序"
          aria-label={`拖拽调整 ${shortRepo(proj.repoName)} 的顺序`}
          className="flex h-6 w-4 shrink-0 cursor-grab items-center justify-center text-fg-5 opacity-0 transition-opacity hover:text-fg-2 focus:opacity-100 group-hover:opacity-100 active:cursor-grabbing"
        >
          <GripVertical className="h-3 w-3" />
        </button>
        <button
          type="button"
          onClick={() => onToggleProject(proj.repoId)}
          className="flex min-w-0 flex-1 items-center gap-1.5 py-1.5 pr-1 text-left text-xs text-fg-2 transition-colors hover:text-fg"
        >
          {isExpanded ? (
            <ChevronDown className="h-3 w-3 shrink-0 text-fg-5" />
          ) : (
            <ChevronRight className="h-3 w-3 shrink-0 text-fg-5" />
          )}
          <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-fg-4" />
          <span className="min-w-0 flex-1 truncate font-medium" title={proj.repoName}>
            {shortRepo(proj.repoName)}
          </span>
          <PeerBadge peerName={proj.peerName} isLocal={proj.isLocal} />
          {proj.runningCount > 0 && (
            <span
              title={`${proj.runningCount} 个任务运行中`}
              className="inline-flex shrink-0 items-center gap-1 rounded bg-blue-500/15 px-1 py-0.5 font-mono text-[10px] text-blue-400"
            >
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-blue-400" />
              {proj.runningCount}
            </span>
          )}
          {totalBadge > 0 && (
            <span className="shrink-0 font-mono text-[10px] tabular-nums text-fg-5">{totalBadge}</span>
          )}
        </button>
        {canAssign && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              onOpenAssignModal(proj.repoId)
            }}
            title={`给 ${shortRepo(proj.repoName)} 派发新任务`}
            aria-label={`给 ${shortRepo(proj.repoName)} 派发新任务`}
            className="hidden h-5 w-5 shrink-0 items-center justify-center rounded text-fg-4 transition-colors hover:bg-blue-500/15 hover:text-accent group-hover:flex"
          >
            <Plus className="h-3 w-3" />
          </button>
        )}
      </div>

      {isExpanded && (
        <div className="ml-5 mt-0.5 space-y-2 border-l border-line/80 pl-2 pb-1.5">
          {loadingProj && !details ? (
            <div className="flex items-center gap-1.5 px-2 py-2 text-[11px] text-fg-5">
              <Loader2 className="h-3 w-3 animate-spin" />
              <span>加载项目动态…</span>
            </div>
          ) : (
            <>
              <div>
                <button
                  type="button"
                  onClick={() => onOpenProjectGroup(proj.repoId, proj.repoName, "sessions")}
                  className="flex w-full items-center gap-1.5 rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-fg-4 transition-colors hover:bg-elevated/60 hover:text-fg-2"
                >
                  <MessageSquare className="h-2.5 w-2.5 text-blue-400" />
                  <span>会话</span>
                  <span className="ml-auto font-mono tabular-nums text-fg-5">
                    {details?.sessionsTotal ?? proj.activeSessionCount}
                  </span>
                </button>
                {details && details.sessions.length > 0 ? (
                  <ul className="mt-0.5 space-y-0.5">
                    {details.sessions.map((s) => {
                      const active =
                        (stage.kind === "session" && stage.sessionId === s.id) ||
                        (stage.kind === "inbox" && selectedSessionId === s.id)
                      const isBusy = s.liveStatus === "busy" || s.liveStatus === "retry"
                      return (
                        <li key={s.id}>
                          <button
                            type="button"
                            onClick={() => onOpenProjectSession(proj.repoId, proj.repoName, s)}
                            className={clsx(
                              "flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-[11px] transition-colors",
                              active
                                ? "bg-blue-500/12 font-medium text-accent"
                                : "text-fg-3 hover:bg-elevated/60 hover:text-fg",
                            )}
                          >
                            <span
                              className={clsx(
                                "h-1.5 w-1.5 shrink-0 rounded-full",
                                isBusy ? "animate-pulse bg-blue-400" : s.completedAt ? "bg-fg-5" : "bg-emerald-400",
                              )}
                            />
                            <span className="min-w-0 flex-1 truncate">{s.title}</span>
                          </button>
                        </li>
                      )
                    })}
                  </ul>
                ) : (
                  <p className="px-1.5 py-0.5 text-[10px] text-fg-5">暂无会话</p>
                )}
              </div>

              <div>
                <button
                  type="button"
                  onClick={() => onOpenProjectGroup(proj.repoId, proj.repoName, "issues")}
                  className="flex w-full items-center gap-1.5 rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-fg-4 transition-colors hover:bg-elevated/60 hover:text-fg-2"
                >
                  <CircleDot className="h-2.5 w-2.5 text-emerald-400" />
                  <span>Issues</span>
                  <span className="ml-auto font-mono tabular-nums text-fg-5">
                    {details?.issuesTotal ?? proj.openIssueCount}
                  </span>
                </button>
                {details && details.issues.length > 0 ? (
                  <ul className="mt-0.5 space-y-0.5">
                    {details.issues.map((iss) => {
                      const active = stage.kind === "issue" && stage.issueId === iss.id
                      return (
                        <li key={iss.id}>
                          <button
                            type="button"
                            onClick={() => onOpenProjectIssue(proj.repoId, proj.repoName, iss)}
                            className={clsx(
                              "flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-[11px] transition-colors",
                              active
                                ? "bg-blue-500/12 font-medium text-accent"
                                : "text-fg-3 hover:bg-elevated/60 hover:text-fg",
                            )}
                          >
                            <span className="shrink-0 font-mono text-[10px] text-emerald-400/90">#{iss.number}</span>
                            <span className="min-w-0 flex-1 truncate">{iss.title}</span>
                          </button>
                        </li>
                      )
                    })}
                  </ul>
                ) : (
                  <p className="px-1.5 py-0.5 text-[10px] text-fg-5">暂无开放 Issue</p>
                )}
              </div>

              <div>
                <button
                  type="button"
                  onClick={() => onOpenProjectGroup(proj.repoId, proj.repoName, "pulls")}
                  className="flex w-full items-center gap-1.5 rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-fg-4 transition-colors hover:bg-elevated/60 hover:text-fg-2"
                >
                  <GitPullRequest className="h-2.5 w-2.5 text-purple-400" />
                  <span>PRs</span>
                  <span className="ml-auto font-mono tabular-nums text-fg-5">
                    {details?.pullsTotal ?? proj.openPrCount}
                  </span>
                </button>
                {details && details.pulls.length > 0 ? (
                  <ul className="mt-0.5 space-y-0.5">
                    {details.pulls.map((pr) => {
                      const active = stage.kind === "pr" && stage.prId === pr.id
                      return (
                        <li key={pr.id}>
                          <button
                            type="button"
                            onClick={() => onOpenProjectPr(proj.repoId, proj.repoName, pr)}
                            className={clsx(
                              "flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-[11px] transition-colors",
                              active
                                ? "bg-blue-500/12 font-medium text-accent"
                                : "text-fg-3 hover:bg-elevated/60 hover:text-fg",
                            )}
                          >
                            <span
                              className={clsx(
                                "shrink-0 font-mono text-[10px]",
                                pr.mergeable === "false" ? "text-red-400" : "text-purple-400/90",
                              )}
                            >
                              #{pr.number}
                            </span>
                            <span className="min-w-0 flex-1 truncate">{pr.title}</span>
                          </button>
                        </li>
                      )
                    })}
                  </ul>
                ) : (
                  <p className="px-1.5 py-0.5 text-[10px] text-fg-5">暂无开放 PR</p>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </li>
  )
}

export interface WorkSidebarProps {
  className?: string
  repos: Repo[]
  collaborators: CustomAgent[]
  inboxItems: InboxItem[]
  inboxCounts: { inbox: number; unread: number; running: number; snoozed: number; archived: number }
  inboxBucket: InboxBucket
  agentFilter: string | null
  sourceFilter: InboxSource[] | null
  inboxLoading: boolean
  inboxLoaded: boolean
  overview: WorkOverviewResponse | null
  projectOrder: string[]
  expandedProjects: Record<string, boolean>
  projectItems: Record<string, WorkProjectItemsResponse>
  projectLoading: Record<string, boolean>
  stage: WorkStage
  selectedSessionId: string | null
  onChangeBucket: (bucket: InboxBucket) => void
  onChangeAgentFilter: (agent: string | null) => void
  onChangeSourceFilter: (sources: InboxSource[] | null) => void
  onToggleSourceFilter: (source: InboxSource) => void
  onMarkAllRead: () => void
  onRefreshAll: () => void
  onOpenAssignModal: (defaultRepoId?: string | null) => void
  onSelectInboxItem: (item: InboxItem) => void
  onSelectView: (viewId: WorkViewId) => void
  onToggleProject: (repoId: string) => void
  onReorderProjects: (orderedRepoIds: string[]) => void
  onOpenProjectGroup: (repoId: string, repoName: string, group: "sessions" | "issues" | "pulls") => void
  onOpenProjectSession: (repoId: string, repoName: string, item: WorkProjectItemsResponse["sessions"][number]) => void
  onOpenProjectIssue: (repoId: string, repoName: string, item: WorkProjectItemsResponse["issues"][number]) => void
  onOpenProjectPr: (repoId: string, repoName: string, item: WorkProjectItemsResponse["pulls"][number]) => void
}

export function WorkSidebar({
  className,
  repos,
  collaborators,
  inboxItems,
  inboxCounts,
  inboxBucket,
  agentFilter,
  sourceFilter,
  inboxLoading,
  inboxLoaded,
  overview,
  projectOrder,
  expandedProjects,
  projectItems,
  projectLoading,
  stage,
  selectedSessionId,
  onChangeBucket,
  onChangeAgentFilter,
  onChangeSourceFilter,
  onToggleSourceFilter,
  onMarkAllRead,
  onRefreshAll,
  onOpenAssignModal,
  onSelectInboxItem,
  onSelectView,
  onToggleProject,
  onReorderProjects,
  onOpenProjectGroup,
  onOpenProjectSession,
  onOpenProjectIssue,
  onOpenProjectPr,
}: WorkSidebarProps) {
  const [inboxSectionOpen, setInboxSectionOpen] = useState(true)
  const [inboxExpandedAll, setInboxExpandedAll] = useState(false)
  const [viewsSectionOpen, setViewsSectionOpen] = useState(true)
  const [projectsSectionOpen, setProjectsSectionOpen] = useState(true)
  const [filterOpen, setFilterOpen] = useState(false)
  const filterRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!filterOpen) return
    const handler = (e: MouseEvent) => {
      if (filterRef.current && !filterRef.current.contains(e.target as Node)) {
        setFilterOpen(false)
      }
    }
    document.addEventListener("mousedown", handler)
    return () => document.removeEventListener("mousedown", handler)
  }, [filterOpen])

  const visibleInboxItems = useMemo(
    () => (inboxExpandedAll ? inboxItems : inboxItems.slice(0, INBOX_COLLAPSED_LIMIT)),
    [inboxExpandedAll, inboxItems],
  )
  const hiddenInboxCount = Math.max(0, inboxItems.length - visibleInboxItems.length)

  const projects = useMemo(() => {
    const raw: WorkProjectSummary[] =
      overview?.projects && overview.projects.length > 0
        ? overview.projects
        : repos.map((r) => ({
            repoId: r.id,
            repoName: r.name,
            localPath: r.localPath,
            branch: r.branch ?? null,
            runningCount: 0,
            activeSessionCount: 0,
            openIssueCount: 0,
            openPrCount: 0,
          }))
    return applyProjectOrder(raw, projectOrder)
  }, [overview?.projects, repos, projectOrder])

  const projectIds = useMemo(() => projects.map((p) => p.repoId), [projects])

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  )

  const handleProjectDragEnd = (event: DragEndEvent) => {
    const { active, over } = event
    if (!over || active.id === over.id) return
    const oldIndex = projectIds.indexOf(String(active.id))
    const newIndex = projectIds.indexOf(String(over.id))
    if (oldIndex < 0 || newIndex < 0) return
    const nextOrder = arrayMove(projectIds, oldIndex, newIndex)
    onReorderProjects(nextOrder)
  }

  const viewRows: Array<{
    id: WorkViewId
    icon: React.ReactNode
    count: number
    highlight?: "accent" | "warn"
  }> = [
    {
      id: "running",
      icon: (
        <Activity
          className={clsx(
            "h-3.5 w-3.5",
            (overview?.viewCounts.running ?? inboxCounts.running) > 0 ? "text-blue-400" : "text-fg-4",
          )}
        />
      ),
      count: overview?.viewCounts.running ?? inboxCounts.running,
      highlight: (overview?.viewCounts.running ?? inboxCounts.running) > 0 ? "accent" : undefined,
    },
    {
      id: "attention",
      icon: (
        <AlertTriangle
          className={clsx("h-3.5 w-3.5", (overview?.viewCounts.attention ?? 0) > 0 ? "text-amber-400" : "text-fg-4")}
        />
      ),
      count: overview?.viewCounts.attention ?? 0,
      highlight: (overview?.viewCounts.attention ?? 0) > 0 ? "warn" : undefined,
    },
    {
      id: "issues",
      icon: <CircleDot className="h-3.5 w-3.5 text-emerald-400" />,
      count: overview?.viewCounts.issues ?? 0,
    },
    {
      id: "pulls",
      icon: <GitPullRequest className="h-3.5 w-3.5 text-purple-400" />,
      count: overview?.viewCounts.pulls ?? 0,
    },
    {
      id: "recent",
      icon: <Layers className="h-3.5 w-3.5 text-fg-4" />,
      count: overview?.viewCounts.recent ?? 0,
    },
  ]

  const hasActiveFilter = inboxBucket !== "inbox" || agentFilter !== null || sourceFilter !== null
  const currentBucketLabel = BUCKET_OPTIONS.find((b) => b.key === inboxBucket)?.label ?? "待处理"
  const sourceFilterLabel = describeSourceFilter(sourceFilter)
  const activeAgentLabel = useMemo(() => {
    if (!agentFilter) return null
    return collaborators.find((c) => c.id === agentFilter || c.name === agentFilter)?.name ?? agentFilter
  }, [agentFilter, collaborators])
  const activeSources = sourceFilter ?? [...ALL_INBOX_SOURCES]

  const isInboxRowSelected = (item: InboxItem): boolean => {
    if (stage.kind === "inbox") {
      if (stage.itemKey) return stage.itemKey === item.itemKey
      return (item.itemType ?? "session") === "session" && item.sessionId === selectedSessionId
    }
    if (stage.kind === "issue" && stage.inboxItemKey) return stage.inboxItemKey === item.itemKey
    if (stage.kind === "pr" && stage.inboxItemKey) return stage.inboxItemKey === item.itemKey
    return false
  }

  return (
    <aside className={clsx("flex h-full shrink-0 flex-col border-r border-line bg-surface", className)}>
      {/* Top Workbench Header */}
      <PanelHeader
        title="工作台"
        icon={<Inbox className="h-3.5 w-3.5" />}
        badge={inboxCounts.unread > 0 ? <CountBadge count={`${inboxCounts.unread}`} highlight /> : undefined}
        actions={
          <>
            {repos.length > 0 && collaborators.length > 0 && (
              <Button
                variant="primary"
                size="xs"
                onClick={() => onOpenAssignModal(null)}
                title="派发新任务给协作者"
                aria-label="派发新任务"
              >
                <Plus className="h-3 w-3" />
                <span>派活</span>
              </Button>
            )}
            <IconButton
              size="xs"
              onClick={onRefreshAll}
              disabled={inboxLoading}
              title="刷新工作台"
              aria-label="刷新工作台"
            >
              <RefreshCw className={clsx("h-3.5 w-3.5", inboxLoading && "animate-spin")} />
            </IconButton>
          </>
        }
      />

      {/* Scrollable three-section Work Sidebar */}
      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 py-2 space-y-3">
        {/* ── Section 1: 收件箱 ─────────────────────────────────────────── */}
        <section>
          <div className="mb-1 flex items-center gap-1 px-1.5">
            <button
              type="button"
              onClick={() => setInboxSectionOpen((v) => !v)}
              className="flex min-w-0 flex-1 items-center gap-1 text-left text-[11px] font-semibold text-fg-3 transition-colors hover:text-fg"
            >
              {inboxSectionOpen ? (
                <ChevronDown className="h-3 w-3 shrink-0 text-fg-5" />
              ) : (
                <ChevronRight className="h-3 w-3 shrink-0 text-fg-5" />
              )}
              <span>收件箱</span>
              {inboxBucket !== "inbox" && (
                <span className="rounded bg-elevated px-1 py-0.5 text-[10px] font-medium text-fg-4">
                  {currentBucketLabel}
                </span>
              )}
              {inboxCounts.inbox > 0 && inboxBucket === "inbox" && (
                <span className="font-mono text-[10px] tabular-nums text-fg-5">{inboxCounts.inbox}</span>
              )}
            </button>

            <div className="flex items-center gap-0.5">
              {inboxBucket === "inbox" && inboxCounts.unread > 0 && (
                <button
                  type="button"
                  onClick={onMarkAllRead}
                  title="全部标为已读"
                  aria-label="全部标为已读"
                  className="rounded p-1 text-fg-4 transition-colors hover:bg-elevated hover:text-fg"
                >
                  <CheckCheck className="h-3 w-3" />
                </button>
              )}

              <div ref={filterRef} className="relative">
                <button
                  type="button"
                  onClick={() => setFilterOpen((v) => !v)}
                  title="筛选收件箱状态、来源与协作者"
                  aria-label="筛选收件箱"
                  className={clsx(
                    "relative rounded p-1 transition-colors",
                    hasActiveFilter || filterOpen
                      ? "bg-blue-500/12 text-accent"
                      : "text-fg-4 hover:bg-elevated hover:text-fg",
                  )}
                >
                  <SlidersHorizontal className="h-3 w-3" />
                  {hasActiveFilter && (
                    <span className="absolute right-0.5 top-0.5 h-1.5 w-1.5 rounded-full bg-blue-500" />
                  )}
                </button>

                {filterOpen && (
                  <div className="fs-popover absolute right-0 top-full z-40 mt-1.5 w-64 overflow-hidden rounded-xl p-2.5">
                    <div className="mb-1.5 flex items-center gap-1 px-1 text-[10px] font-semibold uppercase tracking-wider text-fg-5">
                      <Filter className="h-3 w-3" />
                      收件箱分类
                    </div>
                    <div className="grid grid-cols-2 gap-1">
                      {BUCKET_OPTIONS.map((b) => {
                        const cnt =
                          b.key === "inbox"
                            ? inboxCounts.inbox
                            : b.key === "running"
                              ? inboxCounts.running
                              : b.key === "snoozed"
                                ? inboxCounts.snoozed
                                : inboxCounts.archived
                        const active = inboxBucket === b.key
                        return (
                          <button
                            key={b.key}
                            type="button"
                            onClick={() => {
                              onChangeBucket(b.key)
                              setFilterOpen(false)
                            }}
                            className={clsx(
                              "flex items-center justify-between rounded-lg px-2 py-1.5 text-xs transition-colors",
                              active ? "bg-blue-500/12 font-medium text-accent" : "text-fg-2 hover:bg-elevated",
                            )}
                          >
                            <span>{b.label}</span>
                            <span className="font-mono text-[10px] tabular-nums text-fg-4">{cnt}</span>
                          </button>
                        )
                      })}
                    </div>

                    <div className="my-2 border-t border-line" />
                    <div className="mb-1.5 flex items-center justify-between px-1">
                      <span className="text-[10px] font-semibold uppercase tracking-wider text-fg-5">按来源筛选</span>
                      {sourceFilter !== null && (
                        <button
                          type="button"
                          onClick={() => onChangeSourceFilter(null)}
                          className="text-[10px] font-medium text-accent hover:underline"
                        >
                          重置
                        </button>
                      )}
                    </div>

                    {/* Quick presets */}
                    <div className="mb-1.5 grid grid-cols-3 gap-1">
                      <button
                        type="button"
                        onClick={() => onChangeSourceFilter(null)}
                        className={clsx(
                          "rounded-md px-1.5 py-1 text-[11px] transition-colors",
                          sourceFilter === null
                            ? "bg-blue-500/12 font-medium text-accent"
                            : "bg-base text-fg-3 hover:bg-elevated hover:text-fg",
                        )}
                      >
                        全部
                      </button>
                      <button
                        type="button"
                        onClick={() => onChangeSourceFilter(HIDE_SCHEDULED_SOURCES)}
                        className={clsx(
                          "rounded-md px-1.5 py-1 text-[11px] transition-colors",
                          isSameSources(sourceFilter, HIDE_SCHEDULED_SOURCES)
                            ? "bg-blue-500/12 font-medium text-accent"
                            : "bg-base text-fg-3 hover:bg-elevated hover:text-fg",
                        )}
                      >
                        隐藏定时
                      </button>
                      <button
                        type="button"
                        onClick={() => onChangeSourceFilter(ONLY_SCHEDULED_SOURCES)}
                        className={clsx(
                          "rounded-md px-1.5 py-1 text-[11px] transition-colors",
                          isSameSources(sourceFilter, ONLY_SCHEDULED_SOURCES)
                            ? "bg-blue-500/12 font-medium text-accent"
                            : "bg-base text-fg-3 hover:bg-elevated hover:text-fg",
                        )}
                      >
                        仅定时
                      </button>
                    </div>

                    {/* Fine-grained source toggles */}
                    <div className="grid grid-cols-2 gap-1">
                      {SOURCE_OPTIONS.map((opt) => {
                        const checked = activeSources.includes(opt.key)
                        const isLastChecked = checked && activeSources.length === 1
                        const Icon = opt.icon
                        return (
                          <button
                            key={opt.key}
                            type="button"
                            disabled={isLastChecked}
                            onClick={() => onToggleSourceFilter(opt.key)}
                            title={isLastChecked ? "至少保留一个来源" : `切换显示「${opt.label}」`}
                            className={clsx(
                              "flex items-center gap-1.5 rounded-lg border px-2 py-1 text-left text-[11px] transition-colors",
                              checked
                                ? "border-blue-500/35 bg-blue-500/10 font-medium text-fg"
                                : "border-transparent bg-base text-fg-4 hover:border-line hover:text-fg-2",
                              isLastChecked && "cursor-not-allowed opacity-80",
                            )}
                          >
                            <Icon className={clsx("h-3 w-3 shrink-0", checked ? "text-accent" : "text-fg-5")} />
                            <span className="min-w-0 flex-1 truncate">{opt.label}</span>
                            {checked && <Check className="h-3 w-3 shrink-0 text-accent" />}
                          </button>
                        )
                      })}
                    </div>
                    <p className="mt-1.5 px-1 text-[10px] leading-snug text-fg-5">
                      隐藏的来源不计入未读红点，筛选配置已自动保存。
                    </p>

                    {collaborators.length > 0 && (
                      <>
                        <div className="my-2 border-t border-line" />
                        <div className="mb-1.5 px-1 text-[10px] font-semibold uppercase tracking-wider text-fg-5">
                          按协作者筛选
                        </div>
                        <div className="flex flex-wrap gap-1">
                          <button
                            type="button"
                            onClick={() => {
                              onChangeAgentFilter(null)
                              setFilterOpen(false)
                            }}
                            className={clsx(
                              "rounded-md px-2 py-0.5 text-[11px] transition-colors",
                              agentFilter === null
                                ? "bg-blue-500/12 font-medium text-accent"
                                : "text-fg-3 hover:bg-elevated",
                            )}
                          >
                            全部
                          </button>
                          {collaborators.map((ag) => {
                            const av = agentAvatar(ag.name)
                            const active = agentFilter === ag.id || agentFilter === ag.name
                            return (
                              <button
                                key={ag.id}
                                type="button"
                                onClick={() => {
                                  onChangeAgentFilter(active ? null : ag.id)
                                  setFilterOpen(false)
                                }}
                                className={clsx(
                                  "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] transition-colors",
                                  active
                                    ? "border-blue-500/40 bg-blue-500/12 text-accent"
                                    : "border-transparent bg-base text-fg-3 hover:border-line",
                                )}
                              >
                                <span
                                  className={clsx(
                                    "flex h-3.5 w-3.5 items-center justify-center rounded font-mono text-[8px] font-semibold",
                                    av.bg,
                                    av.text,
                                  )}
                                >
                                  {av.initial}
                                </span>
                                <span className="max-w-[80px] truncate">{ag.name}</span>
                              </button>
                            )
                          })}
                        </div>
                      </>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>

          {inboxSectionOpen && (
            <div>
              {(sourceFilterLabel || activeAgentLabel) && (
                <div className="mb-1.5 flex flex-wrap items-center gap-1 px-1.5">
                  {sourceFilterLabel && (
                    <span className="inline-flex items-center gap-1 rounded-md border border-blue-500/25 bg-blue-500/10 px-1.5 py-0.5 text-[10px] font-medium text-accent">
                      <button
                        type="button"
                        onClick={() => setFilterOpen(true)}
                        className="hover:underline"
                        title="修改来源筛选"
                      >
                        {sourceFilterLabel}
                      </button>
                      <button
                        type="button"
                        onClick={() => onChangeSourceFilter(null)}
                        aria-label="清除来源筛选"
                        title="恢复显示全部来源"
                        className="rounded hover:bg-blue-500/20"
                      >
                        <X className="h-2.5 w-2.5" />
                      </button>
                    </span>
                  )}
                  {activeAgentLabel && (
                    <span className="inline-flex items-center gap-1 rounded-md border border-line bg-elevated px-1.5 py-0.5 text-[10px] font-medium text-fg-2">
                      <span className="max-w-[96px] truncate">{activeAgentLabel}</span>
                      <button
                        type="button"
                        onClick={() => onChangeAgentFilter(null)}
                        aria-label="清除协作者筛选"
                        title="显示全部协作者"
                        className="rounded hover:bg-base"
                      >
                        <X className="h-2.5 w-2.5" />
                      </button>
                    </span>
                  )}
                </div>
              )}

              {inboxLoading && !inboxLoaded ? (
                <div className="flex items-center justify-center py-5">
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-fg-4" />
                </div>
              ) : inboxItems.length === 0 ? (
                <div className="rounded-lg border border-dashed border-line/70 px-3 py-3 text-center">
                  <p className="text-[11px] font-medium text-fg-4">
                    {sourceFilter !== null || agentFilter !== null
                      ? "当前筛选条件下暂无动态"
                      : inboxBucket === "inbox"
                        ? "收件箱已清空"
                        : inboxBucket === "running"
                          ? "暂无运行中任务"
                          : inboxBucket === "snoozed"
                            ? "暂无延后提醒"
                            : "暂无已归档动态"}
                  </p>
                  {(sourceFilter !== null || agentFilter !== null) && (
                    <button
                      type="button"
                      onClick={() => {
                        onChangeSourceFilter(null)
                        onChangeAgentFilter(null)
                      }}
                      className="mt-1.5 text-[11px] font-medium text-accent hover:underline"
                    >
                      重置筛选
                    </button>
                  )}
                </div>
              ) : (
                <>
                  <ul className="space-y-0.5">
                    {visibleInboxItems.map((item) => (
                      <SidebarInboxRow
                        key={item.itemKey}
                        item={item}
                        selected={isInboxRowSelected(item)}
                        onSelect={() => onSelectInboxItem(item)}
                      />
                    ))}
                  </ul>
                  {(hiddenInboxCount > 0 || (inboxExpandedAll && inboxItems.length > INBOX_COLLAPSED_LIMIT)) && (
                    <button
                      type="button"
                      onClick={() => setInboxExpandedAll((v) => !v)}
                      className="mt-1 flex w-full items-center gap-1.5 rounded-md px-2.5 py-1 text-[11px] text-fg-4 transition-colors hover:bg-elevated/60 hover:text-fg-2"
                    >
                      {inboxExpandedAll ? (
                        <>
                          <ChevronDown className="h-3 w-3" />
                          <span>收起列表</span>
                        </>
                      ) : (
                        <>
                          <ChevronRight className="h-3 w-3" />
                          <span>再显示 {hiddenInboxCount} 项…</span>
                        </>
                      )}
                    </button>
                  )}
                </>
              )}
            </div>
          )}
        </section>

        <div className="mx-1.5 border-t border-line/70" />

        {/* ── Section 2: 视图 (Cross-repo Views) ────────────────────────── */}
        <section>
          <div className="mb-1 flex items-center px-1.5">
            <button
              type="button"
              onClick={() => setViewsSectionOpen((v) => !v)}
              className="flex min-w-0 flex-1 items-center gap-1 text-left text-[11px] font-semibold text-fg-3 transition-colors hover:text-fg"
            >
              {viewsSectionOpen ? (
                <ChevronDown className="h-3 w-3 shrink-0 text-fg-5" />
              ) : (
                <ChevronRight className="h-3 w-3 shrink-0 text-fg-5" />
              )}
              <span>视图</span>
            </button>
          </div>

          {viewsSectionOpen && (
            <ul className="space-y-0.5">
              {viewRows.map((v) => {
                const active = stage.kind === "view" && stage.viewId === v.id && !stage.repoId
                return (
                  <li key={v.id}>
                    <button
                      type="button"
                      onClick={() => onSelectView(v.id)}
                      className={clsx(
                        "relative flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors",
                        active ? "bg-blue-500/12 font-medium text-fg" : "text-fg-2 hover:bg-elevated/70 hover:text-fg",
                      )}
                    >
                      <ActiveIndicator active={active} />
                      <span className="shrink-0">{v.icon}</span>
                      <span className="min-w-0 flex-1 truncate">{WORK_VIEW_LABELS[v.id]}</span>
                      {v.count > 0 && (
                        <span
                          className={clsx(
                            "shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] tabular-nums",
                            v.highlight === "accent"
                              ? "bg-blue-500/15 font-semibold text-blue-400"
                              : v.highlight === "warn"
                                ? "bg-amber-500/15 font-semibold text-amber-400"
                                : "text-fg-4",
                          )}
                        >
                          {v.count}
                        </span>
                      )}
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </section>

        <div className="mx-1.5 border-t border-line/70" />

        {/* ── Section 3: 项目 (Repositories with grouped sub-sections) ──── */}
        <section>
          <div className="mb-1 flex items-center px-1.5">
            <button
              type="button"
              onClick={() => setProjectsSectionOpen((v) => !v)}
              className="flex min-w-0 flex-1 items-center gap-1 text-left text-[11px] font-semibold text-fg-3 transition-colors hover:text-fg"
            >
              {projectsSectionOpen ? (
                <ChevronDown className="h-3 w-3 shrink-0 text-fg-5" />
              ) : (
                <ChevronRight className="h-3 w-3 shrink-0 text-fg-5" />
              )}
              <span>项目</span>
              <span className="font-mono text-[10px] tabular-nums text-fg-5">{projects.length}</span>
            </button>
          </div>

          {projectsSectionOpen &&
            (projects.length === 0 ? (
              <ul className="space-y-0.5">
                <li className="px-2.5 py-2 text-[11px] text-fg-5">暂无已注册仓库</li>
              </ul>
            ) : (
              <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleProjectDragEnd}>
                <SortableContext items={projectIds} strategy={verticalListSortingStrategy}>
                  <ul className="space-y-0.5">
                    {projects.map((proj) => (
                      <SortableProjectItem
                        key={proj.repoId}
                        proj={proj}
                        isExpanded={Boolean(expandedProjects[proj.repoId])}
                        details={projectItems[proj.repoId]}
                        loadingProj={Boolean(projectLoading[proj.repoId])}
                        canAssign={collaborators.length > 0}
                        stage={stage}
                        selectedSessionId={selectedSessionId}
                        onToggleProject={onToggleProject}
                        onOpenAssignModal={(repoId) => onOpenAssignModal(repoId)}
                        onOpenProjectGroup={onOpenProjectGroup}
                        onOpenProjectSession={onOpenProjectSession}
                        onOpenProjectIssue={onOpenProjectIssue}
                        onOpenProjectPr={onOpenProjectPr}
                      />
                    ))}
                  </ul>
                </SortableContext>
              </DndContext>
            ))}
        </section>
      </div>

      {/* Subtle footer shortcut hint */}
      <div className="hidden items-center justify-between border-t border-line/70 px-3 py-1.5 font-mono text-[10px] text-fg-5 md:flex">
        <span>J/K 切换 · E 归档 · H 延后</span>
        <Clock className="h-3 w-3 opacity-60" />
      </div>
    </aside>
  )
}
