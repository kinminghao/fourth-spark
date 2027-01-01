import clsx from "clsx"
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  FileText,
  GripHorizontal,
  Image,
  Link2,
  Loader2,
  Plus,
  Search,
  X,
  XCircle,
} from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"
import { useNavigate } from "react-router-dom"
import type { Message, RuntimeCapabilities, Session, SessionFile, SessionLinks, Todo } from "../lib/api-client"
import { getSessionFiles, getSessionFileUrl } from "../lib/api-client"
import type { PreviewFileInfo } from "../lib/markdown-links"
import { normalizeTodoStatus, type TodoStatus } from "../lib/message-parts"
import { useIssueStore } from "../stores/issue-store"
import { usePrStore } from "../stores/pr-store"
import { selectActiveRepoName, useRepoStore } from "../stores/repo-store"
import { useSessionStore } from "../stores/session-store"
import { PreviewableImage } from "./Attachments"
import { ActiveIndicator } from "./ui"

function SideTodoIcon({ status }: { status: TodoStatus }) {
  switch (status) {
    case "completed":
      return <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-success" />
    case "in_progress":
      return <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-warn" />
    case "cancelled":
      return <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-fg-4" />
    default:
      return <Circle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-fg-4" />
  }
}

type Tab = "todo" | "prompts" | "links" | "subtasks"

function formatTime(msg: Message): string {
  const raw = msg.time?.created
  if (!raw) return ""
  const ms = raw < 1_000_000_000_000 ? raw * 1000 : raw
  const date = new Date(ms)
  return date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
}

function getTextPreview(msg: Message): string {
  if (!msg.parts) return ""
  for (const part of msg.parts) {
    const text = part.content ?? part.text
    if (text) return text
  }
  return ""
}

function TodoTab({ todos }: { todos: readonly Todo[] }) {
  if (todos.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <p className="font-mono text-xs text-fg-5">暂无待办项</p>
      </div>
    )
  }

  const doneCount = todos.filter((t) => {
    const st = normalizeTodoStatus(t.status)
    return st === "completed" || st === "cancelled"
  }).length

  const pct = todos.length > 0 ? Math.round((doneCount / todos.length) * 100) : 0

  return (
    <div className="flex-1 overflow-y-auto px-3 py-3">
      <div className="mb-3 flex items-center gap-2">
        <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-elevated">
          <span
            className="block h-full rounded-full bg-status-success-solid transition-[width] duration-300"
            style={{ width: `${pct}%` }}
          />
        </span>
        <span className="font-mono text-[10px] tabular-nums text-fg-4">
          {doneCount}/{todos.length}
        </span>
      </div>
      <ul className="space-y-1.5">
        {todos.map((todo) => {
          const st = normalizeTodoStatus(todo.status)
          const done = st === "completed" || st === "cancelled"
          return (
            <li key={todo.id} className="flex items-start gap-2 text-xs">
              <SideTodoIcon status={st} />
              <span className={clsx("leading-5", done ? "text-fg-4 line-through" : "text-fg-2")}>{todo.content}</span>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function PromptsTab({
  messages,
  onScrollToMessage,
}: {
  messages: readonly Message[]
  onScrollToMessage?: (messageId: string) => void
}) {
  const userMessages = messages.filter((m) => m.role === "user")

  if (userMessages.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <p className="font-mono text-xs text-fg-5">暂无输入记录</p>
      </div>
    )
  }

  return (
    <div className="flex-1 overflow-y-auto px-3 py-2">
      <ul className="space-y-1">
        {userMessages.map((msg, index) => {
          const preview = getTextPreview(msg)
          const time = formatTime(msg)
          return (
            <li key={msg.id}>
              <button
                type="button"
                onClick={() => onScrollToMessage?.(msg.id)}
                className="group w-full rounded-md px-2 py-1.5 text-left transition-colors hover:bg-elevated/60"
              >
                <div className="flex items-center gap-2">
                  <span className="shrink-0 font-mono text-[10px] text-success">❯</span>
                  <span className="shrink-0 font-mono text-[10px] tabular-nums text-fg-4">#{index + 1}</span>
                  {time && (
                    <span className="ml-auto shrink-0 font-mono text-[10px] tabular-nums text-fg-5">{time}</span>
                  )}
                </div>
                {preview && (
                  <p className="mt-0.5 line-clamp-2 pl-5 text-xs leading-relaxed text-fg-3 group-hover:text-fg-2">
                    {preview}
                  </p>
                )}
              </button>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function LinkMatchRow({
  linked,
  number,
  title,
  state,
  mergedAt,
  isPr,
  onToggle,
}: {
  linked: boolean
  number: number
  title: string
  state: string
  mergedAt?: number | null
  isPr?: boolean
  onToggle: () => void
}) {
  const badgeColor = isPr
    ? state === "open"
      ? "bg-status-success-bg text-status-success-fg"
      : mergedAt
        ? "bg-status-running-bg text-status-running-fg"
        : "bg-status-error-bg text-status-error-fg"
    : state === "open"
      ? "bg-status-success-bg text-status-success-fg"
      : "bg-status-running-bg text-status-running-fg"

  return (
    <li>
      <button
        type="button"
        onClick={onToggle}
        className={clsx(
          "flex w-full items-start gap-2 rounded-md px-2 py-2 text-left transition-colors",
          linked
            ? "border-l-2 border-status-success-border bg-status-success-bg/60"
            : "border-l-2 border-transparent hover:bg-elevated/50",
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <span className={clsx("shrink-0 rounded px-1 py-0.5 font-mono text-[10px] font-semibold", badgeColor)}>
            #{number}
          </span>
          <span className="min-w-0 truncate text-xs text-fg-2">{title}</span>
          {linked && <Link2 className="ml-auto h-3 w-3 shrink-0 text-status-success-fg" />}
        </div>
      </button>
    </li>
  )
}

type MatchMode = null | "issue" | "pr"

function LinksTab({
  links,
  sessionId,
  repoIdOverride,
  repoNameOverride,
  readOnly = false,
  onNavigateIssue,
  onNavigatePr,
}: {
  links?: SessionLinks
  sessionId: string | null
  repoIdOverride?: string | null
  repoNameOverride?: string | null
  readOnly?: boolean
  onNavigateIssue?: (issueId: string) => void
  onNavigatePr?: (prId: string) => void
}) {
  const navigate = useNavigate()
  const storeRepoName = useRepoStore(selectActiveRepoName)
  const storeRepoId = useRepoStore((s) => s.activeRepoId)
  const repoName = repoNameOverride !== undefined ? repoNameOverride : storeRepoName
  const activeRepoId = repoIdOverride !== undefined ? repoIdOverride : storeRepoId
  const [matchMode, setMatchMode] = useState<MatchMode>(null)
  const [query, setQuery] = useState("")
  const inputRef = useRef<HTMLInputElement>(null)

  const allIssues = useIssueStore((s) => s.issues)
  const allPrs = usePrStore((s) => s.pulls)
  const addLink = useSessionStore((s) => s.addLink)
  const removeLink = useSessionStore((s) => s.removeLink)

  const linkedIssueIds = new Set(links?.issues?.map((i) => i.id) ?? [])
  const linkedPrIds = new Set(links?.pullRequests?.map((p) => p.id) ?? [])

  useEffect(() => {
    if (matchMode) inputRef.current?.focus()
  }, [matchMode])

  const exitMatch = () => {
    setMatchMode(null)
    setQuery("")
  }

  const handleToggle = async (type: "issue" | "pr", targetId: string, isLinked: boolean) => {
    if (!sessionId || !activeRepoId) return
    if (isLinked) {
      await removeLink(activeRepoId, sessionId, type, targetId)
    } else {
      await addLink(activeRepoId, sessionId, type, targetId)
    }
  }

  const q = query.trim().toLowerCase()
  const filteredIssues = !q ? allIssues : allIssues.filter((i) => `#${i.number} ${i.title}`.toLowerCase().includes(q))
  const filteredPrs = !q
    ? allPrs
    : allPrs.filter((p) => `#${p.number} ${p.title} ${p.headBranch}`.toLowerCase().includes(q))

  const issueCount = links?.issues?.length ?? 0
  const prCount = links?.pullRequests?.length ?? 0

  if (matchMode) {
    const isIssueMode = matchMode === "issue"
    const items = isIssueMode ? filteredIssues : filteredPrs
    const linkedIds = isIssueMode ? linkedIssueIds : linkedPrIds

    return (
      <div className="flex flex-1 flex-col overflow-hidden">
        <div className="flex items-center justify-between border-b border-line px-3 py-2">
          <span className="text-xs font-semibold uppercase tracking-wider text-link">
            {isIssueMode ? "关联 Issue" : "关联 PR"}
          </span>
          <button
            type="button"
            onClick={exitMatch}
            className="flex h-6 items-center gap-1 rounded-md px-2 text-xs text-fg-4 transition-colors hover:bg-elevated hover:text-fg-2"
          >
            <X className="h-3.5 w-3.5" />
            完成
          </button>
        </div>
        <div className="border-b border-line px-3 py-2">
          <div className="flex items-center gap-2 rounded-md border border-line bg-base px-2 py-1">
            <Search className="h-3.5 w-3.5 shrink-0 text-fg-5" />
            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={isIssueMode ? "搜索 issue..." : "搜索 PR..."}
              className="min-w-0 flex-1 bg-transparent font-mono text-xs text-fg placeholder:text-fg-6 focus:outline-none"
            />
            {query && (
              <button type="button" onClick={() => setQuery("")} className="shrink-0 text-fg-5 hover:text-fg-3">
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
        </div>
        <div className="flex-1 overflow-y-auto px-2 py-2">
          {items.length === 0 ? (
            <p className="px-2 py-8 text-center font-mono text-xs text-fg-5">
              {(isIssueMode ? allIssues : allPrs).length === 0
                ? isIssueMode
                  ? "暂无 Issue，请先同步"
                  : "暂无 PR，请先同步"
                : "无匹配结果"}
            </p>
          ) : (
            <ul className="space-y-0.5">
              {items.map((item) => (
                <LinkMatchRow
                  key={item.id}
                  linked={linkedIds.has(item.id)}
                  number={item.number}
                  title={item.title}
                  state={item.state}
                  mergedAt={isIssueMode ? undefined : (item as (typeof allPrs)[number]).mergedAt}
                  isPr={!isIssueMode}
                  onToggle={() => handleToggle(matchMode, item.id, linkedIds.has(item.id))}
                />
              ))}
            </ul>
          )}
        </div>
      </div>
    )
  }

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      <div className="flex items-center gap-1.5 border-b border-line px-3 py-2">
        <span className="flex-1 font-mono text-[10px] text-fg-5">
          {issueCount + prCount > 0 ? `${issueCount + prCount} 项关联` : "暂无关联"}
        </span>
        {!readOnly && (
          <>
            <button
              type="button"
              onClick={() => setMatchMode("issue")}
              className="flex h-6 items-center gap-1 rounded-md border border-line px-1.5 text-fg-4 transition-colors hover:border-status-success-border hover:text-status-success-fg"
            >
              <Plus className="h-3 w-3" />
              <span className="text-[10px] font-medium">Issue</span>
            </button>
            <button
              type="button"
              onClick={() => setMatchMode("pr")}
              className="flex h-6 items-center gap-1 rounded-md border border-line px-1.5 text-fg-4 transition-colors hover:border-status-running-border hover:text-status-running-fg"
            >
              <Plus className="h-3 w-3" />
              <span className="text-[10px] font-medium">PR</span>
            </button>
          </>
        )}
      </div>

      <div className="flex-1 overflow-y-auto px-3 py-3">
        {issueCount > 0 && (
          <div className="mb-3">
            <div className="mb-1.5 font-mono text-[10px] font-medium uppercase tracking-wider text-fg-5">
              Issues ({issueCount})
            </div>
            <ul className="space-y-1">
              {links?.issues.map((issue) => (
                <li key={issue.id} className="group flex items-start gap-1">
                  <button
                    type="button"
                    onClick={() => {
                      if (onNavigateIssue) onNavigateIssue(issue.id)
                      else if (repoName)
                        navigate(`/${encodeURIComponent(repoName)}/dev/issues?id=${encodeURIComponent(issue.id)}`)
                    }}
                    className="flex min-w-0 flex-1 items-start gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-elevated/60"
                  >
                    <span
                      className={clsx(
                        "mt-0.5 shrink-0 rounded px-1 py-0.5 font-mono text-[10px] font-semibold",
                        issue.state === "open"
                          ? "bg-status-success-bg text-status-success-fg"
                          : "bg-status-running-bg text-status-running-fg",
                      )}
                    >
                      #{issue.number}
                    </span>
                    <span className="line-clamp-2 text-xs leading-5 text-fg-3 group-hover:text-fg-2">
                      {issue.title}
                    </span>
                  </button>
                  {!readOnly && (
                    <button
                      type="button"
                      onClick={() => void handleToggle("issue", issue.id, true)}
                      className="mt-1.5 hidden shrink-0 rounded p-0.5 text-fg-5 transition-colors hover:bg-status-error-bg hover:text-status-error-fg group-hover:block"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}
        {prCount > 0 && (
          <div>
            <div className="mb-1.5 font-mono text-[10px] font-medium uppercase tracking-wider text-fg-5">
              Pull Requests ({prCount})
            </div>
            <ul className="space-y-1">
              {links?.pullRequests.map((pr) => (
                <li key={pr.id} className="group flex items-start gap-1">
                  <button
                    type="button"
                    onClick={() => {
                      if (onNavigatePr) onNavigatePr(pr.id)
                      else if (repoName)
                        navigate(`/${encodeURIComponent(repoName)}/dev/pulls?id=${encodeURIComponent(pr.id)}`)
                    }}
                    className="flex min-w-0 flex-1 items-start gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-elevated/60"
                  >
                    <span
                      className={clsx(
                        "mt-0.5 shrink-0 rounded px-1 py-0.5 font-mono text-[10px] font-semibold",
                        pr.state === "open"
                          ? "bg-status-success-bg text-status-success-fg"
                          : pr.mergedAt
                            ? "bg-status-running-bg text-status-running-fg"
                            : "bg-status-error-bg text-status-error-fg",
                      )}
                    >
                      #{pr.number}
                    </span>
                    <span className="line-clamp-2 text-xs leading-5 text-fg-3 group-hover:text-fg-2">{pr.title}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleToggle("pr", pr.id, true)}
                    className="mt-1.5 hidden shrink-0 rounded p-0.5 text-fg-5 transition-colors hover:bg-status-error-bg hover:text-status-error-fg group-hover:block"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
        {issueCount === 0 && prCount === 0 && (
          <div className="flex flex-1 items-center justify-center py-10">
            <p className="font-mono text-xs text-fg-5">点击上方按钮添加关联</p>
          </div>
        )}
      </div>
    </div>
  )
}

const AGENT_COLORS: Record<string, string> = {
  "visual-engineering": "bg-status-running-bg text-status-running-fg",
  quick: "bg-status-success-bg text-status-success-fg",
  deep: "bg-status-info-bg text-status-info-fg",
  ultrabrain: "bg-status-warning-bg text-status-warning-fg",
  artistry: "bg-brand-tint text-selected",
  writing: "bg-status-info-bg text-status-info-fg",
  explore: "bg-status-success-bg text-status-success-fg",
  librarian: "bg-status-running-bg text-status-running-fg",
  oracle: "bg-status-warning-bg text-status-warning-fg",
  metis: "bg-status-error-bg text-status-error-fg",
  momus: "bg-brand-tint text-selected",
}

function subtaskStatusDot(status: string | undefined): string {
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

function subtaskCreatedMs(session: Session): number | null {
  const raw = session.time?.created
  if (raw) return raw < 1_000_000_000_000 ? raw * 1000 : raw
  if (session.createdAt) {
    const parsed = Date.parse(session.createdAt)
    if (!Number.isNaN(parsed)) return parsed
  }
  return null
}

function formatElapsed(ms: number): string {
  const diff = Date.now() - ms
  const secs = Math.floor(diff / 1000)
  if (secs < 60) return "just now"
  const mins = Math.floor(secs / 60)
  if (mins < 60) return `${mins}m ago`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours}h ago`
  return `${Math.floor(hours / 24)}d ago`
}

function SubtasksTab() {
  const sessions = useSessionStore((s) => s.sessions)
  const activeSessionId = useSessionStore((s) => s.activeSessionId)
  const sessionStatuses = useSessionStore((s) => s.sessionStatuses)
  const setActiveSession = useSessionStore((s) => s.setActiveSession)
  const activeRepoId = useRepoStore((s) => s.activeRepoId)

  const activeSession = sessions.find((s) => s.id === activeSessionId)
  const parentId = activeSession?.parentID ?? activeSessionId
  const isSiblingView = !!activeSession?.parentID

  const children = sessions
    .filter((s) => s.parentID === parentId)
    .sort((a, b) => (subtaskCreatedMs(b) ?? 0) - (subtaskCreatedMs(a) ?? 0))

  if (children.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <p className="font-mono text-xs text-fg-5">暂无子任务</p>
      </div>
    )
  }

  return (
    <div className="flex-1 overflow-y-auto px-2 py-2">
      {isSiblingView && (
        <div className="mb-1.5 px-2 font-mono text-[10px] text-fg-5">同级子任务 ({children.length})</div>
      )}
      <ul className="space-y-0.5">
        {children.map((child) => {
          const isCurrent = child.id === activeSessionId
          const status = sessionStatuses[child.id]
          const created = subtaskCreatedMs(child)
          const agentColor = (child.agent && AGENT_COLORS[child.agent]) ?? "bg-elevated text-fg-4"
          const title = child.title || `${child.id.slice(0, 9)}...`
          return (
            <li key={child.id}>
              <button
                type="button"
                onClick={() => {
                  if (!isCurrent && activeRepoId) void setActiveSession(activeRepoId, child.id)
                }}
                className={clsx(
                  "group relative flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left transition-colors",
                  isCurrent ? "bg-brand-tint" : "hover:bg-elevated/60",
                )}
              >
                <ActiveIndicator active={isCurrent} />
                <span className={clsx("mt-1 h-2 w-2 shrink-0 rounded-full", subtaskStatusDot(status))} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    {child.agent && (
                      <span
                        className={clsx("shrink-0 rounded px-1 py-0.5 font-mono text-[10px] font-medium", agentColor)}
                      >
                        {child.agent}
                      </span>
                    )}
                    {created != null && (
                      <span className="ml-auto shrink-0 font-mono text-[10px] tabular-nums text-fg-6">
                        {formatElapsed(created)}
                      </span>
                    )}
                  </div>
                  <p
                    className={clsx(
                      "mt-0.5 line-clamp-2 text-xs leading-5",
                      isCurrent ? "text-fg-2" : "text-fg-3 group-hover:text-fg-2",
                    )}
                  >
                    {title}
                  </p>
                </div>
              </button>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico"])
const OPENABLE_EXTS = new Set([".html", ".htm", ".pdf", ".md", ".txt", ".log"])
const FILES_PANEL_MIN_HEIGHT = 80
const FILES_PANEL_DEFAULT_HEIGHT = 160
const FILES_PANEL_MAX_RATIO = 0.4

function basename(path: string): string {
  const idx = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"))
  return idx >= 0 ? path.slice(idx + 1) : path
}

export type { PreviewFileInfo }

function FileItem({
  file,
  repoId,
  sessionId,
  onPreviewFile,
}: {
  file: SessionFile
  repoId: string
  sessionId: string
  onPreviewFile?: (info: PreviewFileInfo) => void
}) {
  const name = basename(file.path)
  const url = getSessionFileUrl(repoId, sessionId, file.path)
  const ext = file.ext.toLowerCase()

  if (IMAGE_EXTS.has(ext)) {
    return (
      <li className="flex items-center gap-2 rounded-md px-2 py-1 hover:bg-elevated/60" title={file.path}>
        <Image className="h-3 w-3 shrink-0 text-fg-5" aria-hidden />
        <PreviewableImage url={url} label={name} className="h-8 w-8 shrink-0 object-cover" />
        <span className="min-w-0 truncate text-xs text-fg-3">{name}</span>
      </li>
    )
  }

  if (OPENABLE_EXTS.has(ext)) {
    return (
      <li>
        <button
          type="button"
          title={file.path}
          onClick={() => onPreviewFile?.({ url, name, ext, path: file.path })}
          className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left transition-colors hover:bg-elevated/60"
        >
          <FileText className="h-3.5 w-3.5 shrink-0 text-fg-4" />
          <span className="min-w-0 truncate text-xs text-fg-3">{name}</span>
        </button>
      </li>
    )
  }

  return (
    <li className="flex items-center gap-2 rounded-md px-2 py-1" title={file.path}>
      <FileText className="h-3.5 w-3.5 shrink-0 text-fg-4" />
      <span className="min-w-0 truncate text-xs text-fg-3">{name}</span>
    </li>
  )
}

function FilesPanel({
  repoId,
  sessionId,
  containerRef,
  onPreviewFile,
}: {
  repoId: string
  sessionId: string
  containerRef: React.RefObject<HTMLDivElement | null>
  onPreviewFile?: (info: PreviewFileInfo) => void
}) {
  const [expanded, setExpanded] = useState(false)
  const [panelHeight, setPanelHeight] = useState(FILES_PANEL_DEFAULT_HEIGHT)
  const [files, setFiles] = useState<readonly SessionFile[]>([])
  const [containerHeight, setContainerHeight] = useState(0)

  const panelRef = useRef<HTMLDivElement>(null)
  const dragStateRef = useRef<{ startY: number; startHeight: number; maxHeight: number } | null>(null)

  useEffect(() => {
    let cancelled = false
    const fetch = () => {
      getSessionFiles(repoId, sessionId)
        .then((res) => {
          if (!cancelled) setFiles(res)
        })
        .catch(() => {
          if (!cancelled) setFiles([])
        })
    }
    fetch()
    const interval = setInterval(fetch, 10_000)
    return () => {
      cancelled = true
      clearInterval(interval)
    }
  }, [repoId, sessionId])

  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const update = () => setContainerHeight(el.clientHeight)
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [containerRef])

  const rawMax = containerHeight > 0 ? containerHeight * FILES_PANEL_MAX_RATIO : panelHeight
  const maxHeight = Math.max(FILES_PANEL_MIN_HEIGHT, rawMax)
  const effectiveHeight = Math.min(panelHeight, maxHeight)

  const handleDragStart = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      e.preventDefault()
      const container = containerRef.current
      const currentMax = Math.max(
        FILES_PANEL_MIN_HEIGHT,
        container ? container.clientHeight * FILES_PANEL_MAX_RATIO : maxHeight,
      )
      dragStateRef.current = {
        startY: e.clientY,
        startHeight: effectiveHeight,
        maxHeight: currentMax,
      }

      const onMove = (ev: MouseEvent) => {
        const state = dragStateRef.current
        if (!state) return
        const delta = state.startY - ev.clientY
        const next = Math.max(FILES_PANEL_MIN_HEIGHT, Math.min(state.startHeight + delta, state.maxHeight))
        if (panelRef.current) panelRef.current.style.height = `${next}px`
      }

      const onUp = () => {
        const el = panelRef.current
        if (el) {
          const parsed = parseInt(el.style.height, 10)
          if (!Number.isNaN(parsed)) setPanelHeight(parsed)
        }
        dragStateRef.current = null
        window.removeEventListener("mousemove", onMove)
        window.removeEventListener("mouseup", onUp)
      }

      window.addEventListener("mousemove", onMove)
      window.addEventListener("mouseup", onUp)
    },
    [containerRef, effectiveHeight, maxHeight],
  )

  const count = files.length

  if (!expanded) {
    return (
      <button
        type="button"
        onClick={() => setExpanded(true)}
        className="flex w-full shrink-0 items-center gap-1.5 border-t border-line px-3 py-2 text-left transition-colors hover:bg-elevated/60"
      >
        <FileText className="h-3.5 w-3.5 shrink-0 text-fg-4" />
        <span className="text-xs font-medium text-fg-3">变更文件</span>
        <span className="font-mono text-[10px] text-fg-5">{count}</span>
        <ChevronUp className="ml-auto h-3.5 w-3.5 text-fg-5" />
      </button>
    )
  }

  return (
    <div
      ref={panelRef}
      className="flex shrink-0 flex-col border-t border-line bg-surface"
      style={{ height: `${effectiveHeight}px` }}
    >
      <div
        onMouseDown={handleDragStart}
        role="separator"
        aria-orientation="horizontal"
        className="flex h-1 shrink-0 cursor-row-resize items-center justify-center bg-line transition-colors hover:bg-action-primary/70"
      >
        <GripHorizontal className="h-2 w-8 text-fg-6" aria-hidden />
      </div>
      <button
        type="button"
        onClick={() => setExpanded(false)}
        className="flex shrink-0 items-center gap-1.5 border-b border-line px-3 py-2 text-left transition-colors hover:bg-elevated/60"
      >
        <FileText className="h-3.5 w-3.5 shrink-0 text-fg-4" />
        <span className="text-xs font-medium text-fg-3">变更文件</span>
        <span className="font-mono text-[10px] text-fg-5">{count}</span>
        <ChevronDown className="ml-auto h-3.5 w-3.5 text-fg-5" />
      </button>
      <div className="min-h-0 flex-1 overflow-y-auto px-1 py-1">
        {count === 0 ? (
          <p className="px-2 py-4 text-center font-mono text-xs text-fg-5">暂无变更文件</p>
        ) : (
          <ul className="space-y-0.5">
            {files.map((f) => (
              <FileItem key={f.path} file={f} repoId={repoId} sessionId={sessionId} onPreviewFile={onPreviewFile} />
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}

export function SidePanel({
  todos,
  messages,
  sessionLinks,
  sessionId,
  repoId: repoIdProp,
  repoName: repoNameProp,
  readOnlyLinks = false,
  showSubtasks = true,
  capabilities,
  onScrollToMessage,
  onPreviewFile,
  onNavigateIssue,
  onNavigatePr,
}: {
  todos: readonly Todo[]
  messages: readonly Message[]
  sessionLinks?: SessionLinks
  sessionId: string | null
  repoId?: string | null
  repoName?: string | null
  readOnlyLinks?: boolean
  showSubtasks?: boolean
  capabilities?: RuntimeCapabilities
  onScrollToMessage?: (messageId: string) => void
  onPreviewFile?: (info: PreviewFileInfo) => void
  onNavigateIssue?: (issueId: string) => void
  onNavigatePr?: (prId: string) => void
}) {
  const [activeTab, setActiveTab] = useState<Tab>("todo")
  const containerRef = useRef<HTMLDivElement>(null)
  const storeRepoId = useRepoStore((s) => s.activeRepoId)
  const effectiveRepoId = repoIdProp !== undefined ? repoIdProp : storeRepoId
  const todoAvailable = capabilities?.todo === true
  const subtasksAvailable = showSubtasks && capabilities?.subSessions === true
  const activeTabHidden = (activeTab === "todo" && !todoAvailable) || (activeTab === "subtasks" && !subtasksAvailable)

  useEffect(() => {
    if (activeTabHidden) setActiveTab("prompts")
  }, [activeTabHidden])

  const allSessions = useSessionStore((s) => s.sessions)
  const activeSessionId = useSessionStore((s) => s.activeSessionId)
  const userCount = messages.filter((m) => m.role === "user").length
  const linkCount = (sessionLinks?.issues?.length ?? 0) + (sessionLinks?.pullRequests?.length ?? 0)
  const activeSession = allSessions.find((s) => s.id === activeSessionId)
  const subtaskParentId = activeSession?.parentID ?? activeSessionId
  const subtaskCount = allSessions.filter((s) => s.parentID === subtaskParentId).length

  return (
    <div ref={containerRef} className="flex h-full w-[272px] shrink-0 flex-col border-l border-line bg-surface">
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div data-guide="run-side-tabs" className="flex h-12 items-center gap-0.5 border-b border-line px-1.5">
          {capabilities?.todo && (
            <button
              type="button"
              onClick={() => setActiveTab("todo")}
              className={clsx(
                "flex flex-1 items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-xs font-medium transition-colors",
                activeTab === "todo" ? "bg-brand-tint text-selected" : "text-fg-4 hover:bg-elevated/60 hover:text-fg-2",
              )}
            >
              待办
              {todos.length > 0 && (
                <span className="font-mono text-[10px] tabular-nums opacity-75">{todos.length}</span>
              )}
            </button>
          )}
          <button
            type="button"
            onClick={() => setActiveTab("prompts")}
            className={clsx(
              "flex flex-1 items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-xs font-medium transition-colors",
              activeTab === "prompts"
                ? "bg-brand-tint text-selected"
                : "text-fg-4 hover:bg-elevated/60 hover:text-fg-2",
            )}
          >
            输入
            {userCount > 0 && <span className="font-mono text-[10px] tabular-nums opacity-75">{userCount}</span>}
          </button>
          <button
            type="button"
            onClick={() => setActiveTab("links")}
            className={clsx(
              "flex flex-1 items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-xs font-medium transition-colors",
              activeTab === "links" ? "bg-brand-tint text-selected" : "text-fg-4 hover:bg-elevated/60 hover:text-fg-2",
            )}
          >
            关联
            {linkCount > 0 && <span className="font-mono text-[10px] tabular-nums opacity-75">{linkCount}</span>}
          </button>
          {subtasksAvailable && (
            <button
              type="button"
              onClick={() => setActiveTab("subtasks")}
              className={clsx(
                "flex flex-1 items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-xs font-medium transition-colors",
                activeTab === "subtasks"
                  ? "bg-brand-tint text-selected"
                  : "text-fg-4 hover:bg-elevated/60 hover:text-fg-2",
              )}
            >
              子任务
              {subtaskCount > 0 && (
                <span className="font-mono text-[10px] tabular-nums opacity-75">{subtaskCount}</span>
              )}
            </button>
          )}
        </div>

        {activeTab === "todo" ? (
          <TodoTab todos={todos} />
        ) : activeTab === "prompts" ? (
          <PromptsTab messages={messages} onScrollToMessage={onScrollToMessage} />
        ) : activeTab === "links" ? (
          <LinksTab
            links={sessionLinks}
            sessionId={sessionId}
            repoIdOverride={repoIdProp}
            repoNameOverride={repoNameProp}
            readOnly={readOnlyLinks}
            onNavigateIssue={onNavigateIssue}
            onNavigatePr={onNavigatePr}
          />
        ) : (
          <SubtasksTab />
        )}
      </div>

      {sessionId && effectiveRepoId && (
        <FilesPanel
          repoId={effectiveRepoId}
          sessionId={sessionId}
          containerRef={containerRef}
          onPreviewFile={onPreviewFile}
        />
      )}
    </div>
  )
}
