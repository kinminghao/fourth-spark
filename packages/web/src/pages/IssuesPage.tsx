import clsx from "clsx"
import { CircleDot, Loader2, RefreshCw, X } from "lucide-react"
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
import { Button, EmptyState, IconButton, PanelHeader, SearchInput, SegmentedControl } from "../components/ui"
import { useIssueFilters } from "../hooks/use-issue-filters"
import { useSwipeDrawer } from "../hooks/use-swipe-drawer"
import { PAGE_SIZE } from "../lib/constants"
import { useCustomAgentStore } from "../stores/custom-agent-store"
import { useIssueStore } from "../stores/issue-store"
import { selectActiveRepoName, useRepoStore } from "../stores/repo-store"
import { useSessionStore } from "../stores/session-store"
import { useToastStore } from "../stores/toast-store"

export function IssuesPage() {
  const [stateFilter, setStateFilter] = useState<StateFilter>("open")
  const [typeFilter, setTypeFilter] = useState<TypeFilter>("stray")
  const [creating, setCreating] = useState(false)
  const [searchQuery, setSearchQuery] = useState("")
  const treeRootId = useIssueStore((s) => s.viewingTreeRootId)
  const setViewingIssue = useIssueStore((s) => s.setViewingIssue)
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [listDrawerOpen, setListDrawerOpen] = useState(false)
  const [expandedFilter, setExpandedFilter] = useState<ExpandedFilter>(null)
  const [selectedAuthor, setSelectedAuthor] = useState<string | null>(null)
  const [selectedAssignee, setSelectedAssignee] = useState<string | null>(null)
  const [page, setPage] = useState(0)

  const [searchParams, setSearchParams] = useSearchParams()

  const issues = useIssueStore((s) => s.issues)
  const issuesLoaded = useIssueStore((s) => s.loaded)
  const syncing = useIssueStore((s) => s.syncing)
  const syncIssues = useIssueStore((s) => s.syncIssues)
  const tags = useIssueStore((s) => s.tags)
  const tagFilterMode = useIssueStore((s) => s.tagFilterMode)
  const loadTags = useIssueStore((s) => s.loadTags)
  const milestones = useIssueStore((s) => s.milestones)
  const selectedMilestoneId = useIssueStore((s) => s.selectedMilestoneId)
  const loadMilestones = useIssueStore((s) => s.loadMilestones)
  const activeRepoId = useRepoStore((s) => s.activeRepoId)
  const syncError = useIssueStore((s) => s.syncError)
  const repoName = useRepoStore(selectActiveRepoName)
  const sessions = useSessionStore((s) => s.sessions)
  const sessionStatuses = useSessionStore((s) => s.sessionStatuses)
  const customAgents = useCustomAgentStore((s) => s.agents)
  const navigate = useNavigate()

  const selectedId = searchParams.get("id")
  const tab: DetailTab = searchParams.get("tab") === "pr" ? "pr" : "issue"
  const prNumberParam = searchParams.get("prId")
  const prNumber = prNumberParam ? Number.parseInt(prNumberParam, 10) : null

  // --- URL routing helpers ---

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
    if (stored) setSearchParams({ id: stored }, { replace: true })
  }, [searchParams.get, setSearchParams]) // eslint-disable-line react-hooks/exhaustive-deps

  const openIssue = useCallback(
    (id: string) => {
      setSearchParams({ id }, { replace: false })
    },
    [setSearchParams],
  )

  const closeIssue = useCallback(() => {
    setSearchParams({}, { replace: false })
    setViewingIssue(null)
  }, [setSearchParams, setViewingIssue])

  const changeTab = useCallback(
    (newTab: DetailTab) => {
      if (!selectedId) return
      const params: Record<string, string> = { id: selectedId }
      if (newTab === "pr") params.tab = "pr"
      setSearchParams(params, { replace: false })
    },
    [selectedId, setSearchParams],
  )

  const openPr = useCallback(
    (num: number) => {
      if (!selectedId) return
      setSearchParams({ id: selectedId, tab: "pr", prId: String(num) }, { replace: false })
    },
    [selectedId, setSearchParams],
  )

  const backToPrList = useCallback(() => {
    if (!selectedId) return
    setSearchParams({ id: selectedId, tab: "pr" }, { replace: false })
  }, [selectedId, setSearchParams])

  // --- Data loading ---

  useEffect(() => {
    if (activeRepoId) {
      void loadTags(activeRepoId)
      void loadMilestones(activeRepoId)
    }
  }, [activeRepoId, loadTags, loadMilestones])

  useEffect(() => {
    if (syncError) useToastStore.getState().addToast(syncError, "error")
  }, [syncError])

  useEffect(() => {
    setPage(0)
  }, [])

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
    })

  const pagedIssues = useMemo(() => {
    const start = page * PAGE_SIZE
    return finalFiltered.slice(start, start + PAGE_SIZE)
  }, [finalFiltered, page])

  // --- Session counts ---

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

  // --- Selected issue + tree sessions ---

  const selectedIssue = issues.find((i) => i.id === selectedId) ?? null

  const selectedIssueSessions = useMemo(() => {
    if (!selectedId) return []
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
    return sessions.filter((s) => s.issueId && ids.has(s.issueId) && !s.parentID)
  }, [selectedId, treeRootId, childrenMap, sessions])

  const handleSessionSelect = useCallback(
    (sessionId: string) => {
      useSessionStore.setState({ activeSessionId: sessionId })
      navigate(`/${encodeURIComponent(repoName!)}/run`)
    },
    [navigate, repoName],
  )

  const handleSelectIssue = useCallback(
    (id: string, type: ReturnType<typeof issueType>) => {
      openIssue(id)
      setViewingIssue(id, type === "epic" ? id : null)
    },
    [openIssue, setViewingIssue],
  )

  // --- Swipe ---

  const swipeHandlers = useSwipeDrawer({
    onSwipeRight: () => setListDrawerOpen(true),
    onSwipeLeft: () => setSidebarOpen(true),
    disabled: !selectedId || listDrawerOpen || sidebarOpen,
  })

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
              setCreating={setCreating}
              openCount={counts.open}
              closedCount={counts.closed}
              totalCount={issues.length}
              epicCount={counts.epic}
              taskCount={counts.task}
              strayCount={counts.stray}
              afterStateCount={counts.afterState}
              uniqueAuthors={uniqueAuthors}
              uniqueAssignees={uniqueAssignees}
            />
            {creating && <IssueCreateForm onDone={() => setCreating(false)} />}
          </>
        ) : (
          <>
            <PanelHeader
              title="Issues"
              icon={<CircleDot className="h-3.5 w-3.5" />}
              actions={
                activeRepoId ? (
                  <IconButton
                    size="xs"
                    onClick={() => activeRepoId && void syncIssues(activeRepoId)}
                    disabled={syncing}
                    title="同步"
                    aria-label="同步 Issues"
                  >
                    <RefreshCw className={clsx("h-3.5 w-3.5", syncing && "animate-spin")} />
                  </IconButton>
                ) : undefined
              }
            />
            {creating && <IssueCreateForm onDone={() => setCreating(false)} />}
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
          {!activeRepoId ? (
            <EmptyState compact icon={<CircleDot className="h-4 w-4" />} title="请先选择一个仓库" />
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
                issues.length === 0 ? "从远端 Git 仓库同步 Issues 后即可在此协作" : "尝试调整筛选条件或搜索关键词"
              }
              action={
                issues.length === 0 && activeRepoId ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={syncing}
                    onClick={() => void syncIssues(activeRepoId)}
                  >
                    <RefreshCw className={clsx("h-3.5 w-3.5", syncing && "animate-spin")} />
                    立即同步
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <ul className={clsx(selectedId ? "space-y-0.5" : "space-y-1")}>
              {pagedIssues.map((issue) =>
                selectedId ? (
                  <IssueRow
                    key={issue.id}
                    issue={issue}
                    sessionCount={sessionCounts.get(issue.id) ?? 0}
                    activeAgent={issueAgentMap.get(issue.id)}
                    isActive={selectedId === issue.id}
                    isEpic={issueType(issue) === "epic"}
                    milestone={issue.milestoneId ? milestoneMap.get(issue.milestoneId) : undefined}
                    onSelect={() => handleSelectIssue(issue.id, issueType(issue))}
                  />
                ) : (
                  <FullWidthIssueRow
                    key={issue.id}
                    issue={issue}
                    sessionCount={sessionCounts.get(issue.id) ?? 0}
                    activeAgent={issueAgentMap.get(issue.id)}
                    isEpic={issueType(issue) === "epic"}
                    milestone={issue.milestoneId ? milestoneMap.get(issue.milestoneId) : undefined}
                    onSelect={() => handleSelectIssue(issue.id, issueType(issue))}
                  />
                ),
              )}
            </ul>
          )}
        </div>
        <Pagination total={finalFiltered.length} page={page} onPageChange={setPage} />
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
                  {pagedIssues.map((issue) => (
                    <IssueRow
                      key={issue.id}
                      issue={issue}
                      sessionCount={sessionCounts.get(issue.id) ?? 0}
                      activeAgent={issueAgentMap.get(issue.id)}
                      isActive={selectedId === issue.id}
                      isEpic={issueType(issue) === "epic"}
                      milestone={issue.milestoneId ? milestoneMap.get(issue.milestoneId) : undefined}
                      onSelect={() => {
                        handleSelectIssue(issue.id, issueType(issue))
                        setListDrawerOpen(false)
                      }}
                    />
                  ))}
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
                    className="fs-backdrop absolute inset-0 z-10 bg-black/30 backdrop-blur-[2px]"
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
