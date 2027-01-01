import clsx from "clsx"
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  MessageSquare,
  MessageSquarePlus,
  Pencil,
  Trash2,
  X,
} from "lucide-react"
import {
  type ComponentPropsWithoutRef,
  createContext,
  type KeyboardEvent,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import type { AnnotatableBlockType, ReviewComment } from "../lib/review-comments"
import { EMPTY_REVIEW_COMMENTS, useReviewCommentStore } from "../stores/review-comment-store"

/** Prevents nested markdown elements (e.g. `<p>` inside `<li>` or `<blockquote>`) from double-wrapping. */
export const InsideAnnotatableBlockContext = createContext(false)

export interface AnnotatableBlockProps {
  as?: "div" | "li"
  liProps?: ComponentPropsWithoutRef<"li">
  sessionId: string
  messageId: string
  partIndex: number
  blockKey: string
  blockType: AnnotatableBlockType
  blockOrder: number
  sectionHeading?: string
  quoteMarkdown: string
  disabled?: boolean
  children: ReactNode
}

function DraftCommentCard({
  item,
  onUpdate,
  onDelete,
}: {
  item: ReviewComment
  onUpdate: (text: string) => void
  onDelete: () => void
}) {
  const [editing, setEditing] = useState(false)
  const [draftText, setDraftText] = useState(item.comment)
  const editRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    if (editing) {
      setDraftText(item.comment)
      requestAnimationFrame(() => editRef.current?.focus())
    }
  }, [editing, item.comment])

  const saveEdit = () => {
    const trimmed = draftText.trim()
    if (!trimmed) return
    onUpdate(trimmed)
    setEditing(false)
  }

  const handleEditKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.key === "Escape") {
      e.preventDefault()
      e.stopPropagation()
      setEditing(false)
      return
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault()
      saveEdit()
    }
  }

  if (editing) {
    return (
      <div className="rounded-lg border border-focus/60 bg-base p-2 shadow-2xs">
        <textarea
          ref={editRef}
          rows={2}
          value={draftText}
          onChange={(e) => setDraftText(e.target.value)}
          onKeyDown={handleEditKeyDown}
          aria-label="编辑段落批注"
          className="w-full resize-none bg-transparent text-xs leading-relaxed text-fg placeholder:text-fg-5 focus:outline-none"
        />
        <div className="mt-1.5 flex items-center justify-end gap-1.5">
          <button
            type="button"
            onClick={() => setEditing(false)}
            className="rounded-md px-2 py-0.5 text-[11px] text-fg-4 transition-colors hover:bg-elevated hover:text-fg"
          >
            取消
          </button>
          <button
            type="button"
            disabled={!draftText.trim()}
            onClick={saveEdit}
            className="flex items-center gap-1 rounded-md bg-action-primary px-2 py-0.5 text-[11px] font-medium text-action-on-primary transition-colors hover:bg-action-primary-hover active:bg-action-primary-pressed disabled:opacity-40"
          >
            <Check className="h-3 w-3" />
            保存
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="group/card flex items-start gap-2 rounded-lg border border-selected/35 bg-brand-tint/70 px-2.5 py-1.5 text-xs">
      <MessageSquare className="mt-0.5 h-3 w-3 shrink-0 text-selected" />
      <p className="m-0! min-w-0 flex-1 whitespace-pre-wrap break-words leading-relaxed text-fg">{item.comment}</p>
      <div className="flex shrink-0 items-center gap-0.5 opacity-80 transition-opacity md:opacity-0 md:group-hover/card:opacity-100 md:focus-within:opacity-100">
        <button
          type="button"
          aria-label="编辑批注"
          title="编辑批注"
          onClick={() => setEditing(true)}
          className="flex h-5 w-5 items-center justify-center rounded text-fg-4 transition-colors hover:bg-elevated hover:text-fg"
        >
          <Pencil className="h-3 w-3" />
        </button>
        <button
          type="button"
          aria-label="删除批注"
          title="删除批注"
          onClick={onDelete}
          className="flex h-5 w-5 items-center justify-center rounded text-fg-4 transition-colors hover:bg-status-error-bg hover:text-status-error-fg"
        >
          <Trash2 className="h-3 w-3" />
        </button>
      </div>
    </div>
  )
}

function SentCommentsCollapsedSection({
  items,
  onToggleResolved,
  onDelete,
}: {
  items: readonly ReviewComment[]
  onToggleResolved: (commentId: string) => void
  onDelete: (commentId: string) => void
}) {
  const [expanded, setExpanded] = useState(false)
  const resolvedCount = items.filter((item) => item.resolved).length
  const allResolved = resolvedCount === items.length

  return (
    <div className="mt-1.5">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
        className={clsx(
          "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[10px] transition-colors",
          allResolved
            ? "border-status-success-border/40 bg-status-success-bg text-status-success-fg hover:bg-status-success-bg/80"
            : "border-line bg-surface/80 text-fg-4 hover:border-line-hard hover:text-fg-2",
        )}
      >
        {expanded ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
        <span>
          已发批注 ({items.length}){resolvedCount > 0 ? ` · 已核对 ${resolvedCount}/${items.length}` : ""}
        </span>
      </button>

      {expanded && (
        <div className="mt-1.5 space-y-1">
          {items.map((item) => (
            <div
              key={item.id}
              className={clsx(
                "flex items-start gap-2 rounded-lg border px-2.5 py-1.5 text-xs transition-colors",
                item.resolved
                  ? "border-status-success-border/30 bg-status-success-bg/50 text-fg-4"
                  : "border-line/80 bg-surface/75 text-fg-2",
              )}
            >
              <button
                type="button"
                onClick={() => onToggleResolved(item.id)}
                aria-label={item.resolved ? "标为未核对" : "标为已核对"}
                title={item.resolved ? "标为未核对" : "标为已核对"}
                className="mt-0.5 shrink-0 text-fg-4 transition-colors hover:text-status-success-fg"
              >
                {item.resolved ? (
                  <CheckCircle2 className="h-3.5 w-3.5 text-status-success-fg" />
                ) : (
                  <Circle className="h-3.5 w-3.5" />
                )}
              </button>
              <span
                className={clsx(
                  "min-w-0 flex-1 whitespace-pre-wrap break-words leading-relaxed",
                  item.resolved && "line-through opacity-75",
                )}
              >
                {item.comment}
              </span>
              <button
                type="button"
                aria-label="删除已发批注"
                title="删除"
                onClick={() => onDelete(item.id)}
                className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-fg-5 transition-colors hover:bg-status-error-bg hover:text-status-error-fg"
              >
                <Trash2 className="h-3 w-3" />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export function AnnotatableBlock({
  as = "div",
  liProps,
  sessionId,
  messageId,
  partIndex,
  blockKey,
  blockType,
  blockOrder,
  sectionHeading,
  quoteMarkdown,
  disabled = false,
  children,
}: AnnotatableBlockProps) {
  const isNested = useContext(InsideAnnotatableBlockContext)
  const sessionComments = useReviewCommentStore((s) => s.commentsBySession[sessionId] ?? EMPTY_REVIEW_COMMENTS)
  const activeComposerBlockKey = useReviewCommentStore((s) => s.activeComposerBlockKey)
  const annotationMode = useReviewCommentStore((s) => s.annotationMode)
  const addComment = useReviewCommentStore((s) => s.addComment)
  const updateComment = useReviewCommentStore((s) => s.updateComment)
  const deleteComment = useReviewCommentStore((s) => s.deleteComment)
  const toggleResolved = useReviewCommentStore((s) => s.toggleResolved)
  const setActiveComposer = useReviewCommentStore((s) => s.setActiveComposer)

  const [inputText, setInputText] = useState("")
  const composerRef = useRef<HTMLTextAreaElement>(null)

  const blockComments = useMemo(
    () => sessionComments.filter((item) => item.messageId === messageId && item.blockKey === blockKey),
    [sessionComments, messageId, blockKey],
  )
  const draftComments = useMemo(() => blockComments.filter((item) => item.status === "draft"), [blockComments])
  const sentComments = useMemo(() => blockComments.filter((item) => item.status === "sent"), [blockComments])

  const composerOpen = !disabled && activeComposerBlockKey === blockKey

  useEffect(() => {
    if (composerOpen) {
      requestAnimationFrame(() => composerRef.current?.focus())
    }
  }, [composerOpen])

  if (isNested) {
    if (as === "li") {
      return <li {...liProps}>{children}</li>
    }
    return <>{children}</>
  }

  const submitNewComment = () => {
    const trimmed = inputText.trim()
    if (!trimmed) return
    addComment({
      sessionId,
      messageId,
      partIndex,
      blockKey,
      blockType,
      blockOrder,
      sectionHeading,
      quoteMarkdown,
      comment: trimmed,
    })
    setInputText("")
  }

  const handleComposerKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.key === "Escape") {
      e.preventDefault()
      e.stopPropagation()
      setActiveComposer(null)
      return
    }
    if (e.key === "Enter" && (!e.shiftKey || e.metaKey || e.ctrlKey)) {
      e.preventDefault()
      submitNewComment()
    }
  }

  const hasDraft = draftComments.length > 0
  const hasSent = sentComments.length > 0

  const wrapperClass = clsx(
    "fs-annotatable-block group/annot relative rounded-md transition-colors duration-150",
    hasDraft
      ? "border-l-2 border-selected bg-brand-tint/50 pl-2.5 -ml-2.5"
      : hasSent
        ? "border-l-2 border-fg-5/45 pl-2.5 -ml-2.5"
        : !disabled && "hover:bg-surface/65",
    as === "li" && liProps?.className,
  )

  const innerContent = (
    <InsideAnnotatableBlockContext.Provider value={true}>
      <div className="relative">
        {children}

        {!disabled && !composerOpen && (
          <button
            type="button"
            aria-label="批注此段"
            title="批注此段"
            onClick={(e) => {
              e.stopPropagation()
              setActiveComposer(blockKey)
            }}
            className={clsx(
              "fs-glass absolute right-0 top-0 z-10 inline-flex items-center gap-1 rounded-md border border-line px-1.5 py-0.5 font-mono text-[10px] text-fg-3 shadow-2xs transition-all duration-150 hover:border-focus hover:text-link",
              annotationMode || hasDraft
                ? "opacity-90"
                : "opacity-0 group-hover/annot:opacity-100 focus-visible:opacity-100",
            )}
          >
            <MessageSquarePlus className="h-3 w-3" />
            <span>{hasDraft ? "再评" : "批注"}</span>
          </button>
        )}
      </div>

      {hasDraft && (
        <div className="mt-1.5 space-y-1.5">
          {draftComments.map((item) => (
            <DraftCommentCard
              key={item.id}
              item={item}
              onUpdate={(text) => updateComment(sessionId, item.id, text)}
              onDelete={() => deleteComment(sessionId, item.id)}
            />
          ))}
        </div>
      )}

      {hasSent && (
        <SentCommentsCollapsedSection
          items={sentComments}
          onToggleResolved={(commentId) => toggleResolved(sessionId, commentId)}
          onDelete={(commentId) => deleteComment(sessionId, commentId)}
        />
      )}

      {composerOpen && (
        <div className="mt-2 rounded-lg border border-focus/60 bg-base p-2.5 shadow-xs ring-2 ring-focus/15">
          <textarea
            ref={composerRef}
            rows={2}
            value={inputText}
            onChange={(e) => setInputText(e.target.value)}
            onKeyDown={handleComposerKeyDown}
            aria-label="输入段落批注"
            placeholder="针对这一段写下你的意见或修改细节…"
            className="w-full resize-none bg-transparent text-xs leading-relaxed text-fg placeholder:text-fg-5 focus:outline-none"
          />
          <div className="mt-1.5 flex items-center justify-between gap-2">
            <span className="font-mono text-[10px] text-fg-5">⏎ 保存 · shift+⏎ 换行 · esc 取消</span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setInputText("")
                  setActiveComposer(null)
                }}
                className="flex items-center gap-0.5 rounded-md px-2 py-0.5 text-[11px] text-fg-4 transition-colors hover:bg-elevated hover:text-fg"
              >
                <X className="h-3 w-3" />
                取消
              </button>
              <button
                type="button"
                disabled={!inputText.trim()}
                onClick={submitNewComment}
                className="flex items-center gap-1 rounded-md bg-action-primary px-2.5 py-0.5 text-[11px] font-medium text-action-on-primary transition-colors hover:bg-action-primary-hover active:bg-action-primary-pressed disabled:opacity-40"
              >
                <Check className="h-3 w-3" />
                保存批注
              </button>
            </div>
          </div>
        </div>
      )}
    </InsideAnnotatableBlockContext.Provider>
  )

  if (as === "li") {
    return (
      <li {...liProps} data-annotation-block={blockKey} className={wrapperClass}>
        {innerContent}
      </li>
    )
  }

  return (
    <div data-annotation-block={blockKey} className={wrapperClass}>
      {innerContent}
    </div>
  )
}
