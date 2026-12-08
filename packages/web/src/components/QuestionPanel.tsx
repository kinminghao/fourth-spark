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
                  "rounded-md border px-3 py-1.5 text-left text-xs transition-colors",
                  isSelected
                    ? "border-emerald-500/60 bg-emerald-500/20 text-emerald-300 ring-1 ring-emerald-500/30"
                    : pending
                      ? isPersistAllow
                        ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/20"
                        : "border-blue-500/40 bg-blue-500/10 text-blue-300 hover:bg-blue-500/20"
                      : "border-line bg-surface/50 text-fg-5 cursor-default",
                )}
              >
                {isSelected && <Check className="mr-1 inline h-3 w-3" />}
                {!isSelected && isPersistAllow && <ShieldCheck className="mr-1 inline h-3 w-3" />}
                <span className="font-medium">{opt.label}</span>
                {opt.description && <span className="ml-1.5 text-fg-5">{opt.description}</span>}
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
                "rounded-md border px-3 py-1.5 text-left text-xs transition-colors",
                isCustomActive
                  ? "border-emerald-500/60 bg-emerald-500/20 text-emerald-300 ring-1 ring-emerald-500/30"
                  : "border-dashed border-blue-500/40 text-blue-300 hover:bg-blue-500/10",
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
            className="flex-1 rounded-md border border-blue-500/40 bg-blue-500/5 px-3 py-1.5 text-xs text-fg-1 placeholder:text-fg-5 outline-none focus:border-blue-500/60 focus:ring-1 focus:ring-blue-500/30"
          />
          {isSingle && (
            <button
              type="button"
              disabled={!customText.trim()}
              onClick={onSubmitCustom}
              className={clsx(
                "flex items-center gap-1 rounded-md px-3 py-1.5 text-xs font-medium transition-colors",
                customText.trim()
                  ? "bg-emerald-600 text-white hover:bg-emerald-500"
                  : "bg-surface/50 text-fg-5 cursor-not-allowed",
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
        "my-1 overflow-hidden rounded-md border bg-term/70",
        active ? (blacklistRule ? "border-amber-500/60" : "border-blue-500/40") : "border-line",
      )}
    >
      <div className="flex items-center gap-2 px-3 py-1.5 font-mono text-xs">
        <MessageCircleQuestion
          className={clsx(
            "h-3.5 w-3.5 shrink-0",
            active ? (blacklistRule ? "text-amber-400" : "text-blue-400") : "text-fg-4",
          )}
        />
        <span
          className={clsx("font-medium", active ? (blacklistRule ? "text-amber-300" : "text-blue-300") : "text-fg-3")}
        >
          {statusLabel}
        </span>
        {!isSingle && active && (
          <span className="text-fg-5">
            ({answeredCount}/{questions.length})
          </span>
        )}
        {active && !isPermission && !isAskQuestion && (
          <button
            type="button"
            onClick={handleDismiss}
            className="ml-auto flex items-center gap-1 rounded px-1.5 py-0.5 text-fg-5 transition-colors hover:bg-red-500/10 hover:text-red-400"
          >
            <X className="h-3 w-3" />
            <span>取消</span>
          </button>
        )}
      </div>

      <div className="border-t border-line px-4 py-3 space-y-3">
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
                "flex items-center gap-1.5 rounded-md px-4 py-1.5 text-xs font-medium transition-colors",
                allAnswered
                  ? "bg-emerald-600 text-white hover:bg-emerald-500"
                  : "bg-surface/50 text-fg-5 cursor-not-allowed",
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
