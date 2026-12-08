import clsx from "clsx"
import { ArrowLeft, CircleDot, GitPullRequest, Link2, RefreshCw, X } from "lucide-react"
import { useCallback, useEffect, useMemo, useState } from "react"
import { useNavigate, useSearchParams } from "react-router-dom"
import { IssueDetailPanel } from "../components/IssueDetailPanel"
import { LinkedIssueList } from "../components/LinkedIssueList"
import { PrDetailPanel } from "../components/PrDetailPanel"
import { CompactPrRow, FullWidthPrRow, type PrActiveAgent } from "../components/PrRow"
import {
  ActiveIndicator,
  Button,
  EmptyState,
  IconButton,
  PanelHeader,
  SearchInput,
  SegmentedControl,
} from "../components/ui"
import { type Issue, listPrLinkedIssues, type PersistentPullRequest } from "../lib/api-client"
import { useCustomAgentStore } from "../stores/custom-agent-store"
import { useIssueStore } from "../stores/issue-store"
import { usePrStore } from "../stores/pr-store"
import { selectActiveRepoName, useRepoStore } from "../stores/repo-store"
import { useSessionStore } from "../stores/session-store"
import { useToastStore } from "../stores/toast-store"

type PrDetailTab = "pr" | "issue"

type StateFilter = "open" | "closed" | "merged" | "all"

const STATE_FILTERS: { key: StateFilter; label: string }[] = [
  { key: "open", label: "开放" },
  { key: "merged", label: "已合并" },
  { key: "closed", label: "已关闭" },
  { key: "all", label: "全部" },
]

function IssueMatchRow({ issue, linked, onToggle }: { issue: Issue; linked: boolean; onToggle: () => void }) {
  return (
    <li>
      <button
        type="button"
        onClick={onToggle}
        className={clsx(
          "group relative flex w-full items-start gap-2 rounded-lg px-3 py-2 text-left transition-colors",
          linked ? "bg-emerald-500/10" : "hover:bg-elevated/70",
        )}
      >
        <ActiveIndicator active={linked} className="bg-emerald-500" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span
              className={clsx(
                "shrink-0 rounded-md px-1.5 py-0.5 font-mono text-[11px] font-semibold",
                issue.state === "open" ? "bg-emerald-500/12 text-success" : "bg-purple-500/12 text-purple",
              )}
            >
              #{issue.number}
            </span>
            <span className="min-w-0 truncate text-xs font-medium text-fg-2">{issue.title}</span>
            {linked && <Link2 className="ml-auto h-3.5 w-3.5 shrink-0 text-success" />}
          </div>
        </div>
      </button>
    </li>
  )
}

function PrDetailWithTabs({
  pr,
  tab,
  issueId,
  onTabChange,
  onSelectIssue,
  onBackToIssueList,
  onBack,
  onClose,
  onEnterMatch,
  onNavigateToIssue,
}: {
  pr: PersistentPullRequest
  tab: PrDetailTab
  issueId: string | null
  onTabChange: (tab: PrDetailTab) => void
  onSelectIssue: (issueId: string) => void
  onBackToIssueList: () => void
  onBack?: () => void
  onClose?: () => void
  onEnterMatch: () => void
  onNavigateToIssue?: (issueId: string) => void
}) {
  const activeRepoId = useRepoStore((s) => s.activeRepoId)
  const allIssues = useIssueStore((s) => s.issues)
  const [linkedIssues, setLinkedIssues] = useState<Issue[]>([])

  useEffect(() => {
    if (!activeRepoId) {
      setLinkedIssues([])
      return
    }
    listPrLinkedIssues(activeRepoId, pr.number)
      .then(setLinkedIssues)
      .catch(() => setLinkedIssues([]))
  }, [activeRepoId, pr.number])

  const selectedIssue = issueId
    ? (allIssues.find((i) => i.id === issueId) ?? linkedIssues.find((i) => i.id === issueId) ?? null)
    : null

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      {linkedIssues.length > 0 && (
        <div className="flex shrink-0 items-center border-b border-line bg-surface">
          <button
            type="button"
            onClick={() => onTabChange("pr")}
            className={clsx(
              "flex items-center gap-1.5 border-b-2 px-4 py-2.5 text-xs font-medium transition-colors",
              tab === "pr" ? "border-blue-500 text-fg" : "border-transparent text-fg-4 hover:text-fg-2",
            )}
          >
            <GitPullRequest className="h-3.5 w-3.5" />
            PR
          </button>
          <button
            type="button"
            onClick={() => onTabChange("issue")}
            className={clsx(
              "flex items-center gap-1.5 border-b-2 px-4 py-2.5 text-xs font-medium transition-colors",
              tab === "issue" ? "border-blue-500 text-fg" : "border-transparent text-fg-4 hover:text-fg-2",
            )}
          >
            <CircleDot className="h-3.5 w-3.5" />
            Issue
            <span
              className={clsx(
                "rounded-full px-1.5 py-0.5 font-mono text-[10px]",
                tab === "issue" ? "bg-blue-500/10 text-blue-500" : "bg-elevated text-fg-5",
              )}
            >
              {linkedIssues.length}
            </span>
          </button>
        </div>
      )}

      {tab === "pr" || linkedIssues.length === 0 ? (
        <PrDetailPanel
          pr={pr}
          onBack={onBack}
          onClose={onClose}
          onEnterMatch={onEnterMatch}
          onNavigateToIssue={onNavigateToIssue}
        />
      ) : selectedIssue ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="flex shrink-0 items-center border-b border-line bg-elevated/30 px-4 py-2">
            <button
              type="button"
              onClick={onBackToIssueList}
              className="flex items-center gap-1 rounded-md px-2 py-1 text-xs text-fg-3 transition-colors hover:bg-elevated hover:text-fg"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              返回列表
            </button>
          </div>
          <IssueDetailPanel issue={selectedIssue} onBack={onBackToIssueList} />
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto max-w-3xl px-4 py-6 md:px-6">
            <LinkedIssueList issues={linkedIssues} onSelect={onSelectIssue} />
          </div>
        </div>
      )}
    </div>
  )
}

export function PullRequestsPage() {
  const [stateFilter, setStateFilter] = useState<StateFilter>("open")
  const [searchQuery, setSearchQuery] = useState("")
  const setViewingPr = usePrStore((s) => s.setViewingPr)
  const [issueSearchQuery, setIssueSearchQuery] = useState("")
  const [searchParams, setSearchParams] = useSearchParams()
  const navigate = useNavigate()
  const repoName = useRepoStore(selectActiveRepoName)

  const pulls = usePrStore((s) => s.pulls)
  const syncing = usePrStore((s) => s.syncing)
  const syncPulls = usePrStore((s) => s.syncPulls)
  const syncError = usePrStore((s) => s.syncError)
  const matchingPrId = usePrStore((s) => s.matchingPrId)
  const enterMatchMode = usePrStore((s) => s.enterMatchMode)
  const exitMatchMode = usePrStore((s) => s.exitMatchMode)
  const linkIssue = usePrStore((s) => s.linkIssue)
  const activeRepoId = useRepoStore((s) => s.activeRepoId)
  const allIssues = useIssueStore((s) => s.issues)

  const selectedId = searchParams.get("id")
  const tab: PrDetailTab = searchParams.get("tab") === "issue" ? "issue" : "pr"
  const issueId = searchParams.get("issueId")

  useEffect(() => {
    if (syncError) useToastStore.getState().addToast(syncError, "error")
  }, [syncError])

  useEffect(() => {
    const legacy = searchParams.get("prId")
    if (!legacy) return
    const next = new URLSearchParams(searchParams)
    next.delete("prId")
    next.set("id", legacy)
    setSearchParams(next, { replace: true })
  }, [searchParams, setSearchParams])

  useEffect(() => {
    if (searchParams.get("id")) return
    const stored = usePrStore.getState().viewingPrId
    if (stored) setSearchParams({ id: stored }, { replace: true })
  }, [setSearchParams, searchParams.get]) // eslint-disable-line react-hooks/exhaustive-deps

  const openPr = useCallback(
    (id: string) => {
      setSearchParams({ id }, { replace: false })
      setViewingPr(id)
    },
    [setSearchParams, setViewingPr],
  )

  const closePr = useCallback(() => {
    setSearchParams({}, { replace: false })
    setViewingPr(null)
  }, [setSearchParams, setViewingPr])

  const changeTab = useCallback(
    (newTab: PrDetailTab) => {
      if (!selectedId) return
      const params: Record<string, string> = { id: selectedId }
      if (newTab === "issue") params.tab = "issue"
      setSearchParams(params, { replace: false })
    },
    [selectedId, setSearchParams],
  )

  const openIssueTab = useCallback(
    (iid: string) => {
      if (!selectedId) return
      setSearchParams({ id: selectedId, tab: "issue", issueId: iid }, { replace: false })
    },
    [selectedId, setSearchParams],
  )

  const backToIssueList = useCallback(() => {
    if (!selectedId) return
    setSearchParams({ id: selectedId, tab: "issue" }, { replace: false })
  }, [selectedId, setSearchParams])

  const matchingPr = matchingPrId ? (pulls.find((p) => p.id === matchingPrId) ?? null) : null

  const [linkedIssueIds, setLinkedIssueIds] = useState<Set<string>>(new Set())

  useEffect(() => {
    if (!activeRepoId || !matchingPr) {
      setLinkedIssueIds(new Set())
      return
    }
    listPrLinkedIssues(activeRepoId, matchingPr.number)
      .then((linked) => setLinkedIssueIds(new Set(linked.map((i) => i.id))))
      .catch(() => setLinkedIssueIds(new Set()))
  }, [activeRepoId, matchingPr])

  const handleToggleLink = async (issue: Issue) => {
    if (!matchingPr) return
    const isLinked = linkedIssueIds.has(issue.id)
    if (isLinked) {
      const ok = await usePrStore.getState().unlinkIssue(activeRepoId!, matchingPr.number, issue.number)
      if (ok)
        setLinkedIssueIds((prev) => {
          const next = new Set(prev)
          next.delete(issue.id)
          return next
        })
    } else {
      const ok = await linkIssue(activeRepoId!, matchingPr.number, issue.number)
      if (ok) setLinkedIssueIds((prev) => new Set(prev).add(issue.id))
    }
  }

  const openCount = pulls.filter((p) => p.state === "open").length
  const mergedCount = pulls.filter((p) => p.state === "merged").length
  const closedCount = pulls.filter((p) => p.state === "closed").length

  const afterState = stateFilter === "all" ? pulls : pulls.filter((p) => p.state === stateFilter)
  const sq = searchQuery.trim().toLowerCase()
  const filtered = !sq
    ? afterState
    : afterState.filter((p) => `#${p.number} ${p.title} ${p.headBranch} ${p.baseBranch}`.toLowerCase().includes(sq))

  const isq = issueSearchQuery.trim().toLowerCase()
  const filteredIssues = !isq
    ? allIssues
    : allIssues.filter((i) => `#${i.number} ${i.title}`.toLowerCase().includes(isq))

  const selectedPr = pulls.find((p) => p.id === selectedId) ?? null
  const showDetail = activeRepoId ? (matchingPr ?? selectedPr) : null

  const sessions = useSessionStore((s) => s.sessions)
  const sessionStatuses = useSessionStore((s) => s.sessionStatuses)
  const allSessionLinks = useSessionStore((s) => s.allSessionLinks)
  const customAgents = useCustomAgentStore((s) => s.agents)

  const prAgentMap = useMemo(() => {
    const customMap = new Map(customAgents.map((a) => [a.id, a]))
    const byPr = new Map<string, PrActiveAgent>()
    for (const session of sessions) {
      if (session.parentID) continue
      const links = allSessionLinks[session.id]
      if (!links?.pullRequests?.length) continue
      const ca = session.customAgentId ? customMap.get(session.customAgentId) : undefined
      const name = ca?.name ?? session.agent?.trim()
      if (!name) continue
      const st = sessionStatuses[session.id]
      const running = st === "busy" || st === "retry"
      for (const linkedPr of links.pullRequests) {
        const existing = byPr.get(linkedPr.id)
        if (!existing || (running && !existing.running)) {
          byPr.set(linkedPr.id, { id: ca?.id ?? session.customAgentId, name, running })
        }
      }
    }
    return byPr
  }, [sessions, sessionStatuses, allSessionLinks, customAgents])

  return (
    <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
      <div
        className={clsx(
          "shrink-0 flex-col bg-surface",
          showDetail ? "hidden md:flex md:w-[272px] border-r border-line" : "flex w-full",
        )}
      >
        {matchingPrId ? (
          <>
            <PanelHeader
              title="选择 Issue 关联"
              icon={<Link2 className="h-3.5 w-3.5" />}
              actions={
                <Button variant="ghost" size="xs" onClick={exitMatchMode}>
                  <X className="h-3.5 w-3.5" />
                  完成
                </Button>
              }
            />
            <div className="border-b border-line px-2.5 py-2">
              <SearchInput value={issueSearchQuery} onChange={setIssueSearchQuery} placeholder="搜索 Issue…" />
            </div>
            <div className="flex-1 overflow-y-auto px-1.5 py-1.5">
              {filteredIssues.length === 0 ? (
                <EmptyState
                  compact
                  icon={<CircleDot className="h-4 w-4" />}
                  title={allIssues.length === 0 ? "暂无 Issue，请先同步" : "无匹配 Issue"}
                />
              ) : (
                <ul className="space-y-0.5">
                  {filteredIssues.map((issue) => (
                    <IssueMatchRow
                      key={issue.id}
                      issue={issue}
                      linked={linkedIssueIds.has(issue.id)}
                      onToggle={() => void handleToggleLink(issue)}
                    />
                  ))}
                </ul>
              )}
            </div>
          </>
        ) : !showDetail ? (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-2 border-b border-line bg-base/45 px-4 py-2.5">
            {/* Sync: right-aligned on mobile, end of row on desktop */}
            <IconButton
              size="md"
              variant="secondary"
              onClick={() => activeRepoId && void syncPulls(activeRepoId)}
              disabled={syncing || !activeRepoId}
              title="同步 PR"
              aria-label="同步 PR"
              className="ml-auto md:order-last md:ml-0"
            >
              <RefreshCw className={clsx("h-3.5 w-3.5", syncing && "animate-spin")} />
            </IconButton>
            {/* State filters */}
            <div className="w-full md:order-1 md:w-auto">
              <SegmentedControl
                ariaLabel="按状态筛选 PR"
                value={stateFilter}
                onChange={setStateFilter}
                options={STATE_FILTERS.map(({ key, label }) => ({
                  value: key,
                  label,
                  badge:
                    key === "open"
                      ? openCount
                      : key === "merged"
                        ? mergedCount
                        : key === "closed"
                          ? closedCount
                          : pulls.length,
                }))}
              />
            </div>
            {/* Search */}
            <div className="w-full md:order-2 md:w-auto md:min-w-0 md:flex-1 md:px-1">
              <SearchInput value={searchQuery} onChange={setSearchQuery} placeholder="搜索 PR…" />
            </div>
          </div>
        ) : (
          <>
            <PanelHeader
              title="Pull Requests"
              icon={<GitPullRequest className="h-3.5 w-3.5" />}
              actions={
                activeRepoId ? (
                  <IconButton
                    size="xs"
                    onClick={() => activeRepoId && void syncPulls(activeRepoId)}
                    disabled={syncing}
                    title="同步"
                    aria-label="同步 PR"
                  >
                    <RefreshCw className={clsx("h-3.5 w-3.5", syncing && "animate-spin")} />
                  </IconButton>
                ) : undefined
              }
            />
            <div className="grid grid-cols-2 gap-1 border-b border-line px-2 py-2">
              {STATE_FILTERS.map(({ key, label }) => {
                const count =
                  key === "open"
                    ? openCount
                    : key === "merged"
                      ? mergedCount
                      : key === "closed"
                        ? closedCount
                        : pulls.length
                const active = stateFilter === key
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setStateFilter(key)}
                    className={clsx(
                      "flex items-center justify-between rounded-lg px-2 py-1 text-[11px] font-medium transition-colors",
                      active
                        ? "bg-blue-500/12 text-accent shadow-2xs"
                        : "text-fg-4 hover:bg-elevated/70 hover:text-fg-2",
                    )}
                  >
                    <span>{label}</span>
                    <span className="font-mono text-[10px] tabular-nums opacity-80">{count}</span>
                  </button>
                )
              })}
            </div>
            <div className="border-b border-line px-2.5 py-2">
              <SearchInput value={searchQuery} onChange={setSearchQuery} placeholder="搜索 PR…" />
            </div>
          </>
        )}

        {!matchingPrId && (
          <div className={clsx("flex-1 overflow-y-auto", showDetail ? "px-1.5 py-1.5" : "px-3 py-2.5")}>
            {!activeRepoId ? (
              <EmptyState compact icon={<GitPullRequest className="h-4 w-4" />} title="请先选择一个仓库" />
            ) : filtered.length === 0 ? (
              <EmptyState
                compact
                icon={<GitPullRequest className="h-4 w-4" />}
                title={pulls.length === 0 ? "暂无 Pull Request" : "没有匹配的 PR"}
                description={
                  pulls.length === 0 ? "同步远端仓库的 Pull Requests 后即可查看与审查" : "尝试切换状态或搜索词"
                }
                action={
                  pulls.length === 0 && activeRepoId ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={syncing}
                      onClick={() => void syncPulls(activeRepoId)}
                    >
                      <RefreshCw className={clsx("h-3.5 w-3.5", syncing && "animate-spin")} />
                      立即同步
                    </Button>
                  ) : undefined
                }
              />
            ) : (
              <ul className={clsx(showDetail ? "space-y-0.5" : "space-y-1")}>
                {filtered.map((pr) =>
                  showDetail ? (
                    <CompactPrRow
                      key={pr.id}
                      pr={pr}
                      isActive={pr.id === (selectedId ?? matchingPrId)}
                      activeAgent={prAgentMap.get(pr.id)}
                      onSelect={() => openPr(pr.id)}
                    />
                  ) : (
                    <FullWidthPrRow
                      key={pr.id}
                      pr={pr}
                      activeAgent={prAgentMap.get(pr.id)}
                      onSelect={() => openPr(pr.id)}
                    />
                  ),
                )}
              </ul>
            )}
          </div>
        )}
      </div>

      {showDetail && (
        <div className="flex min-w-0 flex-1 flex-col bg-base">
          <PrDetailWithTabs
            key={`${showDetail.id}-${matchingPrId ?? "view"}`}
            pr={showDetail}
            tab={tab}
            issueId={issueId}
            onTabChange={changeTab}
            onSelectIssue={openIssueTab}
            onBackToIssueList={backToIssueList}
            onBack={() => {
              closePr()
              if (matchingPrId) exitMatchMode()
            }}
            onClose={() => {
              closePr()
              if (matchingPrId) exitMatchMode()
            }}
            onEnterMatch={() => enterMatchMode(showDetail.id)}
            onNavigateToIssue={(iid) => {
              if (!repoName) return
              navigate(`/${encodeURIComponent(repoName)}/dev/issues?id=${encodeURIComponent(iid)}`)
            }}
          />
        </div>
      )}
    </div>
  )
}
