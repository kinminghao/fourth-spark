import clsx from "clsx"
import {
  ArrowDownToLine,
  BarChart3,
  Bot,
  Box,
  CalendarClock,
  CircleDot,
  GitPullRequest,
  Inbox,
  Kanban,
  Moon,
  Play,
  Plus,
  Search,
  Settings,
  Sun,
  X,
} from "lucide-react"
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react"
import { useLocation, useNavigate } from "react-router-dom"
import { usePullRepo } from "../hooks/use-pull-repo"
import { agentAvatar } from "../lib/constants"
import { useCustomAgentStore } from "../stores/custom-agent-store"
import { useInboxStore } from "../stores/inbox-store"
import { useIssueStore } from "../stores/issue-store"
import { usePrStore } from "../stores/pr-store"
import { selectActiveRepoName, useRepoStore } from "../stores/repo-store"
import { useThemeStore } from "../stores/theme-store"

export interface CommandItem {
  id: string
  group: string
  label: string
  subtitle?: string
  keywords?: string
  badge?: string
  icon: ReactNode
  onSelect: () => void
}

export function filterCommandItems(items: readonly CommandItem[], rawQuery: string): CommandItem[] {
  const tokens = rawQuery.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return [...items]

  return items.filter((item) => {
    const haystack = `${item.label} ${item.subtitle ?? ""} ${item.keywords ?? ""} ${item.group}`.toLowerCase()
    return tokens.every((token) => haystack.includes(token))
  })
}

function shortRepo(name: string): string {
  const idx = name.lastIndexOf("/")
  return idx >= 0 ? name.slice(idx + 1) : name
}

export function CommandPalette({
  open,
  onClose,
  onOpenAssignTask,
}: {
  open: boolean
  onClose: () => void
  onOpenAssignTask: (defaultAgentId?: string | null) => void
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
  const { pull, pullingId } = usePullRepo()
  const pulling = Boolean(pullingId)

  const [query, setQuery] = useState("")
  const [activeIndex, setActiveIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    setQuery("")
    setActiveIndex(0)
    if (!inboxLoaded && repos.length > 0) {
      void loadInbox({ silent: true })
    }
    requestAnimationFrame(() => inputRef.current?.focus())
  }, [open, inboxLoaded, repos.length, loadInbox])

  const allItems = useMemo<CommandItem[]>(() => {
    const result: CommandItem[] = []
    const collaborators = agents.filter((a) => a.isSystem !== 1)

    // 1. Quick actions
    if (repos.length > 0 && collaborators.length > 0) {
      result.push({
        id: "action:assign-task",
        group: "快捷操作",
        label: "派发新任务给协作者…",
        subtitle: "留在当前页后台启动协作者任务",
        keywords: "assign task dispatch 派活 新建任务 agent",
        badge: "派活",
        icon: <Plus className="h-4 w-4 text-blue-500" />,
        onSelect: () => {
          onClose()
          onOpenAssignTask(null)
        },
      })
    }

    result.push({
      id: "nav:inbox",
      group: "快捷操作",
      label: "前往工作台",
      subtitle: "收件箱动态、跨仓库视图与项目树",
      keywords: "inbox work workbench 工作台 收件箱 待处理",
      icon: <Inbox className="h-4 w-4 text-blue-400" />,
      onSelect: () => {
        onClose()
        navigate("/inbox")
      },
    })

    result.push({
      id: "nav:board",
      group: "快捷操作",
      label: "前往任务看板",
      subtitle: "跨仓库 Issue · Agent · PR 自动流转看板",
      keywords: "board kanban 看板 任务状态 流转",
      icon: <Kanban className="h-4 w-4 text-blue-500" />,
      onSelect: () => {
        onClose()
        navigate("/board")
      },
    })

    result.push({
      id: "nav:agents",
      group: "快捷操作",
      label: "前往 Agents 协作者团队",
      subtitle: "查看全部全局协作者工作台与配置",
      keywords: "agents 协作者 团队",
      icon: <Bot className="h-4 w-4 text-purple-400" />,
      onSelect: () => {
        onClose()
        navigate("/agents")
      },
    })

    result.push({
      id: "nav:schedules",
      group: "快捷操作",
      label: "前往定时任务",
      subtitle: "管理 Cron 周期与单次定时调度",
      keywords: "schedules cron timer 定时任务 调度",
      icon: <CalendarClock className="h-4 w-4 text-accent" />,
      onSelect: () => {
        onClose()
        navigate("/schedules")
      },
    })

    if (repos.length > 0) {
      result.push(
        {
          id: "nav:issues",
          group: "快捷操作",
          label: "研发 · Issues（跨仓库）",
          subtitle: "跨仓库浏览、筛选与指派 Issue",
          keywords: "dev issues 研发 议题 跨仓库",
          icon: <CircleDot className="h-4 w-4 text-emerald-400" />,
          onSelect: () => {
            onClose()
            navigate("/dev/issues")
          },
        },
        {
          id: "nav:pulls",
          group: "快捷操作",
          label: "研发 · Pull Requests（跨仓库）",
          subtitle: "跨仓库审查、合并与指派 PR",
          keywords: "dev pulls pr 合并请求 review 跨仓库",
          icon: <GitPullRequest className="h-4 w-4 text-blue-400" />,
          onSelect: () => {
            onClose()
            navigate("/dev/pulls")
          },
        },
      )
    }

    if (repoName) {
      result.push({
        id: "nav:run",
        group: "快捷操作",
        label: `运行面板 · ${shortRepo(repoName)}`,
        subtitle: "当前仓库的完整会话工作区",
        keywords: "run workspace 运行面板 对话",
        icon: <Play className="h-4 w-4 text-emerald-400" />,
        onSelect: () => {
          onClose()
          navigate(`/${encodeURIComponent(repoName)}/run`)
        },
      })
    }

    if (activeRepoId && repoName && !pulling) {
      result.push({
        id: "action:pull-repo",
        group: "快捷操作",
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

    result.push(
      {
        id: "action:toggle-theme",
        group: "快捷操作",
        label: "切换界面主题",
        subtitle: `当前外观：${preference === "system" ? "跟随系统" : preference === "dark" ? "深色" : "浅色"}`,
        keywords: "theme dark light 外观 主题 深色 浅色",
        icon:
          preference === "dark" ? (
            <Sun className="h-4 w-4 text-amber-400" />
          ) : (
            <Moon className="h-4 w-4 text-blue-400" />
          ),
        onSelect: () => {
          cycleTheme()
          onClose()
        },
      },
      {
        id: "nav:repos",
        group: "快捷操作",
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
        label: "系统设置",
        subtitle: "账号池、模型偏好与全局配置",
        keywords: "settings 设置 偏好",
        icon: <Settings className="h-4 w-4 text-fg-4" />,
        onSelect: () => {
          onClose()
          navigate("/settings")
        },
      },
    )

    // 2. Global Collaborators
    for (const agent of collaborators) {
      const av = agentAvatar(agent.name)
      result.push({
        id: `agent:${agent.id}`,
        group: "全局协作者",
        label: agent.name,
        subtitle: agent.description?.trim() || `${agent.runtimeType ?? "默认引擎"} · ${agent.baseAgent}`,
        keywords: `agent 协作者 ${agent.baseAgent} ${agent.runtimeType ?? ""}`,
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
          onClose()
          navigate(`/agents/${encodeURIComponent(agent.id)}`)
        },
      })
    }

    // 3. Inbox sessions
    for (const item of inboxItems.slice(0, 20)) {
      result.push({
        id: `inbox:${item.sessionId}`,
        group: "收件箱动态",
        label: item.sessionTitle?.trim() || "未命名任务",
        subtitle: `${shortRepo(item.repoName)}${item.customAgentName || item.agent ? ` · ${item.customAgentName ?? item.agent}` : ""}`,
        keywords: `session inbox ${item.repoName} ${item.previewText ?? ""}`,
        badge: item.liveStatus === "busy" ? "运行中" : item.readAt === null ? "未读" : undefined,
        icon: <Inbox className="h-3.5 w-3.5 text-fg-4" />,
        onSelect: () => {
          onClose()
          navigate("/inbox")
          void selectInboxItem(item.sessionId)
        },
      })
    }

    // 4. Repositories
    for (const repo of repos) {
      const isActive = repo.id === activeRepoId
      result.push({
        id: `repo:${repo.id}`,
        group: "切换仓库",
        label: shortRepo(repo.name),
        subtitle: repo.name !== shortRepo(repo.name) ? repo.name : repo.localPath,
        keywords: `repo 仓库 ${repo.name} ${repo.branch ?? ""}`,
        badge: isActive ? "当前" : undefined,
        icon: <Box className={clsx("h-3.5 w-3.5", isActive ? "text-blue-500" : "text-fg-4")} />,
        onSelect: () => {
          setActiveRepo(repo.id)
          onClose()
          const devMatch = location.pathname.match(/\/dev\/(issues|pulls)/)
          if (devMatch) {
            navigate(`/dev/${devMatch[1]}?repo=${encodeURIComponent(repo.id)}`)
          } else if (location.pathname.includes("/run")) {
            navigate(`/${encodeURIComponent(repo.name)}/run`)
          } else {
            navigate(`/${encodeURIComponent(repo.name)}/run`)
          }
        },
      })
    }

    // 5. Issues
    const repoNameById = new Map(repos.map((r) => [r.id, r.name]))
    for (const issue of issues.slice(0, 25)) {
      const rName = issue.repoName ?? repoNameById.get(issue.repoId) ?? repoName
      result.push({
        id: `issue:${issue.id}`,
        group: "Issues",
        label: `#${issue.number} ${issue.title}`,
        subtitle: `${rName ? `${shortRepo(rName)} · ` : ""}${issue.state === "open" ? "开放" : "已关闭"}`,
        keywords: `issue #${issue.number} ${rName ?? ""} ${issue.labels?.map((l) => l.name).join(" ") ?? ""}`,
        icon: (
          <CircleDot className={clsx("h-3.5 w-3.5", issue.state === "open" ? "text-emerald-400" : "text-purple-400")} />
        ),
        onSelect: () => {
          onClose()
          navigate(`/dev/issues?repo=${encodeURIComponent(issue.repoId)}&id=${encodeURIComponent(issue.id)}`)
        },
      })
    }

    // 6. Pull Requests
    for (const pr of pulls.slice(0, 25)) {
      const rName = pr.repoName ?? repoNameById.get(pr.repoId) ?? repoName
      result.push({
        id: `pr:${pr.id}`,
        group: "Pull Requests",
        label: `#${pr.number} ${pr.title}`,
        subtitle: `${rName ? `${shortRepo(rName)} · ` : ""}${pr.headBranch} → ${pr.baseBranch}`,
        keywords: `pr pull #${pr.number} ${rName ?? ""} ${pr.headBranch} ${pr.baseBranch}`,
        badge: pr.state === "open" ? "Open" : pr.state === "merged" ? "Merged" : "Closed",
        icon: (
          <GitPullRequest
            className={clsx(
              "h-3.5 w-3.5",
              pr.state === "open" ? "text-emerald-400" : pr.state === "merged" ? "text-purple-400" : "text-red-400",
            )}
          />
        ),
        onSelect: () => {
          onClose()
          navigate(`/dev/pulls?repo=${encodeURIComponent(pr.repoId)}&id=${encodeURIComponent(pr.id)}`)
        },
      })
    }

    return result
  }, [
    agents,
    repos,
    activeRepoId,
    repoName,
    inboxItems,
    issues,
    pulls,
    preference,
    pulling,
    pull,
    cycleTheme,
    setActiveRepo,
    selectInboxItem,
    navigate,
    location.pathname,
    onClose,
    onOpenAssignTask,
  ])

  const filtered = useMemo(() => {
    const matched = filterCommandItems(allItems, query)
    // When query is empty, keep list compact and crisp; show full matches while searching
    if (!query.trim()) {
      const counts = new Map<string, number>()
      return matched.filter((item) => {
        const limit = item.group === "快捷操作" ? 8 : 5
        const prev = counts.get(item.group) ?? 0
        if (prev >= limit) return false
        counts.set(item.group, prev + 1)
        return true
      })
    }
    return matched.slice(0, 40)
  }, [allItems, query])

  const grouped = useMemo(() => {
    const map = new Map<string, Array<{ item: CommandItem; flatIndex: number }>>()
    filtered.forEach((item, flatIndex) => {
      const list = map.get(item.group) ?? []
      list.push({ item, flatIndex })
      map.set(item.group, list)
    })
    return Array.from(map.entries())
  }, [filtered])

  useEffect(() => {
    setActiveIndex(0)
  }, [query])

  useEffect(() => {
    if (!open) return
    const activeEl = listRef.current?.querySelector(`[data-cmd-idx="${activeIndex}"]`)
    if (activeEl && "scrollIntoView" in activeEl) {
      activeEl.scrollIntoView({ block: "nearest" })
    }
  }, [open, activeIndex])

  if (!open) return null

  const runSelected = () => {
    const target = filtered[activeIndex]
    if (target) target.onSelect()
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/55 px-4 pt-[12vh] backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="全局命令面板"
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[70vh] w-full max-w-xl flex-col overflow-hidden rounded-xl border border-line bg-surface shadow-2xl"
      >
        <div className="flex items-center gap-2.5 border-b border-line px-3.5 py-2.5">
          <Search className="h-4 w-4 shrink-0 text-fg-4" />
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
                setActiveIndex((prev) => (filtered.length === 0 ? 0 : (prev + 1) % filtered.length))
              } else if (e.key === "ArrowUp") {
                e.preventDefault()
                setActiveIndex((prev) => (filtered.length === 0 ? 0 : (prev - 1 + filtered.length) % filtered.length))
              } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault()
                runSelected()
              }
            }}
            placeholder="搜索仓库、协作者、收件箱任务、Issue / PR 或快捷操作…"
            className="min-w-0 flex-1 bg-transparent text-sm text-fg placeholder:text-fg-5 focus:outline-none"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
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

        <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
          {filtered.length === 0 ? (
            <div className="py-12 text-center">
              <p className="text-xs font-medium text-fg-3">没有匹配的结果</p>
              <p className="mt-1 font-mono text-[11px] text-fg-5">试试搜索仓库名、协作者名、#编号或“派活”</p>
            </div>
          ) : (
            <div className="space-y-2.5">
              {grouped.map(([group, entries]) => (
                <div key={group}>
                  <div className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-fg-5">{group}</div>
                  <ul className="space-y-0.5">
                    {entries.map(({ item, flatIndex }) => {
                      const active = flatIndex === activeIndex
                      return (
                        <li key={item.id}>
                          <button
                            type="button"
                            data-cmd-idx={flatIndex}
                            onMouseEnter={() => setActiveIndex(flatIndex)}
                            onClick={item.onSelect}
                            className={clsx(
                              "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors",
                              active ? "bg-blue-500/12 text-fg" : "text-fg-2 hover:bg-elevated/60",
                            )}
                          >
                            <span className="flex h-5 w-5 shrink-0 items-center justify-center">{item.icon}</span>
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-xs font-medium">{item.label}</div>
                              {item.subtitle && <div className="truncate text-[11px] text-fg-5">{item.subtitle}</div>}
                            </div>
                            {item.badge && (
                              <span className="shrink-0 rounded bg-elevated px-1.5 py-0.5 font-mono text-[10px] text-fg-4">
                                {item.badge}
                              </span>
                            )}
                          </button>
                        </li>
                      )
                    })}
                  </ul>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between border-t border-line bg-base/60 px-3.5 py-2 font-mono text-[10px] text-fg-5">
          <span>↑↓ 选择 · ⏎ 执行 · ESC 关闭</span>
          <span>⌘K / Ctrl+K</span>
        </div>
      </div>
    </div>
  )
}
