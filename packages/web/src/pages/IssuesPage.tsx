import clsx from "clsx"
import { Box, ChevronDown, ChevronRight, CircleDot, Loader2, Plus, RefreshCw, X } from "lucide-react"
import { useCallback, useEffect, useMemo, useState } from "react"
import { useNavigate, useSearchParams } from "react-router-dom"
import { IssueCreateForm } from "../components/IssueCreateForm"
import { type DetailTab, IssueDetailWithTabs } from "../components/IssueDetailWithTabs"
import {
  type ExpandedFilter,
  IssueFilters,
  STATE_FILTERS,
  type StateFilter,
  type TypeFilter,
} from "../components/IssueFilters"
import { FullWidthIssueRow, type IssueActiveAgent, IssueRow } from "../components/IssueRow"
import { IssueTreeSidebar } from "../components/IssueTree"
import { Pagination } from "../components/Pagination"
import { IssueSessionSidebar } from "../components/SessionSidebar"
import { SwipeDrawer } from "../components/SwipeDrawer"
import {
  Button,
  CountBadge,
  EmptyState,
  IconButton,
  PanelHeader,
  SearchInput,
  SegmentedControl,
} from "../components/ui"
import { useIssueFilters } from "../hooks/use-issue-filters"
import { useSwipeDrawer } from "../hooks/use-swipe-drawer"
import type { Issue, Session } from "../lib/api-client"
import * as api from "../lib/api-client"
import { PAGE_SIZE } from "../lib/constants"
import { useCustomAgentStore } from "../stores/custom-agent-store"
import { useIssueStore } from "../stores/issue-store"
import { selectActiveRepoName, useRepoStore } from "../stores/repo-store"
import { useSessionStore } from "../stores/session-store"
import { useToastStore } from "../stores/toast-store"
import type { DevListLayout } from "./DevPage"

function shortRepo(name: string): string {
  const idx = name.lastIndexOf("/")
  return idx >= 0 ? name.slice(idx + 1) : name
}

export interface IssuesPageProps {
  scopeRepoId?: string | null
  listLayout?: DevListLayout
  agentOnly?: boolean
  syncingAll?: boolean
  onSelectRepoScope?: (repoId: string | null) => void
  onSyncRepo?: (repoId: string | null) => void
}

export function IssuesPage({
  scopeRepoId,
  listLayout = "timeline",
  agentOnly = false,
  syncingAll = false,
  onSelectRepoScope,
  onSyncRepo,
}: IssuesPageProps = {}) {
  const [stateFilter, setStateFilter] = useState<StateFilter>("open")
  const [typeFilter, setTypeFilter] = useState<TypeFilter>("stray")
  const [creating, setCreating] = useState(false)
  const [createDefaultRepoId, setCreateDefaultRepoId] = useState<string | null>(null)
  const [searchQuery, setSearchQuery] = useState("")
  const treeRootId = useIssueStore((s) => s.viewingTreeRootId)
  const setViewingIssue = useIssueStore((s) => s.setViewingIssue)
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [listDrawerOpen, setListDrawerOpen] = useState(false)
  const [expandedFilter, setExpandedFilter] = useState<ExpandedFilter>(null)
  const [selectedAuthor, setSelectedAuthor] = useState<string | null>(null)
  const [selectedAssignee, setSelectedAssignee] = useState<string | null>(null)
  const [page, setPage] = useState(0)
  const [collapsedRepos, setCollapsedRepos] = useState<Set<string>>(() => new Set())
  const [crossRepoSessions, setCrossRepoSessions] = useState<{ repoId: string; items: Session[] } | null>(null)

  const [searchParams, setSearchParams] = useSearchParams()

  const issues = useIssueStore((s) => s.issues)
  const issuesLoaded = useIssueStore((s) => s.loaded)
  const storeSyncing = useIssueStore((s) => s.syncing)
  const syncIssues = useIssueStore((s) => s.syncIssues)
  const tags = useIssueStore((s) => s.tags)
  const tagFilterMode = useIssueStore((s) => s.tagFilterMode)
  const loadTags = useIssueStore((s) => s.loadTags)
  const milestones = useIssueStore((s) => s.milestones)
  const selectedMilestoneId = useIssueStore((s) => s.selectedMilestoneId)
  const loadMilestones = useIssueStore((s) => s.loadMilestones)
  const repos = useRepoStore((s) => s.repos)
  const activeRepoId = useRepoStore((s) => s.activeRepoId)
  const setActiveRepo = useRepoStore((s) => s.setActiveRepo)
  const syncError = useIssueStore((s) => s.syncError)
  const repoName = useRepoStore(selectActiveRepoName)
  const sessions = useSessionStore((s) => s.sessions)
  const sessionStatuses = useSessionStore((s) => s.sessionStatuses)
  const customAgents = useCustomAgentStore((s) => s.agents)
  const navigate = useNavigate()

  const syncing = syncingAll || storeSyncing
  const isCrossRepo = scopeRepoId === null
  const repoParam = searchParams.get("repo")

  const repoNameById = useMemo(() => new Map(repos.map((r) => [r.id, r.name])), [repos])
  const resolveRepoName = useCallback(
    (issue: Issue): string | undefined => issue.repoName ?? repoNameById.get(issue.repoId),
    [repoNameById],
  )

  const selectedId = searchParams.get("id")
  const tab: DetailTab = searchParams.get("tab") === "pr" ? "pr" : "issue"
  const prNumberParam = searchParams.get("prId")
  const prNumber = prNumberParam ? Number.parseInt(prNumberParam, 10) : null

  // --- URL routing helpers (always preserve ?repo= scope) ---

  const withRepoParam = useCallback(
    (entries: Record<string, string>) => {
      const next: Record<string, string> = {}
      if (repoParam) next.repo = repoParam
      Object.assign(next, entries)
      return next
    },
    [repoParam],
  )

  useEffect(() => {
    const legacy = searchParams.get("issueId")
    if (!legacy) return
    const next = new URLSearchParams(searchParams)
    next.delete("issueId")
    next.set("id", legacy)
    setSearchParams(next, { replace: true })
  }, [searchParams, setSearchParams])

  useEffect(() => {
    if (searchParams.get("id")) return
    const stored = useIssueStore.getState().viewingIssueId
    if (stored && issues.some((i) => i.id === stored)) {
      setSearchParams(withRepoParam({ id: stored }), { replace: true })
    }
  }, [issues, searchParams, setSearchParams, withRepoParam])

  const openIssue = useCallback(
    (id: string) => {
      setSearchParams(withRepoParam({ id }), { replace: false })
    },
    [setSearchParams, withRepoParam],
  )

  const closeIssue = useCallback(() => {
    setSearchParams(withRepoParam({}), { replace: false })
    setViewingIssue(null)
  }, [setSearchParams, setViewingIssue, withRepoParam])

  const changeTab = useCallback(
    (newTab: DetailTab) => {
      if (!selectedId) return
      const params: Record<string, string> = { id: selectedId }
      if (newTab === "pr") params.tab = "pr"
      setSearchParams(withRepoParam(params), { replace: false })
    },
    [selectedId, setSearchParams, withRepoParam],
  )

  const openPr = useCallback(
    (num: number) => {
      if (!selectedId) return
      setSearchParams(withRepoParam({ id: selectedId, tab: "pr", prId: String(num) }), { replace: false })
    },
    [selectedId, setSearchParams, withRepoParam],
  )

  const backToPrList = useCallback(() => {
    if (!selectedId) return
    setSearchParams(withRepoParam({ id: selectedId, tab: "pr" }), { replace: false })
  }, [selectedId, setSearchParams, withRepoParam])

  // --- Data loading (legacy standalone mode only; DevPage loads via loadDevIssues) ---

  useEffect(() => {
    if (scopeRepoId !== undefined) return
    if (activeRepoId) {
      void loadTags(activeRepoId)
      void loadMilestones(activeRepoId)
    }
  }, [scopeRepoId, activeRepoId, loadTags, loadMilestones])

  useEffect(() => {
    if (syncError) useToastStore.getState().addToast(syncError, "error")
  }, [syncError])

  // --- Live session counts + cross-repo server fallback ---

  const { sessionCounts, issueAgentMap } = useMemo(() => {
    const counts = new Map<string, number>()
    const agentById = new Map(customAgents.map((a) => [a.id, a]))
    const agentMap = new Map<string, IssueActiveAgent>()
    for (const s of sessions) {
      if (s.issueId && !s.parentID) {
        counts.set(s.issueId, (counts.get(s.issueId) ?? 0) + 1)
        const st = sessionStatuses[s.id]
        const running = st === "busy" || st === "retry"
        const existing = agentMap.get(s.issueId)
        const ca = s.customAgentId ? agentById.get(s.customAgentId) : undefined
        const name = ca?.name ?? s.agent
        if (name && (!existing || (running && !existing.running))) {
          agentMap.set(s.issueId, { id: ca?.id ?? s.customAgentId, name, running })
        }
      }
    }
    return { sessionCounts: counts, issueAgentMap: agentMap }
  }, [sessions, sessionStatuses, customAgents])

  const getSessionCount = useCallback(
    (issue: Issue): number => {
      if (issue.repoId === activeRepoId) {
        return sessionCounts.get(issue.id) ?? issue.sessionCount ?? 0
      }
      return issue.sessionCount ?? 0
    },
    [activeRepoId, sessionCounts],
  )

  const getActiveAgent = useCallback(
    (issue: Issue): IssueActiveAgent | undefined => {
      if (issue.repoId === activeRepoId) {
        return issueAgentMap.get(issue.id) ?? issue.activeAgent ?? undefined
      }
      return issue.activeAgent ?? undefined
    },
    [activeRepoId, issueAgentMap],
  )

  const hasActiveAgent = useCallback((issue: Issue) => Boolean(getActiveAgent(issue)), [getActiveAgent])

  const { childrenMap, issueType, milestoneMap, finalFiltered, counts, uniqueAuthors, uniqueAssignees } =
    useIssueFilters({
      issues,
      tags,
      milestones,
      tagFilterMode,
      stateFilter,
      typeFilter,
      searchQuery,
      selectedMilestoneId,
      selectedAuthor,
      selectedAssignee,
      agentOnly,
      hasActiveAgent,
    })

  // Reset to page 0 when filters or repo scope change
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional filter-driven pagination reset
  useEffect(() => {
    setPage(0)
  }, [
    scopeRepoId,
    stateFilter,
    typeFilter,
    searchQuery,
    selectedMilestoneId,
    selectedAuthor,
    selectedAssignee,
    agentOnly,
    tagFilterMode,
  ])

  const pagedIssues = useMemo(() => {
    const start = page * PAGE_SIZE
    return finalFiltered.slice(start, start + PAGE_SIZE)
  }, [finalFiltered, page])

  // Group filtered issues by repository when in "by-repo" cross-repo layout
  const groupedByRepo = useMemo(() => {
    if (listLayout !== "by-repo" || !isCrossRepo) return []
    const map = new Map<string, { repoId: string; repoName: string; items: Issue[] }>()
    for (const issue of finalFiltered) {
      const existing = map.get(issue.repoId)
      if (existing) {
        existing.items.push(issue)
      } else {
        map.set(issue.repoId, {
          repoId: issue.repoId,
          repoName: resolveRepoName(issue) ?? issue.repoId,
          items: [issue],
        })
      }
    }
    return [...map.values()]
  }, [listLayout, isCrossRepo, finalFiltered, resolveRepoName])

  const toggleRepoGroup = useCallback((repoId: string) => {
    setCollapsedRepos((prev) => {
      const next = new Set(prev)
      if (next.has(repoId)) next.delete(repoId)
      else next.add(repoId)
      return next
    })
  }, [])

  // --- Selected issue + tree sessions (supports cross-repo sessions) ---

  const selectedIssue = issues.find((i) => i.id === selectedId) ?? null
  const selectedIssueRepoName = selectedIssue ? (resolveRepoName(selectedIssue) ?? null) : null

  useEffect(() => {
    if (!sidebarOpen || !selectedIssue || selectedIssue.repoId === activeRepoId) return
    if (crossRepoSessions?.repoId === selectedIssue.repoId) return
    let cancelled = false
    api
      .listSessions(selectedIssue.repoId)
      .then((res) => {
        if (!cancelled) setCrossRepoSessions({ repoId: selectedIssue.repoId, items: res.items })
      })
      .catch(() => {
        if (!cancelled) setCrossRepoSessions({ repoId: selectedIssue.repoId, items: [] })
      })
    return () => {
      cancelled = true
    }
  }, [sidebarOpen, selectedIssue, activeRepoId, crossRepoSessions?.repoId])

  const selectedIssueSessions = useMemo(() => {
    if (!selectedId || !selectedIssue) return []
    const sourceSessions =
      selectedIssue.repoId === activeRepoId
        ? sessions
        : crossRepoSessions?.repoId === selectedIssue.repoId
          ? crossRepoSessions.items
          : []
    const ids = new Set<string>([selectedId])
    if (treeRootId) {
      ids.add(treeRootId)
      const stack = [...(childrenMap.get(treeRootId) ?? [])]
      for (let idx = 0; idx < stack.length; idx++) {
        ids.add(stack[idx].id)
        const grandchildren = childrenMap.get(stack[idx].id)
        if (grandchildren) stack.push(...grandchildren)
      }
    }
    return sourceSessions.filter((s) => s.issueId && ids.has(s.issueId) && !s.parentID)
  }, [selectedId, selectedIssue, activeRepoId, sessions, crossRepoSessions, treeRootId, childrenMap])

  const handleSessionSelect = useCallback(
    (sessionId: string) => {
      const targetRepoId = selectedIssue?.repoId ?? activeRepoId
      const targetRepoName = selectedIssueRepoName ?? repoName
      if (targetRepoId && targetRepoId !== activeRepoId) {
        setActiveRepo(targetRepoId)
      }
      useSessionStore.setState({ activeSessionId: sessionId })
      if (targetRepoName) navigate(`/${encodeURIComponent(targetRepoName)}/run`)
    },
    [selectedIssue?.repoId, selectedIssueRepoName, activeRepoId, repoName, setActiveRepo, navigate],
  )

  const handleSelectIssue = useCallback(
    (id: string, type: ReturnType<typeof issueType>) => {
      openIssue(id)
      setViewingIssue(id, type === "epic" ? id : null)
    },
    [openIssue, setViewingIssue],
  )

  const handleTriggerSync = useCallback(
    (targetRepoId?: string | null) => {
      if (onSyncRepo) {
        onSyncRepo(targetRepoId !== undefined ? targetRepoId : (scopeRepoId ?? null))
      } else if (activeRepoId) {
        void syncIssues(activeRepoId)
      }
    },
    [onSyncRepo, scopeRepoId, activeRepoId, syncIssues],
  )

  const handleOpenCreateForRepo = useCallback((repoId?: string | null) => {
    setCreateDefaultRepoId(repoId ?? null)
    setCreating(true)
  }, [])

  // --- Keyboard shortcuts: J/K navigate, Esc close, C create ---

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return

      if (e.key === "Escape") {
        if (creating) {
          setCreating(false)
          setCreateDefaultRepoId(null)
        } else if (selectedId) {
          closeIssue()
          setSidebarOpen(false)
        }
      } else if (e.key === "c" || e.key === "C") {
        if (repos.length > 0) {
          e.preventDefault()
          setCreateDefaultRepoId(scopeRepoId ?? null)
          setCreating((v) => !v)
        }
      } else if (e.key === "j" || e.key === "J") {
        if (finalFiltered.length === 0) return
        e.preventDefault()
        const idx = selectedId ? finalFiltered.findIndex((i) => i.id === selectedId) : -1
        const next = finalFiltered[Math.min(idx + 1, finalFiltered.length - 1)]
        if (next) handleSelectIssue(next.id, issueType(next))
      } else if (e.key === "k" || e.key === "K") {
        if (finalFiltered.length === 0) return
        e.preventDefault()
        const idx = selectedId ? finalFiltered.findIndex((i) => i.id === selectedId) : finalFiltered.length
        const prev = finalFiltered[Math.max(idx - 1, 0)]
        if (prev) handleSelectIssue(prev.id, issueType(prev))
      }
    }
    document.addEventListener("keydown", onKeyDown)
    return () => document.removeEventListener("keydown", onKeyDown)
  }, [creating, selectedId, closeIssue, repos.length, scopeRepoId, finalFiltered, handleSelectIssue, issueType])

  // --- Swipe ---

  const swipeHandlers = useSwipeDrawer({
    onSwipeRight: () => setListDrawerOpen(true),
    onSwipeLeft: () => setSidebarOpen(true),
    disabled: !selectedId || listDrawerOpen || sidebarOpen,
  })

  const showGroupedByRepo = listLayout === "by-repo" && isCrossRepo && !selectedId

  // --- Render ---

  return (
    <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden" {...swipeHandlers}>
      {/* ---- left: issue list ---- */}
      <div
        className={clsx(
          "shrink-0 flex-col bg-surface",
          selectedId ? "hidden md:flex md:w-[272px] border-r border-line" : "flex w-full",
        )}
      >
        {!selectedId ? (
          <>
            <IssueFilters
              stateFilter={stateFilter}
              setStateFilter={setStateFilter}
              typeFilter={typeFilter}
              setTypeFilter={setTypeFilter}
              searchQuery={searchQuery}
              setSearchQuery={setSearchQuery}
              expandedFilter={expandedFilter}
              setExpandedFilter={setExpandedFilter}
              selectedAuthor={selectedAuthor}
              setSelectedAuthor={setSelectedAuthor}
              selectedAssignee={selectedAssignee}
              setSelectedAssignee={setSelectedAssignee}
              creating={creating}
              setCreating={(next) => {
                if (next) setCreateDefaultRepoId(scopeRepoId ?? null)
                else setCreateDefaultRepoId(null)
                setCreating(next)
              }}
              openCount={counts.open}
              closedCount={counts.closed}
              totalCount={issues.length}
              epicCount={counts.epic}
              taskCount={counts.task}
              strayCount={counts.stray}
              afterStateCount={counts.afterState}
              uniqueAuthors={uniqueAuthors}
              uniqueAssignees={uniqueAssignees}
              scopeRepoId={scopeRepoId}
              syncingOverride={syncing}
              onSync={onSyncRepo ? () => handleTriggerSync() : undefined}
            />
            {creating && (
              <IssueCreateForm
                defaultRepoId={createDefaultRepoId ?? scopeRepoId}
                onDone={() => {
                  setCreating(false)
                  setCreateDefaultRepoId(null)
                }}
              />
            )}
          </>
        ) : (
          <>
            <PanelHeader
              title="Issues"
              icon={<CircleDot className="h-3.5 w-3.5" />}
              actions={
                repos.length > 0 ? (
                  <div className="flex items-center gap-1">
                    <IconButton
                      size="xs"
                      onClick={() => handleTriggerSync()}
                      disabled={syncing}
                      title="同步"
                      aria-label="同步 Issues"
                    >
                      <RefreshCw className={clsx("h-3.5 w-3.5", syncing && "animate-spin")} />
                    </IconButton>
                    <IconButton
                      size="xs"
                      variant={creating ? "primary" : "ghost"}
                      onClick={() => {
                        setCreateDefaultRepoId(selectedIssue?.repoId ?? scopeRepoId ?? null)
                        setCreating((v) => !v)
                      }}
                      title="新建 Issue (C)"
                      aria-label="新建 Issue"
                    >
                      <Plus className="h-3.5 w-3.5" />
                    </IconButton>
                  </div>
                ) : undefined
              }
            />
            {creating && (
              <IssueCreateForm
                defaultRepoId={createDefaultRepoId ?? selectedIssue?.repoId ?? scopeRepoId}
                onDone={() => {
                  setCreating(false)
                  setCreateDefaultRepoId(null)
                }}
              />
            )}
            <div className="border-b border-line px-2 py-2">
              <SegmentedControl
                ariaLabel="Issue 状态"
                size="xs"
                fullWidth
                value={stateFilter}
                onChange={setStateFilter}
                options={STATE_FILTERS.map(({ key, label }) => ({
                  value: key,
                  label,
                  badge: key === "open" ? counts.open : key === "closed" ? counts.closed : issues.length,
                }))}
              />
            </div>
            <div className="border-b border-line px-2.5 py-2">
              <SearchInput value={searchQuery} onChange={setSearchQuery} placeholder="搜索 Issue…" />
            </div>
          </>
        )}

        <div className={clsx("flex-1 overflow-y-auto", selectedId ? "px-1.5 py-1.5" : "px-3 py-2.5")}>
          {repos.length === 0 ? (
            <EmptyState
              compact
              icon={<CircleDot className="h-4 w-4" />}
              title="暂无代码仓库"
              description="请先在仓库管理中添加代码仓库"
            />
          ) : !issuesLoaded ? (
            <div className="flex flex-col items-center gap-2 py-12">
              <Loader2 className="h-4 w-4 animate-spin text-fg-4" />
              <p className="text-xs text-fg-4">加载中…</p>
            </div>
          ) : finalFiltered.length === 0 ? (
            <EmptyState
              compact
              icon={<CircleDot className="h-4 w-4" />}
              title={issues.length === 0 ? "暂无 Issue" : "无匹配 Issue"}
              description={
                issues.length === 0
                  ? "从远端 Git 仓库同步 Issues 后即可在此协作"
                  : agentOnly
                    ? "当前筛选范围内没有正在由 Agent 处理的 Issue"
                    : "尝试调整筛选条件或搜索关键词"
              }
              action={
                issues.length === 0 ? (
                  <Button variant="secondary" size="sm" disabled={syncing} onClick={() => handleTriggerSync()}>
                    <RefreshCw className={clsx("h-3.5 w-3.5", syncing && "animate-spin")} />
                    立即同步
                  </Button>
                ) : undefined
              }
            />
          ) : showGroupedByRepo ? (
            <div className="space-y-3">
              {groupedByRepo.map((group) => {
                const collapsed = collapsedRepos.has(group.repoId)
                const shortName = shortRepo(group.repoName)
                return (
                  <section key={group.repoId} className="overflow-hidden rounded-xl border border-line/80 bg-base/40">
                    <div className="flex items-center gap-2 border-b border-line/60 bg-base/75 px-3 py-2">
                      <button
                        type="button"
                        onClick={() => toggleRepoGroup(group.repoId)}
                        aria-expanded={!collapsed}
                        aria-label={collapsed ? `展开 ${shortName}` : `折叠 ${shortName}`}
                        className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-fg-4 transition-colors hover:bg-elevated hover:text-fg"
                      >
                        {collapsed ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                      </button>
                      <button
                        type="button"
                        onClick={() => onSelectRepoScope?.(group.repoId)}
                        title={`仅查看仓库 ${group.repoName}`}
                        className="flex min-w-0 items-center gap-1.5 text-left transition-colors hover:text-accent"
                      >
                        <Box className="h-3.5 w-3.5 shrink-0 text-fg-4" />
                        <span className="truncate font-mono text-xs font-semibold text-fg-2">{shortName}</span>
                      </button>
                      <CountBadge count={group.items.length} />
                      <div className="ml-auto flex shrink-0 items-center gap-1">
                        <IconButton
                          size="xs"
                          onClick={() => handleOpenCreateForRepo(group.repoId)}
                          title={`在 ${shortName} 中新建 Issue`}
                          aria-label={`在 ${shortName} 中新建 Issue`}
                        >
                          <Plus className="h-3.5 w-3.5" />
                        </IconButton>
                        <IconButton
                          size="xs"
                          disabled={syncing}
                          onClick={() => handleTriggerSync(group.repoId)}
                          title={`同步 ${shortName}`}
                          aria-label={`同步 ${shortName}`}
                        >
                          <RefreshCw className={clsx("h-3 w-3", syncing && "animate-spin")} />
                        </IconButton>
                      </div>
                    </div>
                    {!collapsed && (
                      <ul className="space-y-0.5 p-1.5">
                        {group.items.map((issue) => (
                          <FullWidthIssueRow
                            key={issue.id}
                            issue={issue}
                            sessionCount={getSessionCount(issue)}
                            activeAgent={getActiveAgent(issue)}
                            isEpic={issueType(issue) === "epic"}
                            milestone={issue.milestoneId ? milestoneMap.get(issue.milestoneId) : undefined}
                            onSelect={() => handleSelectIssue(issue.id, issueType(issue))}
                          />
                        ))}
                      </ul>
                    )}
                  </section>
                )
              })}
            </div>
          ) : (
            <ul className={clsx(selectedId ? "space-y-0.5" : "space-y-1")}>
              {pagedIssues.map((issue) => {
                const resolvedName = resolveRepoName(issue)
                const badge = isCrossRepo && resolvedName ? shortRepo(resolvedName) : undefined
                const onClickRepo = badge && onSelectRepoScope ? () => onSelectRepoScope(issue.repoId) : undefined
                return selectedId ? (
                  <IssueRow
                    key={issue.id}
                    issue={issue}
                    sessionCount={getSessionCount(issue)}
                    activeAgent={getActiveAgent(issue)}
                    isActive={selectedId === issue.id}
                    isEpic={issueType(issue) === "epic"}
                    milestone={issue.milestoneId ? milestoneMap.get(issue.milestoneId) : undefined}
                    repoBadge={badge}
                    onClickRepo={onClickRepo}
                    onSelect={() => handleSelectIssue(issue.id, issueType(issue))}
                  />
                ) : (
                  <FullWidthIssueRow
                    key={issue.id}
                    issue={issue}
                    sessionCount={getSessionCount(issue)}
                    activeAgent={getActiveAgent(issue)}
                    isEpic={issueType(issue) === "epic"}
                    milestone={issue.milestoneId ? milestoneMap.get(issue.milestoneId) : undefined}
                    repoBadge={badge}
                    onClickRepo={onClickRepo}
                    onSelect={() => handleSelectIssue(issue.id, issueType(issue))}
                  />
                )
              })}
            </ul>
          )}
        </div>
        {!showGroupedByRepo && <Pagination total={finalFiltered.length} page={page} onPageChange={setPage} />}
      </div>

      {selectedId && (
        <SwipeDrawer side="left" open={listDrawerOpen} onClose={() => setListDrawerOpen(false)}>
          <div className="flex h-full flex-col">
            <div className="border-b border-line px-3 py-3">
              <span className="text-xs font-semibold uppercase tracking-wider text-fg-3">Issues</span>
            </div>
            <div className="flex-1 overflow-y-auto px-2 py-2">
              {finalFiltered.length === 0 ? (
                <p className="px-2 py-8 text-center font-mono text-xs text-fg-5">无匹配 Issue</p>
              ) : (
                <ul className="space-y-0.5">
                  {pagedIssues.map((issue) => {
                    const resolvedName = resolveRepoName(issue)
                    const badge = isCrossRepo && resolvedName ? shortRepo(resolvedName) : undefined
                    return (
                      <IssueRow
                        key={issue.id}
                        issue={issue}
                        sessionCount={getSessionCount(issue)}
                        activeAgent={getActiveAgent(issue)}
                        isActive={selectedId === issue.id}
                        isEpic={issueType(issue) === "epic"}
                        milestone={issue.milestoneId ? milestoneMap.get(issue.milestoneId) : undefined}
                        repoBadge={badge}
                        onSelect={() => {
                          handleSelectIssue(issue.id, issueType(issue))
                          setListDrawerOpen(false)
                        }}
                      />
                    )
                  })}
                </ul>
              )}
            </div>
            <Pagination total={finalFiltered.length} page={page} onPageChange={setPage} />
          </div>
        </SwipeDrawer>
      )}

      {/* ---- right: detail + overlay sidebar ---- */}
      {selectedId && (
        <div className="relative flex min-w-0 flex-1 flex-col bg-base">
          {selectedIssue ? (
            <>
              <IssueDetailWithTabs
                issue={selectedIssue}
                milestone={selectedIssue.milestoneId ? milestoneMap.get(selectedIssue.milestoneId) : undefined}
                repoIdOverride={selectedIssue.repoId}
                repoNameOverride={selectedIssueRepoName}
                tab={tab}
                prNumber={prNumber}
                onTabChange={changeTab}
                onSelectPr={openPr}
                onBackToPrList={backToPrList}
                onBack={() => {
                  closeIssue()
                  setSidebarOpen(false)
                }}
                onClose={() => {
                  closeIssue()
                  setSidebarOpen(false)
                }}
                onToggleSidebar={() => setSidebarOpen((v) => !v)}
              />

              {/* Sidebar overlay panel */}
              {sidebarOpen && (
                <>
                  <div
                    className="fs-backdrop absolute inset-0 z-10 bg-surface-scrim/30 backdrop-blur-[2px]"
                    onClick={() => setSidebarOpen(false)}
                  />
                  <div className="fs-glass fs-drawer-right absolute right-0 top-0 bottom-0 z-20 flex w-[284px] flex-col border-l border-line shadow-2xl">
                    <PanelHeader
                      title={treeRootId ? "子任务树 & 运行记录" : "运行记录"}
                      actions={
                        <IconButton size="xs" onClick={() => setSidebarOpen(false)} aria-label="关闭侧栏">
                          <X className="h-4 w-4" />
                        </IconButton>
                      }
                    />
                    <div className="min-h-0 flex-1 overflow-hidden">
                      {treeRootId ? (
                        (() => {
                          const rootIssue = issues.find((i) => i.id === treeRootId)
                          if (!rootIssue) return null
                          return (
                            <IssueTreeSidebar
                              rootIssue={rootIssue}
                              childrenMap={childrenMap}
                              currentId={selectedId}
                              onSelect={(id) => {
                                openIssue(id)
                                setViewingIssue(id, treeRootId)
                                setSidebarOpen(false)
                              }}
                              sessions={selectedIssueSessions}
                              onSessionSelect={handleSessionSelect}
                            />
                          )
                        })()
                      ) : (
                        <IssueSessionSidebar sessions={selectedIssueSessions} onSessionSelect={handleSessionSelect} />
                      )}
                    </div>
                  </div>
                </>
              )}
            </>
          ) : (
            <div className="flex flex-1 items-center justify-center">
              <p className="font-mono text-xs text-fg-5">Issue 未找到</p>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
