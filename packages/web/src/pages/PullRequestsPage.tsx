import clsx from "clsx"
import { ArrowLeft, Box, ChevronDown, ChevronRight, CircleDot, GitPullRequest, Link2, RefreshCw, X } from "lucide-react"
import { useCallback, useEffect, useMemo, useState } from "react"
import { useNavigate, useSearchParams } from "react-router-dom"
import { IssueDetailPanel } from "../components/IssueDetailPanel"
import { LinkedIssueList } from "../components/LinkedIssueList"
import { PrDetailPanel } from "../components/PrDetailPanel"
import { CompactPrRow, FullWidthPrRow, type PrActiveAgent } from "../components/PrRow"
import {
  ActiveIndicator,
  Button,
  CountBadge,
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
import { useRepoStore } from "../stores/repo-store"
import { useSessionStore } from "../stores/session-store"
import { useToastStore } from "../stores/toast-store"
import type { DevListLayout } from "./DevPage"

type PrDetailTab = "pr" | "issue"

type StateFilter = "open" | "closed" | "merged" | "all"

const STATE_FILTERS: { key: StateFilter; label: string }[] = [
  { key: "open", label: "开放" },
  { key: "merged", label: "已合并" },
  { key: "closed", label: "已关闭" },
  { key: "all", label: "全部" },
]

function shortRepo(name: string): string {
  const idx = name.lastIndexOf("/")
  return idx >= 0 ? name.slice(idx + 1) : name
}

function IssueMatchRow({ issue, linked, onToggle }: { issue: Issue; linked: boolean; onToggle: () => void }) {
  return (
    <li>
      <button
        type="button"
        onClick={onToggle}
        className={clsx(
          "group relative flex w-full items-start gap-2 rounded-lg px-3 py-2 text-left transition-colors",
          linked ? "bg-status-success-bg" : "hover:bg-elevated/70",
        )}
      >
        <ActiveIndicator active={linked} className="bg-status-success-solid" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span
              className={clsx(
                "shrink-0 rounded-md px-1.5 py-0.5 font-mono text-[11px] font-semibold",
                issue.state === "open"
                  ? "bg-status-success-bg text-status-success-fg"
                  : "bg-status-running-bg text-status-running-fg",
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
  repoName,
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
  repoName: string | null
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
  const allIssues = useIssueStore((s) => s.issues)
  const [linkedIssues, setLinkedIssues] = useState<Issue[]>([])
  const prRepoId = pr.repoId

  useEffect(() => {
    if (!prRepoId) {
      setLinkedIssues([])
      return
    }
    listPrLinkedIssues(prRepoId, pr.number)
      .then(setLinkedIssues)
      .catch(() => setLinkedIssues([]))
  }, [prRepoId, pr.number])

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
              tab === "pr" ? "border-selected text-link" : "border-transparent text-fg-4 hover:text-fg-2",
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
              tab === "issue" ? "border-selected text-link" : "border-transparent text-fg-4 hover:text-fg-2",
            )}
          >
            <CircleDot className="h-3.5 w-3.5" />
            Issue
            <span
              className={clsx(
                "rounded-full px-1.5 py-0.5 font-mono text-[10px]",
                tab === "issue" ? "bg-brand-tint text-selected" : "bg-elevated text-fg-5",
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
          repoIdOverride={prRepoId}
          repoNameOverride={repoName}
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
          <IssueDetailPanel
            issue={selectedIssue}
            repoIdOverride={selectedIssue.repoId}
            repoNameOverride={repoName}
            onBack={onBackToIssueList}
          />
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

export interface PullRequestsPageProps {
  scopeRepoId?: string | null
  listLayout?: DevListLayout
  agentOnly?: boolean
  syncingAll?: boolean
  onSelectRepoScope?: (repoId: string | null) => void
  onSyncRepo?: (repoId: string | null) => void
}

export function PullRequestsPage({
  scopeRepoId,
  listLayout = "timeline",
  agentOnly = false,
  syncingAll = false,
  onSelectRepoScope,
  onSyncRepo,
}: PullRequestsPageProps = {}) {
  const [stateFilter, setStateFilter] = useState<StateFilter>("open")
  const [searchQuery, setSearchQuery] = useState("")
  const setViewingPr = usePrStore((s) => s.setViewingPr)
  const [issueSearchQuery, setIssueSearchQuery] = useState("")
  const [collapsedRepos, setCollapsedRepos] = useState<Set<string>>(() => new Set())
  const [searchParams, setSearchParams] = useSearchParams()
  const navigate = useNavigate()

  const pulls = usePrStore((s) => s.pulls)
  const storeSyncing = usePrStore((s) => s.syncing)
  const syncPulls = usePrStore((s) => s.syncPulls)
  const syncError = usePrStore((s) => s.syncError)
  const matchingPrId = usePrStore((s) => s.matchingPrId)
  const enterMatchMode = usePrStore((s) => s.enterMatchMode)
  const exitMatchMode = usePrStore((s) => s.exitMatchMode)
  const linkIssue = usePrStore((s) => s.linkIssue)
  const repos = useRepoStore((s) => s.repos)
  const activeRepoId = useRepoStore((s) => s.activeRepoId)
  const allIssues = useIssueStore((s) => s.issues)

  const syncing = syncingAll || storeSyncing
  const isCrossRepo = scopeRepoId === null
  const repoParam = searchParams.get("repo")

  const repoNameById = useMemo(() => new Map(repos.map((r) => [r.id, r.name])), [repos])
  const resolveRepoName = useCallback(
    (pr: PersistentPullRequest): string | undefined => pr.repoName ?? repoNameById.get(pr.repoId),
    [repoNameById],
  )

  const selectedId = searchParams.get("id")
  const tab: PrDetailTab = searchParams.get("tab") === "issue" ? "issue" : "pr"
  const issueId = searchParams.get("issueId")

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
    if (stored && pulls.some((p) => p.id === stored)) {
      setSearchParams(withRepoParam({ id: stored }), { replace: true })
    }
  }, [pulls, searchParams, setSearchParams, withRepoParam])

  const openPr = useCallback(
    (id: string) => {
      setSearchParams(withRepoParam({ id }), { replace: false })
      setViewingPr(id)
    },
    [setSearchParams, setViewingPr, withRepoParam],
  )

  const closePr = useCallback(() => {
    setSearchParams(withRepoParam({}), { replace: false })
    setViewingPr(null)
  }, [setSearchParams, setViewingPr, withRepoParam])

  const changeTab = useCallback(
    (newTab: PrDetailTab) => {
      if (!selectedId) return
      const params: Record<string, string> = { id: selectedId }
      if (newTab === "issue") params.tab = "issue"
      setSearchParams(withRepoParam(params), { replace: false })
    },
    [selectedId, setSearchParams, withRepoParam],
  )

  const openIssueTab = useCallback(
    (iid: string) => {
      if (!selectedId) return
      setSearchParams(withRepoParam({ id: selectedId, tab: "issue", issueId: iid }), { replace: false })
    },
    [selectedId, setSearchParams, withRepoParam],
  )

  const backToIssueList = useCallback(() => {
    if (!selectedId) return
    setSearchParams(withRepoParam({ id: selectedId, tab: "issue" }), { replace: false })
  }, [selectedId, setSearchParams, withRepoParam])

  const matchingPr = matchingPrId ? (pulls.find((p) => p.id === matchingPrId) ?? null) : null
  const matchingPrRepoName = matchingPr ? (resolveRepoName(matchingPr) ?? null) : null

  const [linkedIssueIds, setLinkedIssueIds] = useState<Set<string>>(new Set())

  useEffect(() => {
    if (!matchingPr) {
      setLinkedIssueIds(new Set())
      return
    }
    listPrLinkedIssues(matchingPr.repoId, matchingPr.number)
      .then((linked) => setLinkedIssueIds(new Set(linked.map((i) => i.id))))
      .catch(() => setLinkedIssueIds(new Set()))
  }, [matchingPr])

  const handleToggleLink = async (issue: Issue) => {
    if (!matchingPr) return
    const targetRepoId = matchingPr.repoId
    const isLinked = linkedIssueIds.has(issue.id)
    if (isLinked) {
      const ok = await usePrStore.getState().unlinkIssue(targetRepoId, matchingPr.number, issue.number)
      if (ok)
        setLinkedIssueIds((prev) => {
          const next = new Set(prev)
          next.delete(issue.id)
          return next
        })
    } else {
      const ok = await linkIssue(targetRepoId, matchingPr.number, issue.number)
      if (ok) setLinkedIssueIds((prev) => new Set(prev).add(issue.id))
    }
  }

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

  const getPrActiveAgent = useCallback(
    (pr: PersistentPullRequest): PrActiveAgent | undefined => {
      if (pr.repoId === activeRepoId) {
        return prAgentMap.get(pr.id) ?? pr.activeAgent ?? undefined
      }
      return pr.activeAgent ?? undefined
    },
    [activeRepoId, prAgentMap],
  )

  const openCount = pulls.filter((p) => p.state === "open").length
  const mergedCount = pulls.filter((p) => p.state === "merged").length
  const closedCount = pulls.filter((p) => p.state === "closed").length

  const filtered = useMemo(() => {
    const afterState = stateFilter === "all" ? pulls : pulls.filter((p) => p.state === stateFilter)
    const sq = searchQuery.trim().toLowerCase()
    const afterSearch = !sq
      ? afterState
      : afterState.filter((p) =>
          `#${p.number} ${p.title} ${p.headBranch} ${p.baseBranch} ${resolveRepoName(p) ?? ""}`
            .toLowerCase()
            .includes(sq),
        )
    if (!agentOnly) return afterSearch
    return afterSearch.filter((p) => Boolean(getPrActiveAgent(p)))
  }, [pulls, stateFilter, searchQuery, resolveRepoName, agentOnly, getPrActiveAgent])

  // Match mode strictly filters candidate Issues to the same repository as matchingPr
  const repoScopedIssues = useMemo(
    () => (matchingPr ? allIssues.filter((i) => i.repoId === matchingPr.repoId) : []),
    [allIssues, matchingPr],
  )

  const isq = issueSearchQuery.trim().toLowerCase()
  const filteredIssues = !isq
    ? repoScopedIssues
    : repoScopedIssues.filter((i) => `#${i.number} ${i.title}`.toLowerCase().includes(isq))

  const selectedPr = pulls.find((p) => p.id === selectedId) ?? null
  const showDetail = matchingPr ?? selectedPr

  const groupedByRepo = useMemo(() => {
    if (listLayout !== "by-repo" || !isCrossRepo) return []
    const map = new Map<string, { repoId: string; repoName: string; items: PersistentPullRequest[] }>()
    for (const pr of filtered) {
      const existing = map.get(pr.repoId)
      if (existing) {
        existing.items.push(pr)
      } else {
        map.set(pr.repoId, {
          repoId: pr.repoId,
          repoName: resolveRepoName(pr) ?? pr.repoId,
          items: [pr],
        })
      }
    }
    return [...map.values()]
  }, [listLayout, isCrossRepo, filtered, resolveRepoName])

  const toggleRepoGroup = useCallback((repoId: string) => {
    setCollapsedRepos((prev) => {
      const next = new Set(prev)
      if (next.has(repoId)) next.delete(repoId)
      else next.add(repoId)
      return next
    })
  }, [])

  const handleTriggerSync = useCallback(
    (targetRepoId?: string | null) => {
      if (onSyncRepo) {
        onSyncRepo(targetRepoId !== undefined ? targetRepoId : (scopeRepoId ?? null))
      } else if (activeRepoId) {
        void syncPulls(activeRepoId)
      }
    },
    [onSyncRepo, scopeRepoId, activeRepoId, syncPulls],
  )

  // Keyboard shortcuts: J/K navigate, Esc close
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
        if (matchingPrId) exitMatchMode()
        else if (selectedId) closePr()
      } else if (e.key === "j" || e.key === "J") {
        if (matchingPrId || filtered.length === 0) return
        e.preventDefault()
        const idx = selectedId ? filtered.findIndex((p) => p.id === selectedId) : -1
        const next = filtered[Math.min(idx + 1, filtered.length - 1)]
        if (next) openPr(next.id)
      } else if (e.key === "k" || e.key === "K") {
        if (matchingPrId || filtered.length === 0) return
        e.preventDefault()
        const idx = selectedId ? filtered.findIndex((p) => p.id === selectedId) : filtered.length
        const prev = filtered[Math.max(idx - 1, 0)]
        if (prev) openPr(prev.id)
      }
    }
    document.addEventListener("keydown", onKeyDown)
    return () => document.removeEventListener("keydown", onKeyDown)
  }, [matchingPrId, exitMatchMode, selectedId, closePr, filtered, openPr])

  const showGroupedByRepo = listLayout === "by-repo" && isCrossRepo && !showDetail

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
            {matchingPrRepoName && (
              <div className="flex items-center gap-1.5 border-b border-line bg-base/50 px-3 py-1.5 text-[11px] text-fg-4">
                <Box className="h-3 w-3 shrink-0" />
                <span className="truncate font-mono">仅展示 {shortRepo(matchingPrRepoName)} 内的 Issue</span>
              </div>
            )}
            <div className="border-b border-line px-2.5 py-2">
              <SearchInput value={issueSearchQuery} onChange={setIssueSearchQuery} placeholder="搜索 Issue…" />
            </div>
            <div className="flex-1 overflow-y-auto px-1.5 py-1.5">
              {filteredIssues.length === 0 ? (
                <EmptyState
                  compact
                  icon={<CircleDot className="h-4 w-4" />}
                  title={repoScopedIssues.length === 0 ? "该仓库暂无 Issue，请先同步" : "无匹配 Issue"}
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
            {!onSyncRepo && activeRepoId && (
              <IconButton
                size="md"
                variant="secondary"
                onClick={() => handleTriggerSync()}
                disabled={syncing}
                title="同步 PR"
                aria-label="同步 PR"
                className="ml-auto md:order-last md:ml-0"
              >
                <RefreshCw className={clsx("h-3.5 w-3.5", syncing && "animate-spin")} />
              </IconButton>
            )}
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
              <SearchInput value={searchQuery} onChange={setSearchQuery} placeholder="搜索 PR、分支或仓库…" />
            </div>
          </div>
        ) : (
          <>
            <PanelHeader
              title="Pull Requests"
              icon={<GitPullRequest className="h-3.5 w-3.5" />}
              actions={
                repos.length > 0 ? (
                  <IconButton
                    size="xs"
                    onClick={() => handleTriggerSync()}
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
                        ? "bg-brand-tint text-selected shadow-2xs"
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
            {repos.length === 0 ? (
              <EmptyState
                compact
                icon={<GitPullRequest className="h-4 w-4" />}
                title="暂无代码仓库"
                description="请先在仓库管理中添加代码仓库"
              />
            ) : filtered.length === 0 ? (
              <EmptyState
                compact
                icon={<GitPullRequest className="h-4 w-4" />}
                title={pulls.length === 0 ? "暂无 Pull Request" : "没有匹配的 PR"}
                description={
                  pulls.length === 0
                    ? "同步远端仓库的 Pull Requests 后即可查看与审查"
                    : agentOnly
                      ? "当前筛选范围内没有正在由 Agent 处理的 PR"
                      : "尝试切换状态或搜索词"
                }
                action={
                  pulls.length === 0 ? (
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
                          {collapsed ? (
                            <ChevronRight className="h-3.5 w-3.5" />
                          ) : (
                            <ChevronDown className="h-3.5 w-3.5" />
                          )}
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
                          {group.items.map((pr) => (
                            <FullWidthPrRow
                              key={pr.id}
                              pr={pr}
                              activeAgent={getPrActiveAgent(pr)}
                              onSelect={() => openPr(pr.id)}
                            />
                          ))}
                        </ul>
                      )}
                    </section>
                  )
                })}
              </div>
            ) : (
              <ul className={clsx(showDetail ? "space-y-0.5" : "space-y-1")}>
                {filtered.map((pr) => {
                  const resolvedName = resolveRepoName(pr)
                  const badge = isCrossRepo && resolvedName ? shortRepo(resolvedName) : undefined
                  const onClickRepo = badge && onSelectRepoScope ? () => onSelectRepoScope(pr.repoId) : undefined
                  return showDetail ? (
                    <CompactPrRow
                      key={pr.id}
                      pr={pr}
                      isActive={pr.id === (selectedId ?? matchingPrId)}
                      activeAgent={getPrActiveAgent(pr)}
                      repoBadge={badge}
                      onClickRepo={onClickRepo}
                      onSelect={() => openPr(pr.id)}
                    />
                  ) : (
                    <FullWidthPrRow
                      key={pr.id}
                      pr={pr}
                      activeAgent={getPrActiveAgent(pr)}
                      repoBadge={badge}
                      onClickRepo={onClickRepo}
                      onSelect={() => openPr(pr.id)}
                    />
                  )
                })}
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
            repoName={resolveRepoName(showDetail) ?? null}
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
              navigate(`/dev/issues?repo=${encodeURIComponent(showDetail.repoId)}&id=${encodeURIComponent(iid)}`)
            }}
          />
        </div>
      )}
    </div>
  )
}
