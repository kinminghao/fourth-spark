import clsx from "clsx"
import { ChevronDown, Plus, RefreshCw } from "lucide-react"
import { useMemo } from "react"
import { useIssueStore } from "../stores/issue-store"
import { useRepoStore } from "../stores/repo-store"
import { IconButton, SearchInput, SegmentedControl } from "./ui"

function shortRepo(name: string): string {
  const idx = name.lastIndexOf("/")
  return idx >= 0 ? name.slice(idx + 1) : name
}

export type StateFilter = "open" | "closed" | "all"
export type TypeFilter = "all" | "epic" | "task" | "stray"
export type ExpandedFilter = "type" | "tag" | "milestone" | "author" | "assignee" | null

export const STATE_FILTERS: { key: StateFilter; label: string }[] = [
  { key: "open", label: "开放" },
  { key: "closed", label: "已关闭" },
  { key: "all", label: "全部" },
]

export function IssueFilters({
  stateFilter,
  setStateFilter,
  typeFilter,
  setTypeFilter,
  searchQuery,
  setSearchQuery,
  expandedFilter,
  setExpandedFilter,
  selectedAuthor,
  setSelectedAuthor,
  selectedAssignee,
  setSelectedAssignee,
  creating,
  setCreating,
  openCount,
  closedCount,
  totalCount,
  epicCount,
  taskCount,
  strayCount,
  afterStateCount,
  uniqueAuthors,
  uniqueAssignees,
  scopeRepoId,
  syncingOverride,
  onSync,
}: {
  stateFilter: StateFilter
  setStateFilter: (f: StateFilter) => void
  typeFilter: TypeFilter
  setTypeFilter: (f: TypeFilter) => void
  searchQuery: string
  setSearchQuery: (q: string) => void
  expandedFilter: ExpandedFilter
  setExpandedFilter: (f: ExpandedFilter) => void
  selectedAuthor: string | null
  setSelectedAuthor: (a: string | null) => void
  selectedAssignee: string | null
  setSelectedAssignee: (a: string | null) => void
  creating: boolean
  setCreating: (c: boolean) => void
  openCount: number
  closedCount: number
  totalCount: number
  epicCount: number
  taskCount: number
  strayCount: number
  afterStateCount: number
  uniqueAuthors: Array<{ login: string; avatar: string | undefined }>
  uniqueAssignees: Array<{ login: string; avatar: string | undefined }>
  scopeRepoId?: string | null
  syncingOverride?: boolean
  onSync?: () => void
}) {
  const storeSyncing = useIssueStore((s) => s.syncing)
  const syncIssues = useIssueStore((s) => s.syncIssues)
  const tags = useIssueStore((s) => s.tags)
  const tagFilterMode = useIssueStore((s) => s.tagFilterMode)
  const cycleTagFilter = useIssueStore((s) => s.cycleTagFilter)
  const clearTagFilter = useIssueStore((s) => s.clearTagFilter)
  const milestones = useIssueStore((s) => s.milestones)
  const selectedMilestoneId = useIssueStore((s) => s.selectedMilestoneId)
  const setMilestoneFilter = useIssueStore((s) => s.setMilestoneFilter)
  const repos = useRepoStore((s) => s.repos)
  const activeRepoId = useRepoStore((s) => s.activeRepoId)

  const syncing = syncingOverride ?? storeSyncing
  const isCrossRepo = scopeRepoId === null

  // Deduplicate tags by name in cross-repo mode so selecting a tag matches across all repos.
  const displayTags = useMemo(() => {
    if (!isCrossRepo) return tags
    const byName = new Map<string, (typeof tags)[number]>()
    for (const tag of tags) {
      if (!byName.has(tag.name)) byName.set(tag.name, tag)
    }
    return [...byName.values()]
  }, [tags, isCrossRepo])

  const handleSync = () => {
    if (onSync) onSync()
    else if (activeRepoId) void syncIssues(activeRepoId)
  }

  return (
    <>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-2 border-b border-line bg-base/45 px-4 py-2.5">
        {/* Sync/Create: right-aligned on mobile, end of row on desktop */}
        {repos.length > 0 && (
          <div
            data-guide="issue-sync-create"
            className="ml-auto flex shrink-0 items-center gap-1 md:order-last md:ml-0"
          >
            {!onSync && activeRepoId && (
              <IconButton
                size="md"
                variant="secondary"
                onClick={handleSync}
                disabled={syncing}
                title="同步 Issues"
                aria-label="同步 Issues"
              >
                <RefreshCw className={clsx("h-3.5 w-3.5", syncing && "animate-spin")} />
              </IconButton>
            )}
            <IconButton
              size="md"
              variant={creating ? "primary" : "secondary"}
              onClick={() => setCreating(!creating)}
              title="新建 Issue (C)"
              aria-label="新建 Issue"
            >
              <Plus className="h-3.5 w-3.5" />
            </IconButton>
          </div>
        )}
        {/* State filters: new row on mobile */}
        <div className="w-full md:order-1 md:w-auto">
          <SegmentedControl
            ariaLabel="按状态筛选 Issue"
            value={stateFilter}
            onChange={setStateFilter}
            options={STATE_FILTERS.map(({ key, label }) => ({
              value: key,
              label,
              badge: key === "open" ? openCount : key === "closed" ? closedCount : totalCount,
            }))}
          />
        </div>
        {/* Search: new row on mobile, inline on desktop */}
        <div className="w-full md:order-4 md:w-auto md:min-w-0 md:flex-1 md:px-1">
          <SearchInput value={searchQuery} onChange={setSearchQuery} placeholder="搜索 Issue…" />
        </div>
        {/* Divider: desktop only */}
        <div className="hidden md:order-2 md:mx-1 md:block md:h-4 md:w-px md:shrink-0 md:bg-line" />
        {/* Filter buttons: scrollable row on mobile */}
        <div className="flex w-full gap-1.5 overflow-x-auto scrollbar-none md:order-3 md:w-auto md:overflow-visible">
          <button
            type="button"
            onClick={() => setExpandedFilter(expandedFilter === "type" ? null : "type")}
            className={clsx(
              "flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium transition-colors",
              expandedFilter === "type"
                ? "bg-elevated text-fg"
                : typeFilter !== "all"
                  ? "bg-brand-tint/70 text-selected"
                  : "text-fg-4 hover:bg-elevated/70 hover:text-fg-2",
            )}
          >
            类型
            {typeFilter !== "all" && (
              <span className="rounded-md bg-brand-tint px-1.5 py-0.5 text-[10px] text-selected">
                {typeFilter === "epic" ? "Epic" : typeFilter === "task" ? "任务" : "游离"}
              </span>
            )}
            <ChevronDown className={clsx("h-3 w-3 transition-transform", expandedFilter === "type" && "rotate-180")} />
          </button>
          <button
            type="button"
            data-guide="issue-tag-filter"
            onClick={() => setExpandedFilter(expandedFilter === "tag" ? null : "tag")}
            className={clsx(
              "flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium transition-colors",
              expandedFilter === "tag"
                ? "bg-elevated text-fg"
                : tagFilterMode.size > 0
                  ? "bg-brand-tint/70 text-selected"
                  : "text-fg-4 hover:bg-elevated/70 hover:text-fg-2",
            )}
          >
            标签
            {tagFilterMode.size > 0 && (
              <span className="rounded-full bg-brand-tint px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-selected">
                {tagFilterMode.size}
              </span>
            )}
            <ChevronDown className={clsx("h-3 w-3 transition-transform", expandedFilter === "tag" && "rotate-180")} />
          </button>
          <button
            type="button"
            onClick={() => setExpandedFilter(expandedFilter === "milestone" ? null : "milestone")}
            className={clsx(
              "flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium transition-colors",
              expandedFilter === "milestone"
                ? "bg-elevated text-fg"
                : selectedMilestoneId
                  ? "bg-brand-tint/70 text-selected"
                  : "text-fg-4 hover:bg-elevated/70 hover:text-fg-2",
            )}
          >
            里程碑
            {selectedMilestoneId &&
              (() => {
                const ms = milestones.find((m) => m.id === selectedMilestoneId)
                return ms ? (
                  <span className="rounded-md bg-brand-tint px-1.5 py-0.5 text-[10px] text-selected">{ms.title}</span>
                ) : null
              })()}
            <ChevronDown
              className={clsx("h-3 w-3 transition-transform", expandedFilter === "milestone" && "rotate-180")}
            />
          </button>
          <button
            type="button"
            onClick={() => setExpandedFilter(expandedFilter === "author" ? null : "author")}
            className={clsx(
              "flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium transition-colors",
              expandedFilter === "author"
                ? "bg-elevated text-fg"
                : selectedAuthor
                  ? "bg-brand-tint/70 text-selected"
                  : "text-fg-4 hover:bg-elevated/70 hover:text-fg-2",
            )}
          >
            作者
            {selectedAuthor && (
              <span className="rounded-md bg-brand-tint px-1.5 py-0.5 text-[10px] text-selected">{selectedAuthor}</span>
            )}
            <ChevronDown
              className={clsx("h-3 w-3 transition-transform", expandedFilter === "author" && "rotate-180")}
            />
          </button>
          <button
            type="button"
            onClick={() => setExpandedFilter(expandedFilter === "assignee" ? null : "assignee")}
            className={clsx(
              "flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium transition-colors",
              expandedFilter === "assignee"
                ? "bg-elevated text-fg"
                : selectedAssignee
                  ? "bg-brand-tint/70 text-selected"
                  : "text-fg-4 hover:bg-elevated/70 hover:text-fg-2",
            )}
          >
            指派人
            {selectedAssignee && (
              <span className="rounded-md bg-brand-tint px-1.5 py-0.5 text-[10px] text-selected">
                {selectedAssignee}
              </span>
            )}
            <ChevronDown
              className={clsx("h-3 w-3 transition-transform", expandedFilter === "assignee" && "rotate-180")}
            />
          </button>
        </div>
      </div>
      {expandedFilter === "type" && (
        <div
          className="flex items-center gap-2 overflow-x-auto border-b border-line px-4 py-2"
          style={{ scrollbarWidth: "none" }}
        >
          {(["epic", "stray", "task", "all"] as const).map((key) => {
            const label = key === "epic" ? "Epic" : key === "stray" ? "游离" : key === "task" ? "任务" : "全部"
            const count =
              key === "epic" ? epicCount : key === "stray" ? strayCount : key === "task" ? taskCount : afterStateCount
            const active = typeFilter === key
            return (
              <button
                key={key}
                type="button"
                onClick={() => setTypeFilter(active && key !== "all" ? "all" : key)}
                className={clsx(
                  "flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-semibold transition-colors",
                  active
                    ? key === "epic"
                      ? "bg-status-warning-bg text-status-warning-fg"
                      : key === "stray"
                        ? "bg-status-info-bg text-status-info-fg"
                        : key === "task"
                          ? "bg-status-running-bg text-status-running-fg"
                          : "bg-fg-6/20 text-fg-3"
                    : "bg-elevated/60 text-fg-5 hover:bg-elevated hover:text-fg-3",
                )}
              >
                {label}
                <span
                  className={clsx(
                    "rounded-full px-1.5 py-0.5 font-mono text-[10px] font-medium",
                    active ? "opacity-70" : "text-fg-6",
                  )}
                >
                  {count}
                </span>
              </button>
            )
          })}
        </div>
      )}
      {expandedFilter === "tag" && (
        <div
          className="flex items-center gap-2 overflow-x-auto border-b border-line px-4 py-2"
          style={{ scrollbarWidth: "none" }}
        >
          {displayTags.length === 0 ? (
            <span className="text-xs text-fg-5">暂无标签</span>
          ) : (
            <>
              {displayTags.map((tag) => {
                const mode = tagFilterMode.get(tag.id)
                return (
                  <button
                    key={tag.id}
                    type="button"
                    onClick={() => cycleTagFilter(tag.id)}
                    className={clsx(
                      "shrink-0 rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                      mode === "include"
                        ? "ring-1 ring-current shadow-sm"
                        : mode === "exclude"
                          ? "opacity-90 line-through decoration-2"
                          : "opacity-50 hover:opacity-80",
                    )}
                    style={
                      mode === "exclude"
                        ? {
                            backgroundColor: `#${tag.color}10`,
                            color: `#${tag.color}`,
                            boxShadow: `inset 0 0 0 1px color-mix(in srgb, #${tag.color} 30%, transparent)`,
                          }
                        : {
                            backgroundColor: `#${tag.color}18`,
                            color: `#${tag.color}`,
                            boxShadow:
                              mode === "include"
                                ? `inset 0 0 0 1px color-mix(in srgb, #${tag.color} 50%, transparent)`
                                : undefined,
                          }
                    }
                  >
                    {mode === "exclude" && <span className="mr-1 text-[10px]">✕</span>}
                    {tag.name}
                  </button>
                )
              })}
              {tagFilterMode.size > 0 && (
                <button
                  type="button"
                  onClick={clearTagFilter}
                  className="shrink-0 rounded-md px-2 py-1 text-[10px] text-fg-5 transition-colors hover:bg-elevated hover:text-fg-3"
                >
                  清除
                </button>
              )}
            </>
          )}
        </div>
      )}
      {expandedFilter === "milestone" && (
        <div
          className="flex items-center gap-2 overflow-x-auto border-b border-line px-4 py-2"
          style={{ scrollbarWidth: "none" }}
        >
          {milestones.length === 0 ? (
            <span className="text-xs text-fg-5">暂无里程碑</span>
          ) : (
            <>
              {milestones.map((ms) => {
                const active = selectedMilestoneId === ms.id
                return (
                  <button
                    key={ms.id}
                    type="button"
                    onClick={() => setMilestoneFilter(active ? null : ms.id)}
                    className={clsx(
                      "shrink-0 rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                      active
                        ? "bg-status-running-bg text-status-running-fg ring-1 ring-status-running-border/45 shadow-sm"
                        : "bg-elevated/60 text-fg-5 hover:bg-elevated hover:text-fg-3",
                    )}
                  >
                    {isCrossRepo && ms.repoName && (
                      <span className="mr-1 font-mono text-[10px] opacity-65">{shortRepo(ms.repoName)} ·</span>
                    )}
                    {ms.title}
                    {ms.state === "closed" && <span className="ml-1 text-[10px] opacity-60">✓</span>}
                  </button>
                )
              })}
              {selectedMilestoneId && (
                <button
                  type="button"
                  onClick={() => setMilestoneFilter(null)}
                  className="shrink-0 rounded-md px-2 py-1 text-[10px] text-fg-5 transition-colors hover:bg-elevated hover:text-fg-3"
                >
                  清除
                </button>
              )}
            </>
          )}
        </div>
      )}
      {expandedFilter === "author" && (
        <div
          className="flex items-center gap-2 overflow-x-auto border-b border-line px-4 py-2"
          style={{ scrollbarWidth: "none" }}
        >
          {uniqueAuthors.length === 0 ? (
            <span className="text-xs text-fg-5">同步后可见作者</span>
          ) : (
            <>
              {uniqueAuthors.map((a) => (
                <button
                  key={a.login}
                  type="button"
                  onClick={() => setSelectedAuthor(selectedAuthor === a.login ? null : a.login)}
                  className={clsx(
                    "flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                    selectedAuthor === a.login
                      ? "bg-brand-tint text-selected ring-1 ring-selected/35 shadow-sm"
                      : "bg-elevated/60 text-fg-5 hover:bg-elevated hover:text-fg-3",
                  )}
                >
                  {a.avatar && <img src={a.avatar} alt="" className="h-4 w-4 rounded-full" />}
                  {a.login}
                </button>
              ))}
              {selectedAuthor && (
                <button
                  type="button"
                  onClick={() => setSelectedAuthor(null)}
                  className="shrink-0 rounded-md px-2 py-1 text-[10px] text-fg-5 transition-colors hover:bg-elevated hover:text-fg-3"
                >
                  清除
                </button>
              )}
            </>
          )}
        </div>
      )}
      {expandedFilter === "assignee" && (
        <div
          className="flex items-center gap-2 overflow-x-auto border-b border-line px-4 py-2"
          style={{ scrollbarWidth: "none" }}
        >
          {uniqueAssignees.length === 0 ? (
            <span className="text-xs text-fg-5">同步后可见指派人</span>
          ) : (
            <>
              {uniqueAssignees.map((a) => (
                <button
                  key={a.login}
                  type="button"
                  onClick={() => setSelectedAssignee(selectedAssignee === a.login ? null : a.login)}
                  className={clsx(
                    "flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                    selectedAssignee === a.login
                      ? "bg-brand-tint text-selected ring-1 ring-selected/35 shadow-sm"
                      : "bg-elevated/60 text-fg-5 hover:bg-elevated hover:text-fg-3",
                  )}
                >
                  {a.avatar && <img src={a.avatar} alt="" className="h-4 w-4 rounded-full" />}
                  {a.login}
                </button>
              ))}
              {selectedAssignee && (
                <button
                  type="button"
                  onClick={() => setSelectedAssignee(null)}
                  className="shrink-0 rounded-md px-2 py-1 text-[10px] text-fg-5 transition-colors hover:bg-elevated hover:text-fg-3"
                >
                  清除
                </button>
              )}
            </>
          )}
        </div>
      )}
    </>
  )
}
