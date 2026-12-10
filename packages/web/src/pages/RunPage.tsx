import clsx from "clsx"
import { Box, CheckCircle2, ChevronLeft, ChevronRight, Copy, Pencil, Pin, Play, Plus, X } from "lucide-react"
import { memo, useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react"
import ReactMarkdown from "react-markdown"
import { useSearchParams } from "react-router-dom"
import rehypeHighlight from "rehype-highlight"
import remarkGfm from "remark-gfm"
import { AgentBadge } from "../components/AgentBadge"
import { MarkdownTable } from "../components/MarkdownTable"
import { RunRepoTabBar, shortRepoName } from "../components/RunRepoTabBar"
import { RunView } from "../components/RunView"
import { type PreviewFileInfo, SidePanel } from "../components/SidePanel"
import { SwipeDrawer } from "../components/SwipeDrawer"
import {
  ActiveIndicator,
  EmptyState,
  IconButton,
  PanelHeader,
  RuntimeBadge,
  SearchInput,
  SegmentedControl,
} from "../components/ui"
import { useSwipeDrawer } from "../hooks/use-swipe-drawer"
import type { RuntimeInfo, Session, Todo } from "../lib/api-client"
import * as api from "../lib/api-client"
import { HIGHLIGHT_DURATION_MS, SCROLL_DELAY_MS } from "../lib/constants"
import { countCompletedTodos, normalizeTodoStatus } from "../lib/message-parts"
import { resolveCapabilities } from "../lib/runtime-capabilities"
import { useCustomAgentStore } from "../stores/custom-agent-store"
import { useDraftStore } from "../stores/draft-store"
import { useIssueStore } from "../stores/issue-store"
import { useLayoutStore } from "../stores/layout-store"
import { useRepoStore } from "../stores/repo-store"
import { EMPTY_MESSAGES, EMPTY_TODOS, useSessionStore } from "../stores/session-store"
import { applyRepoOrder, useWorkStore } from "../stores/work-store"

const RUN_SCOPE_STORAGE_KEY = "fs:run-scope"

function readStoredRunScope(): string | null {
  try {
    return localStorage.getItem(RUN_SCOPE_STORAGE_KEY)
  } catch {
    return null
  }
}

function saveStoredRunScope(scopeRepoId: string | null): void {
  try {
    localStorage.setItem(RUN_SCOPE_STORAGE_KEY, scopeRepoId ?? "all")
  } catch {
    // ignore storage errors
  }
}

function sessionTime(session: Session): number {
  if (typeof session.time?.updated === "number") return session.time.updated
  if (typeof session.time?.created === "number") return session.time.created
  if (session.createdAt) {
    const parsed = Date.parse(session.createdAt)
    return Number.isNaN(parsed) ? 0 : parsed
  }
  return 0
}

function formatWhen(session: Session): string {
  const raw = sessionTime(session)
  if (!raw) return ""
  const ms = raw < 1_000_000_000_000 ? raw * 1000 : raw
  const date = new Date(ms)
  const sameDay = date.toDateString() === new Date().toDateString()
  return sameDay
    ? date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
    : date.toLocaleDateString(undefined, { month: "short", day: "numeric" })
}

function copyText(text: string) {
  if (navigator.clipboard) {
    void navigator.clipboard.writeText(text).catch(() => fallbackCopy(text))
  } else {
    fallbackCopy(text)
  }
}
function fallbackCopy(text: string) {
  const ta = document.createElement("textarea")
  ta.value = text
  ta.style.cssText = "position:fixed;opacity:0"
  document.body.appendChild(ta)
  ta.select()
  document.execCommand("copy")
  document.body.removeChild(ta)
}

function statusDotClass(status: string | undefined): string {
  switch (status) {
    case "idle":
      return "bg-emerald-500"
    case "busy":
    case "retry":
      return "bg-amber-500 animate-pulse"
    case "error":
      return "bg-red-500"
    default:
      return "bg-fg-5"
  }
}

const SWIPE_HINT_KEY = "fs:swipe-hint-shown"

const REVEAL_W = 144
const PEEK_X = -60
const PEEK_DELAY_MS = 600
const PEEK_HOLD_MS = 800

function SessionItemInner({
  session,
  isActive,
  peekHint,
  onSelect,
  onRename,
  onToggleComplete,
  onTogglePin,
  status,
  issue,
  linkedItems,
  todos,
  agentLabel,
  customAgentId,
  repoBadge,
  onSelectRepo,
}: {
  session: Session
  isActive: boolean
  peekHint?: boolean
  onSelect: () => void
  onRename: (title: string) => void
  onToggleComplete: () => void
  onTogglePin: () => void
  status: string | undefined
  issue?: { number: number; title: string; state: string }
  linkedItems?: Array<{ number: number; state: string; type: "issue" | "pr"; mergedAt?: number | null }>
  todos: readonly Todo[]
  agentLabel?: string
  customAgentId?: string | null
  repoBadge?: string
  onSelectRepo?: () => void
}) {
  const draft = useDraftStore((s) => s.drafts[session.id])
  const isCompleted = !!session.completedAt
  const isPinned = !!session.pinnedAt
  const when = formatWhen(session)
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
  const applyX = (x: number) => {
    currentX.current = x
    const el = contentRef.current
    const ac = actionsRef.current
    if (el) {
      el.style.transform = x !== 0 ? `translateX(${x}px)` : ""
      el.style.pointerEvents = x === -REVEAL_W ? "none" : ""
    }
    if (ac) ac.style.width = `${Math.abs(x)}px`
  }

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
    const delay = setTimeout(() => {
      const el = contentRef.current
      const ac = actionsRef.current
      if (el) el.style.transition = "transform 400ms cubic-bezier(.25,.8,.25,1)"
      if (ac) ac.style.transition = "width 400ms cubic-bezier(.25,.8,.25,1)"
      applyX(PEEK_X)
      const hold = setTimeout(() => {
        if (el) el.style.transition = "transform 500ms cubic-bezier(.25,.8,.25,1)"
        if (ac) ac.style.transition = "width 500ms cubic-bezier(.25,.8,.25,1)"
        applyX(0)
      }, PEEK_HOLD_MS)
      return () => clearTimeout(hold)
    }, PEEK_DELAY_MS)
    return () => clearTimeout(delay)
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
              "flex w-12 flex-col items-center justify-center gap-0.5 text-white",
              isPinned ? "bg-amber-500 active:bg-amber-600" : "bg-blue-500 active:bg-blue-600",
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
              "flex w-12 flex-col items-center justify-center gap-0.5 text-white",
              isCompleted ? "bg-neutral-500 active:bg-neutral-600" : "bg-emerald-500 active:bg-emerald-600",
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
            className="flex w-12 flex-col items-center justify-center gap-0.5 bg-amber-500 text-white active:bg-amber-600"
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
          isActive ? "bg-blue-500/10 shadow-2xs" : "bg-surface hover:bg-elevated/70",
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
              <span className="min-w-0 truncate font-mono text-xs text-fg-3">默认</span>
            )}
            <RuntimeBadge runtimeType={session.runtimeType} compact />
            {isPinned && <Pin className="h-3 w-3 shrink-0 text-warn" />}
            {isCompleted && <CheckCircle2 className="h-3 w-3 shrink-0 text-success" />}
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
              className="mt-0.5 w-full rounded border border-blue-500 bg-base pl-3.5 text-sm text-fg-2 outline-none"
            />
          ) : (
            <div
              className="mt-0.5 pl-3.5"
              onDoubleClick={(e) => {
                e.stopPropagation()
                startEditing()
              }}
            >
              {(repoBadge || issue || linkedItems) && (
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
                      className="inline-flex max-w-[110px] shrink-0 items-center gap-0.5 truncate rounded border border-line/80 bg-base/80 px-1 py-0.5 font-mono text-[10px] leading-none text-fg-3 transition-colors hover:border-blue-500/40 hover:text-accent"
                    >
                      <Box className="h-2.5 w-2.5 shrink-0" />
                      <span className="truncate">{repoBadge}</span>
                    </span>
                  )}
                  {issue && (
                    <span
                      className={clsx(
                        "shrink-0 rounded px-1 py-0.5 font-mono text-[10px] font-medium leading-none",
                        issue.state === "open"
                          ? "bg-emerald-500/15 text-emerald-400"
                          : "bg-purple-500/15 text-purple-400",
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
                            ? "bg-blue-500/15 text-blue-400"
                            : item.mergedAt
                              ? "bg-purple-500/15 text-purple-400"
                              : "bg-red-500/15 text-red-400"
                          : item.state === "open"
                            ? "bg-emerald-500/15 text-emerald-400"
                            : "bg-purple-500/15 text-purple-400",
                      )}
                    >
                      {item.type === "pr" ? `PR#${item.number}` : `#${item.number}`}
                    </span>
                  ))}
                </div>
              )}
              <span className="block truncate text-sm text-fg-2">{session.title?.trim() || "未命名运行"}</span>
              {draft && <span className="mt-0.5 block truncate text-xs text-amber-400/80">✏️ {draft}</span>}
              {todos.length > 0 &&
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
                                  ? "text-emerald-400"
                                  : s === "in_progress"
                                    ? "text-amber-400"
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
            className="rounded-md p-1 text-fg-4 transition-colors hover:bg-elevated hover:text-fg"
          >
            <Pencil className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={() => {
              copyText(JSON.stringify({ id: session.id, name: session.title?.trim() || "" }, null, 2))
            }}
            title="复制 Session JSON"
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
                copyText(JSON.stringify({ id: session.id, name: session.title?.trim() || "" }, null, 2))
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

const SessionItem = memo(
  SessionItemInner,
  (prev, next) =>
    prev.session.id === next.session.id &&
    prev.session.title === next.session.title &&
    prev.session.agent === next.session.agent &&
    prev.session.runtimeType === next.session.runtimeType &&
    prev.session.completedAt === next.session.completedAt &&
    prev.session.pinnedAt === next.session.pinnedAt &&
    prev.session.time?.updated === next.session.time?.updated &&
    prev.isActive === next.isActive &&
    prev.peekHint === next.peekHint &&
    prev.status === next.status &&
    prev.issue?.number === next.issue?.number &&
    prev.issue?.state === next.issue?.state &&
    (prev.linkedItems?.length ?? 0) === (next.linkedItems?.length ?? 0) &&
    prev.todos === next.todos &&
    prev.agentLabel === next.agentLabel &&
    prev.customAgentId === next.customAgentId &&
    prev.repoBadge === next.repoBadge,
)

function SessionPanel({
  scopeRepoId,
  onSelectRepoScope,
  onClose,
}: {
  scopeRepoId: string | null
  onSelectRepoScope: (repoId: string) => void
  onClose?: () => void
}) {
  const [showPeekHint] = useState(() => {
    if (typeof window === "undefined") return false
    if (localStorage.getItem(SWIPE_HINT_KEY)) return false
    localStorage.setItem(SWIPE_HINT_KEY, "1")
    return true
  })

  const sessions = useSessionStore((s) => s.sessions)
  const activeSessionId = useSessionStore((s) => s.activeSessionId)
  const statuses = useSessionStore((s) => s.sessionStatuses)
  const sessionFilter = useSessionStore((s) => s.sessionFilter)
  const setSessionFilter = useSessionStore((s) => s.setSessionFilter)
  const setActiveSession = useSessionStore((s) => s.setActiveSession)
  const renameSession = useSessionStore((s) => s.renameSession)
  const toggleSessionComplete = useSessionStore((s) => s.toggleSessionComplete)
  const activeRepoId = useRepoStore((s) => s.activeRepoId)
  const repos = useRepoStore((s) => s.repos)
  const setActiveRepo = useRepoStore((s) => s.setActiveRepo)
  const issues = useIssueStore((s) => s.issues)
  const allSessionLinks = useSessionStore((s) => s.allSessionLinks)
  const allTodos = useSessionStore((s) => s.todos)
  const sessionSearch = useSessionStore((s) => s.sessionSearch)
  const setSessionSearch = useSessionStore((s) => s.setSessionSearch)
  const toggleSessionPin = useSessionStore((s) => s.toggleSessionPin)
  const customAgents = useCustomAgentStore((s) => s.agents)
  const customAgentMap = new Map(customAgents.map((a) => [a.id, a]))
  const repoNameById = new Map(repos.map((r) => [r.id, r.name]))
  const isAllMode = scopeRepoId === null
  const hasAnyRepo = repos.length > 0

  const searchTerm = sessionSearch.toLowerCase()
  const topLevel = [...sessions]
    .filter((s) => {
      if (s.parentID) return false
      if (sessionFilter === "active") return !s.completedAt
      return true
    })
    .filter((s) => {
      if (!searchTerm) return true
      const title = (s.title ?? "").toLowerCase()
      const agent = (s.agent ?? "").toLowerCase()
      const customAgentName = (s.customAgentId ? customAgentMap.get(s.customAgentId)?.name : "")?.toLowerCase() ?? ""
      const repoLabel = (s.repoName ?? (s.repoId ? repoNameById.get(s.repoId) : "") ?? "").toLowerCase()
      return (
        title.includes(searchTerm) ||
        agent.includes(searchTerm) ||
        customAgentName.includes(searchTerm) ||
        (isAllMode && repoLabel.includes(searchTerm))
      )
    })
    .sort((a, b) => {
      const pa = a.pinnedAt
      const pb = b.pinnedAt
      if (pa && !pb) return -1
      if (!pa && pb) return 1
      if (pa && pb) return pb - pa
      return sessionTime(b) - sessionTime(a)
    })

  const issueMap = new Map(issues.map((i) => [i.id, i]))
  const renderSessionList = (list: Session[]) => (
    <ul className="space-y-0.5">
      {list.map((session, idx) => {
        const linkedIssue = session.issueId ? issueMap.get(session.issueId) : undefined
        const customAgent = session.customAgentId ? customAgentMap.get(session.customAgentId) : undefined
        const agentLabel = customAgent?.name ?? (session.agent?.trim() || undefined)
        const sLinks = allSessionLinks[session.id]
        const linkedItems: Array<{ number: number; state: string; type: "issue" | "pr"; mergedAt?: number | null }> = []
        if (sLinks) {
          for (const i of sLinks.issues) linkedItems.push({ number: i.number, state: i.state, type: "issue" })
          for (const p of sLinks.pullRequests)
            linkedItems.push({ number: p.number, state: p.state, type: "pr", mergedAt: p.mergedAt })
        }
        const sessionRepoId = session.repoId ?? scopeRepoId ?? activeRepoId
        const fullRepoName = session.repoName ?? (sessionRepoId ? repoNameById.get(sessionRepoId) : undefined)
        const repoBadge = isAllMode && fullRepoName ? shortRepoName(fullRepoName) : undefined
        return (
          <SessionItem
            key={session.id}
            session={session}
            isActive={session.id === activeSessionId}
            peekHint={showPeekHint && idx === 0}
            status={statuses[session.id]}
            agentLabel={agentLabel}
            customAgentId={customAgent?.id ?? session.customAgentId ?? null}
            repoBadge={repoBadge}
            onSelectRepo={sessionRepoId ? () => onSelectRepoScope(sessionRepoId) : undefined}
            issue={
              linkedIssue
                ? { number: linkedIssue.number, title: linkedIssue.title, state: linkedIssue.state }
                : undefined
            }
            linkedItems={linkedItems.length > 0 ? linkedItems : undefined}
            onSelect={() => {
              if (sessionRepoId) {
                if (sessionRepoId !== activeRepoId) setActiveRepo(sessionRepoId)
                void setActiveSession(sessionRepoId, session.id)
              }
              onClose?.()
            }}
            onRename={(title) => sessionRepoId && void renameSession(sessionRepoId, session.id, title)}
            onToggleComplete={() => sessionRepoId && void toggleSessionComplete(sessionRepoId, session.id)}
            onTogglePin={() => sessionRepoId && void toggleSessionPin(sessionRepoId, session.id)}
            todos={allTodos[session.id] ?? EMPTY_TODOS}
          />
        )
      })}
    </ul>
  )

  return (
    <div className="flex h-full w-full flex-col border-r border-line bg-surface">
      <div className="flex min-h-0 flex-1 flex-col">
        <PanelHeader
          title={isAllMode ? "全部运行" : "运行"}
          icon={<Play className="h-3.5 w-3.5" />}
          actions={
            <div className="flex items-center gap-1.5">
              {hasAnyRepo && (
                <SegmentedControl
                  ariaLabel="筛选运行记录"
                  size="xs"
                  value={sessionFilter}
                  onChange={setSessionFilter}
                  options={[
                    { value: "active", label: "进行中" },
                    { value: "all", label: "全部" },
                  ]}
                />
              )}
              {hasAnyRepo && (
                <IconButton
                  variant="primary"
                  size="xs"
                  onClick={() => {
                    useSessionStore.setState({ activeSessionId: null })
                    onClose?.()
                  }}
                  title="新建运行"
                  aria-label="新建运行"
                >
                  <Plus className="h-3.5 w-3.5" />
                </IconButton>
              )}
            </div>
          }
        />
        {hasAnyRepo && (
          <div className="border-b border-line px-2.5 py-2">
            <SearchInput
              value={sessionSearch}
              onChange={setSessionSearch}
              placeholder={isAllMode ? "搜索运行记录或仓库…" : "搜索运行记录…"}
            />
          </div>
        )}
        <div className="flex-1 overflow-y-auto px-1.5 py-1.5">
          {!hasAnyRepo ? (
            <EmptyState compact icon={<Play className="h-4 w-4" />} title="尚未注册仓库" />
          ) : topLevel.length === 0 ? (
            <EmptyState
              compact
              icon={<Play className="h-4 w-4" />}
              title="暂无运行记录"
              description="点击右上角 + 发起一次新的 Agent 运行"
            />
          ) : (
            <div>{renderSessionList(topLevel)}</div>
          )}
        </div>
      </div>
    </div>
  )
}

/* ---- Page ---- */

function scrollToMessage(messageId: string) {
  const layout = useLayoutStore.getState()
  if (layout.runViewMode !== "transcript") {
    layout.setRunViewMode("transcript")
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const el = document.querySelector(`[data-message-id="${messageId}"]`)
        if (!el) return
        el.scrollIntoView({ behavior: "smooth", block: "center" })
        el.classList.add("fs-highlight")
        setTimeout(() => el.classList.remove("fs-highlight"), HIGHLIGHT_DURATION_MS)
      })
    })
    return
  }
  const el = document.querySelector(`[data-message-id="${messageId}"]`)
  if (!el) return
  el.scrollIntoView({ behavior: "smooth", block: "center" })
  el.classList.add("fs-highlight")
  setTimeout(() => el.classList.remove("fs-highlight"), HIGHLIGHT_DURATION_MS)
}

const HTML_PREVIEW_EXTS = new Set([".html", ".htm"])
const MD_PREVIEW_EXT = ".md"

function FilePreviewContent({ file }: { file: PreviewFileInfo }) {
  const [textContent, setTextContent] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    if (HTML_PREVIEW_EXTS.has(file.ext)) return
    setLoading(true)
    setTextContent(null)
    fetch(file.url)
      .then((r) => r.text())
      .then((t) => setTextContent(t))
      .catch(() => setTextContent("加载失败"))
      .finally(() => setLoading(false))
  }, [file.url, file.ext])

  if (HTML_PREVIEW_EXTS.has(file.ext)) {
    return <iframe src={file.url} sandbox="" title={file.name} className="h-full w-full border-0 bg-white" />
  }
  if (loading) {
    return <p className="p-8 text-center font-mono text-sm text-fg-5">加载中…</p>
  }
  if (file.ext === MD_PREVIEW_EXT) {
    return (
      <div className="h-full overflow-y-auto">
        <div className="markdown-body mx-auto max-w-4xl p-6 leading-relaxed">
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            rehypePlugins={[rehypeHighlight]}
            components={{ table: MarkdownTable }}
          >
            {textContent ?? ""}
          </ReactMarkdown>
        </div>
      </div>
    )
  }
  return (
    <pre className="h-full overflow-auto whitespace-pre-wrap p-6 font-mono text-xs leading-relaxed text-fg-2">
      {textContent}
    </pre>
  )
}

type TabState = { tabs: PreviewFileInfo[]; activeIdx: number | null }
type TabAction =
  | { type: "reset" }
  | { type: "open"; info: PreviewFileInfo }
  | { type: "close"; idx: number }
  | { type: "activate"; idx: number | null }

function tabReducer(state: TabState, action: TabAction): TabState {
  switch (action.type) {
    case "reset":
      return { tabs: [], activeIdx: null }
    case "open": {
      const existing = state.tabs.findIndex((t) => t.url === action.info.url)
      if (existing >= 0) return { ...state, activeIdx: existing }
      return { tabs: [...state.tabs, action.info], activeIdx: state.tabs.length }
    }
    case "close": {
      const next = state.tabs.filter((_, i) => i !== action.idx)
      let activeIdx = state.activeIdx
      if (activeIdx === action.idx) activeIdx = null
      else if (activeIdx !== null && activeIdx > action.idx) activeIdx = activeIdx - 1
      return { tabs: next, activeIdx }
    }
    case "activate":
      return { ...state, activeIdx: action.idx }
  }
}

function usePreviewTabs(_activeSessionId: string | null) {
  const [state, dispatch] = useReducer(tabReducer, { tabs: [], activeIdx: null })

  useEffect(() => {
    dispatch({ type: "reset" })
  }, [])

  const open = useCallback((info: PreviewFileInfo) => dispatch({ type: "open", info }), [])
  const close = useCallback((idx: number) => dispatch({ type: "close", idx }), [])
  const activate = useCallback((idx: number | null) => dispatch({ type: "activate", idx }), [])

  return { tabs: state.tabs, activeIdx: state.activeIdx, open, close, activate }
}

export function RunPage() {
  const [searchParams, setSearchParams] = useSearchParams()
  const [leftOpen, setLeftOpen] = useState(false)
  const [rightOpen, setRightOpen] = useState(false)

  const repos = useRepoStore((s) => s.repos)
  const activeRepoId = useRepoStore((s) => s.activeRepoId)
  const setActiveRepo = useRepoStore((s) => s.setActiveRepo)
  const projectOrder = useWorkStore((s) => s.projectOrder)

  const sidePanelOpen = useLayoutStore((s) => s.sidePanelOpen)
  const toggleSidePanel = useLayoutStore((s) => s.toggleSidePanel)
  const activeSessionId = useSessionStore((s) => s.activeSessionId)
  const sessions = useSessionStore((s) => s.sessions)
  const switchScope = useSessionStore((s) => s.switchScope)
  const loadSessions = useSessionStore((s) => s.loadSessions)
  const loadAllSessions = useSessionStore((s) => s.loadAllSessions)
  const refreshSessionData = useSessionStore((s) => s.refreshSessionData)

  const orderedRepos = useMemo(() => applyRepoOrder(repos, projectOrder), [repos, projectOrder])
  const rawRepoParam = searchParams.get("repo")
  const rawSessionParam = searchParams.get("session")

  const scopeRepoId = useMemo<string | null>(() => {
    if (rawRepoParam === "all") return null
    if (rawRepoParam) {
      const matched = repos.find((r) => r.id === rawRepoParam || r.name === rawRepoParam)
      if (matched) return matched.id
    }
    const stored = readStoredRunScope()
    if (stored === "all") return null
    if (stored && repos.some((r) => r.id === stored)) return stored
    if (activeRepoId && repos.some((r) => r.id === activeRepoId)) return activeRepoId
    return orderedRepos[0]?.id ?? null
  }, [rawRepoParam, repos, activeRepoId, orderedRepos])

  const prevScopeKeyRef = useRef<string | null>(null)

  useEffect(() => {
    const scopeKey = scopeRepoId ?? "all"
    saveStoredRunScope(scopeRepoId)

    const isInitialMount = prevScopeKeyRef.current === null
    const scopeChanged = prevScopeKeyRef.current !== scopeKey
    prevScopeKeyRef.current = scopeKey

    if (!scopeChanged && !rawSessionParam) return

    const existingSessionId = useSessionStore.getState().activeSessionId
    const preserveOpt = rawSessionParam
      ? { preserveActiveSessionId: rawSessionParam }
      : isInitialMount && existingSessionId
        ? { preserveActiveSessionId: existingSessionId }
        : undefined

    if (scopeRepoId) {
      if (useRepoStore.getState().activeRepoId !== scopeRepoId) {
        setActiveRepo(scopeRepoId)
      }
      switchScope(scopeRepoId, preserveOpt)
      void loadSessions(scopeRepoId)
      const nextSid = useSessionStore.getState().activeSessionId
      if (nextSid) {
        void refreshSessionData(scopeRepoId, nextSid)
      }
    } else {
      switchScope("all", preserveOpt)
      void loadAllSessions()
      const nextSid = useSessionStore.getState().activeSessionId
      if (nextSid) {
        const matchedSession = useSessionStore.getState().sessions.find((s) => s.id === nextSid)
        const targetRepo = matchedSession?.repoId ?? useRepoStore.getState().activeRepoId
        if (targetRepo) {
          if (targetRepo !== useRepoStore.getState().activeRepoId) {
            setActiveRepo(targetRepo)
          }
          void refreshSessionData(targetRepo, nextSid)
        }
      }
    }
  }, [scopeRepoId, rawSessionParam, setActiveRepo, switchScope, loadSessions, loadAllSessions, refreshSessionData])

  const handleSelectRepoScope = useCallback(
    (nextRepoId: string | null) => {
      saveStoredRunScope(nextRepoId)
      const next = new URLSearchParams(searchParams)
      next.set("repo", nextRepoId ?? "all")
      next.delete("session")
      setSearchParams(next, { replace: true })
    },
    [searchParams, setSearchParams],
  )

  const activeSession = sessions.find((session) => session.id === activeSessionId)
  const activeSessionRuntime = activeSession?.runtimeType
  const effectiveRepoId = activeSession?.repoId ?? scopeRepoId ?? activeRepoId
  const activeRepo = repos.find((repo) => repo.id === effectiveRepoId)
  const [runtimes, setRuntimes] = useState<RuntimeInfo[]>([])

  useEffect(() => {
    let cancelled = false
    void api
      .listRuntimes()
      .then(({ runtimes: available }) => {
        if (!cancelled) setRuntimes(available)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])
  const capabilities = resolveCapabilities(activeSessionRuntime, activeRepo, runtimes)
  const preview = usePreviewTabs(activeSessionId)
  const sessionPanelCollapsed = useLayoutStore((s) => s.sessionPanelCollapsed)
  const toggleSessionPanel = useLayoutStore((s) => s.toggleSessionPanel)
  const todos = useSessionStore((s) => {
    const id = s.activeSessionId
    return id ? (s.todos[id] ?? EMPTY_TODOS) : EMPTY_TODOS
  })
  const messages = useSessionStore((s) => {
    const id = s.activeSessionId
    return id ? (s.messages[id] ?? EMPTY_MESSAGES) : EMPTY_MESSAGES
  })
  const sessionLinks = useSessionStore((s) => {
    const id = s.activeSessionId
    return id ? s.sessionLinks[id] : undefined
  })

  const desktopSidePanelVisible = sidePanelOpen && !!activeSessionId

  const todoDone = todos.length > 0 ? countCompletedTodos(todos) : 0
  const linkCount = (sessionLinks?.issues?.length ?? 0) + (sessionLinks?.pullRequests?.length ?? 0)
  const subtaskParentId = activeSession?.parentID ?? activeSessionId
  const subtaskCount = subtaskParentId ? sessions.filter((s) => s.parentID === subtaskParentId).length : 0

  const toggleRightPanel = () => {
    if (window.matchMedia("(max-width: 767px)").matches) {
      setRightOpen((v) => !v)
    } else {
      toggleSidePanel()
    }
  }

  const swipeHandlers = useSwipeDrawer({
    onSwipeRight: () => setLeftOpen(true),
    onSwipeLeft: () => setRightOpen(true),
    disabled: leftOpen || rightOpen,
  })

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <RunRepoTabBar scopeRepoId={scopeRepoId} onSelectRepo={handleSelectRepoScope} />
      <div className="flex min-h-0 flex-1" {...swipeHandlers}>
        {/* Desktop left sidebar — collapsible at md+ */}
        <div className="relative hidden shrink-0 md:flex">
          <div
            className={clsx(
              "overflow-hidden transition-[width] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
              sessionPanelCollapsed ? "w-0" : "w-[272px]",
            )}
          >
            <div className="h-full w-[272px]">
              <SessionPanel scopeRepoId={scopeRepoId} onSelectRepoScope={handleSelectRepoScope} />
            </div>
          </div>
          {/* Edge toggle handle — vertical tab on the panel/content boundary */}
          <button
            type="button"
            data-guide="run-panel-handle"
            onClick={toggleSessionPanel}
            title={sessionPanelCollapsed ? "展开运行记录" : "收起运行记录"}
            className={clsx(
              "fs-glass absolute left-full top-1/2 z-20 flex h-14 w-4 -translate-y-1/2 items-center justify-center rounded-r-lg border-y border-r border-line text-fg-4 shadow-xs transition-all duration-200 hover:w-5 hover:text-fg",
              sessionPanelCollapsed ? "opacity-85 hover:opacity-100" : "opacity-45 hover:opacity-100",
            )}
          >
            {sessionPanelCollapsed ? <ChevronRight className="h-3 w-3" /> : <ChevronLeft className="h-3 w-3" />}
          </button>
        </div>

        {/* Mobile left drawer — Session list */}
        <SwipeDrawer side="left" open={leftOpen} onClose={() => setLeftOpen(false)}>
          <SessionPanel
            scopeRepoId={scopeRepoId}
            onSelectRepoScope={handleSelectRepoScope}
            onClose={() => setLeftOpen(false)}
          />
        </SwipeDrawer>

        {/* Mobile right drawer — SidePanel (Todo + Prompts) */}
        <SwipeDrawer side="right" open={rightOpen} onClose={() => setRightOpen(false)}>
          <SidePanel
            todos={todos}
            messages={messages}
            sessionLinks={sessionLinks}
            sessionId={activeSessionId}
            repoId={effectiveRepoId}
            repoName={activeRepo?.name ?? null}
            capabilities={capabilities}
            onScrollToMessage={(id) => {
              setRightOpen(false)
              setTimeout(() => scrollToMessage(id), SCROLL_DELAY_MS)
            }}
          />
        </SwipeDrawer>

        {/* Main content */}
        <div className="flex min-w-0 flex-1 flex-col">
          {preview.tabs.length > 0 && (
            <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-line bg-surface px-2 py-1.5 scrollbar-none">
              <button
                type="button"
                onClick={() => preview.activate(null)}
                className={clsx(
                  "flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors",
                  preview.activeIdx === null
                    ? "bg-blue-500/12 text-accent shadow-2xs"
                    : "text-fg-4 hover:bg-elevated/70 hover:text-fg-2",
                )}
              >
                对话
              </button>
              {preview.tabs.map((tab, i) => (
                <div
                  key={tab.url}
                  className={clsx(
                    "group flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-xs transition-colors",
                    preview.activeIdx === i
                      ? "bg-blue-500/12 text-accent shadow-2xs"
                      : "text-fg-4 hover:bg-elevated/70 hover:text-fg-2",
                  )}
                >
                  <button
                    type="button"
                    onClick={() => preview.activate(i)}
                    className="min-w-0 max-w-[140px] truncate font-mono"
                    title={tab.name}
                  >
                    {tab.name}
                  </button>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation()
                      preview.close(i)
                    }}
                    aria-label={`关闭 ${tab.name}`}
                    className="shrink-0 rounded p-0.5 text-fg-4 opacity-60 transition-opacity hover:bg-elevated hover:text-fg group-hover:opacity-100"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              ))}
            </div>
          )}
          <div className={clsx("min-h-0 flex-1 flex flex-col", preview.activeIdx !== null && "hidden")}>
            <RunView
              onToggleSidebar={() => setLeftOpen((v) => !v)}
              onToggleRightPanel={toggleRightPanel}
              rightPanelOpen={desktopSidePanelVisible}
              rightPanelSummary={{
                todoDone,
                todoTotal: todos.length,
                linkCount,
                subtaskCount,
              }}
              sessionLinks={sessionLinks}
              capabilities={capabilities}
              runtimes={runtimes}
              allowRepoSelect={scopeRepoId === null}
            />
          </div>
          {preview.activeIdx !== null && preview.tabs[preview.activeIdx] && (
            <div className="min-h-0 flex-1 bg-base">
              <FilePreviewContent file={preview.tabs[preview.activeIdx]} />
            </div>
          )}
        </div>

        {/* Desktop right sidebar — SidePanel (Todo + Prompts) */}
        {desktopSidePanelVisible && (
          <div className="hidden shrink-0 md:flex">
            <SidePanel
              todos={todos}
              messages={messages}
              sessionLinks={sessionLinks}
              sessionId={activeSessionId}
              repoId={effectiveRepoId}
              repoName={activeRepo?.name ?? null}
              capabilities={capabilities}
              onScrollToMessage={scrollToMessage}
              onPreviewFile={preview.open}
            />
          </div>
        )}
      </div>
    </div>
  )
}
