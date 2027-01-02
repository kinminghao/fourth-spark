import clsx from "clsx"
import { Check, MessageCircleQuestion, Send, ShieldCheck, X } from "lucide-react"
import { useEffect, useState } from "react"
import type { Message, MessagePart } from "../lib/api-client"
import * as api from "../lib/api-client"
import {
  formatAskQuestionReply,
  getPermissionResolution,
  getQuestions,
  getToolStatus,
  hasSubsequentUserMessage,
  isAskQuestionTool,
  type QuestionData,
} from "../lib/message-parts"
import { useRepoStore } from "../stores/repo-store"
import { EMPTY_MESSAGES, useSessionStore } from "../stores/session-store"
import { useToastStore } from "../stores/toast-store"

function QuestionCard({
  q,
  pending,
  selected,
  customText,
  onSelect,
  onCustomTextChange,
  onClearSelections,
  onSubmitCustom,
  isSingle,
}: {
  q: QuestionData
  pending: boolean
  selected?: string[]
  customText: string
  onSelect: (label: string) => void
  onCustomTextChange: (text: string) => void
  onClearSelections: () => void
  onSubmitCustom?: () => void
  isSingle: boolean
}) {
  const [showCustomInput, setShowCustomInput] = useState(false)
  const isPermission = q.header === "Permission"
  const isCustomActive = !isPermission && (showCustomInput || customText.length > 0)

  return (
    <div className="space-y-2">
      {q.header && <div className="text-xs font-semibold text-fg-3">{q.header}</div>}
      <p className="text-sm text-fg-2">
        {q.question}
        {q.multiple && (
          <span className="ml-1.5 inline-block rounded bg-elevated px-1.5 py-0.5 font-mono text-[10px] text-fg-4">
            多选
          </span>
        )}
      </p>
      {q.options.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {q.options.map((opt) => {
            const isSelected = !isCustomActive && (selected?.includes(opt.label) ?? false)
            const isPersistAllow = isPermission && opt.kind === "allow_always"
            return (
              <button
                key={opt.id ?? opt.label}
                type="button"
                disabled={!pending}
                onClick={() => {
                  setShowCustomInput(false)
                  onCustomTextChange("")
                  onSelect(opt.label)
                }}
                className={clsx(
                  "rounded-lg border px-3 py-1.5 text-left text-xs transition-all duration-150",
                  isSelected
                    ? "border-status-success-border bg-status-success-bg text-status-success-fg ring-1 ring-status-success-border/35 shadow-2xs"
                    : pending
                      ? isPersistAllow
                        ? "border-status-success-border/50 bg-status-success-bg text-status-success-fg hover:border-status-success-border hover:bg-status-success-bg/80"
                        : "border-selected/40 bg-brand-tint text-selected hover:border-selected/75 hover:bg-brand-tint/80"
                      : "cursor-default border-line bg-surface/60 text-fg-4",
                )}
              >
                {isSelected && <Check className="mr-1 inline h-3 w-3" />}
                {!isSelected && isPersistAllow && <ShieldCheck className="mr-1 inline h-3 w-3" />}
                <span className="font-medium">{opt.label}</span>
                {opt.description && <span className="ml-1.5 text-fg-4">{opt.description}</span>}
              </button>
            )
          })}
          {pending && !isPermission && (
            <button
              type="button"
              onClick={() => {
                if (isCustomActive) {
                  setShowCustomInput(false)
                  onCustomTextChange("")
                } else {
                  setShowCustomInput(true)
                  onClearSelections()
                }
              }}
              className={clsx(
                "rounded-lg border px-3 py-1.5 text-left text-xs transition-all duration-150",
                isCustomActive
                  ? "border-status-success-border bg-status-success-bg text-status-success-fg ring-1 ring-status-success-border/35"
                  : "border-dashed border-selected/50 text-link hover:bg-brand-tint hover:text-selected",
              )}
            >
              {isCustomActive && <Check className="mr-1 inline h-3 w-3" />}
              <span className="font-medium">其他…</span>
            </button>
          )}
        </div>
      )}
      {isCustomActive && pending && (
        <div className="flex items-center gap-2">
          <input
            type="text"
            value={customText}
            onChange={(e) => {
              onCustomTextChange(e.target.value)
              if (e.target.value) onClearSelections()
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && customText.trim() && isSingle && onSubmitCustom) {
                onSubmitCustom()
              }
            }}
            placeholder="输入自定义回复…"
            className="fs-input flex-1 px-3 py-1.5 text-xs placeholder:text-fg-5"
          />
          {isSingle && (
            <button
              type="button"
              disabled={!customText.trim()}
              onClick={onSubmitCustom}
              className={clsx(
                "flex items-center gap-1 rounded-lg px-3 py-1.5 text-xs font-medium transition-all duration-150",
                customText.trim()
                  ? "bg-action-primary text-action-on-primary shadow-xs hover:bg-action-primary-hover active:bg-action-primary-pressed active:scale-[0.98]"
                  : "cursor-not-allowed bg-action-disabled text-text-disabled",
              )}
            >
              <Send className="h-3 w-3" />
            </button>
          )}
        </div>
      )}
    </div>
  )
}

export function QuestionPanel({
  part,
  messageId,
  repoId: repoIdOverride,
  sessionId: sessionIdOverride,
  messagesOverride,
  onResolved,
}: {
  part: MessagePart
  messageId?: string
  repoId?: string
  sessionId?: string
  messagesOverride?: readonly Message[]
  onResolved?: () => void
}) {
  const questions = getQuestions(part)
  const status = getToolStatus(part)
  const isAskQuestion = isAskQuestionTool(part)
  const storeSessionId = useSessionStore((s) => s.activeSessionId)
  const storeRepoId = useRepoStore((s) => s.activeRepoId)
  const targetSessionId = sessionIdOverride ?? storeSessionId
  const targetRepoId = repoIdOverride ?? storeRepoId
  const useDirectApi = Boolean(repoIdOverride && sessionIdOverride)
  const replyQuestion = useSessionStore((s) => s.replyQuestion)
  const rejectQuestion = useSessionStore((s) => s.rejectQuestion)
  const sendMessage = useSessionStore((s) => s.sendMessage)
  const answeredByFollowUp = useSessionStore((state) => {
    if (!isAskQuestion || !messageId) return false
    const msgs =
      messagesOverride ?? (targetSessionId ? (state.messages[targetSessionId] ?? EMPTY_MESSAGES) : EMPTY_MESSAGES)
    const idx = msgs.findIndex((m) => m.id === messageId)
    return idx >= 0 && hasSubsequentUserMessage(msgs, idx)
  })
  const pending = (status === "pending" || status === "running") && !answeredByFollowUp
  const [resolved, setResolved] = useState<"answered" | "dismissed" | null>(null)
  const [selections, setSelections] = useState<Record<number, string[]>>({})
  const [customTexts, setCustomTexts] = useState<Record<number, string>>({})
  const isPermission = questions?.some((question) => question.header === "Permission") ?? false
  const persistedResolution = isPermission ? getPermissionResolution(part) : null
  const persistedStatus = persistedResolution?.status ?? null

  useEffect(() => {
    if ((!persistedStatus && !answeredByFollowUp) || !targetSessionId) return
    useToastStore.getState().removeToast(`question-${targetSessionId}`)
  }, [persistedStatus, answeredByFollowUp, targetSessionId])

  if (!questions || questions.length === 0) return null

  const isSingle = questions.length === 1
  const autoSubmitSingle = isSingle && !questions[0]?.multiple

  const clearToast = () => {
    if (targetSessionId) useToastStore.getState().removeToast(`question-${targetSessionId}`)
  }

  const submitAnswers = (answers: string[][]) => {
    if (!targetRepoId) return
    if (isAskQuestion) {
      const content = formatAskQuestionReply(questions, answers).trim()
      if (!content) {
        setResolved(null)
        return
      }
      if (useDirectApi && targetSessionId) {
        void api
          .sendMessage(targetRepoId, targetSessionId, content)
          .then(() => onResolved?.())
          .catch(() => setResolved(null))
        return
      }
      void sendMessage(targetRepoId, content).then((ok) => {
        if (ok) onResolved?.()
        else setResolved(null)
      })
      return
    }
    if (useDirectApi && targetSessionId) {
      void api
        .replyQuestion(targetRepoId, targetSessionId, answers, part.callID)
        .then(() => onResolved?.())
        .catch(() => setResolved(null))
      return
    }
    void replyQuestion(targetRepoId, answers, part.callID).then((ok) => {
      if (ok) onResolved?.()
      else setResolved(null)
    })
  }

  const handleSelect = (questionIndex: number, label: string) => {
    if (resolved) return

    setCustomTexts((prev) => {
      const { [questionIndex]: _, ...rest } = prev
      return rest
    })

    if (autoSubmitSingle) {
      setResolved("answered")
      clearToast()
      submitAnswers([[label]])
      return
    }

    // Multiple questions or multi-select: track selection per question
    setSelections((prev) => {
      const q = questions[questionIndex]
      const current = prev[questionIndex] ?? []

      if (q.multiple) {
        // Multi-select: toggle the option
        const isSelected = current.includes(label)
        return {
          ...prev,
          [questionIndex]: isSelected ? current.filter((l) => l !== label) : [...current, label],
        }
      }
      // Single-select: replace
      return { ...prev, [questionIndex]: [label] }
    })
  }

  const handleCustomTextChange = (questionIndex: number, text: string) => {
    setCustomTexts((prev) => {
      if (text) return { ...prev, [questionIndex]: text }
      const { [questionIndex]: _, ...rest } = prev
      return rest
    })
  }

  const handleClearSelections = (questionIndex: number) => {
    setSelections((prev) => {
      const { [questionIndex]: _, ...rest } = prev
      return rest
    })
  }

  const handleSubmitCustomSingle = (questionIndex: number) => {
    const text = customTexts[questionIndex]?.trim()
    if (resolved || !text) return
    setResolved("answered")
    clearToast()
    submitAnswers([[text]])
  }

  const answeredCount = questions.filter(
    (_, i) => (selections[i]?.length ?? 0) > 0 || (customTexts[i]?.trim().length ?? 0) > 0,
  ).length
  const allAnswered = !autoSubmitSingle && answeredCount === questions.length

  const handleSubmitAll = () => {
    if (resolved || !allAnswered) return
    setResolved("answered")
    clearToast()

    const answers: string[][] = questions.map((_, i) => {
      const custom = customTexts[i]?.trim()
      if (custom) return [custom]
      return selections[i] ?? []
    })
    submitAnswers(answers)
  }

  const handleDismiss = () => {
    if (resolved) return
    setResolved("dismissed")
    clearToast()
    if (!targetRepoId) return
    if (useDirectApi && targetSessionId) {
      void api
        .rejectQuestion(targetRepoId, targetSessionId, part.callID)
        .then(() => onResolved?.())
        .catch(() => setResolved(null))
      return
    }
    void rejectQuestion(targetRepoId, part.callID)
      .then(() => onResolved?.())
      .catch(() => setResolved(null))
  }

  const active = pending && !resolved
  const blacklistRule = questions.find((q) => q.blacklistRule)?.blacklistRule
  const resolvedLabel =
    persistedResolution?.label ??
    (answeredByFollowUp || resolved === "answered" ? "已回复" : resolved === "dismissed" ? "已取消" : null)
  const statusLabel = active
    ? blacklistRule
      ? "高危命令拦截 · 等待回复"
      : isPermission
        ? "Permission · 等待回复"
        : "等待回复"
    : (resolvedLabel ?? (blacklistRule ? "高危命令拦截" : isPermission ? "Permission" : "Question"))

  return (
    <div
      className={clsx(
        "fs-card my-1 overflow-hidden rounded-xl",
        active ? (blacklistRule ? "border-status-warning-border/60" : "border-selected/50") : "border-line",
      )}
    >
      <div
        className={clsx(
          "flex items-center gap-2 px-3.5 py-2 font-mono text-xs",
          active ? (blacklistRule ? "bg-status-warning-bg" : "bg-brand-tint") : "bg-base/40",
        )}
      >
        <MessageCircleQuestion
          className={clsx(
            "h-3.5 w-3.5 shrink-0",
            active ? (blacklistRule ? "text-status-warning-fg" : "text-selected") : "text-fg-4",
          )}
        />
        <span
          className={clsx(
            "font-medium",
            active ? (blacklistRule ? "text-status-warning-fg" : "text-selected") : "text-fg-3",
          )}
        >
          {statusLabel}
        </span>
        {!isSingle && active && (
          <span className="tabular-nums text-fg-4">
            ({answeredCount}/{questions.length})
          </span>
        )}
        {active && !isPermission && !isAskQuestion && (
          <button
            type="button"
            onClick={handleDismiss}
            className="ml-auto flex items-center gap-1 rounded-md px-2 py-0.5 text-fg-4 transition-colors hover:bg-status-error-bg hover:text-status-error-fg"
          >
            <X className="h-3 w-3" />
            <span>取消</span>
          </button>
        )}
      </div>

      <div className="space-y-3 border-t border-line/80 bg-base/60 px-4 py-3.5">
        {questions.map((q, i) => (
          <QuestionCard
            key={i}
            q={q}
            pending={active}
            selected={selections[i]}
            customText={customTexts[i] ?? ""}
            onSelect={(label) => handleSelect(i, label)}
            onCustomTextChange={(text) => handleCustomTextChange(i, text)}
            onClearSelections={() => handleClearSelections(i)}
            onSubmitCustom={autoSubmitSingle ? () => handleSubmitCustomSingle(i) : undefined}
            isSingle={autoSubmitSingle}
          />
        ))}
        {!autoSubmitSingle && active && (
          <div className="flex justify-end pt-1">
            <button
              type="button"
              disabled={!allAnswered}
              onClick={handleSubmitAll}
              className={clsx(
                "flex items-center gap-1.5 rounded-lg px-4 py-1.5 text-xs font-medium transition-all duration-150",
                allAnswered
                  ? "bg-action-primary text-action-on-primary shadow-xs hover:bg-action-primary-hover active:bg-action-primary-pressed active:scale-[0.98]"
                  : "cursor-not-allowed bg-action-disabled text-text-disabled",
              )}
            >
              <Send className="h-3 w-3" />
              <span>提交回答</span>
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
