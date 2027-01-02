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
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { createPortal } from "react-dom"
import { buildQuotePreview, type ReviewComment, type TableCellMetaLookup } from "../lib/review-comments"
import { EMPTY_REVIEW_COMMENTS, useReviewCommentStore } from "../stores/review-comment-store"

/** Provides O(1) cell coordinate metadata from the enclosing `<table>` HAST node. */
export const TableAnnotationContext = createContext<TableCellMetaLookup | null>(null)

const POPOVER_WIDTH = 304
const POPOVER_ESTIMATED_HEIGHT = 240
const VIEWPORT_PADDING = 10

function computePopoverCoords(rect: DOMRect): { top: number; left: number } {
  const vw = typeof window !== "undefined" ? window.innerWidth : 1024
  const vh = typeof window !== "undefined" ? window.innerHeight : 768

  let left = rect.left
  if (left + POPOVER_WIDTH > vw - VIEWPORT_PADDING) {
    left = vw - POPOVER_WIDTH - VIEWPORT_PADDING
  }
  if (left < VIEWPORT_PADDING) {
    left = VIEWPORT_PADDING
  }

  let top = rect.bottom + 6
  if (top + POPOVER_ESTIMATED_HEIGHT > vh - VIEWPORT_PADDING && rect.top > POPOVER_ESTIMATED_HEIGHT) {
    top = Math.max(VIEWPORT_PADDING, rect.top - POPOVER_ESTIMATED_HEIGHT - 6)
  }
  if (top < VIEWPORT_PADDING) {
    top = VIEWPORT_PADDING
  }

  return { top, left }
}

function PopoverDraftItem({
  item,
  onUpdate,
  onDelete,
}: {
  item: ReviewComment
  onUpdate: (text: string) => void
  onDelete: () => void
}) {
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState(item.comment)
  const editRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    if (editing) {
      setText(item.comment)
      requestAnimationFrame(() => editRef.current?.focus())
    }
  }, [editing, item.comment])

  const save = () => {
    const trimmed = text.trim()
    if (!trimmed) return
    onUpdate(trimmed)
    setEditing(false)
  }

  if (editing) {
    return (
      <div className="rounded-lg border border-focus/60 bg-surface p-2">
        <textarea
          ref={editRef}
          rows={2}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return
            if (e.key === "Escape") {
              e.preventDefault()
              e.stopPropagation()
              setEditing(false)
              return
            }
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault()
              save()
            }
          }}
          aria-label="编辑单元格备注"
          className="w-full resize-none bg-transparent text-xs leading-relaxed text-fg focus:outline-none"
        />
        <div className="mt-1 flex justify-end gap-1">
          <button
            type="button"
            onClick={() => setEditing(false)}
            className="rounded px-1.5 py-0.5 text-[11px] text-fg-4 hover:bg-elevated hover:text-fg"
          >
            取消
          </button>
          <button
            type="button"
            disabled={!text.trim()}
            onClick={save}
            className="rounded bg-action-primary px-2 py-0.5 text-[11px] font-medium text-action-on-primary hover:bg-action-primary-hover active:bg-action-primary-pressed disabled:opacity-40"
          >
            保存
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="group/cellcard flex items-start gap-1.5 rounded-lg border border-selected/35 bg-brand-tint/70 px-2 py-1.5 text-xs">
      <MessageSquare className="mt-0.5 h-3 w-3 shrink-0 text-selected" />
      <p className="m-0! min-w-0 flex-1 whitespace-pre-wrap break-words leading-snug text-fg">{item.comment}</p>
      <div className="flex shrink-0 items-center gap-0.5">
        <button
          type="button"
          aria-label="编辑单元格备注"
          title="编辑"
          onClick={() => setEditing(true)}
          className="flex h-5 w-5 items-center justify-center rounded text-fg-4 hover:bg-elevated hover:text-fg"
        >
          <Pencil className="h-3 w-3" />
        </button>
        <button
          type="button"
          aria-label="删除单元格备注"
          title="删除"
          onClick={onDelete}
          className="flex h-5 w-5 items-center justify-center rounded text-fg-4 hover:bg-status-error-bg hover:text-status-error-fg"
        >
          <Trash2 className="h-3 w-3" />
        </button>
      </div>
    </div>
  )
}

export interface AnnotatableTableCellProps {
  as: "td" | "th"
  cellProps: ComponentPropsWithoutRef<"td"> | ComponentPropsWithoutRef<"th">
  sessionId: string
  messageId: string
  partIndex: number
  blockKey: string
  blockOrder: number
  sectionHeading?: string
  cellContext?: string
  quoteMarkdown: string
  disabled?: boolean
  children: ReactNode
}

export function AnnotatableTableCell({
  as,
  cellProps,
  sessionId,
  messageId,
  partIndex,
  blockKey,
  blockOrder,
  sectionHeading,
  cellContext,
  quoteMarkdown,
  disabled = false,
  children,
}: AnnotatableTableCellProps) {
  const sessionComments = useReviewCommentStore((s) => s.commentsBySession[sessionId] ?? EMPTY_REVIEW_COMMENTS)
  const activeComposerBlockKey = useReviewCommentStore((s) => s.activeComposerBlockKey)
  const annotationMode = useReviewCommentStore((s) => s.annotationMode)
  const addComment = useReviewCommentStore((s) => s.addComment)
  const updateComment = useReviewCommentStore((s) => s.updateComment)
  const deleteComment = useReviewCommentStore((s) => s.deleteComment)
  const toggleResolved = useReviewCommentStore((s) => s.toggleResolved)
  const setActiveComposer = useReviewCommentStore((s) => s.setActiveComposer)

  const cellRef = useRef<HTMLTableCellElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  const [inputText, setInputText] = useState("")
  const [sentExpanded, setSentExpanded] = useState(false)
  const [coords, setCoords] = useState<{ top: number; left: number }>({ top: 16, left: 16 })

  const cellComments = useMemo(
    () => sessionComments.filter((item) => item.messageId === messageId && item.blockKey === blockKey),
    [sessionComments, messageId, blockKey],
  )
  const draftComments = useMemo(() => cellComments.filter((item) => item.status === "draft"), [cellComments])
  const sentComments = useMemo(() => cellComments.filter((item) => item.status === "sent"), [cellComments])

  const isOpen = activeComposerBlockKey === blockKey

  const updateCoords = useCallback(() => {
    const el = cellRef.current
    if (!el) return
    setCoords(computePopoverCoords(el.getBoundingClientRect()))
  }, [])

  useLayoutEffect(() => {
    if (!isOpen) return
    updateCoords()
  }, [isOpen, updateCoords])

  useEffect(() => {
    if (!isOpen) return
    if (!disabled) {
      requestAnimationFrame(() => textareaRef.current?.focus())
    }

    const onMouseDown = (event: MouseEvent) => {
      const target = event.target as Node | null
      if (!target) return
      if (popoverRef.current?.contains(target) || cellRef.current?.contains(target)) return
      setActiveComposer(null)
    }

    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault()
        event.stopPropagation()
        setActiveComposer(null)
      }
    }

    document.addEventListener("mousedown", onMouseDown)
    document.addEventListener("keydown", onKeyDown, true)
    window.addEventListener("resize", updateCoords)
    window.addEventListener("scroll", updateCoords, true)
    return () => {
      document.removeEventListener("mousedown", onMouseDown)
      document.removeEventListener("keydown", onKeyDown, true)
      window.removeEventListener("resize", updateCoords)
      window.removeEventListener("scroll", updateCoords, true)
    }
  }, [isOpen, disabled, setActiveComposer, updateCoords])

  const submitComment = () => {
    const trimmed = inputText.trim()
    if (!trimmed) return
    addComment({
      sessionId,
      messageId,
      partIndex,
      blockKey,
      blockType: "cell",
      blockOrder,
      sectionHeading,
      cellContext,
      quoteMarkdown,
      comment: trimmed,
    })
    setInputText("")
  }

  const handleTextareaKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.key === "Escape") {
      e.preventDefault()
      e.stopPropagation()
      setActiveComposer(null)
      return
    }
    if (e.key === "Enter" && (!e.shiftKey || e.metaKey || e.ctrlKey)) {
      e.preventDefault()
      submitComment()
    }
  }

  const hasDraft = draftComments.length > 0
  const hasSent = sentComments.length > 0
  const resolvedSentCount = sentComments.filter((item) => item.resolved).length
  const allSentResolved = hasSent && resolvedSentCount === sentComments.length
  const quotePreview = useMemo(() => buildQuotePreview(quoteMarkdown, 48), [quoteMarkdown])

  const cellClassName = clsx(
    "fs-annotatable-cell group/cell relative",
    hasDraft && "fs-annotatable-cell-draft",
    !hasDraft && hasSent && "fs-annotatable-cell-sent",
    isOpen && "ring-2 ring-inset ring-focus/70",
    cellProps.className,
  )

  const canInteract = !disabled || hasDraft || hasSent

  const triggerLabel = hasDraft
    ? `查看或编辑单元格备注（${draftComments.length} 条待发）`
    : hasSent
      ? `查看单元格已发批注（${sentComments.length} 条）`
      : `备注单元格${cellContext ? `：${cellContext}` : ""}`

  const cellContent = (
    <>
      <div className={clsx("min-w-0", (hasDraft || hasSent || annotationMode) && "pr-5")}>{children}</div>

      {canInteract && (
        <button
          type="button"
          aria-label={triggerLabel}
          title={triggerLabel}
          onClick={(e) => {
            e.stopPropagation()
            setActiveComposer(isOpen ? null : blockKey)
          }}
          className={clsx(
            "absolute right-1 top-1 z-10 inline-flex items-center gap-0.5 rounded px-1 py-0.5 font-mono text-[10px] leading-none transition-all duration-150",
            hasDraft
              ? "border border-selected/45 bg-brand-tint text-selected opacity-100 hover:border-selected/75"
              : hasSent
                ? allSentResolved
                  ? "border border-status-success-border/45 bg-status-success-bg text-status-success-fg opacity-95 hover:bg-status-success-bg/80"
                  : "border border-line bg-surface/95 text-fg-4 opacity-95 hover:border-line-hard hover:text-fg-2"
                : clsx(
                    "fs-glass border border-line text-fg-4 shadow-2xs hover:border-focus hover:text-link",
                    annotationMode || isOpen
                      ? "opacity-90"
                      : "opacity-0 group-hover/cell:opacity-100 focus-visible:opacity-100",
                  ),
          )}
        >
          {hasDraft ? (
            <>
              <MessageSquare className="h-2.5 w-2.5" />
              <span>{draftComments.length}</span>
            </>
          ) : hasSent ? (
            <>
              <CheckCircle2 className="h-2.5 w-2.5" />
              <span>{sentComments.length}</span>
            </>
          ) : (
            <MessageSquarePlus className="h-3 w-3" />
          )}
        </button>
      )}

      {isOpen &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={popoverRef}
            role="dialog"
            aria-label="单元格备注"
            style={{ top: coords.top, left: coords.left, width: POPOVER_WIDTH }}
            className="fs-popover fixed z-50 rounded-xl border border-line-hard bg-base p-3 shadow-xl"
          >
            <div className="mb-2 flex items-start justify-between gap-2 border-b border-line/70 pb-2">
              <div className="min-w-0 flex-1">
                <div className="truncate font-mono text-[10px] font-medium text-accent">
                  {cellContext ?? "表格单元格"}
                </div>
                <div className="mt-0.5 truncate text-[11px] text-fg-4" title={quoteMarkdown}>
                  {quotePreview}
                </div>
              </div>
              <button
                type="button"
                aria-label="关闭单元格备注"
                onClick={() => setActiveComposer(null)}
                className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-fg-4 hover:bg-elevated hover:text-fg"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>

            {hasDraft && (
              <div className="mb-2 max-h-36 space-y-1.5 overflow-y-auto">
                {draftComments.map((item) => (
                  <PopoverDraftItem
                    key={item.id}
                    item={item}
                    onUpdate={(text) => updateComment(sessionId, item.id, text)}
                    onDelete={() => deleteComment(sessionId, item.id)}
                  />
                ))}
              </div>
            )}

            {hasSent && (
              <div className="mb-2">
                <button
                  type="button"
                  onClick={() => setSentExpanded((v) => !v)}
                  aria-expanded={sentExpanded}
                  className={clsx(
                    "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[10px] transition-colors",
                    allSentResolved
                      ? "border-status-success-border/40 bg-status-success-bg text-status-success-fg hover:bg-status-success-bg/80"
                      : "border-line bg-surface text-fg-4 hover:border-line-hard hover:text-fg-2",
                  )}
                >
                  {sentExpanded ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                  <span>
                    已发批注 ({sentComments.length})
                    {resolvedSentCount > 0 ? ` · 已核对 ${resolvedSentCount}/${sentComments.length}` : ""}
                  </span>
                </button>

                {sentExpanded && (
                  <div className="mt-1.5 max-h-32 space-y-1 overflow-y-auto">
                    {sentComments.map((item) => (
                      <div
                        key={item.id}
                        className={clsx(
                          "flex items-start gap-1.5 rounded-lg border px-2 py-1.5 text-xs",
                          item.resolved
                            ? "border-status-success-border/30 bg-status-success-bg/50 text-fg-4"
                            : "border-line/80 bg-surface/80 text-fg-2",
                        )}
                      >
                        <button
                          type="button"
                          onClick={() => toggleResolved(sessionId, item.id)}
                          aria-label={item.resolved ? "标为未核对" : "标为已核对"}
                          className="mt-0.5 shrink-0 text-fg-4 hover:text-status-success-fg"
                        >
                          {item.resolved ? (
                            <CheckCircle2 className="h-3.5 w-3.5 text-status-success-fg" />
                          ) : (
                            <Circle className="h-3.5 w-3.5" />
                          )}
                        </button>
                        <span
                          className={clsx(
                            "min-w-0 flex-1 whitespace-pre-wrap break-words leading-snug",
                            item.resolved && "line-through opacity-75",
                          )}
                        >
                          {item.comment}
                        </span>
                        <button
                          type="button"
                          aria-label="删除已发批注"
                          onClick={() => deleteComment(sessionId, item.id)}
                          className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-fg-5 hover:bg-status-error-bg hover:text-status-error-fg"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {!disabled && (
              <div className="rounded-lg border border-strong bg-surface/60 p-2 focus-within:border-focus focus-within:bg-base focus-within:ring-2 focus-within:ring-focus/20">
                <textarea
                  ref={textareaRef}
                  rows={2}
                  value={inputText}
                  onChange={(e) => setInputText(e.target.value)}
                  onKeyDown={handleTextareaKeyDown}
                  aria-label="输入单元格备注"
                  placeholder="针对这个单元格写下备注或修改细节…"
                  className="w-full resize-none bg-transparent text-xs leading-relaxed text-fg placeholder:text-fg-5 focus:outline-none"
                />
                <div className="mt-1.5 flex items-center justify-between gap-2">
                  <span className="font-mono text-[10px] text-fg-5">⏎ 保存 · esc 关闭</span>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => {
                        setInputText("")
                        setActiveComposer(null)
                      }}
                      className="rounded px-1.5 py-0.5 text-[11px] text-fg-4 hover:bg-elevated hover:text-fg"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      disabled={!inputText.trim()}
                      onClick={submitComment}
                      className="inline-flex items-center gap-1 rounded bg-action-primary px-2 py-0.5 text-[11px] font-medium text-action-on-primary hover:bg-action-primary-hover active:bg-action-primary-pressed disabled:opacity-40"
                    >
                      <Check className="h-3 w-3" />
                      保存备注
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>,
          document.body,
        )}
    </>
  )

  if (as === "th") {
    return (
      <th
        {...(cellProps as ComponentPropsWithoutRef<"th">)}
        ref={cellRef}
        data-annotation-block={blockKey}
        className={cellClassName}
      >
        {cellContent}
      </th>
    )
  }

  return (
    <td
      {...(cellProps as ComponentPropsWithoutRef<"td">)}
      ref={cellRef}
      data-annotation-block={blockKey}
      className={cellClassName}
    >
      {cellContent}
    </td>
  )
}
