import clsx from "clsx"
import { AlertTriangle, ChevronDown, Loader2, RotateCcw } from "lucide-react"
import { Fragment, useCallback, useEffect, useRef, useState } from "react"
import type { Message as ApiMessage, Session, SessionLinks, Todo } from "../lib/api-client"
import { HIGHLIGHT_DURATION_MS } from "../lib/constants"
import type { RunViewMode } from "../stores/layout-store"
import { ExecutionBlock } from "./ExecutionBlock"
import { SessionDecisionView } from "./SessionDecisionView"
import { TodoProgressCompact } from "./TodoProgress"

const STICK_TO_BOTTOM_THRESHOLD_PX = 64

const STATUS_META: Record<string, { glyph: string; label: string; color: string; spin: boolean }> = {
  idle: { glyph: "●", label: "ready", color: "text-emerald-400", spin: false },
  busy: { glyph: "◌", label: "running", color: "text-amber-400", spin: true },
  stopping: { glyph: "◌", label: "stopping", color: "text-amber-400", spin: true },
  retry: { glyph: "◌", label: "retrying", color: "text-amber-400", spin: true },
  error: { glyph: "✗", label: "error", color: "text-red-400", spin: false },
}

const OUTCOME_META: Record<string, { glyph: string; label: string; color: string }> = {
  cancelled: { glyph: "■", label: "cancelled", color: "text-fg-4" },
  interrupted: { glyph: "!", label: "interrupted", color: "text-amber-400" },
  truncated: { glyph: "…", label: "truncated", color: "text-amber-400" },
  permission_denied: { glyph: "⊘", label: "denied", color: "text-amber-400" },
}

export function StatusBadge({
  status,
  outcome,
  stopping,
  reason,
}: {
  status: string | undefined
  outcome?: string
  stopping?: boolean
  reason?: string
}) {
  if (status === "busy" && stopping) {
    const meta = STATUS_META.stopping
    return (
      <span
        className={clsx(
          "flex shrink-0 items-center gap-1.5 rounded border border-line px-2 py-0.5 font-mono text-xs",
          meta.color,
        )}
      >
        <span className="leading-none fs-spin">{meta.glyph}</span>
        <span>{meta.label}</span>
      </span>
    )
  }
  if ((status ?? "idle") === "idle" && outcome && OUTCOME_META[outcome]) {
    const meta = OUTCOME_META[outcome]
    return (
      <span
        className={clsx(
          "flex shrink-0 items-center gap-1.5 rounded border border-line px-2 py-0.5 font-mono text-xs",
          meta.color,
        )}
        title={reason}
      >
        <span className="leading-none">{meta.glyph}</span>
        <span>{meta.label}</span>
      </span>
    )
  }
  const meta = STATUS_META[status ?? "idle"] ?? STATUS_META.idle
  return (
    <span
      className={clsx(
        "flex shrink-0 items-center gap-1.5 rounded border border-line px-2 py-0.5 font-mono text-xs",
        meta.color,
      )}
      title={status === "error" && reason ? reason : undefined}
    >
      <span className={clsx("leading-none", meta.spin && "fs-spin")}>{meta.glyph}</span>
      <span>{meta.label}</span>
    </span>
  )
}

export function ViewModeSwitcher({
  mode,
  onChange,
  className,
}: {
  mode: RunViewMode
  onChange: (mode: RunViewMode) => void
  className?: string
}) {
  return (
    <div
      role="group"
      aria-label="切换对话视图模式"
      className={clsx("inline-flex shrink-0 items-center rounded-md border border-line bg-surface p-0.5", className)}
    >
      {(
        [
          ["decision", "决策"],
          ["transcript", "完整对话"],
        ] as const
      ).map(([key, label]) => {
        const active = mode === key
        return (
          <button
            key={key}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(key)}
            className={clsx(
              "rounded px-2 py-0.5 text-[11px] font-medium transition-colors",
              active ? "bg-elevated text-fg shadow-xs" : "text-fg-4 hover:text-fg-2",
            )}
          >
            {label}
          </button>
        )
      })}
    </div>
  )
}

export interface SessionConversationBodyProps {
  repoId?: string | null
  sessionId: string
  session?: Session | null
  messages: readonly ApiMessage[]
  todos: readonly Todo[]
  sessionLinks?: SessionLinks
  projectRoot?: string | null
  status?: string
  outcome?: string
  errorReason?: string
  sendError?: string | null
  mode: RunViewMode
  onModeChange: (mode: RunViewMode) => void
  hasMoreMessages?: boolean
  loadingMore?: boolean
  initialLoading?: boolean
  queuedIds?: readonly string[]
  canRevert?: boolean
  showTodosInTranscript?: boolean
  /** When true, forwards repoId/sessionId/messagesOverride to QuestionPanel for direct cross-repo API calls */
  useDirectQuestionApi?: boolean
  onLoadMore?: () => Promise<unknown> | void
  onRevert?: (messageId: string) => Promise<unknown> | void
  onContinue?: () => void
  onQuestionResolved?: () => void
  onNavigateIssue?: (issueId: string) => void
  onNavigatePr?: (prId: string) => void
  onOpenTodoPanel?: () => void
}

export function SessionConversationBody({
  repoId,
  sessionId,
  session,
  messages,
  todos,
  sessionLinks,
  projectRoot,
  status,
  outcome,
  errorReason,
  sendError,
  mode,
  onModeChange,
  hasMoreMessages = false,
  loadingMore = false,
  initialLoading = false,
  queuedIds = [],
  canRevert = false,
  showTodosInTranscript = true,
  useDirectQuestionApi = false,
  onLoadMore,
  onRevert,
  onContinue,
  onQuestionResolved,
  onNavigateIssue,
  onNavigatePr,
  onOpenTodoPanel,
}: SessionConversationBodyProps) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const stickToBottomRef = useRef(true)
  const pendingFocusIdRef = useRef<string | null>(null)
  const [showScrollToBottom, setShowScrollToBottom] = useState(false)
  const [revertingId, setRevertingId] = useState<string | null>(null)

  const busy = status === "busy"
  const retrying = status === "retry"
  const stoppable = busy || retrying

  const syncScrollIndicator = useCallback(() => {
    const element = scrollRef.current
    if (!element) return
    const atBottom = element.scrollHeight - element.clientHeight - element.scrollTop <= STICK_TO_BOTTOM_THRESHOLD_PX
    stickToBottomRef.current = atBottom
    setShowScrollToBottom(!atBottom)
  }, [])

  // Must fire before the message-scroll effect below — React runs effects in definition order
  useEffect(() => {
    stickToBottomRef.current = true
    pendingFocusIdRef.current = null
    setShowScrollToBottom(false)
    setRevertingId(null)
  }, [sessionId])

  useEffect(() => {
    const element = scrollRef.current
    if (!element) return

    if (pendingFocusIdRef.current && mode === "transcript") {
      const targetId = pendingFocusIdRef.current
      pendingFocusIdRef.current = null
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          const target = scrollRef.current?.querySelector(`[data-message-id="${targetId}"]`)
          if (!target) {
            syncScrollIndicator()
            return
          }
          target.scrollIntoView({ behavior: "smooth", block: "center" })
          target.classList.add("fs-highlight")
          setTimeout(() => target.classList.remove("fs-highlight"), HIGHLIGHT_DURATION_MS)
          setTimeout(() => syncScrollIndicator(), 350)
        })
      })
      return
    }

    if (stickToBottomRef.current) {
      element.scrollTop = element.scrollHeight
      setShowScrollToBottom(false)
    } else {
      syncScrollIndicator()
    }
  }, [messages, mode, initialLoading, syncScrollIndicator])

  const handleOpenTranscript = useCallback(
    (focusMessageId?: string) => {
      if (focusMessageId) {
        pendingFocusIdRef.current = focusMessageId
        stickToBottomRef.current = false
      } else {
        stickToBottomRef.current = true
      }
      onModeChange("transcript")
    },
    [onModeChange],
  )

  const handleLoadMorePreservingScroll = useCallback(() => {
    if (!onLoadMore || loadingMore || !hasMoreMessages) return
    const element = scrollRef.current
    const prevHeight = element?.scrollHeight ?? 0
    void Promise.resolve(onLoadMore()).then(() => {
      requestAnimationFrame(() => {
        if (scrollRef.current && prevHeight > 0) {
          scrollRef.current.scrollTop = scrollRef.current.scrollHeight - prevHeight
        }
      })
    })
  }, [onLoadMore, loadingMore, hasMoreMessages])

  const questionContextProps = useDirectQuestionApi
    ? {
        repoId: repoId ?? undefined,
        sessionId,
        messagesOverride: messages,
        onQuestionResolved,
      }
    : {}

  return (
    <>
      <div className="relative min-h-0 flex-1 bg-term">
        <div
          ref={scrollRef}
          onScroll={() => {
            const element = scrollRef.current
            if (!element) return
            const atBottom =
              element.scrollHeight - element.clientHeight - element.scrollTop <= STICK_TO_BOTTOM_THRESHOLD_PX
            stickToBottomRef.current = atBottom
            setShowScrollToBottom(!atBottom)

            if (element.scrollTop < 200 && hasMoreMessages && !loadingMore && onLoadMore) {
              handleLoadMorePreservingScroll()
            }
          }}
          className="h-full overflow-y-auto"
        >
          {initialLoading ? (
            <div className="flex items-center justify-center py-16">
              <Loader2 className="h-5 w-5 animate-spin text-fg-5" />
            </div>
          ) : messages.length === 0 ? (
            <div className="mx-auto flex max-w-4xl flex-col gap-3 px-4 py-4">
              {loadingMore && (
                <div className="flex justify-center py-2">
                  <span className="inline-block h-4 w-4 animate-spin rounded-full border-2 border-fg-5 border-t-transparent" />
                </div>
              )}
              <p className="py-10 text-center font-mono text-xs text-fg-6">
                <span className="text-emerald-500/60">❯</span> waiting for input
                <span className="fs-blink"> ▋</span>
              </p>
            </div>
          ) : mode === "decision" ? (
            <SessionDecisionView
              session={session}
              repoId={useDirectQuestionApi ? (repoId ?? undefined) : undefined}
              sessionId={useDirectQuestionApi ? sessionId : undefined}
              messages={messages}
              todos={todos}
              sessionLinks={sessionLinks}
              projectRoot={projectRoot}
              status={status}
              outcome={outcome}
              errorReason={errorReason}
              isStreaming={busy}
              hasMoreMessages={hasMoreMessages}
              loadingMore={loadingMore}
              onLoadMore={onLoadMore ? () => void onLoadMore() : undefined}
              onOpenTranscript={handleOpenTranscript}
              onContinue={stoppable ? undefined : onContinue}
              onQuestionResolved={onQuestionResolved}
              onNavigateIssue={onNavigateIssue}
              onNavigatePr={onNavigatePr}
              onOpenTodoPanel={onOpenTodoPanel}
            />
          ) : (
            <div className="mx-auto flex max-w-4xl flex-col gap-3 px-4 py-4">
              {loadingMore && (
                <div className="flex justify-center py-2">
                  <span className="inline-block h-4 w-4 animate-spin rounded-full border-2 border-fg-5 border-t-transparent" />
                </div>
              )}
              {!loadingMore && hasMoreMessages && onLoadMore && (
                <button
                  type="button"
                  aria-label="加载更早的消息"
                  onClick={handleLoadMorePreservingScroll}
                  className="mx-auto rounded-md border border-line px-3 py-1 font-mono text-xs text-fg-4 transition-colors hover:border-fg-5 hover:text-fg-2"
                >
                  加载更早的消息
                </button>
              )}
              {messages.map((message, index) => (
                <Fragment key={message.id}>
                  {index > 0 && message.role === "user" && (
                    <div className="group/revert relative border-t border-line py-2">
                      {canRevert && !stoppable && onRevert && (
                        <button
                          type="button"
                          aria-label="回退到此处"
                          disabled={revertingId !== null}
                          onClick={async () => {
                            const count = messages.length - index
                            if (
                              !window.confirm(`回退到此处？将移除后续 ${count} 条对话记录（不影响已产生的代码改动）。`)
                            )
                              return
                            setRevertingId(message.id)
                            await onRevert(message.id)
                            setRevertingId(null)
                          }}
                          className="absolute left-1/2 top-1/2 z-10 flex -translate-x-1/2 -translate-y-1/2 items-center gap-1 rounded-full border border-line bg-base px-2.5 py-1 font-mono text-[11px] text-fg-4 opacity-60 shadow-sm transition-all duration-150 hover:border-amber-500/50 hover:text-amber-400 md:opacity-30 md:group-hover/revert:opacity-100 disabled:opacity-50"
                        >
                          {revertingId === message.id ? (
                            <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent" />
                          ) : (
                            <RotateCcw className="h-3 w-3" />
                          )}
                          回退到此处
                        </button>
                      )}
                    </div>
                  )}
                  <div data-message-id={message.id}>
                    <ExecutionBlock
                      message={message}
                      isStreaming={busy && index === messages.length - 1}
                      queued={queuedIds.includes(message.id)}
                      {...questionContextProps}
                    />
                  </div>
                </Fragment>
              ))}
              {showTodosInTranscript && todos.length > 0 && (
                <TodoProgressCompact todos={[...todos]} onClick={onOpenTodoPanel} />
              )}
            </div>
          )}
        </div>

        <button
          type="button"
          onClick={() => {
            const el = scrollRef.current
            if (!el) return
            el.scrollTo({ top: el.scrollHeight, behavior: "smooth" })
            stickToBottomRef.current = true
            setShowScrollToBottom(false)
          }}
          aria-label="滚动到底部"
          className={clsx(
            "absolute bottom-4 right-4 z-10 flex h-9 w-9 items-center justify-center rounded-full border border-line bg-surface/90 text-fg-4 shadow-lg backdrop-blur transition-all duration-200",
            "hover:bg-elevated hover:text-fg-2",
            showScrollToBottom ? "translate-y-0 opacity-100" : "pointer-events-none translate-y-2 opacity-0",
          )}
        >
          <ChevronDown className="h-4 w-4" />
        </button>
      </div>

      {mode === "transcript" && status === "error" && errorReason && (
        <div className="flex items-center gap-2 border-t border-red-500/20 bg-red-500/10 px-4 py-2 font-mono text-xs text-red-400">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate">{errorReason}</span>
        </div>
      )}
      {sendError && (
        <div className="flex items-center gap-2 border-t border-red-500/20 bg-red-500/10 px-4 py-2 font-mono text-xs text-red-400">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate">{sendError}</span>
        </div>
      )}
    </>
  )
}
