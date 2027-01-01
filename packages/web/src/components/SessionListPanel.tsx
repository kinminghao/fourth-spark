import clsx from "clsx"
import { Box, CheckCircle2, ChevronLeft, ChevronRight, Copy, Pencil, Pin, Plus } from "lucide-react"
import { memo, type ReactNode, useCallback, useEffect, useRef, useState } from "react"
import type { Todo } from "../lib/api-client"
import { countCompletedTodos, normalizeTodoStatus } from "../lib/message-parts"
import { useDraftStore } from "../stores/draft-store"
import { useToastStore } from "../stores/toast-store"
import { AgentBadge } from "./AgentBadge"
import { PeerBadge } from "./PeerBadge"
import { SwipeDrawer } from "./SwipeDrawer"
import { ActiveIndicator, EmptyState, IconButton, PanelHeader, RuntimeBadge, SearchInput, SegmentedControl } from "./ui"

export type SessionFilter = "active" | "all"

export interface SessionListItemData {
  id: string
  title?: string | null
  agent?: string | null
  runtimeType?: string | null
  completedAt?: number | null
  pinnedAt?: number | null
  time?: { created?: number; updated?: number }
  timeCreated?: number
  timeUpdated?: number
  createdAt?: string
  isLocal?: boolean
  peerName?: string
}

export interface SessionLinkedBadgeItem {
  number: number
  state: string
  type: "issue" | "pr"
  mergedAt?: number | null
}

export function getSessionTimestamp(session: SessionListItemData): number {
  if (typeof session.time?.updated === "number") return session.time.updated
  if (typeof session.timeUpdated === "number") return session.timeUpdated
  if (typeof session.time?.created === "number") return session.time.created
  if (typeof session.timeCreated === "number") return session.timeCreated
  if (session.createdAt) {
    const parsed = Date.parse(session.createdAt)
    return Number.isNaN(parsed) ? 0 : parsed
  }
  return 0
}

export function formatSessionWhen(session: SessionListItemData): string {
  const raw = getSessionTimestamp(session)
  if (!raw) return ""
  const ms = raw < 1_000_000_000_000 ? raw * 1000 : raw
  const date = new Date(ms)
  const sameDay = date.toDateString() === new Date().toDateString()
  return sameDay
    ? date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
    : date.toLocaleDateString(undefined, { month: "short", day: "numeric" })
}

export function sortSessionsPinnedFirst<T extends SessionListItemData>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => {
    const pa = typeof a.pinnedAt === "number" ? a.pinnedAt : undefined
    const pb = typeof b.pinnedAt === "number" ? b.pinnedAt : undefined
    if (pa && !pb) return -1
    if (!pa && pb) return 1
    if (pa && pb) return pb - pa
    return getSessionTimestamp(b) - getSessionTimestamp(a)
  })
}

export function filterAndSortSessions<T extends SessionListItemData>(
  items: readonly T[],
  options: {
    filter: SessionFilter
    search: string
    getSearchTexts?: (item: T) => Array<string | null | undefined>
  },
): T[] {
  const searchTerm = options.search.trim().toLowerCase()
  const filtered = items.filter((item) => {
    if (options.filter === "active" && item.completedAt) return false
    if (!searchTerm) return true
    const candidates = [item.title, item.agent, ...(options.getSearchTexts ? options.getSearchTexts(item) : [])]
    return candidates.some((c) => (c ?? "").toLowerCase().includes(searchTerm))
  })
  return sortSessionsPinnedFirst(filtered)
}

function fallbackCopy(text: string): boolean {
  try {
    const ta = document.createElement("textarea")
    ta.value = text
    ta.style.cssText = "position:fixed;opacity:0"
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand("copy")
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}

export function copySessionJson(id: string, title?: string | null): void {
  const payload = JSON.stringify({ id, name: title?.trim() || "" }, null, 2)
  const notifyCopied = () => {
    useToastStore.getState().addToast("已复制 Session JSON", "success")
  }
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    void navigator.clipboard
      .writeText(payload)
      .then(notifyCopied)
      .catch(() => {
        if (fallbackCopy(payload)) notifyCopied()
      })
  } else if (fallbackCopy(payload)) {
    notifyCopied()
  }
}

export function statusDotClass(status: string | undefined): string {
  switch (status) {
    case "idle":
      return "bg-status-success-solid"
    case "busy":
      return "bg-status-running-solid animate-pulse"
    case "retry":
      return "bg-status-warning-solid animate-pulse"
    case "error":
      return "bg-status-error-solid"
    default:
      return "bg-fg-5"
  }
}

const SWIPE_HINT_KEY = "fs:swipe-hint-shown"

export function useFirstVisitSwipePeekHint(): boolean {
  const [showPeekHint] = useState(() => {
    if (typeof window === "undefined") return false
    try {
      if (localStorage.getItem(SWIPE_HINT_KEY)) return false
      localStorage.setItem(SWIPE_HINT_KEY, "1")
      return true
    } catch {
      return false
    }
  })
  return showPeekHint
}

const REVEAL_W = 144
const PEEK_X = -60
const PEEK_DELAY_MS = 600
const PEEK_HOLD_MS = 800

export interface SessionListItemProps {
  session: SessionListItemData
  isActive: boolean
  peekHint?: boolean
  onSelect: () => void
  onRename: (title: string) => void
  onToggleComplete: () => void
  onTogglePin: () => void
  status: string | undefined
  defaultTitle?: string
  defaultAgentLabel?: string
  issue?: { number: number; title: string; state: string }
  linkedItems?: SessionLinkedBadgeItem[]
  todos?: readonly Todo[]
  agentLabel?: string
  customAgentId?: string | null
  repoBadge?: string
  onSelectRepo?: () => void
  pendingBadgeCount?: number
  pendingBadgeTitle?: string
}

function SessionListItemInner({
  session,
  isActive,
  peekHint,
  onSelect,
  onRename,
  onToggleComplete,
  onTogglePin,
  status,
  defaultTitle = "未命名运行",
  defaultAgentLabel = "默认",
  issue,
  linkedItems,
  todos,
  agentLabel,
  customAgentId,
  repoBadge,
  onSelectRepo,
  pendingBadgeCount,
  pendingBadgeTitle,
}: SessionListItemProps) {
  const draft = useDraftStore((s) => s.drafts[session.id])
  const isCompleted = !!session.completedAt
  const isPinned = !!session.pinnedAt
  const when = formatSessionWhen(session)
  const [editing, setEditing] = useState(false)
  const [editValue, setEditValue] = useState("")
  const editRef = useRef<HTMLInputElement>(null)

  const startEditing = () => {
    setEditValue(session.title?.trim() || "")
    setEditing(true)
    requestAnimationFrame(() => editRef.current?.focus())
  }

  const commitEdit = () => {
    setEditing(false)
    const trimmed = editValue.trim()
    if (trimmed && trimmed !== (session.title?.trim() || "")) {
      onRename(trimmed)
    }
  }

  /* ---- Long-press context menu (mobile) ---- */
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number } | null>(null)
  const longPressTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const longPressTriggered = useRef(false)

  const clearLongPress = () => {
    if (longPressTimer.current) {
      clearTimeout(longPressTimer.current)
      longPressTimer.current = null
    }
  }

  /* ---- iOS-style swipe-to-reveal (mobile) ---- */
  const contentRef = useRef<HTMLDivElement>(null)
  const actionsRef = useRef<HTMLDivElement>(null)
  const currentX = useRef(0)
  const touch = useRef({ x0: 0, y0: 0, base: 0, dir: null as "h" | "v" | null, on: false })

  /** Apply swipe offset directly to DOM — no React re-render during drag */
  const applyX = useCallback((x: number) => {
    currentX.current = x
    const el = contentRef.current
    const ac = actionsRef.current
    if (el) {
      el.style.transform = x !== 0 ? `translateX(${x}px)` : ""
      el.style.pointerEvents = x === -REVEAL_W ? "none" : ""
    }
    if (ac) ac.style.width = `${Math.abs(x)}px`
  }, [])

  const onTS = (e: React.TouchEvent) => {
    const t = e.touches[0]
    touch.current = { x0: t.clientX, y0: t.clientY, base: currentX.current, dir: null, on: true }
    if (contentRef.current) contentRef.current.style.transition = "none"
    if (actionsRef.current) actionsRef.current.style.transition = "none"
    /* Start long-press timer */
    longPressTriggered.current = false
    clearLongPress()
    longPressTimer.current = setTimeout(() => {
      longPressTriggered.current = true
      touch.current.on = false
      setCtxMenu({ x: t.clientX, y: t.clientY })
    }, 500)
  }
  const onTM = (e: React.TouchEvent) => {
    const c = touch.current
    if (!c.on) {
      clearLongPress()
      return
    }
    const dx = e.touches[0].clientX - c.x0
    const dy = e.touches[0].clientY - c.y0
    if (!c.dir) {
      if (Math.abs(dx) > 5 || Math.abs(dy) > 5) {
        c.dir = Math.abs(dx) > Math.abs(dy) ? "h" : "v"
        clearLongPress()
      }
      return
    }
    if (c.dir === "v") return
    applyX(Math.max(-REVEAL_W, Math.min(0, c.base + dx)))
  }
  const snapTo = (target: number) => {
    const el = contentRef.current
    const ac = actionsRef.current
    if (el) el.style.transition = "transform 200ms ease-out"
    if (ac) ac.style.transition = "width 200ms ease-out"
    applyX(target)
  }
  const onTE = () => {
    clearLongPress()
    if (longPressTriggered.current) {
      longPressTriggered.current = false
      return
    }
    touch.current.on = false
    snapTo(currentX.current < -REVEAL_W / 2 ? -REVEAL_W : 0)
  }
  const closeSwipe = () => snapTo(0)

  /* ---- First-visit peek animation ---- */
  useEffect(() => {
    if (!peekHint) return
    let hold: ReturnType<typeof setTimeout> | null = null
    const delay = setTimeout(() => {
      const el = contentRef.current
      const ac = actionsRef.current
      if (el) el.style.transition = "transform 400ms cubic-bezier(.25,.8,.25,1)"
      if (ac) ac.style.transition = "width 400ms cubic-bezier(.25,.8,.25,1)"
      applyX(PEEK_X)
      hold = setTimeout(() => {
        if (el) el.style.transition = "transform 500ms cubic-bezier(.25,.8,.25,1)"
        if (ac) ac.style.transition = "width 500ms cubic-bezier(.25,.8,.25,1)"
        applyX(0)
      }, PEEK_HOLD_MS)
    }, PEEK_DELAY_MS)
    return () => {
      clearTimeout(delay)
      if (hold) clearTimeout(hold)
    }
  }, [peekHint, applyX])

  return (
    <li className="relative overflow-hidden rounded-md">
      {/* Swipe action buttons — iOS-style reveal from right edge */}
      <div
        ref={actionsRef}
        className="absolute right-0 top-0 bottom-0 z-10 overflow-hidden md:hidden"
        style={{ width: 0 }}
      >
        <div className="absolute right-0 top-0 bottom-0 flex" style={{ width: REVEAL_W }}>
          <button
            type="button"
            onClick={() => {
              onTogglePin()
              closeSwipe()
            }}
            className={clsx(
              "flex w-12 flex-col items-center justify-center gap-0.5",
              isPinned
                ? "bg-status-warning-solid text-status-on-solid active:opacity-85"
                : "bg-action-primary text-action-on-primary active:bg-action-primary-pressed",
            )}
          >
            <Pin className="h-3.5 w-3.5" />
            <span className="text-[9px] leading-none">{isPinned ? "取消" : "置顶"}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              onToggleComplete()
              closeSwipe()
            }}
            className={clsx(
              "flex w-12 flex-col items-center justify-center gap-0.5",
              isCompleted
                ? "bg-surface-tooltip text-text-on-tooltip active:opacity-85"
                : "bg-status-success-solid text-status-on-solid active:opacity-85",
            )}
          >
            <CheckCircle2 className="h-3.5 w-3.5" />
            <span className="text-[9px] leading-none">{isCompleted ? "撤销" : "完成"}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              startEditing()
              closeSwipe()
            }}
            className="flex w-12 flex-col items-center justify-center gap-0.5 bg-status-info-solid text-status-on-solid active:opacity-85"
          >
            <Pencil className="h-3.5 w-3.5" />
            <span className="text-[9px] leading-none">重命名</span>
          </button>
        </div>
      </div>

      {/* Slideable content */}
      <div
        ref={contentRef}
        className={clsx(
          "group relative rounded-lg will-change-transform transition-colors duration-150",
          isActive ? "bg-brand-tint shadow-2xs" : "bg-surface hover:bg-elevated/70",
        )}
        onTouchStart={onTS}
        onTouchMove={onTM}
        onTouchEnd={onTE}
        onContextMenu={(e) => e.preventDefault()}
      >
        <ActiveIndicator active={isActive} />
        <button
          type="button"
          onClick={() => {
            if (!editing) {
              onSelect()
              closeSwipe()
            }
          }}
          className={clsx("block w-full px-2.5 py-2 text-left", isCompleted && !isActive && "opacity-55")}
          style={{ pointerEvents: "auto" }}
        >
          <div className="flex items-center gap-1.5">
            <span className={clsx("h-1.5 w-1.5 shrink-0 rounded-full", statusDotClass(status))} />
            {agentLabel ? (
              <AgentBadge name={agentLabel} agentId={customAgentId} size="xs" clickable={false} className="min-w-0" />
            ) : (
              <span className="min-w-0 truncate font-mono text-xs text-fg-3">{defaultAgentLabel}</span>
            )}
            <RuntimeBadge runtimeType={session.runtimeType} compact />
            {isPinned && <Pin className="h-3 w-3 shrink-0 text-warn" />}
            {isCompleted && <CheckCircle2 className="h-3 w-3 shrink-0 text-success" />}
            {pendingBadgeCount != null && pendingBadgeCount > 0 && (
              <span
                title={pendingBadgeTitle ?? `${pendingBadgeCount} 项待审批`}
                className="shrink-0 rounded-full bg-status-warning-bg px-1.5 py-0.5 font-mono text-[10px] font-semibold leading-none text-status-warning-fg"
              >
                {pendingBadgeCount}
              </span>
            )}
            {when && <span className="ml-auto shrink-0 font-mono text-[10px] tabular-nums text-fg-4">{when}</span>}
          </div>
          {editing ? (
            <input
              ref={editRef}
              type="text"
              value={editValue}
              onChange={(e) => setEditValue(e.target.value)}
              onBlur={commitEdit}
              onKeyDown={(e) => {
                if (e.key === "Enter") commitEdit()
                if (e.key === "Escape") setEditing(false)
              }}
              onClick={(e) => e.stopPropagation()}
              className="mt-0.5 w-full rounded border border-focus bg-base pl-3.5 text-sm text-fg-2 outline-none"
            />
          ) : (
            <div
              className="mt-0.5 pl-3.5"
              onDoubleClick={(e) => {
                e.stopPropagation()
                startEditing()
              }}
            >
              {(repoBadge || session.isLocal === false || issue || linkedItems) && (
                <div className="mb-0.5 flex flex-wrap items-center gap-1">
                  {repoBadge && (
                    <span
                      role="button"
                      tabIndex={0}
                      title={`切换到 ${repoBadge} 标签`}
                      onClick={(e) => {
                        e.stopPropagation()
                        onSelectRepo?.()
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault()
                          e.stopPropagation()
                          onSelectRepo?.()
                        }
                      }}
                      className="inline-flex max-w-[110px] shrink-0 items-center gap-0.5 truncate rounded border border-line/80 bg-base/80 px-1 py-0.5 font-mono text-[10px] leading-none text-fg-3 transition-colors hover:border-focus hover:text-link"
                    >
                      <Box className="h-2.5 w-2.5 shrink-0" />
                      <span className="truncate">{repoBadge}</span>
                    </span>
                  )}
                  <PeerBadge peerName={session.peerName} isLocal={session.isLocal} />
                  {issue && (
                    <span
                      className={clsx(
                        "shrink-0 rounded px-1 py-0.5 font-mono text-[10px] font-medium leading-none",
                        issue.state === "open"
                          ? "bg-status-success-bg text-status-success-fg"
                          : "bg-status-running-bg text-status-running-fg",
                      )}
                    >
                      #{issue.number}
                    </span>
                  )}
                  {linkedItems?.map((item) => (
                    <span
                      key={`${item.type}-${item.number}`}
                      className={clsx(
                        "shrink-0 rounded px-1 py-0.5 font-mono text-[10px] font-medium leading-none",
                        item.type === "pr"
                          ? item.state === "open"
                            ? "bg-status-info-bg text-status-info-fg"
                            : item.mergedAt
                              ? "bg-status-running-bg text-status-running-fg"
                              : "bg-status-error-bg text-status-error-fg"
                          : item.state === "open"
                            ? "bg-status-success-bg text-status-success-fg"
                            : "bg-status-running-bg text-status-running-fg",
                      )}
                    >
                      {item.type === "pr" ? `PR#${item.number}` : `#${item.number}`}
                    </span>
                  ))}
                </div>
              )}
              <span className="block truncate text-sm text-fg-2">{session.title?.trim() || defaultTitle}</span>
              {draft && <span className="mt-0.5 block truncate text-xs text-status-warning-fg">✏️ {draft}</span>}
              {todos &&
                todos.length > 0 &&
                (() => {
                  const total = todos.length
                  const completed = countCompletedTodos(todos)
                  return (
                    <span className="mt-0.5 flex items-center gap-1.5 font-mono text-[10px]">
                      <span className="shrink-0 tracking-tight">
                        {todos.map((todo) => {
                          const s = normalizeTodoStatus(todo.status)
                          return (
                            <span
                              key={todo.id}
                              className={
                                s === "completed"
                                  ? "text-status-success-fg"
                                  : s === "in_progress"
                                    ? "text-status-running-fg"
                                    : s === "cancelled"
                                      ? "text-fg-6"
                                      : "text-fg-5"
                              }
                            >
                              {s === "pending" ? "□" : "■"}
                            </span>
                          )
                        })}
                      </span>
                      <span className="tabular-nums text-fg-4">
                        {completed}/{total}
                      </span>
                    </span>
                  )
                })()}
            </div>
          )}
        </button>

        {/* Desktop hover buttons — frosted floating pill so timestamps never overlap */}
        <span className="fs-glass absolute right-1.5 top-1.5 hidden items-center gap-0.5 rounded-lg border border-line/80 p-0.5 opacity-0 shadow-sm transition-opacity duration-150 group-hover:opacity-100 md:flex">
          <button
            type="button"
            onClick={onTogglePin}
            title={isPinned ? "取消置顶" : "置顶"}
            aria-label={isPinned ? "取消置顶" : "置顶"}
            className={clsx(
              "rounded-md p-1 transition-colors hover:bg-elevated",
              isPinned ? "text-warn" : "text-fg-4 hover:text-warn",
            )}
          >
            <Pin className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={onToggleComplete}
            title={isCompleted ? "取消完成" : "标记完成"}
            aria-label={isCompleted ? "取消完成" : "标记完成"}
            className={clsx(
              "rounded-md p-1 transition-colors hover:bg-elevated",
              isCompleted ? "text-success" : "text-fg-4 hover:text-success",
            )}
          >
            <CheckCircle2 className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={startEditing}
            title="重命名"
            aria-label="重命名"
            className="rounded-md p-1 text-fg-4 transition-colors hover:bg-elevated hover:text-fg"
          >
            <Pencil className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={() => copySessionJson(session.id, session.title)}
            title="复制 Session JSON"
            aria-label="复制 Session JSON"
            className="rounded-md p-1 text-fg-4 transition-colors hover:bg-elevated hover:text-fg"
          >
            <Copy className="h-3 w-3" />
          </button>
        </span>
      </div>

      {/* Long-press context menu (mobile) */}
      {ctxMenu && (
        <>
          <div className="fixed inset-0 z-50" onClick={() => setCtxMenu(null)} onTouchEnd={() => setCtxMenu(null)} />
          <div
            className="fixed z-50 min-w-[160px] rounded-lg border border-line bg-surface py-1 shadow-xl"
            style={{
              left: Math.min(ctxMenu.x, window.innerWidth - 176),
              top: ctxMenu.y,
              animation: "ctx-fade-in 150ms ease-out",
            }}
          >
            <button
              type="button"
              className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm text-fg-2 active:bg-elevated"
              onClick={() => {
                copySessionJson(session.id, session.title)
                setCtxMenu(null)
              }}
            >
              <Copy className="h-3.5 w-3.5 text-fg-5" />
              复制 Session JSON
            </button>
          </div>
        </>
      )}
    </li>
  )
}

export const SessionListItem = memo(
  SessionListItemInner,
  (prev, next) =>
    prev.session.id === next.session.id &&
    prev.session.title === next.session.title &&
    prev.session.agent === next.session.agent &&
    prev.session.runtimeType === next.session.runtimeType &&
    prev.session.completedAt === next.session.completedAt &&
    prev.session.pinnedAt === next.session.pinnedAt &&
    getSessionTimestamp(prev.session) === getSessionTimestamp(next.session) &&
    prev.isActive === next.isActive &&
    prev.peekHint === next.peekHint &&
    prev.status === next.status &&
    prev.defaultTitle === next.defaultTitle &&
    prev.defaultAgentLabel === next.defaultAgentLabel &&
    prev.issue?.number === next.issue?.number &&
    prev.issue?.state === next.issue?.state &&
    (prev.linkedItems?.length ?? 0) === (next.linkedItems?.length ?? 0) &&
    prev.todos === next.todos &&
    prev.agentLabel === next.agentLabel &&
    prev.customAgentId === next.customAgentId &&
    prev.repoBadge === next.repoBadge &&
    prev.pendingBadgeCount === next.pendingBadgeCount &&
    prev.pendingBadgeTitle === next.pendingBadgeTitle,
)

export interface SessionListPanelProps {
  title: ReactNode
  icon?: ReactNode
  badge?: ReactNode
  showControls?: boolean
  filter: SessionFilter
  onFilterChange: (filter: SessionFilter) => void
  filterAriaLabel?: string
  search: string
  onSearchChange: (search: string) => void
  searchPlaceholder?: string
  onNew?: () => void
  newButtonTitle?: string
  isEmpty: boolean
  emptyIcon?: ReactNode
  emptyTitle: ReactNode
  emptyDescription?: ReactNode
  children: ReactNode
}

export function SessionListPanel({
  title,
  icon,
  badge,
  showControls = true,
  filter,
  onFilterChange,
  filterAriaLabel = "筛选会话",
  search,
  onSearchChange,
  searchPlaceholder = "搜索对话记录…",
  onNew,
  newButtonTitle = "新建会话",
  isEmpty,
  emptyIcon,
  emptyTitle,
  emptyDescription,
  children,
}: SessionListPanelProps) {
  return (
    <div className="flex h-full w-full flex-col border-r border-line bg-surface">
      <div className="flex min-h-0 flex-1 flex-col">
        <PanelHeader
          title={title}
          icon={icon}
          badge={badge}
          actions={
            showControls ? (
              <div className="flex items-center gap-1.5">
                <SegmentedControl
                  ariaLabel={filterAriaLabel}
                  size="xs"
                  value={filter}
                  onChange={onFilterChange}
                  options={[
                    { value: "active", label: "进行中" },
                    { value: "all", label: "全部" },
                  ]}
                />
                {onNew && (
                  <IconButton
                    variant="primary"
                    size="xs"
                    onClick={onNew}
                    title={newButtonTitle}
                    aria-label={newButtonTitle}
                  >
                    <Plus className="h-3.5 w-3.5" />
                  </IconButton>
                )}
              </div>
            ) : undefined
          }
        />
        {showControls && (
          <div className="border-b border-line px-2.5 py-2">
            <SearchInput value={search} onChange={onSearchChange} placeholder={searchPlaceholder} />
          </div>
        )}
        <div className="flex-1 overflow-y-auto px-1.5 py-1.5">
          {isEmpty ? (
            <EmptyState compact icon={emptyIcon} title={emptyTitle} description={emptyDescription} />
          ) : (
            <ul className="space-y-0.5">{children}</ul>
          )}
        </div>
      </div>
    </div>
  )
}

export interface CollapsibleSessionSidebarProps {
  collapsed: boolean
  onToggleCollapsed: () => void
  mobileOpen: boolean
  onCloseMobile: () => void
  expandTitle: string
  collapseTitle: string
  handleGuideAttr?: string
  renderPanel: (opts: { onCloseMobile?: () => void }) => ReactNode
}

export function CollapsibleSessionSidebar({
  collapsed,
  onToggleCollapsed,
  mobileOpen,
  onCloseMobile,
  expandTitle,
  collapseTitle,
  handleGuideAttr,
  renderPanel,
}: CollapsibleSessionSidebarProps) {
  return (
    <>
      {/* Desktop left sidebar — collapsible at md+ */}
      <div className="relative hidden shrink-0 md:flex">
        <div
          className={clsx(
            "overflow-hidden transition-[width] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
            collapsed ? "w-0" : "w-[272px]",
          )}
        >
          <div className="h-full w-[272px]">{renderPanel({})}</div>
        </div>
        {/* Edge toggle handle — vertical tab on the panel/content boundary */}
        <button
          type="button"
          data-guide={handleGuideAttr}
          onClick={onToggleCollapsed}
          title={collapsed ? expandTitle : collapseTitle}
          aria-label={collapsed ? expandTitle : collapseTitle}
          className={clsx(
            "fs-glass absolute left-full top-1/2 z-20 flex h-14 w-4 -translate-y-1/2 items-center justify-center rounded-r-lg border-y border-r border-line text-fg-4 shadow-xs transition-all duration-200 hover:w-5 hover:text-fg",
            collapsed ? "opacity-85 hover:opacity-100" : "opacity-45 hover:opacity-100",
          )}
        >
          {collapsed ? <ChevronRight className="h-3 w-3" /> : <ChevronLeft className="h-3 w-3" />}
        </button>
      </div>

      {/* Mobile left drawer */}
      <SwipeDrawer side="left" open={mobileOpen} onClose={onCloseMobile}>
        {renderPanel({ onCloseMobile })}
      </SwipeDrawer>
    </>
  )
}
