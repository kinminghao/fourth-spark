import type { DragEndEvent } from "@dnd-kit/core"
import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  TouchSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core"
import {
  arrayMove,
  horizontalListSortingStrategy,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
} from "@dnd-kit/sortable"
import { CSS } from "@dnd-kit/utilities"
import clsx from "clsx"
import { AlertTriangle, Box, Check, ChevronDown, GripVertical, Layers } from "lucide-react"
import type React from "react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { Repo } from "../lib/api-client"
import { eventTransport } from "../lib/event-transport"
import { useInboxStore } from "../stores/inbox-store"
import { useRepoStore } from "../stores/repo-store"
import { useSessionStore } from "../stores/session-store"
import { applyRepoOrder, useWorkStore } from "../stores/work-store"
import { BranchSwitcher, PullRepoButton } from "./Layout"
import { PeerBadge } from "./PeerBadge"
import { CountBadge, SearchInput } from "./ui"

export function shortRepoName(name: string): string {
  const idx = name.lastIndexOf("/")
  return idx >= 0 ? name.slice(idx + 1) : name
}

interface RepoLiveBadges {
  runningCount: number
  attentionCount: number
}

function SortableRepoTab({
  repo,
  active,
  badges,
  onSelect,
  tabRef,
}: {
  repo: Repo
  active: boolean
  badges: RepoLiveBadges
  onSelect: () => void
  tabRef: (el: HTMLButtonElement | null) => void
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: repo.id })

  const style: React.CSSProperties = {
    transform: transform ? CSS.Transform.toString({ ...transform, y: 0, scaleY: 1 }) : undefined,
    transition,
  }

  const label = shortRepoName(repo.name)
  const tooltipParts = [repo.name]
  if (repo.branch) tooltipParts.push(`分支: ${repo.branch}`)
  if (badges.runningCount > 0) tooltipParts.push(`${badges.runningCount} 个运行中`)
  if (badges.attentionCount > 0) tooltipParts.push(`${badges.attentionCount} 个待处理`)
  tooltipParts.push("拖动可调整顺序")

  return (
    <div ref={setNodeRef} style={style} className={clsx("relative shrink-0", isDragging && "z-30 opacity-90")}>
      <button
        ref={tabRef}
        type="button"
        {...attributes}
        {...listeners}
        role="tab"
        aria-selected={active}
        title={tooltipParts.join(" · ")}
        onClick={onSelect}
        className={clsx(
          "group relative flex h-8 cursor-grab items-center gap-1.5 rounded-lg border px-2.5 text-xs transition-colors select-none active:cursor-grabbing",
          isDragging && "border-focus bg-elevated shadow-md",
          !isDragging &&
            (active
              ? "border-selected/40 bg-brand-tint font-medium text-selected shadow-2xs"
              : "border-transparent bg-transparent font-medium text-fg-3 hover:border-line/70 hover:bg-elevated/70 hover:text-fg"),
        )}
      >
        <GripVertical
          aria-hidden="true"
          className={clsx(
            "-ml-1 h-3 w-3 shrink-0 text-fg-5 transition-opacity",
            active ? "opacity-50 group-hover:opacity-90" : "opacity-0 group-hover:opacity-70",
          )}
        />
        <span className="max-w-[136px] truncate font-mono text-[11.5px]">{label}</span>
        {repo.isLocal === false && repo.peerName && (
          <PeerBadge peerName={repo.peerName} isLocal={false} forceShow className="px-1 py-0 text-[9px]" />
        )}

        {badges.runningCount > 0 && (
          <span
            className="inline-flex items-center gap-1 rounded-full bg-status-running-bg px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums text-status-running-fg"
            title={`${badges.runningCount} 个运行中`}
          >
            <span className="h-1.5 w-1.5 rounded-full bg-status-running-solid animate-pulse" aria-hidden="true" />
            {badges.runningCount}
          </span>
        )}

        {badges.attentionCount > 0 && (
          <span
            className="h-1.5 w-1.5 shrink-0 rounded-full bg-status-error-solid"
            title={`${badges.attentionCount} 个待确认或报错`}
          />
        )}

        {active && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-2 -bottom-[7px] h-[2px] rounded-full bg-action-primary"
          />
        )}
      </button>
    </div>
  )
}

export function RunRepoTabBar({
  scopeRepoId,
  onSelectRepo,
}: {
  scopeRepoId: string | null
  onSelectRepo: (repoId: string | null) => void
}) {
  const repos = useRepoStore((s) => s.repos)
  const projectOrder = useWorkStore((s) => s.projectOrder)
  const overview = useWorkStore((s) => s.overview)
  const overviewLoaded = useWorkStore((s) => s.overviewLoaded)
  const loadOverview = useWorkStore((s) => s.loadOverview)
  const reorderProjects = useWorkStore((s) => s.reorderProjects)
  const inboxItems = useInboxStore((s) => s.items)
  const sessionStatuses = useSessionStore((s) => s.sessionStatuses)
  const currentSessions = useSessionStore((s) => s.sessions)

  const [expandOpen, setExpandOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState("")
  const [hasOverflow, setHasOverflow] = useState(false)
  const [canScrollLeft, setCanScrollLeft] = useState(false)
  const [canScrollRight, setCanScrollRight] = useState(false)

  const scrollRef = useRef<HTMLDivElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const tabButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map())

  const orderedRepos = useMemo(() => applyRepoOrder(repos, projectOrder), [repos, projectOrder])
  const orderedIds = useMemo(() => orderedRepos.map((r) => r.id), [orderedRepos])

  // Keep work overview fresh so tab badges and shared project order stay in sync.
  useEffect(() => {
    if (!overviewLoaded) {
      void loadOverview({ silent: true })
    }
  }, [overviewLoaded, loadOverview])

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const scheduleRefresh = () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        void loadOverview({ silent: true })
      }, 450)
    }
    const unsub = eventTransport.subscribe(
      { kind: "inbox" },
      {
        onEvent: (eventName) => {
          if (eventName === "inbox.changed") scheduleRefresh()
        },
        onReconnect: () => scheduleRefresh(),
      },
    )
    return () => {
      if (timer) clearTimeout(timer)
      unsub()
    }
  }, [loadOverview])

  // Compute per-repo live running & attention badges.
  const badgesByRepo = useMemo(() => {
    const map = new Map<string, RepoLiveBadges>()
    const ensure = (repoId: string): RepoLiveBadges => {
      let entry = map.get(repoId)
      if (!entry) {
        entry = { runningCount: 0, attentionCount: 0 }
        map.set(repoId, entry)
      }
      return entry
    }

    if (overview) {
      for (const proj of overview.projects) {
        ensure(proj.repoId).runningCount = proj.runningCount
      }
    }

    // Refine running count for sessions currently tracked in session-store (fresher than overview snapshot).
    if (scopeRepoId) {
      let liveRunning = 0
      for (const s of currentSessions) {
        if (s.parentID) continue
        const st = sessionStatuses[s.id]
        if (st === "busy" || st === "retry") liveRunning += 1
      }
      if (currentSessions.length > 0) {
        ensure(scopeRepoId).runningCount = liveRunning
      }
    }

    for (const item of inboxItems) {
      if (item.triageStatus !== "inbox") continue
      if (item.eventType === "needs_input" || item.eventType === "error") {
        ensure(item.repoId).attentionCount += 1
      }
    }

    return map
  }, [overview, inboxItems, scopeRepoId, currentSessions, sessionStatuses])

  const totalRunning = useMemo(() => {
    let sum = 0
    for (const b of badgesByRepo.values()) sum += b.runningCount
    return sum
  }, [badgesByRepo])

  const totalAttention = useMemo(() => {
    let sum = 0
    for (const b of badgesByRepo.values()) sum += b.attentionCount
    return sum
  }, [badgesByRepo])

  // Track horizontal overflow & scroll edge fades.
  const updateScrollState = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    const overflow = el.scrollWidth > el.clientWidth + 2
    setHasOverflow(overflow)
    setCanScrollLeft(el.scrollLeft > 4)
    setCanScrollRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 4)
  }, [])

  useEffect(() => {
    updateScrollState()
    const el = scrollRef.current
    if (!el || typeof ResizeObserver === "undefined") return
    const ro = new ResizeObserver(updateScrollState)
    ro.observe(el)
    return () => ro.disconnect()
  }, [updateScrollState, orderedRepos.length])

  // Auto-scroll active repo tab into view when scope changes.
  useEffect(() => {
    if (!scopeRepoId) return
    const btn = tabButtonRefs.current.get(scopeRepoId)
    if (btn && typeof btn.scrollIntoView === "function") {
      btn.scrollIntoView({ behavior: "smooth", inline: "nearest", block: "nearest" })
    }
  }, [scopeRepoId])

  // Dismiss expanded dropdown on click outside / Escape.
  useEffect(() => {
    if (!expandOpen) return
    const onDown = (e: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        setExpandOpen(false)
      }
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setExpandOpen(false)
    }
    document.addEventListener("mousedown", onDown)
    document.addEventListener("keydown", onKey)
    return () => {
      document.removeEventListener("mousedown", onDown)
      document.removeEventListener("keydown", onKey)
    }
  }, [expandOpen])

  // Keyboard shortcuts: Alt+1..9 jump to ordered repo tab, Alt+[ / Alt+] cycle tabs.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.altKey || e.metaKey || e.ctrlKey) return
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
      if (e.key === "0") {
        e.preventDefault()
        onSelectRepo(null)
        return
      }
      if (e.key >= "1" && e.key <= "9") {
        const idx = Number(e.key) - 1
        if (idx < orderedRepos.length) {
          e.preventDefault()
          onSelectRepo(orderedRepos[idx].id)
        }
        return
      }
      if (e.key === "[" || e.key === "]") {
        const sequence: Array<string | null> = [null, ...orderedIds]
        const curIdx = sequence.indexOf(scopeRepoId)
        if (curIdx < 0) return
        const nextIdx =
          e.key === "]" ? (curIdx + 1) % sequence.length : (curIdx - 1 + sequence.length) % sequence.length
        e.preventDefault()
        onSelectRepo(sequence[nextIdx])
      }
    }
    document.addEventListener("keydown", onKeyDown)
    return () => document.removeEventListener("keydown", onKeyDown)
  }, [orderedRepos, orderedIds, scopeRepoId, onSelectRepo])

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  )

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      const { active, over } = event
      if (!over || active.id === over.id) return
      const oldIdx = orderedIds.indexOf(String(active.id))
      const newIdx = orderedIds.indexOf(String(over.id))
      if (oldIdx < 0 || newIdx < 0) return
      const nextOrder = arrayMove(orderedIds, oldIdx, newIdx)
      void reorderProjects(nextOrder)
    },
    [orderedIds, reorderProjects],
  )

  const handleWheel = useCallback(
    (e: React.WheelEvent<HTMLDivElement>) => {
      const el = scrollRef.current
      if (!el || el.scrollWidth <= el.clientWidth) return
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        el.scrollLeft += e.deltaY
        updateScrollState()
      }
    },
    [updateScrollState],
  )

  const filteredExpandRepos = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!q) return orderedRepos
    return orderedRepos.filter((r) => r.name.toLowerCase().includes(q) || (r.branch ?? "").toLowerCase().includes(q))
  }, [orderedRepos, searchQuery])

  const activeRepo = scopeRepoId ? orderedRepos.find((r) => r.id === scopeRepoId) : null

  return (
    <div
      ref={popoverRef}
      className="fs-glass-base relative flex h-11 shrink-0 items-center gap-1.5 border-b border-line px-2.5"
    >
      {/* Fixed leftmost "全部" tab */}
      <button
        type="button"
        role="tab"
        aria-selected={scopeRepoId === null}
        title="查看全部仓库的运行会话 (Alt+0)"
        onClick={() => onSelectRepo(null)}
        className={clsx(
          "relative flex h-8 shrink-0 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors",
          scopeRepoId === null
            ? "border-selected/40 bg-brand-tint text-selected shadow-2xs"
            : "border-transparent text-fg-3 hover:border-line/70 hover:bg-elevated/70 hover:text-fg",
        )}
      >
        <Layers className="h-3.5 w-3.5 shrink-0" />
        <span>全部</span>
        {totalRunning > 0 && (
          <span className="inline-flex items-center gap-1 rounded-full bg-status-running-bg px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums text-status-running-fg">
            <span className="h-1.5 w-1.5 rounded-full bg-status-running-solid animate-pulse" aria-hidden="true" />
            {totalRunning}
          </span>
        )}
        {totalAttention > 0 && scopeRepoId !== null && (
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-status-error-solid" aria-hidden="true" />
        )}
        {scopeRepoId === null && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-2 -bottom-[7px] h-[2px] rounded-full bg-action-primary"
          />
        )}
      </button>

      {orderedRepos.length > 0 && <div className="h-4 w-px shrink-0 bg-line" aria-hidden="true" />}

      {/* Horizontal sortable repo tab strip */}
      <div className="relative min-w-0 flex-1">
        {canScrollLeft && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 left-0 z-10 w-6 bg-gradient-to-r from-surface to-transparent"
          />
        )}
        {canScrollRight && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 right-0 z-10 w-6 bg-gradient-to-l from-surface to-transparent"
          />
        )}

        <div
          ref={scrollRef}
          role="tablist"
          aria-label="仓库运行面板标签栏"
          onScroll={updateScrollState}
          onWheel={handleWheel}
          className="flex items-center gap-1 overflow-x-auto py-1 scrollbar-none"
        >
          <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
            <SortableContext items={orderedIds} strategy={horizontalListSortingStrategy}>
              {orderedRepos.map((repo) => (
                <SortableRepoTab
                  key={repo.id}
                  repo={repo}
                  active={scopeRepoId === repo.id}
                  badges={badgesByRepo.get(repo.id) ?? { runningCount: 0, attentionCount: 0 }}
                  onSelect={() => onSelectRepo(repo.id)}
                  tabRef={(el) => {
                    if (el) tabButtonRefs.current.set(repo.id, el)
                    else tabButtonRefs.current.delete(repo.id)
                  }}
                />
              ))}
            </SortableContext>
          </DndContext>
        </div>
      </div>

      {/* Right-side active repo git context (desktop) + downward expand toggle */}
      <div className="flex shrink-0 items-center gap-1.5">
        {activeRepo && (
          <div className="hidden items-center gap-1.5 border-l border-line pl-2 lg:flex">
            <BranchSwitcher repoId={activeRepo.id} currentBranch={activeRepo.branch} align="right" />
            <PullRepoButton repoId={activeRepo.id} compact />
          </div>
        )}

        {orderedRepos.length > 0 && (
          <button
            type="button"
            onClick={() => {
              setExpandOpen((v) => !v)
              setSearchQuery("")
            }}
            aria-expanded={expandOpen}
            aria-haspopup="dialog"
            aria-label={expandOpen ? "收起全部仓库列表" : "展开全部仓库列表"}
            title={`展开查看全部 ${orderedRepos.length} 个仓库`}
            className={clsx(
              "flex h-8 items-center gap-1 rounded-lg border px-2 text-xs font-medium transition-colors",
              expandOpen
                ? "border-selected/40 bg-brand-tint text-selected"
                : hasOverflow
                  ? "border-line bg-base text-fg-2 hover:border-line-hard hover:bg-elevated/80 hover:text-fg"
                  : "border-transparent text-fg-4 hover:border-line hover:bg-elevated/70 hover:text-fg-2",
            )}
          >
            {hasOverflow && (
              <span className="hidden font-mono text-[10px] tabular-nums text-fg-4 sm:inline">
                {orderedRepos.length}
              </span>
            )}
            <ChevronDown
              className={clsx("h-3.5 w-3.5 transition-transform duration-150", expandOpen && "rotate-180")}
            />
          </button>
        )}
      </div>

      {/* Expanded dropdown panel showing all repos in current order */}
      {expandOpen && (
        <div
          role="dialog"
          aria-label="全部仓库"
          className="fs-popover absolute right-2.5 top-full z-50 mt-1.5 w-[min(640px,calc(100vw-24px))] overflow-hidden rounded-xl"
        >
          <div className="flex items-center justify-between gap-2 border-b border-line/80 px-3 py-2">
            <span className="text-xs font-medium text-fg-2">全部仓库 ({orderedRepos.length})</span>
            <span className="text-[11px] text-fg-4">顶栏拖动可调顺序 · 与工作台同步</span>
          </div>

          {orderedRepos.length > 5 && (
            <div className="border-b border-line/80 px-3 py-2">
              <SearchInput value={searchQuery} onChange={setSearchQuery} placeholder="搜索仓库名或分支…" />
            </div>
          )}

          <div className="max-h-[340px] overflow-y-auto p-2">
            {!searchQuery.trim() && (
              <button
                type="button"
                onClick={() => {
                  onSelectRepo(null)
                  setExpandOpen(false)
                }}
                className={clsx(
                  "mb-2 flex w-full items-center gap-2 rounded-lg border px-2.5 py-2 text-left text-xs transition-colors",
                  scopeRepoId === null
                    ? "border-selected/40 bg-brand-tint font-medium text-selected"
                    : "border-line/70 bg-base/60 text-fg-2 hover:border-line-hard hover:bg-elevated/80 hover:text-fg",
                )}
              >
                <Layers className="h-3.5 w-3.5 shrink-0" />
                <span className="min-w-0 flex-1 truncate">全部仓库（跨仓运行会话）</span>
                {totalRunning > 0 && <CountBadge count={totalRunning} highlight={scopeRepoId === null} />}
                {scopeRepoId === null && <Check className="h-3.5 w-3.5 shrink-0" />}
              </button>
            )}

            {filteredExpandRepos.length === 0 ? (
              <p className="py-6 text-center text-xs text-fg-4">没有匹配的仓库</p>
            ) : (
              <div className="grid grid-cols-1 gap-1 sm:grid-cols-2 md:grid-cols-3">
                {filteredExpandRepos.map((repo) => {
                  const active = scopeRepoId === repo.id
                  const badges = badgesByRepo.get(repo.id) ?? { runningCount: 0, attentionCount: 0 }
                  return (
                    <button
                      key={repo.id}
                      type="button"
                      onClick={() => {
                        onSelectRepo(repo.id)
                        setExpandOpen(false)
                      }}
                      title={repo.name}
                      className={clsx(
                        "flex items-center gap-2 rounded-lg border px-2.5 py-2 text-left text-xs transition-colors",
                        active
                          ? "border-selected/40 bg-brand-tint font-medium text-selected"
                          : "border-transparent bg-base/40 text-fg-2 hover:border-line hover:bg-elevated/80 hover:text-fg",
                      )}
                    >
                      <Box className={clsx("h-3.5 w-3.5 shrink-0", active ? "text-selected" : "text-fg-4")} />
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-mono text-[11.5px]">{shortRepoName(repo.name)}</div>
                        {repo.branch && <div className="truncate font-mono text-[10px] text-fg-5">{repo.branch}</div>}
                      </div>
                      {badges.attentionCount > 0 && (
                        <AlertTriangle
                          className="h-3 w-3 shrink-0 text-status-warning-fg"
                          aria-label={`${badges.attentionCount} 个待处理`}
                        />
                      )}
                      {badges.runningCount > 0 && (
                        <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-status-running-bg px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums text-status-running-fg">
                          <span
                            className="h-1.5 w-1.5 rounded-full bg-status-running-solid animate-pulse"
                            aria-hidden="true"
                          />
                          {badges.runningCount}
                        </span>
                      )}
                      {active && <Check className="h-3.5 w-3.5 shrink-0" />}
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
