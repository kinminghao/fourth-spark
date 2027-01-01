import clsx from "clsx"
import { Box, Check, GitBranch, Search, Star, X } from "lucide-react"
import { useMemo, useState } from "react"
import type { Repo } from "../lib/api-client"
import {
  type RankedRepoItem,
  type RepoUsageEntry,
  rankReposForPicker,
  repoVisual,
  splitRepoDisplay,
} from "../lib/repo-picker-prefs"
import { PeerBadge } from "./PeerBadge"

export interface TargetRepoPickerProps {
  repos: readonly Repo[]
  selectedRepoId: string
  onSelect: (repoId: string) => void
  pinnedIds: readonly string[]
  onTogglePin: (repoId: string) => void
  usage: Readonly<Record<string, RepoUsageEntry>>
  projectOrder?: readonly string[]
  activityCounts?: Readonly<Record<string, number>>
  runningCounts?: Readonly<Record<string, number>>
}

function RepoCard({
  item,
  selected,
  onSelect,
  onTogglePin,
}: {
  item: RankedRepoItem
  selected: boolean
  onSelect: () => void
  onTogglePin: () => void
}) {
  const { repo, shortName, namespace, visual, pinned, frequent, runningCount } = item
  const tooltipParts = [repo.name]
  if (repo.branch) tooltipParts.push(`分支: ${repo.branch}`)
  if (repo.localPath) tooltipParts.push(repo.localPath)

  return (
    <div className="group relative" data-repo-card={repo.id}>
      <button
        type="button"
        aria-pressed={selected}
        title={tooltipParts.join("\n")}
        onClick={onSelect}
        className={clsx(
          "flex w-full items-center gap-2.5 rounded-lg border px-2.5 py-2 pr-8 text-left transition-all",
          selected
            ? "border-selected bg-brand-tint ring-1 ring-selected/30 shadow-2xs"
            : "border-line bg-base/75 hover:border-fg-5 hover:bg-elevated/50",
        )}
      >
        <span
          className={clsx(
            "flex h-8 w-8 shrink-0 items-center justify-center rounded-lg font-mono text-[11px] font-bold ring-1 ring-inset",
            visual.bg,
            visual.text,
            visual.ring,
          )}
        >
          {visual.monogram}
        </span>

        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5">
            <span className={clsx("truncate text-xs font-semibold", selected ? "text-fg" : "text-fg-2")}>
              {shortName}
            </span>
            <PeerBadge peerName={repo.peerName} isLocal={repo.isLocal} />
            {selected && (
              <span
                aria-hidden="true"
                className="flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full bg-action-primary text-action-on-primary"
              >
                <Check className="h-2.5 w-2.5" strokeWidth={3} />
              </span>
            )}
            {runningCount > 0 ? (
              <span
                title={`${runningCount} 个任务运行中`}
                className="inline-flex shrink-0 items-center gap-1 rounded-full bg-status-running-bg px-1.5 py-0.2 font-mono text-[9.5px] font-semibold text-status-running-fg"
              >
                <span className="h-1.5 w-1.5 rounded-full bg-status-running-solid" />
                {runningCount}
              </span>
            ) : frequent && !pinned ? (
              <span className="shrink-0 rounded bg-status-success-bg px-1 py-0.2 text-[9.5px] font-medium text-status-success-fg">
                常用
              </span>
            ) : null}
          </span>

          <span className="mt-0.5 flex items-center gap-1.5 font-mono text-[10.5px] text-fg-4">
            {namespace && <span className="truncate">{namespace}</span>}
            {namespace && repo.branch && <span className="text-fg-6">·</span>}
            {repo.branch && (
              <span className="inline-flex min-w-0 items-center gap-0.5 text-fg-5">
                <GitBranch className="h-2.5 w-2.5 shrink-0" />
                <span className="truncate">{repo.branch}</span>
              </span>
            )}
          </span>
        </span>
      </button>

      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation()
          onTogglePin()
        }}
        title={pinned ? "取消置顶" : "置顶为常用项目"}
        aria-label={pinned ? `取消置顶 ${shortName}` : `置顶 ${shortName}`}
        aria-pressed={pinned}
        className={clsx(
          "absolute right-1.5 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md transition-all",
          pinned
            ? "text-status-warning-fg hover:bg-status-warning-bg"
            : "text-fg-5 opacity-0 hover:bg-elevated hover:text-status-warning-fg group-hover:opacity-100 focus:opacity-100",
          selected && !pinned && "opacity-60",
        )}
      >
        <Star className={clsx("h-3.5 w-3.5", pinned && "fill-current")} />
      </button>
    </div>
  )
}

export function TargetRepoPicker({
  repos,
  selectedRepoId,
  onSelect,
  pinnedIds,
  onTogglePin,
  usage,
  projectOrder,
  activityCounts,
  runningCounts,
}: TargetRepoPickerProps) {
  const [query, setQuery] = useState("")

  const ranked = useMemo(
    () =>
      rankReposForPicker(repos, {
        pinnedIds,
        usage,
        projectOrder,
        activityCounts,
        runningCounts,
        query,
      }),
    [repos, pinnedIds, usage, projectOrder, activityCounts, runningCounts, query],
  )

  const selectedRepo = useMemo(() => repos.find((r) => r.id === selectedRepoId) ?? null, [repos, selectedRepoId])
  const selectedMeta = useMemo(() => {
    if (!selectedRepo) return null
    const { shortName } = splitRepoDisplay(selectedRepo)
    return { shortName, visual: repoVisual(shortName), branch: selectedRepo.branch }
  }, [selectedRepo])

  const trimmedQuery = query.trim()
  const showSearch = repos.length > 4

  const { topItems, restItems } = useMemo(() => {
    if (trimmedQuery || repos.length <= 4) {
      return { topItems: [] as RankedRepoItem[], restItems: ranked }
    }
    const top = ranked.filter((item) => item.pinned || item.frequent)
    const rest = ranked.filter((item) => !item.pinned && !item.frequent)
    if (top.length === 0 || rest.length === 0) {
      return { topItems: [] as RankedRepoItem[], restItems: ranked }
    }
    return { topItems: top, restItems: rest }
  }, [ranked, trimmedQuery, repos.length])

  return (
    <div>
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex items-center gap-1.5 text-xs font-medium text-fg-3">
            <Box className="h-3.5 w-3.5 text-fg-4" />
            目标仓库
          </span>
          {selectedMeta && (
            <span className="inline-flex max-w-[220px] items-center gap-1.5 rounded-full border border-selected/45 bg-brand-tint px-2 py-0.5 text-[11px] font-medium text-selected">
              <span className={clsx("h-1.5 w-1.5 shrink-0 rounded-full", selectedMeta.visual.dot)} />
              <span className="truncate">{selectedMeta.shortName}</span>
              {selectedMeta.branch && (
                <span className="truncate font-mono text-[10px] text-fg-4">({selectedMeta.branch})</span>
              )}
            </span>
          )}
        </div>

        {showSearch && (
          <div className="relative w-44 sm:w-52">
            <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-fg-5" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && ranked.length > 0) {
                  e.preventDefault()
                  onSelect(ranked[0].repo.id)
                }
              }}
              placeholder={`筛选 ${repos.length} 个项目…`}
              aria-label="筛选目标仓库"
              className="w-full rounded-md border border-strong bg-base py-1 pl-6.5 pr-6 text-[11px] text-fg placeholder:text-fg-4 outline-none transition-colors focus:border-focus"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery("")}
                aria-label="清除项目筛选"
                className="absolute right-1.5 top-1/2 flex h-4 w-4 -translate-y-1/2 items-center justify-center rounded text-fg-5 hover:text-fg"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
        )}
      </div>

      {repos.length === 0 ? (
        <p className="rounded-lg border border-dashed border-line px-3 py-4 text-center text-xs text-fg-5">
          尚未添加任何仓库，请先在「仓库」页面导入项目。
        </p>
      ) : ranked.length === 0 ? (
        <div className="flex items-center justify-between rounded-lg border border-dashed border-line px-3 py-4 text-xs text-fg-5">
          <span>没有匹配「{trimmedQuery}」的项目</span>
          <button
            type="button"
            onClick={() => setQuery("")}
            className="rounded-md border border-strong bg-base px-2 py-1 text-[11px] text-fg-3 hover:border-selected/50 hover:text-fg"
          >
            清除筛选
          </button>
        </div>
      ) : (
        <div className="max-h-56 space-y-2.5 overflow-y-auto pr-0.5">
          {topItems.length > 0 && (
            <div>
              <div className="mb-1 flex items-center justify-between text-[10.5px] font-medium text-fg-4">
                <span>常用与置顶</span>
                <span className="font-mono text-[10px] text-fg-5">点星标可固定常用项目</span>
              </div>
              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                {topItems.map((item) => (
                  <RepoCard
                    key={item.repo.id}
                    item={item}
                    selected={item.repo.id === selectedRepoId}
                    onSelect={() => onSelect(item.repo.id)}
                    onTogglePin={() => onTogglePin(item.repo.id)}
                  />
                ))}
              </div>
            </div>
          )}

          <div>
            {topItems.length > 0 && (
              <div className="mb-1 text-[10.5px] font-medium text-fg-4">其他项目 ({restItems.length})</div>
            )}
            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
              {restItems.map((item) => (
                <RepoCard
                  key={item.repo.id}
                  item={item}
                  selected={item.repo.id === selectedRepoId}
                  onSelect={() => onSelect(item.repo.id)}
                  onTogglePin={() => onTogglePin(item.repo.id)}
                />
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
