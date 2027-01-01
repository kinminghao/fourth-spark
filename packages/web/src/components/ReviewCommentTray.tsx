import clsx from "clsx"
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  CornerDownRight,
  Crosshair,
  MessageSquare,
  Send,
  Trash2,
  X,
} from "lucide-react"
import { useMemo, useState } from "react"
import { HIGHLIGHT_DURATION_MS } from "../lib/constants"
import { formatReviewCommentsPrompt, getBlockTypeLabel, type ReviewComment } from "../lib/review-comments"
import { EMPTY_REVIEW_COMMENTS, useReviewCommentStore } from "../stores/review-comment-store"

function escapeAttrValue(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value)
  }
  return value.replace(/["\\]/g, "\\$&")
}

export function scrollToAnnotationBlock(blockKey: string): boolean {
  if (typeof document === "undefined") return false
  const selector = `[data-annotation-block="${escapeAttrValue(blockKey)}"]`
  const target = document.querySelector(selector)
  if (!target) return false
  target.scrollIntoView?.({ behavior: "smooth", block: "center", inline: "center" })
  target.classList.add("fs-highlight")
  window.setTimeout(() => target.classList.remove("fs-highlight"), HIGHLIGHT_DURATION_MS)
  return true
}

export interface ReviewCommentTrayProps {
  sessionId: string
  activeMessageId: string | null
  sendDisabled?: boolean
  onSendComments: () => void
  onInsertIntoInput: (formattedPrompt: string) => void
  className?: string
}

export function ReviewCommentTray({
  sessionId,
  activeMessageId,
  sendDisabled = false,
  onSendComments,
  onInsertIntoInput,
  className,
}: ReviewCommentTrayProps) {
  const sessionComments = useReviewCommentStore((s) => s.commentsBySession[sessionId] ?? EMPTY_REVIEW_COMMENTS)
  const deleteComment = useReviewCommentStore((s) => s.deleteComment)
  const clearMessageDrafts = useReviewCommentStore((s) => s.clearMessageDrafts)
  const clearSentComments = useReviewCommentStore((s) => s.clearSentComments)
  const toggleResolved = useReviewCommentStore((s) => s.toggleResolved)

  const [draftOpen, setDraftOpen] = useState(true)
  const [sentOpen, setSentOpen] = useState(false)

  const draftComments = useMemo(() => {
    if (!activeMessageId) return [] as ReviewComment[]
    return sessionComments
      .filter((item) => item.messageId === activeMessageId && item.status === "draft")
      .sort((a, b) => {
        if (a.partIndex !== b.partIndex) return a.partIndex - b.partIndex
        if (a.blockOrder !== b.blockOrder) return a.blockOrder - b.blockOrder
        return a.createdAt - b.createdAt
      })
  }, [sessionComments, activeMessageId])

  const sentComments = useMemo(
    () =>
      sessionComments
        .filter((item) => item.status === "sent")
        .sort((a, b) => (b.sentAt ?? b.updatedAt) - (a.sentAt ?? a.updatedAt) || a.blockOrder - b.blockOrder),
    [sessionComments],
  )

  if (draftComments.length === 0 && sentComments.length === 0) {
    return null
  }

  const resolvedSentCount = sentComments.filter((item) => item.resolved).length

  return (
    <div className={clsx("mb-2 space-y-1.5", className)}>
      {draftComments.length > 0 && activeMessageId && (
        <section
          aria-label="待发段落批注"
          className="overflow-hidden rounded-xl border border-selected/35 bg-brand-tint/65 shadow-2xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5">
            <button
              type="button"
              onClick={() => setDraftOpen((v) => !v)}
              aria-expanded={draftOpen}
              className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-selected transition-colors hover:opacity-85"
            >
              {draftOpen ? (
                <ChevronDown className="h-3.5 w-3.5 shrink-0" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5 shrink-0" />
              )}
              <MessageSquare className="h-3.5 w-3.5 shrink-0" />
              <span>待发批注 ({draftComments.length})</span>
            </button>

            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  const formatted = formatReviewCommentsPrompt(draftComments)
                  onInsertIntoInput(formatted)
                  clearMessageDrafts(sessionId, activeMessageId)
                }}
                title="将批注转为文本填入下方输入框以便继续编辑"
                className="inline-flex items-center gap-1 rounded-md border border-line bg-base px-2 py-0.5 text-[11px] text-fg-3 transition-colors hover:border-line-hard hover:text-fg"
              >
                <CornerDownRight className="h-3 w-3" />
                <span>填入输入框</span>
              </button>
              <button
                type="button"
                onClick={() => clearMessageDrafts(sessionId, activeMessageId)}
                title="清空当前待发批注"
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-fg-4 transition-colors hover:bg-status-error-bg hover:text-status-error-fg"
              >
                <Trash2 className="h-3 w-3" />
                <span>清空</span>
              </button>
              <button
                type="button"
                disabled={sendDisabled}
                onClick={onSendComments}
                className="inline-flex items-center gap-1 rounded-md bg-action-primary px-2.5 py-0.5 text-[11px] font-medium text-action-on-primary shadow-2xs transition-colors hover:bg-action-primary-hover active:bg-action-primary-pressed disabled:cursor-not-allowed disabled:opacity-45"
              >
                <Send className="h-3 w-3" />
                <span>汇总发送</span>
              </button>
            </div>
          </div>

          {draftOpen && (
            <ul className="max-h-40 divide-y divide-line/60 overflow-y-auto border-t border-selected/25 bg-base/75">
              {draftComments.map((item, idx) => (
                <li key={item.id} className="flex items-start gap-2 px-3 py-1.5 text-xs">
                  <span className="mt-0.5 shrink-0 font-mono text-[10px] font-semibold text-accent">{idx + 1}.</span>
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-fg-4">
                      <span className="shrink-0 rounded bg-elevated px-1 py-px font-mono text-[10px] text-fg-3">
                        {item.cellContext ?? item.sectionHeading ?? getBlockTypeLabel(item.blockType)}
                      </span>
                      <span className="truncate font-mono text-[10px] text-fg-5">{item.quotePreview}</span>
                    </div>
                    <p className="mt-0.5 whitespace-pre-wrap break-words text-xs leading-snug text-fg">
                      {item.comment}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5">
                    <button
                      type="button"
                      onClick={() => scrollToAnnotationBlock(item.blockKey)}
                      aria-label={`定位第 ${idx + 1} 条批注所在段落`}
                      title="定位到对应段落"
                      className="flex h-6 items-center gap-0.5 rounded px-1.5 font-mono text-[10px] text-fg-4 transition-colors hover:bg-elevated hover:text-accent"
                    >
                      <Crosshair className="h-3 w-3" />
                      <span className="hidden sm:inline">定位</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => deleteComment(sessionId, item.id)}
                      aria-label={`删除第 ${idx + 1} 条批注`}
                      title="删除批注"
                      className="flex h-6 w-6 items-center justify-center rounded text-fg-4 transition-colors hover:bg-status-error-bg hover:text-status-error-fg"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {sentComments.length > 0 && (
        <section aria-label="已发批注管理" className="overflow-hidden rounded-lg border border-line/80 bg-surface/75">
          <div className="flex items-center justify-between gap-2 px-3 py-1">
            <button
              type="button"
              onClick={() => setSentOpen((v) => !v)}
              aria-expanded={sentOpen}
              className="flex min-w-0 items-center gap-1.5 font-mono text-[11px] text-fg-4 transition-colors hover:text-fg-2"
            >
              {sentOpen ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />}
              <span>
                已发批注 ({sentComments.length})
                {resolvedSentCount > 0 ? ` · 已核对 ${resolvedSentCount}/${sentComments.length}` : ""}
              </span>
            </button>

            {sentOpen && (
              <button
                type="button"
                onClick={() => clearSentComments(sessionId)}
                title="清空已发批注记录"
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-fg-4 transition-colors hover:bg-status-error-bg hover:text-status-error-fg"
              >
                <Trash2 className="h-3 w-3" />
                <span>清空已发</span>
              </button>
            )}
          </div>

          {sentOpen && (
            <ul className="max-h-44 divide-y divide-line/60 overflow-y-auto border-t border-line/70 bg-base/70">
              {sentComments.map((item) => {
                const canLocate = Boolean(activeMessageId && item.messageId === activeMessageId)
                return (
                  <li
                    key={item.id}
                    className={clsx(
                      "flex items-start gap-2 px-3 py-1.5 text-xs transition-colors",
                      item.resolved && "bg-status-success-bg/45 text-fg-4",
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => toggleResolved(sessionId, item.id)}
                      aria-label={item.resolved ? "标为未核对" : "标为已核对"}
                      title={item.resolved ? "标为未核对" : "标为已核对"}
                      className="mt-0.5 shrink-0 text-fg-4 transition-colors hover:text-success"
                    >
                      {item.resolved ? (
                        <CheckCircle2 className="h-3.5 w-3.5 text-success" />
                      ) : (
                        <Circle className="h-3.5 w-3.5" />
                      )}
                    </button>
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 items-center gap-1.5 text-[10px] text-fg-5">
                        <span className="shrink-0 rounded bg-elevated px-1 py-px font-mono text-fg-4">
                          {item.cellContext ?? item.sectionHeading ?? getBlockTypeLabel(item.blockType)}
                        </span>
                        <span className="truncate font-mono">{item.quotePreview}</span>
                      </div>
                      <p
                        className={clsx(
                          "mt-0.5 whitespace-pre-wrap break-words text-xs leading-snug text-fg-2",
                          item.resolved && "text-fg-4 line-through",
                        )}
                      >
                        {item.comment}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-0.5">
                      {canLocate && (
                        <button
                          type="button"
                          onClick={() => scrollToAnnotationBlock(item.blockKey)}
                          aria-label="定位到对应段落"
                          title="定位到对应段落"
                          className="flex h-6 items-center gap-0.5 rounded px-1.5 font-mono text-[10px] text-fg-4 transition-colors hover:bg-elevated hover:text-accent"
                        >
                          <Crosshair className="h-3 w-3" />
                          <span className="hidden sm:inline">定位</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => deleteComment(sessionId, item.id)}
                        aria-label="删除已发批注"
                        title="删除"
                        className="flex h-6 w-6 items-center justify-center rounded text-fg-5 transition-colors hover:bg-status-error-bg hover:text-status-error-fg"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
        </section>
      )}
    </div>
  )
}
