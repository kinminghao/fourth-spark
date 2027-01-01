import clsx from "clsx"
import {
  ArrowDownToLine,
  BarChart3,
  Bot,
  Box,
  Brain,
  CalendarClock,
  CheckSquare,
  CircleDot,
  Clock,
  FileCode2,
  FileText,
  GitPullRequest,
  Inbox,
  Kanban,
  Loader2,
  MessageSquare,
  MessageSquareText,
  Moon,
  Play,
  Plus,
  Search,
  Send,
  Settings,
  Sun,
  X,
} from "lucide-react"
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useLocation, useNavigate } from "react-router-dom"
import { usePullRepo } from "../hooks/use-pull-repo"
import type { GlobalSearchResponse } from "../lib/api-client"
import * as api from "../lib/api-client"
import { agentAvatar } from "../lib/constants"
import { isCollaboratorAgent, useCustomAgentStore } from "../stores/custom-agent-store"
import { useInboxStore } from "../stores/inbox-store"
import { useIssueStore } from "../stores/issue-store"
import { usePrStore } from "../stores/pr-store"
import { selectActiveRepoName, useRepoStore } from "../stores/repo-store"
import { useThemeStore } from "../stores/theme-store"
import { useToastStore } from "../stores/toast-store"
import {
  type CommandItem,
  type CommandScope,
  clearRecentVisits,
  filterCommandItems,
  formatMatchSourceLabel,
  loadRecentVisits,
  parsePaletteInput,
  type RecentVisitKind,
  type RecentVisitRecord,
  recordRecentVisit,
  scoreCommandItem,
  splitHighlightSegments,
  toServerSearchScope,
} from "./command-palette-utils"

export type { CommandItem, CommandScope, RecentVisitRecord }
export { filterCommandItems, parsePaletteInput, splitHighlightSegments }

function shortRepo(name: string): string {
  const idx = name.lastIndexOf("/")
  return idx >= 0 ? name.slice(idx + 1) : name
}

function HighlightedText({ text, tokens }: { text: string; tokens: readonly string[] }) {
  const segments = useMemo(() => splitHighlightSegments(text, tokens), [text, tokens])
  if (segments.length === 1 && !segments[0].match) {
    return <>{text}</>
  }
  return (
    <>
      {segments.map((seg, i) =>
        seg.match ? (
          <mark key={`${i}-${seg.text}`} className="rounded-xs bg-brand-tint px-0.5 font-semibold text-selected">
            {seg.text}
          </mark>
        ) : (
          <span key={`${i}-${seg.text}`}>{seg.text}</span>
        ),
      )}
    </>
  )
}

function recentKindIcon(kind: RecentVisitKind): ReactNode {
  switch (kind) {
    case "session":
      return <MessageSquare className="h-3.5 w-3.5 text-status-info-fg" />
    case "issue":
      return <CircleDot className="h-3.5 w-3.5 text-status-success-fg" />
    case "pr":
      return <GitPullRequest className="h-3.5 w-3.5 text-status-running-fg" />
    case "agent":
      return <Bot className="h-3.5 w-3.5 text-status-running-fg" />
    case "repo":
      return <Box className="h-3.5 w-3.5 text-fg-4" />
    case "schedule":
      return <CalendarClock className="h-3.5 w-3.5 text-link" />
    case "memory":
      return <Brain className="h-3.5 w-3.5 text-status-warning-fg" />
    case "fragment":
      return <FileCode2 className="h-3.5 w-3.5 text-status-info-fg" />
  }
}

interface ScopeTabDef {
  id: Exclude<CommandScope, "dev">
  label: string
  hint?: string
}

export interface AssignTaskPrefill {
  agentId?: string | null
  repoId?: string | null
  issueId?: string | null
  instruction?: string
}

const SCOPE_TABS: readonly ScopeTabDef[] = [
  { id: "all", label: "全部" },
  { id: "sessions", label: "会话", hint: "$" },
  { id: "messages", label: "对话", hint: "?" },
  { id: "issues", label: "Issues", hint: "#" },
  { id: "pulls", label: "PRs" },
  { id: "agents", label: "协作者", hint: "@" },
  { id: "schedules", label: "定时任务", hint: "!" },
  { id: "knowledge", label: "记忆·片段" },
  { id: "files", label: "文件", hint: "/" },
  { id: "commands", label: "命令", hint: ">" },
] as const

interface GroupedDisplay {
  group: string
  total?: number
  expandScope?: Exclude<CommandScope, "all" | "dev">
  isRecent?: boolean
  maxScore: number
  entries: Array<{ item: CommandItem; flatIndex: number }>
}

export function CommandPalette({
  open,
  onClose,
  onOpenAssignTask,
}: {
  open: boolean
  onClose: () => void
  onOpenAssignTask: (prefill?: string | null | AssignTaskPrefill) => void
}) {
  const navigate = useNavigate()
  const location = useLocation()
  const repos = useRepoStore((s) => s.repos)
  const activeRepoId = useRepoStore((s) => s.activeRepoId)
  const setActiveRepo = useRepoStore((s) => s.setActiveRepo)
  const repoName = useRepoStore(selectActiveRepoName)
  const agents = useCustomAgentStore((s) => s.agents)
  const inboxItems = useInboxStore((s) => s.items)
  const inboxLoaded = useInboxStore((s) => s.loaded)
  const loadInbox = useInboxStore((s) => s.loadInbox)
  const selectInboxItem = useInboxStore((s) => s.selectItem)
  const issues = useIssueStore((s) => s.issues)
  const pulls = usePrStore((s) => s.pulls)
  const preference = useThemeStore((s) => s.preference)
  const cycleTheme = useThemeStore((s) => s.cycle)
  const addToast = useToastStore((s) => s.addToast)
  const { pull, pullingId } = usePullRepo()
  const pulling = Boolean(pullingId)

  const [query, setQuery] = useState("")
  const [selectedTab, setSelectedTab] = useState<Exclude<CommandScope, "dev">>("all")
  const [repoOnly, setRepoOnly] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)
  const [recentVisits, setRecentVisits] = useState<RecentVisitRecord[]>([])
  const [serverData, setServerData] = useState<GlobalSearchResponse | null>(null)
  const [serverLoading, setServerLoading] = useState(false)
  const [serverFailed, setServerFailed] = useState(false)

  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  const parsedInput = useMemo(() => parsePaletteInput(query), [query])
  const effectiveScope: CommandScope = parsedInput.prefixScope ?? selectedTab
  const cleanQuery = parsedInput.cleanQuery
  const tokens = parsedInput.tokens
  const isSearching = cleanQuery.length > 0
  const needsServer = toServerSearchScope(effectiveScope) !== null && (isSearching || effectiveScope !== "all")

  // Reset state on open
  useEffect(() => {
    if (!open) return
    setQuery("")
    setSelectedTab("all")
    setRepoOnly(false)
    setActiveIndex(0)
    setServerData(null)
    setServerFailed(false)
    setRecentVisits(loadRecentVisits())
    if (!inboxLoaded && repos.length > 0) {
      void loadInbox({ silent: true })
    }
    requestAnimationFrame(() => inputRef.current?.focus())
  }, [open, inboxLoaded, repos.length, loadInbox])

  // Debounced unified server search with AbortController
  useEffect(() => {
    if (!open) return
    const serverScope = toServerSearchScope(effectiveScope)
    if (!serverScope || (!isSearching && effectiveScope === "all")) {
      setServerData(null)
      setServerLoading(false)
      setServerFailed(false)
      return
    }

    const controller = new AbortController()
    const delayMs = isSearching ? 140 : 0
    setServerLoading(true)
    setServerFailed(false)

    const timer = window.setTimeout(() => {
      const limit = effectiveScope === "all" ? 6 : 25
      api
        .globalSearch(
          {
            q: cleanQuery,
            scope: serverScope,
            repoId: repoOnly && activeRepoId ? activeRepoId : undefined,
            limit,
          },
          { signal: controller.signal },
        )
        .then((res) => {
          if (controller.signal.aborted) return
          setServerData(res)
          setServerLoading(false)
        })
        .catch(() => {
          if (controller.signal.aborted) return
          setServerLoading(false)
          setServerFailed(true)
        })
    }, delayMs)

    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [open, cleanQuery, effectiveScope, isSearching, repoOnly, activeRepoId])

  const saveRecent = useCallback((record: Omit<RecentVisitRecord, "ts">) => {
    setRecentVisits(recordRecentVisit(record))
  }, [])

  // Build instant local items
  const localCatalog = useMemo(() => {
    const commands: CommandItem[] = []
    const collaboratorItems: CommandItem[] = []
    const repoItems: CommandItem[] = []
    const fallbackInboxItems: CommandItem[] = []
    const fallbackIssueItems: CommandItem[] = []
    const fallbackPrItems: CommandItem[] = []
    const recentItems: CommandItem[] = []

    const collaborators = agents.filter(isCollaboratorAgent)

    // Recent visits (MRU)
    for (const rec of recentVisits.slice(0, 5)) {
      recentItems.push({
        id: `recent:${rec.id}`,
        group: "最近访问",
        category: "recent",
        label: rec.label,
        subtitle: rec.subtitle,
        badge: rec.badge,
        icon: recentKindIcon(rec.kind),
        onSelect: () => {
          saveRecent({
            id: rec.id,
            kind: rec.kind,
            label: rec.label,
            subtitle: rec.subtitle,
            badge: rec.badge,
            path: rec.path,
            repoId: rec.repoId,
            inboxSessionId: rec.inboxSessionId,
          })
          if (rec.repoId && rec.kind === "repo") {
            setActiveRepo(rec.repoId)
          }
          onClose()
          navigate(rec.path)
          if (rec.inboxSessionId) {
            void selectInboxItem(rec.inboxSessionId)
          }
        },
      })
    }

    // 1. Quick actions
    if (repos.length > 0 && collaborators.length > 0) {
      commands.push({
        id: "action:assign-task",
        group: "快捷操作",
        category: "commands",
        label: "派发新任务给协作者…",
        subtitle: "留在当前页后台启动协作者任务",
        keywords: "assign task dispatch 派活 新建任务 agent",
        badge: "派活",
        icon: <Plus className="h-4 w-4 text-link" />,
        onSelect: () => {
          onClose()
          onOpenAssignTask(null)
        },
      })
    }

    commands.push(
      {
        id: "nav:inbox",
        group: "快捷操作",
        category: "commands",
        label: "前往工作台",
        subtitle: "收件箱动态、跨仓库视图与项目树",
        keywords: "inbox work workbench 工作台 收件箱 待处理",
        icon: <Inbox className="h-4 w-4 text-status-info-fg" />,
        onSelect: () => {
          onClose()
          navigate("/inbox")
        },
      },
      {
        id: "nav:board",
        group: "快捷操作",
        category: "commands",
        label: "前往任务看板",
        subtitle: "跨仓库 Issue · Agent · PR 自动流转看板",
        keywords: "board kanban 看板 任务状态 流转",
        icon: <Kanban className="h-4 w-4 text-link" />,
        onSelect: () => {
          onClose()
          navigate("/board")
        },
      },
      {
        id: "nav:agents",
        group: "快捷操作",
        category: "commands",
        label: "前往 Agents 协作者团队",
        subtitle: "查看全部全局协作者工作台与配置",
        keywords: "agents 协作者 团队",
        icon: <Bot className="h-4 w-4 text-status-running-fg" />,
        onSelect: () => {
          onClose()
          navigate("/agents")
        },
      },
      {
        id: "nav:schedules",
        group: "快捷操作",
        category: "commands",
        label: "前往定时任务",
        subtitle: "管理 Cron 周期与单次定时调度",
        keywords: "schedules cron timer 定时任务 调度",
        icon: <CalendarClock className="h-4 w-4 text-link" />,
        onSelect: () => {
          onClose()
          navigate("/schedules")
        },
      },
    )

    if (repos.length > 0) {
      commands.push(
        {
          id: "nav:issues",
          group: "快捷操作",
          category: "commands",
          label: "研发 · Issues（跨仓库）",
          subtitle: "跨仓库浏览、筛选与指派 Issue",
          keywords: "dev issues 研发 议题 跨仓库",
          icon: <CircleDot className="h-4 w-4 text-status-success-fg" />,
          onSelect: () => {
            onClose()
            navigate("/dev/issues")
          },
        },
        {
          id: "nav:pulls",
          group: "快捷操作",
          category: "commands",
          label: "研发 · Pull Requests（跨仓库）",
          subtitle: "跨仓库审查、合并与指派 PR",
          keywords: "dev pulls pr 合并请求 review 跨仓库",
          icon: <GitPullRequest className="h-4 w-4 text-status-info-fg" />,
          onSelect: () => {
            onClose()
            navigate("/dev/pulls")
          },
        },
      )
    }

    commands.push({
      id: "nav:run",
      group: "快捷操作",
      category: "commands",
      label: repoName ? `运行面板 · ${shortRepo(repoName)}` : "运行面板（跨仓库）",
      subtitle: "跨仓库 Agent 会话工作区",
      keywords: "run workspace 运行面板 对话",
      icon: <Play className="h-4 w-4 text-status-success-fg" />,
      onSelect: () => {
        onClose()
        navigate(activeRepoId ? `/run?repo=${encodeURIComponent(activeRepoId)}` : "/run")
      },
    })

    if (activeRepoId && repoName && !pulling) {
      commands.push({
        id: "action:pull-repo",
        group: "快捷操作",
        category: "commands",
        label: `拉取最新代码 · ${shortRepo(repoName)}`,
        subtitle: "执行 git pull 更新当前仓库",
        keywords: "git pull sync 拉取 同步代码",
        icon: <ArrowDownToLine className="h-4 w-4 text-fg-3" />,
        onSelect: () => {
          onClose()
          void pull(activeRepoId)
        },
      })
    }

    commands.push(
      {
        id: "action:toggle-theme",
        group: "快捷操作",
        category: "commands",
        label: "切换界面主题",
        subtitle: `当前外观：${preference === "system" ? "跟随系统" : preference === "dark" ? "深色" : "浅色"}`,
        keywords: "theme dark light 外观 主题 深色 浅色",
        icon:
          preference === "dark" ? (
            <Sun className="h-4 w-4 text-status-warning-fg" />
          ) : (
            <Moon className="h-4 w-4 text-status-info-fg" />
          ),
        onSelect: () => {
          cycleTheme()
          onClose()
        },
      },
      {
        id: "nav:repos",
        group: "快捷操作",
        category: "commands",
        label: "仓库管理",
        subtitle: "添加或管理本地与远程代码仓库",
        keywords: "repos 仓库",
        icon: <Box className="h-4 w-4 text-fg-4" />,
        onSelect: () => {
          onClose()
          navigate("/repos")
        },
      },
      {
        id: "nav:analytics",
        group: "快捷操作",
        category: "commands",
        label: "数据分析",
        subtitle: "使用统计与研发效率趋势",
        keywords: "analytics 数据 统计 成本",
        icon: <BarChart3 className="h-4 w-4 text-fg-4" />,
        onSelect: () => {
          onClose()
          navigate("/analytics")
        },
      },
      {
        id: "nav:settings",
        group: "快捷操作",
        category: "commands",
        label: "系统设置",
        subtitle: "账号、模型偏好与全局配置",
        keywords: "settings 设置 偏好",
        icon: <Settings className="h-4 w-4 text-fg-4" />,
        onSelect: () => {
          onClose()
          navigate("/settings")
        },
      },
    )

    // 2. Global Collaborators (including systemPrompt & model keywords)
    for (const agent of collaborators) {
      const av = agentAvatar(agent.name)
      const path = `/agents/${encodeURIComponent(agent.id)}`
      const subtitle = agent.description?.trim() || `${agent.runtimeType ?? "默认引擎"} · ${agent.baseAgent}`
      collaboratorItems.push({
        id: `agent:${agent.id}`,
        group: "全局协作者",
        category: "agents",
        label: agent.name,
        subtitle,
        keywords: `agent 协作者 ${agent.baseAgent} ${agent.runtimeType ?? ""} ${agent.model ?? ""} ${agent.systemPrompt ?? ""}`,
        icon: (
          <span
            className={clsx(
              "flex h-5 w-5 items-center justify-center rounded font-mono text-[10px] font-semibold",
              av.bg,
              av.text,
            )}
          >
            {av.initial}
          </span>
        ),
        onSelect: () => {
          saveRecent({
            id: `agent:${agent.id}`,
            kind: "agent",
            label: agent.name,
            subtitle,
            path,
          })
          onClose()
          navigate(path)
        },
        secondaryAction:
          repos.length > 0
            ? {
                label: "派发任务",
                onRun: () => {
                  onClose()
                  onOpenAssignTask({ agentId: agent.id })
                },
              }
            : undefined,
      })
    }

    // 3. Repositories
    for (const repo of repos) {
      if (repoOnly && activeRepoId && repo.id !== activeRepoId) continue
      const isActive = repo.id === activeRepoId
      const devMatch = location.pathname.match(/\/dev\/(issues|pulls)/)
      const path = devMatch
        ? `/dev/${devMatch[1]}?repo=${encodeURIComponent(repo.id)}`
        : `/run?repo=${encodeURIComponent(repo.id)}`
      const subtitle = repo.name !== shortRepo(repo.name) ? repo.name : repo.localPath
      repoItems.push({
        id: `repo:${repo.id}`,
        group: "切换仓库",
        category: "repos",
        label: shortRepo(repo.name),
        subtitle,
        keywords: `repo 仓库 ${repo.name} ${repo.branch ?? ""} ${repo.localPath}`,
        badge: isActive ? "当前" : undefined,
        icon: <Box className={clsx("h-3.5 w-3.5", isActive ? "text-link" : "text-fg-4")} />,
        onSelect: () => {
          setActiveRepo(repo.id)
          saveRecent({
            id: `repo:${repo.id}`,
            kind: "repo",
            label: shortRepo(repo.name),
            subtitle,
            path,
            repoId: repo.id,
          })
          onClose()
          navigate(path)
        },
        secondaryAction: !pulling
          ? {
              label: "拉取代码",
              onRun: () => {
                onClose()
                void pull(repo.id)
              },
            }
          : undefined,
      })
    }

    // 4. Local Inbox / Issues / PRs (used on empty default view or server fallback)
    for (const item of inboxItems.slice(0, 15)) {
      if (repoOnly && activeRepoId && item.repoId !== activeRepoId) continue
      const label = item.sessionTitle?.trim() || "未命名任务"
      const subtitle = `${shortRepo(item.repoName)}${item.customAgentName || item.agent ? ` · ${item.customAgentName ?? item.agent}` : ""}`
      const badge = item.liveStatus === "busy" ? "运行中" : item.readAt === null ? "未读" : undefined
      fallbackInboxItems.push({
        id: `session:${item.sessionId}`,
        group: "收件箱动态",
        category: "sessions",
        label,
        subtitle,
        keywords: `session inbox ${item.repoName} ${item.previewText ?? ""}`,
        badge,
        icon: <Inbox className="h-3.5 w-3.5 text-fg-4" />,
        onSelect: () => {
          saveRecent({
            id: `session:${item.sessionId}`,
            kind: "session",
            label,
            subtitle,
            badge,
            path: "/inbox",
            inboxSessionId: item.sessionId,
          })
          onClose()
          navigate("/inbox")
          void selectInboxItem(item.sessionId)
        },
      })
    }

    const repoNameById = new Map(repos.map((r) => [r.id, r.name]))
    for (const issue of issues.slice(0, 15)) {
      if (repoOnly && activeRepoId && issue.repoId !== activeRepoId) continue
      const rName = issue.repoName ?? repoNameById.get(issue.repoId) ?? repoName
      const label = `#${issue.number} ${issue.title}`
      const subtitle = `${rName ? `${shortRepo(rName)} · ` : ""}${issue.state === "open" ? "开放" : "已关闭"}`
      const path = `/dev/issues?repo=${encodeURIComponent(issue.repoId)}&id=${encodeURIComponent(issue.id)}`
      fallbackIssueItems.push({
        id: `issue:${issue.id}`,
        group: "Issues",
        category: "issues",
        label,
        subtitle,
        keywords: `issue #${issue.number} ${rName ?? ""} ${issue.labels?.map((l) => l.name).join(" ") ?? ""}`,
        icon: (
          <CircleDot
            className={clsx(
              "h-3.5 w-3.5",
              issue.state === "open" ? "text-status-success-fg" : "text-status-running-fg",
            )}
          />
        ),
        onSelect: () => {
          saveRecent({ id: `issue:${issue.id}`, kind: "issue", label, subtitle, path })
          onClose()
          navigate(path)
        },
        secondaryAction:
          collaborators.length > 0
            ? {
                label: "派活处理",
                onRun: () => {
                  onClose()
                  onOpenAssignTask({
                    repoId: issue.repoId,
                    issueId: issue.id,
                    instruction: `请处理 Issue #${issue.number}：${issue.title}`,
                  })
                },
              }
            : undefined,
      })
    }

    for (const pr of pulls.slice(0, 15)) {
      if (repoOnly && activeRepoId && pr.repoId !== activeRepoId) continue
      const rName = pr.repoName ?? repoNameById.get(pr.repoId) ?? repoName
      const label = `#${pr.number} ${pr.title}`
      const subtitle = `${rName ? `${shortRepo(rName)} · ` : ""}${pr.headBranch} → ${pr.baseBranch}`
      const badge = pr.state === "open" ? "Open" : pr.state === "merged" ? "Merged" : "Closed"
      const path = `/dev/pulls?repo=${encodeURIComponent(pr.repoId)}&id=${encodeURIComponent(pr.id)}`
      fallbackPrItems.push({
        id: `pr:${pr.id}`,
        group: "Pull Requests",
        category: "pulls",
        label,
        subtitle,
        keywords: `pr pull #${pr.number} ${rName ?? ""} ${pr.headBranch} ${pr.baseBranch}`,
        badge,
        icon: (
          <GitPullRequest
            className={clsx(
              "h-3.5 w-3.5",
              pr.state === "open"
                ? "text-status-success-fg"
                : pr.state === "merged"
                  ? "text-status-running-fg"
                  : "text-status-error-fg",
            )}
          />
        ),
        onSelect: () => {
          saveRecent({ id: `pr:${pr.id}`, kind: "pr", label, subtitle, badge, path })
          onClose()
          navigate(path)
        },
        secondaryAction:
          collaborators.length > 0
            ? {
                label: "派活审查",
                onRun: () => {
                  onClose()
                  onOpenAssignTask({
                    repoId: pr.repoId,
                    instruction: `请审查 PR #${pr.number}（${pr.headBranch} → ${pr.baseBranch}）：${pr.title}`,
                  })
                },
              }
            : undefined,
      })
    }

    return {
      recentItems,
      commands,
      collaboratorItems,
      repoItems,
      fallbackInboxItems,
      fallbackIssueItems,
      fallbackPrItems,
    }
  }, [
    agents,
    repos,
    activeRepoId,
    repoName,
    repoOnly,
    inboxItems,
    issues,
    pulls,
    recentVisits,
    preference,
    pulling,
    pull,
    cycleTheme,
    setActiveRepo,
    selectInboxItem,
    saveRecent,
    navigate,
    location.pathname,
    onClose,
    onOpenAssignTask,
  ])

  // Map liveStatus from inboxStore for instant badge accuracy on server sessions
  const liveStatusBySessionId = useMemo(() => {
    const map = new Map<string, string>()
    for (const item of inboxItems) {
      if (item.liveStatus) map.set(item.sessionId, item.liveStatus)
    }
    return map
  }, [inboxItems])

  // Convert server search response into CommandItem groups
  const serverGroups = useMemo(() => {
    if (!serverData) return null

    const sessionItems: CommandItem[] = serverData.groups.sessions.items.map((s) => {
      const live = liveStatusBySessionId.get(s.id)
      const isRunning = live === "busy" || live === "retry" || s.eventType === "running"
      const badge = isRunning
        ? "运行中"
        : s.triageStatus === "archived"
          ? "已归档"
          : s.triageStatus === "snoozed"
            ? "已延后"
            : s.readAt === null && s.triageStatus === "inbox"
              ? "未读"
              : undefined
      const subtitleParts = [s.repoName ? shortRepo(s.repoName) : null, s.customAgentName ?? s.agent ?? null].filter(
        Boolean,
      )
      const subtitle = subtitleParts.join(" · ") || undefined
      const path = s.repoId
        ? `/run?repo=${encodeURIComponent(s.repoId)}&session=${encodeURIComponent(s.id)}`
        : `/run?session=${encodeURIComponent(s.id)}`
      return {
        id: `session:${s.id}`,
        group: "历史会话",
        category: "sessions",
        label: s.title || "未命名会话",
        subtitle,
        snippet: s.snippet,
        matchLabel: formatMatchSourceLabel(s.matchSource),
        badge,
        score: s.score,
        icon: <MessageSquare className={clsx("h-3.5 w-3.5", isRunning ? "text-status-running-fg" : "text-fg-4")} />,
        onSelect: () => {
          saveRecent({
            id: `session:${s.id}`,
            kind: "session",
            label: s.title || "未命名会话",
            subtitle,
            badge,
            path,
          })
          onClose()
          navigate(path)
        },
      }
    })

    const hasCollaborators = agents.some(isCollaboratorAgent)

    const messageItems: CommandItem[] = (serverData.groups.messages?.items ?? []).map((msg) => {
      const roleLabel = msg.role === "todo" ? "待办" : msg.role === "user" ? "用户" : "助手"
      const subtitleParts = [msg.repoName ? shortRepo(msg.repoName) : null, msg.agentName ?? null, roleLabel].filter(
        Boolean,
      )
      const subtitle = subtitleParts.join(" · ") || undefined
      const path = msg.repoId
        ? `/run?repo=${encodeURIComponent(msg.repoId)}&session=${encodeURIComponent(msg.sessionId)}`
        : `/run?session=${encodeURIComponent(msg.sessionId)}`
      return {
        id: `msg:${msg.id}`,
        group: "对话与待办",
        category: "messages",
        label: msg.sessionTitle,
        subtitle,
        snippet: msg.snippet,
        matchLabel: formatMatchSourceLabel(msg.matchSource),
        badge: roleLabel,
        score: msg.score,
        icon:
          msg.matchSource === "todo" ? (
            <CheckSquare className="h-3.5 w-3.5 text-status-success-fg" />
          ) : (
            <MessageSquareText className="h-3.5 w-3.5 text-status-info-fg" />
          ),
        onSelect: () => {
          saveRecent({
            id: `session:${msg.sessionId}`,
            kind: "session",
            label: msg.sessionTitle,
            subtitle,
            path,
          })
          onClose()
          navigate(path)
        },
      }
    })

    const issueItems: CommandItem[] = serverData.groups.issues.items.map((issue) => {
      const label = `#${issue.number} ${issue.title}`
      const subtitleParts = [
        shortRepo(issue.repoName),
        issue.state === "open" ? "开放" : "已关闭",
        issue.authorLogin ? `@${issue.authorLogin}` : null,
      ].filter(Boolean)
      const subtitle = subtitleParts.join(" · ")
      const path = `/dev/issues?repo=${encodeURIComponent(issue.repoId)}&id=${encodeURIComponent(issue.id)}`
      return {
        id: `issue:${issue.id}`,
        group: "Issues",
        category: "issues",
        label,
        subtitle,
        snippet: issue.snippet,
        matchLabel: formatMatchSourceLabel(issue.matchSource),
        badge: issue.labels[0]?.name,
        score: issue.score,
        icon: (
          <CircleDot
            className={clsx(
              "h-3.5 w-3.5",
              issue.state === "open" ? "text-status-success-fg" : "text-status-running-fg",
            )}
          />
        ),
        onSelect: () => {
          saveRecent({ id: `issue:${issue.id}`, kind: "issue", label, subtitle, path })
          onClose()
          navigate(path)
        },
        secondaryAction: hasCollaborators
          ? {
              label: "派活处理",
              onRun: () => {
                onClose()
                onOpenAssignTask({
                  repoId: issue.repoId,
                  issueId: issue.id,
                  instruction: `请处理 Issue #${issue.number}：${issue.title}`,
                })
              },
            }
          : undefined,
      }
    })

    const prItems: CommandItem[] = serverData.groups.pulls.items.map((pr) => {
      const label = `#${pr.number} ${pr.title}`
      const subtitle = `${shortRepo(pr.repoName)} · ${pr.headBranch} → ${pr.baseBranch}`
      const badge = pr.draft ? "Draft" : pr.state === "open" ? "Open" : pr.state === "merged" ? "Merged" : "Closed"
      const path = `/dev/pulls?repo=${encodeURIComponent(pr.repoId)}&id=${encodeURIComponent(pr.id)}`
      return {
        id: `pr:${pr.id}`,
        group: "Pull Requests",
        category: "pulls",
        label,
        subtitle,
        snippet: pr.snippet,
        matchLabel: formatMatchSourceLabel(pr.matchSource),
        badge,
        score: pr.score,
        icon: (
          <GitPullRequest
            className={clsx(
              "h-3.5 w-3.5",
              pr.state === "open"
                ? "text-status-success-fg"
                : pr.state === "merged"
                  ? "text-status-running-fg"
                  : "text-status-error-fg",
            )}
          />
        ),
        onSelect: () => {
          saveRecent({ id: `pr:${pr.id}`, kind: "pr", label, subtitle, badge, path })
          onClose()
          navigate(path)
        },
        secondaryAction: hasCollaborators
          ? {
              label: "派活审查",
              onRun: () => {
                onClose()
                onOpenAssignTask({
                  repoId: pr.repoId,
                  instruction: `请审查 PR #${pr.number}（${pr.headBranch} → ${pr.baseBranch}）：${pr.title}`,
                })
              },
            }
          : undefined,
      }
    })

    const scheduleItems: CommandItem[] = serverData.groups.schedules.items.map((task) => {
      const subtitleParts = [
        shortRepo(task.repoName),
        task.customAgentName ?? null,
        task.cronExpr ?? (task.scheduleType === "once" ? "单次任务" : null),
      ].filter(Boolean)
      const subtitle = subtitleParts.join(" · ")
      const badge = !task.enabled ? "已暂停" : task.lastStatus === "failed" ? "上次失败" : "已启用"
      const path = `/schedules?id=${encodeURIComponent(task.id)}`
      return {
        id: `schedule:${task.id}`,
        group: "定时任务",
        category: "schedules",
        label: task.name,
        subtitle,
        snippet: task.snippet,
        matchLabel: formatMatchSourceLabel(task.matchSource),
        badge,
        score: task.score,
        icon: <CalendarClock className={clsx("h-3.5 w-3.5", task.enabled ? "text-accent" : "text-fg-5")} />,
        onSelect: () => {
          saveRecent({ id: `schedule:${task.id}`, kind: "schedule", label: task.name, subtitle, badge, path })
          onClose()
          navigate(path)
        },
        secondaryAction: {
          label: "立即运行",
          onRun: () => {
            onClose()
            void api
              .triggerScheduledTask(task.id)
              .then(() => addToast(`已触发定时任务：${task.name}`, "success"))
              .catch((err) => addToast(err instanceof Error ? err.message : `触发定时任务失败：${task.name}`, "error"))
          },
        },
      }
    })

    const memoryItems: CommandItem[] = serverData.groups.memories.items.map((mem) => {
      const label = mem.snippet ?? mem.content
      const subtitle = `${mem.customAgentName} · ${mem.category}`
      const path = `/agents/${encodeURIComponent(mem.customAgentId)}?tab=memory&memoryId=${encodeURIComponent(mem.id)}`
      return {
        id: `memory:${mem.id}`,
        group: "协作者记忆",
        category: "knowledge",
        label,
        subtitle,
        badge: mem.category,
        score: mem.score,
        icon: <Brain className="h-3.5 w-3.5 text-status-warning-fg" />,
        onSelect: () => {
          saveRecent({ id: `memory:${mem.id}`, kind: "memory", label, subtitle, badge: mem.category, path })
          onClose()
          navigate(path)
        },
      }
    })

    const fragmentItems: CommandItem[] = serverData.groups.fragments.items.map((frag) => {
      const subtitle = frag.repoName ? shortRepo(frag.repoName) : "全局片段"
      const path = `/agents?section=fragments&fragmentId=${encodeURIComponent(frag.id)}`
      return {
        id: `fragment:${frag.id}`,
        group: "提示词片段",
        category: "knowledge",
        label: frag.name,
        subtitle,
        snippet: frag.snippet,
        matchLabel: formatMatchSourceLabel(frag.matchSource),
        score: frag.score,
        icon: <FileCode2 className="h-3.5 w-3.5 text-status-info-fg" />,
        onSelect: () => {
          saveRecent({ id: `fragment:${frag.id}`, kind: "fragment", label: frag.name, subtitle, path })
          onClose()
          navigate(path)
        },
      }
    })

    const fileItems: CommandItem[] = (serverData.groups.files?.items ?? []).map((file) => {
      const subtitle = file.directory ? `${shortRepo(file.repoName)} · ${file.directory}` : shortRepo(file.repoName)
      return {
        id: `file:${file.id}`,
        group: "代码文件",
        category: "files",
        label: file.filename,
        subtitle,
        badge: "复制路径",
        score: file.score,
        icon: <FileText className="h-3.5 w-3.5 text-fg-4" />,
        onSelect: () => {
          onClose()
          if (typeof navigator !== "undefined" && navigator.clipboard) {
            void navigator.clipboard
              .writeText(file.path)
              .then(() => addToast(`已复制路径：${file.path}`, "success"))
              .catch(() => addToast(file.path, "info"))
          } else {
            addToast(file.path, "info")
          }
        },
        secondaryAction: hasCollaborators
          ? {
              label: "派活查看",
              onRun: () => {
                onClose()
                onOpenAssignTask({
                  repoId: file.repoId,
                  instruction: `请查看文件 \`${file.path}\`：`,
                })
              },
            }
          : undefined,
      }
    })

    return {
      sessions: { items: sessionItems, total: serverData.groups.sessions.total },
      messages: { items: messageItems, total: serverData.groups.messages?.total ?? 0 },
      issues: { items: issueItems, total: serverData.groups.issues.total },
      pulls: { items: prItems, total: serverData.groups.pulls.total },
      schedules: { items: scheduleItems, total: serverData.groups.schedules.total },
      memories: { items: memoryItems, total: serverData.groups.memories.total },
      fragments: { items: fragmentItems, total: serverData.groups.fragments.total },
      files: { items: fileItems, total: serverData.groups.files?.total ?? 0 },
    }
  }, [serverData, liveStatusBySessionId, agents, saveRecent, onClose, navigate, onOpenAssignTask, addToast])

  // Compose final grouped display with dynamic score-based ordering when searching
  const { grouped, flatItems } = useMemo(() => {
    const rawGroups: Array<{
      group: string
      items: CommandItem[]
      total?: number
      expandScope?: Exclude<CommandScope, "all" | "dev">
      isRecent?: boolean
    }> = []

    const filterLocal = (items: CommandItem[], limit?: number): CommandItem[] => {
      if (tokens.length === 0) return limit ? items.slice(0, limit) : items
      const matched: Array<{ item: CommandItem; score: number; idx: number }> = []
      items.forEach((item, idx) => {
        const s = scoreCommandItem(item, tokens)
        if (s !== null) matched.push({ item: { ...item, score: s }, score: s, idx })
      })
      matched.sort((a, b) => b.score - a.score || a.idx - b.idx)
      const list = matched.map((m) => m.item)
      return limit ? list.slice(0, limit) : list
    }

    const useLocalFallback = !serverGroups && (serverFailed || (!isSearching && effectiveScope === "all"))

    // 1. Recent visits (only on empty default "all" view)
    if (!isSearching && effectiveScope === "all" && localCatalog.recentItems.length > 0) {
      rawGroups.push({
        group: "最近访问",
        items: localCatalog.recentItems,
        isRecent: true,
      })
    }

    // 2. Quick actions
    if (effectiveScope === "all" || effectiveScope === "commands") {
      const cmdLimit = !isSearching && effectiveScope === "all" ? 6 : undefined
      const items = filterLocal(localCatalog.commands, cmdLimit)
      if (items.length > 0) {
        rawGroups.push({
          group: "快捷操作",
          items,
          expandScope: effectiveScope === "all" ? "commands" : undefined,
        })
      }
    }

    // 3. Global Collaborators
    if (effectiveScope === "all" || effectiveScope === "agents") {
      const agentLimit = !isSearching && effectiveScope === "all" ? 5 : undefined
      const items = filterLocal(localCatalog.collaboratorItems, agentLimit)
      if (items.length > 0) {
        rawGroups.push({
          group: "全局协作者",
          items,
          expandScope: effectiveScope === "all" ? "agents" : undefined,
        })
      }
    }

    // 4. Repositories (in "all" mode)
    if (effectiveScope === "all") {
      const repoLimit = !isSearching ? 5 : 8
      const items = filterLocal(localCatalog.repoItems, repoLimit)
      if (items.length > 0) {
        rawGroups.push({ group: "切换仓库", items })
      }
    }

    // 5. Sessions (server-backed when searching or scoped, local inbox on empty default view / fallback)
    if (effectiveScope === "all" || effectiveScope === "sessions") {
      if (serverGroups) {
        if (serverGroups.sessions.items.length > 0) {
          rawGroups.push({
            group: "历史会话",
            items: serverGroups.sessions.items,
            total: serverGroups.sessions.total,
            expandScope: effectiveScope === "all" ? "sessions" : undefined,
          })
        }
      } else if (useLocalFallback) {
        const items = filterLocal(localCatalog.fallbackInboxItems, !isSearching && effectiveScope === "all" ? 5 : 15)
        if (items.length > 0) {
          rawGroups.push({ group: "收件箱动态", items })
        }
      }
    }

    // 6. Issues
    if (effectiveScope === "all" || effectiveScope === "issues" || effectiveScope === "dev") {
      if (serverGroups) {
        if (serverGroups.issues.items.length > 0) {
          rawGroups.push({
            group: "Issues",
            items: serverGroups.issues.items,
            total: serverGroups.issues.total,
            expandScope: effectiveScope === "all" ? "issues" : undefined,
          })
        }
      } else if (useLocalFallback) {
        const items = filterLocal(localCatalog.fallbackIssueItems, !isSearching && effectiveScope === "all" ? 5 : 15)
        if (items.length > 0) {
          rawGroups.push({ group: "Issues", items })
        }
      }
    }

    // 7. Pull Requests
    if (effectiveScope === "all" || effectiveScope === "pulls" || effectiveScope === "dev") {
      if (serverGroups) {
        if (serverGroups.pulls.items.length > 0) {
          rawGroups.push({
            group: "Pull Requests",
            items: serverGroups.pulls.items,
            total: serverGroups.pulls.total,
            expandScope: effectiveScope === "all" ? "pulls" : undefined,
          })
        }
      } else if (useLocalFallback) {
        const items = filterLocal(localCatalog.fallbackPrItems, !isSearching && effectiveScope === "all" ? 5 : 15)
        if (items.length > 0) {
          rawGroups.push({ group: "Pull Requests", items })
        }
      }
    }

    // 8. Scheduled Tasks
    if (effectiveScope === "all" || effectiveScope === "schedules") {
      if (serverGroups && serverGroups.schedules.items.length > 0) {
        rawGroups.push({
          group: "定时任务",
          items: serverGroups.schedules.items,
          total: serverGroups.schedules.total,
          expandScope: effectiveScope === "all" ? "schedules" : undefined,
        })
      }
    }

    // 9. Agent Memories
    if (effectiveScope === "all" || effectiveScope === "knowledge" || effectiveScope === "agents") {
      if (serverGroups && serverGroups.memories.items.length > 0) {
        rawGroups.push({
          group: "协作者记忆",
          items: serverGroups.memories.items,
          total: serverGroups.memories.total,
          expandScope: effectiveScope === "all" ? "knowledge" : undefined,
        })
      }
    }

    // 10. Prompt Fragments
    if (effectiveScope === "all" || effectiveScope === "knowledge") {
      if (serverGroups && serverGroups.fragments.items.length > 0) {
        rawGroups.push({
          group: "提示词片段",
          items: serverGroups.fragments.items,
          total: serverGroups.fragments.total,
          expandScope: effectiveScope === "all" ? "knowledge" : undefined,
        })
      }
    }

    // 11. Conversation Full-Text & Todos
    if (effectiveScope === "all" || effectiveScope === "messages") {
      if (serverGroups && serverGroups.messages.items.length > 0) {
        rawGroups.push({
          group: "对话与待办",
          items: serverGroups.messages.items,
          total: serverGroups.messages.total,
          expandScope: effectiveScope === "all" ? "messages" : undefined,
        })
      }
    }

    // 12. Local Repo Files
    if (effectiveScope === "all" || effectiveScope === "files") {
      if (serverGroups && serverGroups.files.items.length > 0) {
        rawGroups.push({
          group: "代码文件",
          items: serverGroups.files.items,
          total: serverGroups.files.total,
          expandScope: effectiveScope === "all" ? "files" : undefined,
        })
      }
    }

    // Dynamic relevance-based group sorting when searching in "all" mode
    if (isSearching && effectiveScope === "all") {
      rawGroups.sort((a, b) => {
        const maxA = Math.max(...a.items.map((it) => it.score ?? 0))
        const maxB = Math.max(...b.items.map((it) => it.score ?? 0))
        return maxB - maxA
      })
    }

    // Intent fallback: allow dispatching the typed query directly as a task
    const canDispatchFallback =
      isSearching &&
      cleanQuery.length >= 2 &&
      repos.length > 0 &&
      agents.some(isCollaboratorAgent) &&
      (effectiveScope === "all" || rawGroups.length === 0) &&
      !serverLoading

    if (canDispatchFallback) {
      rawGroups.push({
        group: "快速发起",
        items: [
          {
            id: "fallback:assign-task",
            group: "快速发起",
            category: "commands",
            label: `派发新任务：“${cleanQuery}”`,
            subtitle: "打开派活弹窗并自动填入当前输入内容",
            badge: "派活",
            score: -1,
            icon: <Send className="h-3.5 w-3.5 text-link" />,
            onSelect: () => {
              onClose()
              onOpenAssignTask({ instruction: cleanQuery })
            },
          },
        ],
      })
    }

    const flat: CommandItem[] = []
    const built: GroupedDisplay[] = rawGroups.map((g) => {
      const entries = g.items.map((item) => {
        const flatIndex = flat.length
        flat.push(item)
        return { item, flatIndex }
      })
      const maxScore = Math.max(0, ...g.items.map((it) => it.score ?? 0))
      return {
        group: g.group,
        total: g.total,
        expandScope: g.expandScope,
        isRecent: g.isRecent,
        maxScore,
        entries,
      }
    })

    return { grouped: built, flatItems: flat }
  }, [
    effectiveScope,
    isSearching,
    cleanQuery,
    tokens,
    localCatalog,
    serverGroups,
    serverFailed,
    serverLoading,
    repos.length,
    agents,
    onClose,
    onOpenAssignTask,
  ])

  useEffect(() => {
    setActiveIndex(0)
  }, [query, selectedTab, repoOnly])

  useEffect(() => {
    if (activeIndex >= flatItems.length && flatItems.length > 0) {
      setActiveIndex(flatItems.length - 1)
    }
  }, [activeIndex, flatItems.length])

  useEffect(() => {
    if (!open) return
    const activeEl = listRef.current?.querySelector(`[data-cmd-idx="${activeIndex}"]`)
    if (activeEl && "scrollIntoView" in activeEl) {
      activeEl.scrollIntoView({ block: "nearest" })
    }
  }, [open, activeIndex])

  if (!open) return null

  const runSelected = (secondary = false) => {
    const target = flatItems[activeIndex]
    if (!target) return
    if (secondary && target.secondaryAction) {
      target.secondaryAction.onRun()
    } else {
      target.onSelect()
    }
  }

  const activeItem = flatItems[activeIndex]

  const switchToScope = (scope: Exclude<CommandScope, "dev">) => {
    setSelectedTab(scope)
    // Strip active prefix shortcut if user clicks a tab directly
    if (parsedInput.prefixScope) {
      setQuery(cleanQuery)
    }
    requestAnimationFrame(() => inputRef.current?.focus())
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-surface-scrim/55 px-4 pt-[10vh] backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="全局命令面板"
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[74vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-line bg-surface shadow-2xl"
      >
        {/* Search bar */}
        <div className="flex items-center gap-2 border-b border-line px-3.5 py-2.5">
          {serverLoading ? (
            <Loader2 className="h-4 w-4 shrink-0 animate-spin text-link" />
          ) : (
            <Search className="h-4 w-4 shrink-0 text-fg-4" />
          )}
          {parsedInput.prefixLabel && (
            <span className="shrink-0 rounded-md bg-brand-tint px-1.5 py-0.5 font-mono text-[10px] font-medium text-selected">
              {parsedInput.prefixLabel}
            </span>
          )}
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault()
                onClose()
              } else if (e.key === "ArrowDown") {
                e.preventDefault()
                setActiveIndex((prev) => (flatItems.length === 0 ? 0 : (prev + 1) % flatItems.length))
              } else if (e.key === "ArrowUp") {
                e.preventDefault()
                setActiveIndex((prev) =>
                  flatItems.length === 0 ? 0 : (prev - 1 + flatItems.length) % flatItems.length,
                )
              } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault()
                runSelected(e.metaKey || e.ctrlKey)
              }
            }}
            placeholder="全局搜索会话、对话全文、Issue/PR、定时任务、记忆、代码文件或命令…"
            className="min-w-0 flex-1 bg-transparent text-sm text-fg placeholder:text-fg-5 focus:outline-none"
          />
          {query && (
            <button
              type="button"
              onClick={() => {
                setQuery("")
                requestAnimationFrame(() => inputRef.current?.focus())
              }}
              aria-label="清空搜索"
              className="rounded p-1 text-fg-5 hover:bg-elevated hover:text-fg-2"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
          <kbd className="hidden rounded border border-line bg-base px-1.5 py-0.5 font-mono text-[10px] text-fg-5 sm:inline">
            ESC
          </kbd>
        </div>

        {/* Scope tabs & repo toggle */}
        <div className="flex items-center justify-between gap-2 border-b border-line/70 bg-base/40 px-3 py-1.5">
          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto no-scrollbar">
            {SCOPE_TABS.map((tab) => {
              const active =
                effectiveScope === tab.id || (effectiveScope === "dev" && (tab.id === "issues" || tab.id === "pulls"))
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => switchToScope(tab.id)}
                  className={clsx(
                    "inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors",
                    active ? "bg-brand-tint text-selected" : "text-fg-4 hover:bg-elevated/70 hover:text-fg-2",
                  )}
                >
                  <span>{tab.label}</span>
                  {tab.hint && <span className="font-mono text-[9px] opacity-60">{tab.hint}</span>}
                </button>
              )
            })}
          </div>
          {activeRepoId && repoName && (
            <button
              type="button"
              onClick={() => {
                setRepoOnly((prev) => !prev)
                requestAnimationFrame(() => inputRef.current?.focus())
              }}
              title={repoOnly ? "当前仅检索选中仓库，点击切换为跨仓库" : "当前跨仓库检索，点击限定当前仓库"}
              className={clsx(
                "inline-flex shrink-0 items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-[10px] transition-colors",
                repoOnly
                  ? "border-selected/50 bg-brand-tint text-selected"
                  : "border-line bg-surface text-fg-4 hover:text-fg-2",
              )}
            >
              <Box className="h-3 w-3" />
              <span className="max-w-24 truncate">{repoOnly ? shortRepo(repoName) : "全仓库"}</span>
            </button>
          )}
        </div>

        {/* Results */}
        <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
          {flatItems.length === 0 ? (
            <div className="py-12 text-center">
              {serverLoading && needsServer ? (
                <div className="inline-flex items-center gap-2 text-xs text-fg-4">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  <span>正在跨仓库检索…</span>
                </div>
              ) : (
                <>
                  <p className="text-xs font-medium text-fg-3">没有匹配的结果</p>
                  <p className="mt-1 font-mono text-[11px] text-fg-5">
                    试试搜索 #编号、文件名、对话关键词，或用前缀 # / @ / ! / $ / ? / / / &gt;
                  </p>
                </>
              )}
            </div>
          ) : (
            <div className="space-y-3">
              {grouped.map((g) => (
                <div key={g.group}>
                  <div className="flex items-center justify-between px-2 pb-1">
                    <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-fg-5">
                      {g.isRecent && <Clock className="h-3 w-3" />}
                      <span>{g.group}</span>
                      {g.total !== undefined && g.total > 0 && (
                        <span className="font-mono font-normal normal-case text-fg-5/80">({g.total})</span>
                      )}
                    </div>
                    {g.isRecent && (
                      <button
                        type="button"
                        onClick={() => {
                          clearRecentVisits()
                          setRecentVisits([])
                        }}
                        className="text-[10px] text-fg-5 hover:text-fg-3"
                      >
                        清除
                      </button>
                    )}
                    {g.expandScope && g.total !== undefined && g.total > g.entries.length && (
                      <button
                        type="button"
                        onClick={() => {
                          if (g.expandScope) switchToScope(g.expandScope)
                        }}
                        className="font-mono text-[10px] text-link hover:underline"
                      >
                        查看全部 {g.total} 条 →
                      </button>
                    )}
                  </div>
                  <ul className="space-y-0.5">
                    {g.entries.map(({ item, flatIndex }) => {
                      const active = flatIndex === activeIndex
                      return (
                        <li key={item.id}>
                          <div
                            data-cmd-idx={flatIndex}
                            onMouseEnter={() => setActiveIndex(flatIndex)}
                            className={clsx(
                              "group/row flex w-full items-center gap-1.5 rounded-lg pr-2 transition-colors",
                              active ? "bg-brand-tint text-selected" : "text-fg-2 hover:bg-elevated/60",
                            )}
                          >
                            <button
                              type="button"
                              onClick={item.onSelect}
                              className="flex min-w-0 flex-1 items-start gap-2.5 px-2.5 py-2 text-left"
                            >
                              <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center">
                                {item.icon}
                              </span>
                              <div className="min-w-0 flex-1">
                                <div className="truncate text-xs font-medium">
                                  <HighlightedText text={item.label} tokens={tokens} />
                                </div>
                                {item.subtitle && (
                                  <div className="truncate text-[11px] text-fg-5">
                                    <HighlightedText text={item.subtitle} tokens={tokens} />
                                  </div>
                                )}
                                {item.snippet && (
                                  <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-fg-4">
                                    {item.matchLabel && (
                                      <span className="shrink-0 rounded bg-elevated px-1 py-px font-mono text-[9px] text-fg-4">
                                        {item.matchLabel}
                                      </span>
                                    )}
                                    <span className="truncate">
                                      <HighlightedText text={item.snippet} tokens={tokens} />
                                    </span>
                                  </div>
                                )}
                              </div>
                            </button>
                            {item.secondaryAction && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  item.secondaryAction?.onRun()
                                }}
                                title={`${item.secondaryAction.label} (⌘⏎)`}
                                className={clsx(
                                  "shrink-0 rounded-md border px-1.5 py-0.5 font-mono text-[10px] transition-opacity",
                                  active
                                    ? "border-selected/45 bg-surface-canvas text-selected opacity-100 hover:border-selected/75"
                                    : "border-line bg-base text-fg-4 opacity-0 group-hover/row:opacity-100 hover:text-fg",
                                )}
                              >
                                ⌘⏎ {item.secondaryAction.label}
                              </button>
                            )}
                            {item.badge && (
                              <span className="shrink-0 rounded bg-elevated px-1.5 py-0.5 font-mono text-[10px] text-fg-4">
                                {item.badge}
                              </span>
                            )}
                          </div>
                        </li>
                      )
                    })}
                  </ul>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between border-t border-line bg-base/60 px-3.5 py-2 font-mono text-[10px] text-fg-5">
          <span>
            {activeItem?.secondaryAction
              ? `↑↓ 选择 · ⏎ 打开 · ⌘⏎ ${activeItem.secondaryAction.label}`
              : "↑↓ 选择 · ⏎ 打开 · 前缀 # @ ! $ ? / >"}
          </span>
          <div className="flex items-center gap-2.5">
            {serverFailed && <span className="text-status-warning-fg">离线回退模式</span>}
            {serverData && !serverLoading && !serverFailed && <span>{serverData.tookMs}ms</span>}
            <span>⌘K / Ctrl+K</span>
          </div>
        </div>
      </div>
    </div>
  )
}
