import clsx from "clsx"
import {
  Bot,
  Box,
  Check,
  ChevronDown,
  CircleDot,
  FolderKanban,
  GitPullRequest,
  Kanban,
  Layers,
  List,
  RefreshCw,
} from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useLocation, useNavigate, useSearchParams } from "react-router-dom"
import { KanbanBoard } from "../components/KanbanBoard"
import { PeerBadge } from "../components/PeerBadge"
import { Button, CountBadge, SearchInput, SegmentedControl } from "../components/ui"
import * as api from "../lib/api-client"
import { useIssueStore } from "../stores/issue-store"
import { usePrStore } from "../stores/pr-store"
import { useRepoStore } from "../stores/repo-store"
import { useToastStore } from "../stores/toast-store"
import { IssuesPage } from "./IssuesPage"
import { PullRequestsPage } from "./PullRequestsPage"

type Segment = "issues" | "pulls" | "board"
export type DevListLayout = "timeline" | "by-repo"

const LAYOUT_STORAGE_KEY = "fs:dev-list-layout"

function shortRepo(name: string): string {
  const idx = name.lastIndexOf("/")
  return idx >= 0 ? name.slice(idx + 1) : name
}

function readStoredLayout(): DevListLayout {
  try {
    return localStorage.getItem(LAYOUT_STORAGE_KEY) === "by-repo" ? "by-repo" : "timeline"
  } catch {
    return "timeline"
  }
}

function DevRepoSelector({
  scopeRepoId,
  onSelect,
  openCountByRepo,
  totalOpenCount,
}: {
  scopeRepoId: string | null
  onSelect: (repoId: string | null) => void
  openCountByRepo: Map<string, number>
  totalOpenCount: number
}) {
  const repos = useRepoStore((s) => s.repos)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false)
    }
    document.addEventListener("mousedown", onDown)
    document.addEventListener("keydown", onKey)
    return () => {
      document.removeEventListener("mousedown", onDown)
      document.removeEventListener("keydown", onKey)
    }
  }, [open])

  const selectedRepo = scopeRepoId ? repos.find((r) => r.id === scopeRepoId) : null
  const filteredRepos = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return repos
    return repos.filter((r) => r.name.toLowerCase().includes(q))
  }, [repos, query])

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => {
          setOpen((v) => !v)
          setQuery("")
        }}
        aria-haspopup="listbox"
        aria-expanded={open}
        className={clsx(
          "flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors",
          scopeRepoId
            ? "border-blue-500/35 bg-blue-500/10 text-accent hover:bg-blue-500/15"
            : "border-line bg-base text-fg-2 hover:border-line-hard hover:bg-elevated/70 hover:text-fg",
        )}
      >
        {selectedRepo ? (
          <Box className="h-3.5 w-3.5 shrink-0" />
        ) : (
          <Layers className="h-3.5 w-3.5 shrink-0 text-fg-4" />
        )}
        <span className="max-w-[140px] truncate">
          {selectedRepo ? shortRepo(selectedRepo.name) : `全部仓库 (${repos.length})`}
        </span>
        <ChevronDown className={clsx("h-3.5 w-3.5 shrink-0 opacity-60 transition-transform", open && "rotate-180")} />
      </button>

      {open && (
        <div className="fs-popover absolute left-0 top-full z-50 mt-1.5 w-64 overflow-hidden rounded-xl">
          {repos.length > 5 && (
            <div className="border-b border-line/80 p-2">
              <SearchInput value={query} onChange={setQuery} placeholder="筛选仓库…" />
            </div>
          )}
          <div role="listbox" aria-label="选择仓库范围" className="max-h-72 overflow-y-auto p-1">
            {!query.trim() && (
              <button
                type="button"
                role="option"
                aria-selected={scopeRepoId === null}
                onClick={() => {
                  onSelect(null)
                  setOpen(false)
                }}
                className={clsx(
                  "flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition-colors",
                  scopeRepoId === null
                    ? "bg-blue-500/12 font-medium text-accent"
                    : "text-fg-2 hover:bg-elevated/80 hover:text-fg",
                )}
              >
                <Layers className="h-3.5 w-3.5 shrink-0" />
                <span className="min-w-0 flex-1 truncate">全部仓库</span>
                <CountBadge count={totalOpenCount} highlight={scopeRepoId === null} />
                {scopeRepoId === null && <Check className="h-3.5 w-3.5 shrink-0" />}
              </button>
            )}

            {filteredRepos.length === 0 ? (
              <p className="px-3 py-4 text-center text-xs text-fg-4">没有匹配的仓库</p>
            ) : (
              filteredRepos.map((repo) => {
                const active = scopeRepoId === repo.id
                const cnt = openCountByRepo.get(repo.id) ?? 0
                return (
                  <button
                    key={repo.id}
                    type="button"
                    role="option"
                    aria-selected={active}
                    onClick={() => {
                      onSelect(repo.id)
                      setOpen(false)
                    }}
                    className={clsx(
                      "flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition-colors",
                      active
                        ? "bg-blue-500/12 font-medium text-accent"
                        : "text-fg-2 hover:bg-elevated/80 hover:text-fg",
                    )}
                  >
                    <Box className="h-3.5 w-3.5 shrink-0 text-fg-4" />
                    <span className="min-w-0 flex-1 truncate font-mono text-[11px]" title={repo.name}>
                      {shortRepo(repo.name)}
                    </span>
                    <PeerBadge peerName={repo.peerName} isLocal={repo.isLocal} />
                    {cnt > 0 && <CountBadge count={cnt} highlight={active} />}
                    {active && <Check className="h-3.5 w-3.5 shrink-0" />}
                  </button>
                )
              })
            )}
          </div>
        </div>
      )}
    </div>
  )
}

export function DevPage() {
  const navigate = useNavigate()
  const location = useLocation()
  const [searchParams, setSearchParams] = useSearchParams()
  const repos = useRepoStore((s) => s.repos)
  const issues = useIssueStore((s) => s.issues)
  const pulls = usePrStore((s) => s.pulls)
  const loadDevIssues = useIssueStore((s) => s.loadDevIssues)
  const loadDevPulls = usePrStore((s) => s.loadDevPulls)
  const addToast = useToastStore((s) => s.addToast)

  const segment: Segment = location.pathname.endsWith("/pulls")
    ? "pulls"
    : location.pathname.endsWith("/board")
      ? "board"
      : "issues"

  const rawRepoParam = searchParams.get("repo")
  const scopeRepoId = useMemo(() => {
    if (!rawRepoParam || rawRepoParam === "all") return null
    const matched = repos.find((r) => r.id === rawRepoParam || r.name === rawRepoParam)
    return matched ? matched.id : rawRepoParam
  }, [rawRepoParam, repos])

  const [listLayout, setListLayout] = useState<DevListLayout>(readStoredLayout)
  const [agentOnly, setAgentOnly] = useState(false)
  const [syncingAll, setSyncingAll] = useState(false)
  const [boardRefreshKey, setBoardRefreshKey] = useState(0)

  const handleLayoutChange = useCallback((next: DevListLayout) => {
    setListLayout(next)
    try {
      localStorage.setItem(LAYOUT_STORAGE_KEY, next)
    } catch {
      // ignore storage failure
    }
  }, [])

  // Load cross-repo (or single-repo) Issues + PRs whenever scope changes.
  useEffect(() => {
    void loadDevIssues(scopeRepoId)
    void loadDevPulls(scopeRepoId)
  }, [scopeRepoId, loadDevIssues, loadDevPulls])

  const handleSelectRepoScope = useCallback(
    (nextRepoId: string | null) => {
      const next = new URLSearchParams(searchParams)
      if (nextRepoId) next.set("repo", nextRepoId)
      else next.delete("repo")
      // Clear milestone filter when switching scope so stale milestones don't hide results.
      useIssueStore.getState().setMilestoneFilter(null)
      setSearchParams(next, { replace: true })
    },
    [searchParams, setSearchParams],
  )

  const handleSegmentChange = useCallback(
    (nextSeg: Segment) => {
      const next = new URLSearchParams()
      if (scopeRepoId) next.set("repo", scopeRepoId)
      const qs = next.toString()
      navigate(`/dev/${nextSeg}${qs ? `?${qs}` : ""}`)
    },
    [navigate, scopeRepoId],
  )

  const handleSync = useCallback(
    async (targetRepoId?: string | null) => {
      const effectiveTarget = targetRepoId !== undefined ? targetRepoId : scopeRepoId
      setSyncingAll(true)
      try {
        const res = await api.syncDev(effectiveTarget)
        await Promise.all([loadDevIssues(scopeRepoId), loadDevPulls(scopeRepoId)])
        setBoardRefreshKey((k) => k + 1)
        if (res.failed.length === 0) {
          addToast(
            effectiveTarget ? "仓库同步完成" : `已同步 ${res.synced}/${res.total} 个仓库的 Issues 与 PRs`,
            "success",
          )
        } else if (res.synced > 0) {
          const failedNames = res.failed.map((f) => shortRepo(f.repoName)).join("、")
          addToast(`已同步 ${res.synced}/${res.total} 个仓库；失败：${failedNames}`, "warning")
        } else {
          addToast(res.failed[0]?.error || "同步失败，请检查 Git Host 令牌配置", "error")
        }
      } catch (err) {
        addToast(err instanceof Error ? err.message : "同步失败", "error")
      } finally {
        setSyncingAll(false)
      }
    },
    [scopeRepoId, loadDevIssues, loadDevPulls, addToast],
  )

  const openIssueCount = useMemo(() => issues.filter((i) => i.state === "open").length, [issues])
  const openPrCount = useMemo(() => pulls.filter((p) => p.state === "open").length, [pulls])

  const activeAgentCount = useMemo(() => {
    if (segment === "issues") return issues.filter((i) => Boolean(i.activeAgent)).length
    return pulls.filter((p) => Boolean(p.activeAgent)).length
  }, [segment, issues, pulls])

  const openCountByRepo = useMemo(() => {
    const map = new Map<string, number>()
    if (segment === "issues") {
      for (const i of issues) {
        if (i.state === "open") map.set(i.repoId, (map.get(i.repoId) ?? 0) + 1)
      }
    } else {
      for (const p of pulls) {
        if (p.state === "open") map.set(p.repoId, (map.get(p.repoId) ?? 0) + 1)
      }
    }
    return map
  }, [segment, issues, pulls])

  // Keyboard shortcuts: 1 -> Issues, 2 -> PRs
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
      if (e.key === "1") handleSegmentChange("issues")
      else if (e.key === "2") handleSegmentChange("pulls")
      else if (e.key === "3") handleSegmentChange("board")
    }
    document.addEventListener("keydown", onKeyDown)
    return () => document.removeEventListener("keydown", onKeyDown)
  }, [handleSegmentChange])

  const effectiveLayout: DevListLayout = scopeRepoId ? "timeline" : listLayout

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="fs-glass-base flex min-h-12 shrink-0 flex-wrap items-center gap-2 border-b border-line px-3 py-1.5">
        <SegmentedControl
          ariaLabel="研发视图切换"
          value={segment}
          onChange={handleSegmentChange}
          options={[
            {
              value: "issues",
              label: (
                <>
                  <CircleDot className="h-3.5 w-3.5" />
                  Issues
                </>
              ),
              badge: openIssueCount,
            },
            {
              value: "pulls",
              label: (
                <>
                  <GitPullRequest className="h-3.5 w-3.5" />
                  PRs
                </>
              ),
              badge: openPrCount,
            },
            {
              value: "board",
              label: (
                <>
                  <Kanban className="h-3.5 w-3.5" />
                  看板
                </>
              ),
            },
          ]}
        />

        <DevRepoSelector
          scopeRepoId={scopeRepoId}
          onSelect={handleSelectRepoScope}
          openCountByRepo={openCountByRepo}
          totalOpenCount={segment === "pulls" ? openPrCount : openIssueCount}
        />

        {!scopeRepoId && segment !== "board" && (
          <SegmentedControl
            ariaLabel="列表分组方式"
            size="xs"
            value={listLayout}
            onChange={handleLayoutChange}
            className="hidden sm:inline-flex"
            options={[
              {
                value: "timeline",
                label: (
                  <>
                    <List className="h-3 w-3" />
                    时间流
                  </>
                ),
              },
              {
                value: "by-repo",
                label: (
                  <>
                    <FolderKanban className="h-3 w-3" />
                    按仓库
                  </>
                ),
              },
            ]}
          />
        )}

        <button
          type="button"
          onClick={() => setAgentOnly((v) => !v)}
          aria-pressed={agentOnly}
          title="仅显示有 Agent 关联处理中的条目"
          className={clsx(
            "flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors",
            agentOnly
              ? "border-blue-500/40 bg-blue-500/12 text-accent shadow-2xs"
              : "border-line bg-base text-fg-3 hover:border-line-hard hover:bg-elevated/70 hover:text-fg",
          )}
        >
          <Bot className="h-3.5 w-3.5 shrink-0" />
          <span className="hidden md:inline">Agent 处理中</span>
          {activeAgentCount > 0 && <CountBadge count={activeAgentCount} highlight={agentOnly} />}
        </button>

        <div className="ml-auto flex items-center gap-1.5">
          <Button
            variant="secondary"
            size="sm"
            disabled={syncingAll || repos.length === 0}
            onClick={() => void handleSync()}
            title={scopeRepoId ? "同步当前筛选仓库" : "并发同步全部仓库的 Issues 与 PRs"}
          >
            <RefreshCw className={clsx("h-3.5 w-3.5", syncingAll && "animate-spin")} />
            <span className="hidden sm:inline">{syncingAll ? "同步中…" : scopeRepoId ? "同步该仓" : "同步全部"}</span>
          </Button>
        </div>
      </div>

      <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
        {segment === "issues" ? (
          <IssuesPage
            scopeRepoId={scopeRepoId}
            listLayout={effectiveLayout}
            agentOnly={agentOnly}
            syncingAll={syncingAll}
            onSelectRepoScope={handleSelectRepoScope}
            onSyncRepo={(rid) => void handleSync(rid)}
          />
        ) : segment === "pulls" ? (
          <PullRequestsPage
            scopeRepoId={scopeRepoId}
            listLayout={effectiveLayout}
            agentOnly={agentOnly}
            syncingAll={syncingAll}
            onSelectRepoScope={handleSelectRepoScope}
            onSyncRepo={(rid) => void handleSync(rid)}
          />
        ) : (
          <KanbanBoard repoId={scopeRepoId} agentOnly={agentOnly} refreshKey={boardRefreshKey} />
        )}
      </div>
    </div>
  )
}
