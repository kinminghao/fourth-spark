import clsx from "clsx"
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  CircleSlash,
  Loader2,
  RotateCcw,
  Square,
  XCircle,
} from "lucide-react"
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { Message as ApiMessage, Session, SessionLinks, Todo } from "../lib/api-client"
import { HIGHLIGHT_DURATION_MS } from "../lib/constants"
import type { MarkdownFileContext, PreviewFileInfo } from "../lib/markdown-links"
import type { RunViewMode } from "../stores/layout-store"
import { DelegationPanel } from "./DelegationPanel"
import { ExecutionBlock } from "./ExecutionBlock"
import { SessionDecisionView } from "./SessionDecisionView"
import { TodoProgressCompact } from "./TodoProgress"
import { ConfirmDialog, type PillTone, SegmentedControl, StatusPill } from "./ui"

const STICK_TO_BOTTOM_THRESHOLD_PX = 64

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
    return (
      <StatusPill tone="warn" icon={<Loader2 className="h-3 w-3 animate-spin" />}>
        stopping
      </StatusPill>
    )
  }
  if ((status ?? "idle") === "idle" && outcome) {
    if (outcome === "cancelled") {
      return (
        <StatusPill tone="neutral" icon={<Square className="h-2.5 w-2.5 fill-current" />} title={reason}>
          cancelled
        </StatusPill>
      )
    }
    if (outcome === "interrupted" || outcome === "truncated" || outcome === "permission_denied") {
      const label = outcome === "permission_denied" ? "denied" : outcome
      const icon =
        outcome === "permission_denied" ? <CircleSlash className="h-3 w-3" /> : <AlertTriangle className="h-3 w-3" />
      return (
        <StatusPill tone="warn" icon={icon} title={reason}>
          {label}
        </StatusPill>
      )
    }
  }
  const key = status ?? "idle"
  const tone: PillTone =
    key === "idle" ? "success" : key === "error" ? "danger" : key === "busy" || key === "retry" ? "warn" : "neutral"
  const label = key === "idle" ? "ready" : key === "busy" ? "running" : key === "retry" ? "retrying" : key
  const icon =
    key === "idle" ? (
      <CheckCircle2 className="h-3 w-3" />
    ) : key === "error" ? (
      <XCircle className="h-3 w-3" />
    ) : (
      <Loader2 className="h-3 w-3 animate-spin" />
    )
  return (
    <StatusPill tone={tone} icon={icon} title={status === "error" && reason ? reason : undefined}>
      {label}
    </StatusPill>
  )
}

export function ViewModeSwitcher({
  mode,
  onChange,
  shortcut,
  className,
}: {
  mode: RunViewMode
  onChange: (mode: RunViewMode) => void
  shortcut?: string
  className?: string
}) {
  const hint = shortcut ? ` (${shortcut})` : ""
  return (
    <div className={clsx("inline-flex shrink-0 items-center gap-1", className)}>
      <SegmentedControl
        ariaLabel="切换对话视图模式"
        size="xs"
        value={mode}
        onChange={onChange}
        options={[
          { value: "decision", label: "决策", title: `切换到决策视图${hint}` },
          { value: "transcript", label: "完整对话", title: `切换到完整对话${hint}` },
        ]}
      />
      {shortcut && (
        <kbd
          title={`按 ${shortcut} 切换决策 / 完整对话`}
          className="hidden rounded bg-elevated px-1 font-mono text-[10px] text-fg-4 lg:inline"
        >
          {shortcut}
        </kbd>
      )}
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
  /** Enables paragraph-level inline commenting in decision view (Inbox only; never in transcript view). */
  enableParagraphComments?: boolean
  onLoadMore?: () => Promise<unknown> | void
  onRevert?: (messageId: string) => Promise<unknown> | void
  onContinue?: () => void
  onQuestionResolved?: () => void
  onNavigateIssue?: (issueId: string) => void
  onNavigatePr?: (prId: string) => void
  onOpenTodoPanel?: () => void
  onPreviewFile?: (info: PreviewFileInfo) => void
  delegationRefreshKey?: number
  onOpenDelegateModal?: () => void
  onDelegationCountChange?: (count: number) => void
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
  enableParagraphComments = false,
  onLoadMore,
  onRevert,
  onContinue,
  onQuestionResolved,
  onNavigateIssue,
  onNavigatePr,
  onOpenTodoPanel,
  onPreviewFile,
  delegationRefreshKey,
  onOpenDelegateModal,
  onDelegationCountChange,
}: SessionConversationBodyProps) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const stickToBottomRef = useRef(true)
  const pendingFocusIdRef = useRef<string | null>(null)
  const [showScrollToBottom, setShowScrollToBottom] = useState(false)
  const [revertingId, setRevertingId] = useState<string | null>(null)
  const [confirmRevert, setConfirmRevert] = useState<{ messageId: string; count: number } | null>(null)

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

  const fileContext = useMemo<MarkdownFileContext>(
    () => ({ repoId, sessionId, projectRoot, onPreviewFile }),
    [repoId, sessionId, projectRoot, onPreviewFile],
  )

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
          {sessionId && (
            <DelegationPanel
              parentSessionId={sessionId}
              parentRepoId={repoId}
              parentStatus={status}
              refreshKey={delegationRefreshKey}
              onOpenDispatch={onOpenDelegateModal}
              onCountChange={onDelegationCountChange}
            />
          )}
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
                <span className="text-status-success-fg/70">❯</span> waiting for input
                <span className="fs-blink"> ▋</span>
              </p>
            </div>
          ) : mode === "decision" ? (
            <SessionDecisionView
              session={session}
              repoId={repoId ?? undefined}
              sessionId={sessionId}
              useDirectQuestionApi={useDirectQuestionApi}
              messages={messages}
              todos={todos}
              sessionLinks={sessionLinks}
              projectRoot={projectRoot}
              status={status}
              outcome={outcome}
              errorReason={errorReason}
              isStreaming={stoppable}
              hasMoreMessages={hasMoreMessages}
              loadingMore={loadingMore}
              onLoadMore={onLoadMore ? () => void onLoadMore() : undefined}
              onOpenTranscript={handleOpenTranscript}
              onContinue={stoppable ? undefined : onContinue}
              onQuestionResolved={onQuestionResolved}
              onNavigateIssue={onNavigateIssue}
              onNavigatePr={onNavigatePr}
              onOpenTodoPanel={onOpenTodoPanel}
              onPreviewFile={onPreviewFile}
              enableParagraphComments={enableParagraphComments}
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
                  className="mx-auto rounded-lg border border-line bg-surface px-3 py-1 font-mono text-xs text-fg-3 shadow-2xs transition-colors hover:border-line-hard hover:bg-elevated hover:text-fg"
                >
                  加载更早的消息
                </button>
              )}
              {messages.map((message, index) => (
                <Fragment key={message.id}>
                  {index > 0 && message.role === "user" && (
                    <div className="group/revert relative border-t border-line/80 py-2">
                      {canRevert && !stoppable && onRevert && (
                        <button
                          type="button"
                          aria-label="回退到此处"
                          disabled={revertingId !== null}
                          onClick={() => setConfirmRevert({ messageId: message.id, count: messages.length - index })}
                          className="fs-glass absolute left-1/2 top-1/2 z-10 flex -translate-x-1/2 -translate-y-1/2 items-center gap-1 rounded-full border border-line px-2.5 py-1 font-mono text-[11px] text-fg-4 opacity-70 shadow-xs transition-all duration-150 hover:border-status-warning-border/60 hover:text-status-warning-fg md:opacity-0 md:group-hover/revert:opacity-100 disabled:opacity-50"
                        >
                          {revertingId === message.id ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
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
                      isStreaming={stoppable && index === messages.length - 1}
                      queued={queuedIds.includes(message.id)}
                      fileContext={fileContext}
                      {...questionContextProps}
                    />
                  </div>
                </Fragment>
              ))}
              {stoppable && messages[messages.length - 1]?.role === "user" && (
                <section
                  aria-label="实时运行状态"
                  className={clsx(
                    "flex items-center gap-2 rounded-xl border px-3.5 py-2.5 text-xs",
                    retrying
                      ? "border-status-warning-border/40 bg-status-warning-bg text-status-warning-fg"
                      : "border-status-running-border/40 bg-status-running-bg text-status-running-fg",
                  )}
                >
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                  <span>{retrying ? "正在重试中…" : "Agent 正在处理中…"}</span>
                </section>
              )}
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
            "fs-glass absolute bottom-4 right-4 z-10 flex h-9 w-9 items-center justify-center rounded-full border border-line text-fg-3 shadow-lg transition-all duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
            "hover:border-line-hard hover:text-fg active:scale-95",
            showScrollToBottom ? "translate-y-0 opacity-100" : "pointer-events-none translate-y-2 opacity-0",
          )}
        >
          <ChevronDown className="h-4 w-4" />
        </button>
      </div>

      {mode === "transcript" && status === "error" && errorReason && (
        <div className="flex items-center gap-2 border-t border-status-error-border/30 bg-status-error-bg px-4 py-2 font-mono text-xs text-status-error-fg">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate">{errorReason}</span>
        </div>
      )}
      {sendError && (
        <div className="flex items-center gap-2 border-t border-status-error-border/30 bg-status-error-bg px-4 py-2 font-mono text-xs text-status-error-fg">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate">{sendError}</span>
        </div>
      )}

      <ConfirmDialog
        open={confirmRevert !== null}
        title="确认回退对话？"
        description={confirmRevert ? `将移除后续 ${confirmRevert.count} 条对话记录（不影响已产生的代码改动）。` : ""}
        confirmLabel="确认回退"
        loading={revertingId !== null}
        onCancel={() => setConfirmRevert(null)}
        onConfirm={async () => {
          if (!confirmRevert || !onRevert) return
          const targetId = confirmRevert.messageId
          setRevertingId(targetId)
          try {
            await onRevert(targetId)
          } finally {
            setRevertingId(null)
            setConfirmRevert(null)
          }
        }}
      />
    </>
  )
}
