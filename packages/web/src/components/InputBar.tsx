import clsx from "clsx"
import { ArrowUp } from "lucide-react"
import {
  type KeyboardEvent,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { useInputHistory } from "../hooks/use-input-history"
import { useVoiceInput } from "../hooks/use-voice-input"
import type { Message, ModelInfo, PromptFile, RuntimeCapabilities, Session, SessionConfig } from "../lib/api-client"
import { ApiError, getSessionConfig, getSettings, listModels, setSessionConfig } from "../lib/api-client"
import { classifyPart, getQuestions, isQuestionPendingInMessages } from "../lib/message-parts"
import { formatReviewCommentsPrompt } from "../lib/review-comments"
import { getConfigControls } from "../lib/session-config"
import { useDraftStore } from "../stores/draft-store"
import { useRepoStore } from "../stores/repo-store"
import { EMPTY_REVIEW_COMMENTS, useReviewCommentStore } from "../stores/review-comment-store"
import { EMPTY_MESSAGES, useSessionStore } from "../stores/session-store"
import { useToastStore } from "../stores/toast-store"
import { AttachButton, AttachmentStrip, shouldFoldText, useAttachments } from "./Attachments"
import { ReviewCommentTray } from "./ReviewCommentTray"
import { VoiceButton } from "./VoiceButton"
import { VoiceOverlay, VoiceStatusBar } from "./VoiceOverlay"

const MAX_HEIGHT_PX = 200

function useHasPendingQuestion(sessionId: string | null | undefined, messagesOverride?: readonly Message[]): boolean {
  return useSessionStore((state) => {
    const id = sessionId ?? state.activeSessionId
    const msgs = messagesOverride ?? (id ? (state.messages[id] ?? EMPTY_MESSAGES) : EMPTY_MESSAGES)
    for (let i = msgs.length - 1; i >= 0; i--) {
      const parts = msgs[i].parts
      if (!parts) continue
      for (const part of parts) {
        if (classifyPart(part) === "tool" && isQuestionPendingInMessages(msgs, i, part)) return true
      }
    }
    return false
  })
}

function useHasPendingPermission(sessionId: string | null | undefined, messagesOverride?: readonly Message[]): boolean {
  return useSessionStore((state) => {
    const id = sessionId ?? state.activeSessionId
    const msgs = messagesOverride ?? (id ? (state.messages[id] ?? EMPTY_MESSAGES) : EMPTY_MESSAGES)
    for (let i = msgs.length - 1; i >= 0; i--) {
      const parts = msgs[i].parts
      if (!parts) continue
      for (const part of parts) {
        if (classifyPart(part) !== "tool" || !isQuestionPendingInMessages(msgs, i, part)) continue
        const questions = getQuestions(part)
        if (questions?.some((question) => question.header === "Permission")) return true
      }
    }
    return false
  })
}

export interface InputBarProps {
  capabilities?: RuntimeCapabilities
  /** Optional cross-repo overrides (e.g. Inbox triage view). Defaults to active repo/session stores. */
  repoId?: string | null
  sessionId?: string | null
  session?: Session | null
  messages?: readonly Message[]
  status?: string
  /** Enables paragraph review comment tray & batch sending (Inbox decision view only). */
  enableParagraphComments?: boolean
  /** Message ID currently displayed for paragraph comments; drafts are strictly scoped to this message. */
  annotationMessageId?: string | null
  onSend?: (content: string, opts?: { model?: string; variant?: string; files?: PromptFile[] }) => Promise<boolean>
  textareaRef?: RefObject<HTMLTextAreaElement | null>
}

export function InputBar({
  capabilities,
  repoId: repoIdProp,
  sessionId: sessionIdProp,
  session: sessionProp,
  messages: messagesProp,
  status: statusProp,
  enableParagraphComments = false,
  annotationMessageId = null,
  onSend,
  textareaRef: externalTextareaRef,
}: InputBarProps) {
  const [value, setValue] = useState("")
  const [pinnedModels, setPinnedModels] = useState<ModelInfo[]>([])
  const [quickInputs, setQuickInputs] = useState<Array<{ label: string; text: string; autoSend?: boolean }>>([])
  const internalTextareaRef = useRef<HTMLTextAreaElement>(null)
  const textareaRef = externalTextareaRef ?? internalTextareaRef

  const storeSessionId = useSessionStore((state) => state.activeSessionId)
  const storeRepoId = useRepoStore((state) => state.activeRepoId)
  const storeSession = useSessionStore((state) =>
    state.sessions.find((session) => session.id === state.activeSessionId),
  )
  const activeSessionId = sessionIdProp !== undefined ? sessionIdProp : storeSessionId
  const activeRepoId = repoIdProp !== undefined ? repoIdProp : storeRepoId
  const activeSession = sessionProp !== undefined ? (sessionProp ?? undefined) : storeSession
  const usesSessionConfig =
    capabilities?.sessionConfig ??
    (activeSession?.runtimeType === "antigravity" ||
      activeSession?.runtimeType === "codex" ||
      activeSession?.runtimeType === "claude-code")
  const attachmentsSupported = capabilities?.attachments !== false
  const queueingSupported = capabilities?.queueing !== false
  const [sessionConfig, setLoadedSessionConfig] = useState<SessionConfig | null>(null)
  const [configError, setConfigError] = useState<string | null>(null)
  const [configLoading, setConfigLoading] = useState(false)
  const [configSaving, setConfigSaving] = useState(false)
  const [queuedConfig, setQueuedConfig] = useState<Record<string, string>>({})
  const selectedModel = useSessionStore((state) => {
    const id = activeSessionId
    return id ? (state.sessionModels[id] ?? "") : ""
  })
  const selectedVariant = useSessionStore((state) => {
    const id = activeSessionId
    return id ? (state.sessionVariants[id] ?? "") : ""
  })
  const setSessionModel = useSessionStore((state) => state.setSessionModel)
  const setSessionVariant = useSessionStore((state) => state.setSessionVariant)
  const storeStatus = useSessionStore((state) => {
    const id = activeSessionId
    return id ? state.sessionStatuses[id] : undefined
  })
  const status = statusProp !== undefined ? statusProp : storeStatus
  const sendMessage = useSessionStore((state) => state.sendMessage)
  const setDraft = useDraftStore((s) => s.setDraft)
  const clearDraft = useDraftStore((s) => s.clearDraft)
  const sessionReviewComments = useReviewCommentStore((s) =>
    activeSessionId ? (s.commentsBySession[activeSessionId] ?? EMPTY_REVIEW_COMMENTS) : EMPTY_REVIEW_COMMENTS,
  )
  const markMessageDraftsSent = useReviewCommentStore((s) => s.markMessageDraftsSent)
  const pendingReviewComments = useMemo(() => {
    if (!enableParagraphComments || !annotationMessageId) return EMPTY_REVIEW_COMMENTS
    return sessionReviewComments.filter((item) => item.messageId === annotationMessageId && item.status === "draft")
  }, [enableParagraphComments, annotationMessageId, sessionReviewComments])
  const hasPendingReviewComments = pendingReviewComments.length > 0
  const hasPendingQuestion = useHasPendingQuestion(activeSessionId, messagesProp)
  const hasPendingPermission = useHasPendingPermission(activeSessionId, messagesProp)

  const dispatchMessage = useCallback(
    async (content: string, model?: string, variant?: string, files?: PromptFile[]): Promise<boolean> => {
      if (onSend) {
        return onSend(content, { model, variant, files })
      }
      if (!activeRepoId) return false
      return sendMessage(activeRepoId, content, model, variant, files)
    },
    [onSend, activeRepoId, sendMessage],
  )

  const loadConfig = useCallback(async () => {
    if (!activeRepoId || !activeSessionId || !usesSessionConfig || !capabilities?.models) {
      setLoadedSessionConfig(null)
      return
    }
    setConfigLoading(true)
    try {
      const cfg = await getSessionConfig(activeRepoId, activeSessionId)
      setLoadedSessionConfig(cfg)
      if (cfg.configRestoreWarnings && cfg.configRestoreWarnings.length > 0) {
        const summary = cfg.configRestoreWarnings
          .map((w) => `${w.configId}(期望 ${w.desired}${w.actual ? `，当前 ${w.actual}` : ""})`)
          .join("、")
        setConfigError(`会话恢复后部分配置未能自动还原：${summary}`)
      } else {
        setConfigError(null)
      }
    } catch (error) {
      setLoadedSessionConfig(null)
      setConfigError(error instanceof Error ? error.message : "加载会话配置失败")
    } finally {
      setConfigLoading(false)
    }
  }, [activeRepoId, activeSessionId, usesSessionConfig, capabilities?.models])

  useEffect(() => {
    setQueuedConfig({})
    void loadConfig()
  }, [loadConfig])

  // Refresh unloaded session config once the session transitions into an active
  // or idle state so live ACP option catalogs replace any unloaded fallback.
  const prevStatusRef = useRef<string | undefined>(undefined)
  useEffect(() => {
    const prev = prevStatusRef.current
    prevStatusRef.current = status
    if (sessionConfig?.loaded === false && prev === "busy" && status !== "busy") {
      void loadConfig()
    }
  }, [sessionConfig?.loaded, status, loadConfig])

  // Keep sessionConfig controls synchronized when SSE delivers server-side
  // model, thought_level, or mode updates (e.g. current_mode_update).
  const liveModelId = activeSession?.model?.modelID
  const liveVariant = activeSession?.model?.variant
  const liveMode = activeSession?.mode
  useEffect(() => {
    if (!usesSessionConfig) return
    setLoadedSessionConfig((prev) => {
      if (!prev) return prev
      let changed = false
      const nextOptions = prev.configOptions.map((item) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return item
        const entry = item as Record<string, unknown>
        const id = typeof entry.id === "string" ? entry.id : ""
        if (id === "model" && liveModelId && entry.currentValue !== liveModelId) {
          changed = true
          return { ...entry, currentValue: liveModelId }
        }
        if (id === "thought_level" && liveVariant && entry.currentValue !== liveVariant) {
          changed = true
          return { ...entry, currentValue: liveVariant }
        }
        if (id === "mode" && liveMode && entry.currentValue !== liveMode) {
          changed = true
          return { ...entry, currentValue: liveMode }
        }
        return item
      })
      return changed ? { ...prev, configOptions: nextOptions } : prev
    })
  }, [usesSessionConfig, liveModelId, liveVariant, liveMode])

  const turnBusy = status === "busy"
  const configControls = sessionConfig ? getConfigControls(sessionConfig) : []
  const saveConfig = useCallback(
    async (configId: string, nextValue: string) => {
      if (!activeRepoId || !activeSessionId) return
      const immediateBypass = configId === "mode" && nextValue === "bypass"
      if (turnBusy && !immediateBypass) {
        setConfigError(null)
        setQueuedConfig((prev) => ({ ...prev, [configId]: nextValue }))
        return
      }
      setConfigSaving(true)
      setConfigError(null)
      try {
        await setSessionConfig(activeRepoId, activeSessionId, configId, nextValue)
        if (immediateBypass) {
          setQueuedConfig((prev) => {
            if (!("mode" in prev)) return prev
            const next = { ...prev }
            delete next.mode
            return next
          })
        }
        await loadConfig()
      } catch (error) {
        if (error instanceof ApiError && error.status === 409) {
          setQueuedConfig((prev) => ({ ...prev, [configId]: nextValue }))
          setConfigError(null)
          return
        }
        const message = error instanceof Error ? error.message : "更新会话配置失败"
        await loadConfig()
        setConfigError(message)
      } finally {
        setConfigSaving(false)
      }
    },
    [activeRepoId, activeSessionId, turnBusy, loadConfig],
  )

  const sessionKeyRef = useRef("")
  sessionKeyRef.current = `${activeRepoId ?? ""}:${activeSessionId ?? ""}`
  const flushingQueueRef = useRef(false)

  useEffect(() => {
    return () => {
      sessionKeyRef.current = ""
    }
  }, [])

  useEffect(() => {
    const entries = Object.entries(queuedConfig)
    if (
      turnBusy ||
      configSaving ||
      flushingQueueRef.current ||
      entries.length === 0 ||
      !activeRepoId ||
      !activeSessionId
    ) {
      return
    }
    const expectedKey = `${activeRepoId}:${activeSessionId}`
    flushingQueueRef.current = true
    setQueuedConfig({})
    setConfigSaving(true)
    setConfigError(null)
    void (async () => {
      try {
        for (const [configId, nextValue] of entries) {
          if (sessionKeyRef.current !== expectedKey) return
          await setSessionConfig(activeRepoId, activeSessionId, configId, nextValue)
        }
        if (sessionKeyRef.current === expectedKey) await loadConfig()
      } catch (error) {
        if (sessionKeyRef.current !== expectedKey) return
        if (error instanceof ApiError && error.status === 409) {
          setQueuedConfig((prev) => ({ ...Object.fromEntries(entries), ...prev }))
          return
        }
        const message = error instanceof Error ? error.message : "更新会话配置失败"
        await loadConfig()
        setConfigError(message)
      } finally {
        flushingQueueRef.current = false
        if (sessionKeyRef.current === expectedKey) setConfigSaving(false)
      }
    })()
  }, [turnBusy, configSaving, queuedConfig, activeRepoId, activeSessionId, loadConfig])

  const handleHistoryChange = useCallback(
    (nextValue: string) => {
      setValue(nextValue)
      if (activeSessionId) setDraft(activeSessionId, nextValue)
    },
    [activeSessionId, setDraft],
  )

  const inputHistory = useInputHistory({
    value,
    onChange: handleHistoryChange,
    textareaRef,
    resetKey: activeSessionId,
  })

  const handleVoiceSubmit = useCallback(
    async (text: string) => {
      if (!activeRepoId) return false
      const ok = await dispatchMessage(text, selectedModel || undefined, selectedVariant || undefined)
      if (!ok) return false
      inputHistory.record(text)
    },
    [activeRepoId, dispatchMessage, inputHistory, selectedModel, selectedVariant],
  )

  const voice = useVoiceInput(handleVoiceSubmit)

  useEffect(() => {
    if (!activeRepoId) {
      setPinnedModels([])
      return
    }
    let cancelled = false
    void (async () => {
      try {
        if (!capabilities?.models || usesSessionConfig) {
          setPinnedModels([])
          return
        }
        const [settings, models] = await Promise.all([getSettings(), listModels(activeRepoId)])
        if (cancelled) return
        const raw = settings.pinned_models
        const pinnedIds: string[] = raw ? JSON.parse(raw) : []
        const filtered = pinnedIds.length > 0 ? models.filter((m) => pinnedIds.includes(m.id)) : models
        setPinnedModels(filtered.length > 0 ? filtered : models)
      } catch {
        if (!cancelled) setPinnedModels([])
      }
    })()
    return () => {
      cancelled = true
    }
  }, [activeRepoId, capabilities?.models, usesSessionConfig])

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const s = await getSettings()
        if (cancelled) return
        const raw = s.quick_inputs
        if (raw) {
          try {
            setQuickInputs(JSON.parse(raw))
          } catch {
            /* ignore bad JSON */
          }
        } else {
          setQuickInputs([{ label: "继续", text: "继续", autoSend: true }])
        }
      } catch {
        /* ignore */
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  const busy = status === "busy" && !hasPendingQuestion
  const disabled = !activeSessionId
  const busyBlocked = busy && !queueingSupported

  useLayoutEffect(() => {
    const element = textareaRef.current
    if (!element) {
      return
    }
    element.style.height = "auto"
    element.style.height = `${Math.min(element.scrollHeight, MAX_HEIGHT_PX)}px`
  }, [value])

  // Unknown model (default / unpinned) stays permissive; only a hard false blocks
  const imagesAllowed =
    attachmentsSupported && pinnedModels.find((m) => m.id === selectedModel)?.supportsImage !== false
  const {
    attachments,
    foldedTexts,
    promptFiles,
    error: attachError,
    addFiles,
    onPaste: imageOnPaste,
    addFoldedText,
    expandFoldedTexts,
    remove,
    removeFoldedText,
    clear,
  } = useAttachments(imagesAllowed)

  useEffect(() => {
    setValue(activeSessionId ? (useDraftStore.getState().drafts[activeSessionId] ?? "") : "")
    clear()
    voice.stt.stop()
  }, [activeSessionId, clear, voice.stt.stop])

  const handlePaste = (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(event.clipboardData.files)
    if (files.length > 0 && attachmentsSupported) {
      imageOnPaste(event)
      return
    }

    const text = event.clipboardData.getData("text/plain")
    if (!text || !shouldFoldText(text)) return

    event.preventDefault()
    const fold = addFoldedText(text)

    const textarea = event.currentTarget
    const start = textarea.selectionStart ?? value.length
    const end = textarea.selectionEnd ?? value.length
    const newValue = value.slice(0, start) + fold.placeholder + value.slice(end)
    setValue(newValue)
    inputHistory.resetNavigation()
    if (activeSessionId) setDraft(activeSessionId, newValue)

    requestAnimationFrame(() => {
      const pos = start + fold.placeholder.length
      textarea.setSelectionRange(pos, pos)
    })
  }

  const handleRemoveFoldedText = (id: string) => {
    const fold = foldedTexts.find((f) => f._id === id)
    if (fold) {
      const newValue = value.replace(fold.placeholder, "")
      setValue(newValue)
      inputHistory.resetNavigation()
      if (activeSessionId) setDraft(activeSessionId, newValue)
    }
    removeFoldedText(id)
  }

  const submit = async () => {
    const expandedInput = expandFoldedTexts(value.trim())
    if (
      disabled ||
      busyBlocked ||
      hasPendingPermission ||
      (!expandedInput && attachments.length === 0 && !hasPendingReviewComments)
    ) {
      return
    }
    const content = hasPendingReviewComments
      ? formatReviewCommentsPrompt(pendingReviewComments, expandedInput)
      : expandedInput
    const ok = await dispatchMessage(
      content,
      selectedModel || undefined,
      selectedVariant || undefined,
      attachmentsSupported && promptFiles.length > 0 ? promptFiles : undefined,
    )
    if (ok) {
      if (expandedInput) {
        inputHistory.record(expandedInput)
      } else {
        inputHistory.resetNavigation()
      }
      if (hasPendingReviewComments && activeSessionId && annotationMessageId) {
        markMessageDraftsSent(activeSessionId, annotationMessageId)
      }
      setValue("")
      clear()
      if (activeSessionId) clearDraft(activeSessionId)
    }
  }

  const handleInsertReviewComments = (formattedPrompt: string) => {
    const nextValue = value.trim() ? `${formattedPrompt}\n\n---\n**补充说明**：\n${value.trim()}` : formattedPrompt
    setValue(nextValue)
    inputHistory.resetNavigation()
    if (activeSessionId) setDraft(activeSessionId, nextValue)
    useToastStore.getState().addToast("已将批注汇总填入输入框", "info")
    requestAnimationFrame(() => textareaRef.current?.focus())
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (inputHistory.handleKeyDown(event)) return
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault()
      submit()
    }
  }

  const placeholder = !activeSessionId
    ? "select or start a run"
    : hasPendingPermission
      ? "请在上方 Permission 中选择允许或拒绝"
      : hasPendingQuestion
        ? "输入回复，或点击上方选项…"
        : busy
          ? queueingSupported
            ? "输入消息将排队等待处理…"
            : "当前任务正在运行，请等待完成或点击停止…"
          : hasPendingReviewComments
            ? `可补充总体说明，或直接发送已批注的 ${pendingReviewComments.length} 处内容…`
            : "enter a command…"

  const promptColor = !activeSessionId
    ? "text-fg-5"
    : busy
      ? "text-warn fs-blink"
      : hasPendingQuestion
        ? "text-accent"
        : "text-success"

  return (
    <div data-guide="run-input-bar" className="relative border-t border-line bg-base/80 px-4 py-3.5 backdrop-blur-sm">
      <VoiceOverlay
        phase={voice.stt.phase}
        transcript={voice.stt.transcript}
        interimTranscript={voice.stt.interimTranscript}
        editText={voice.editText}
        onEditTextChange={voice.setEditText}
        onTextareaKeyDown={voice.handleTextareaKeyDown}
        textareaRef={voice.textareaRef}
        wrapperClassName="fs-glass absolute bottom-full left-0 right-0 z-20 border-t border-line"
      />

      {enableParagraphComments && activeSessionId && (
        <ReviewCommentTray
          sessionId={activeSessionId}
          activeMessageId={annotationMessageId}
          sendDisabled={disabled || busyBlocked || hasPendingPermission}
          onSendComments={() => void submit()}
          onInsertIntoInput={handleInsertReviewComments}
          className="mx-auto max-w-4xl"
        />
      )}

      <AttachmentStrip
        attachments={attachments}
        foldedTexts={foldedTexts}
        error={attachError}
        onRemove={remove}
        onRemoveFoldedText={handleRemoveFoldedText}
        className="mx-auto max-w-4xl"
      />
      {quickInputs.length > 0 && (
        <div className="mx-auto mb-2 flex max-w-4xl gap-1.5 overflow-x-auto scrollbar-none">
          {quickInputs.map((qi, i) => (
            <button
              key={i}
              type="button"
              disabled={disabled || (qi.autoSend && (busyBlocked || hasPendingPermission))}
              onClick={() => {
                if (qi.autoSend) {
                  if (activeRepoId)
                    void dispatchMessage(qi.text, selectedModel || undefined, selectedVariant || undefined)
                } else {
                  setValue(qi.text)
                  inputHistory.resetNavigation()
                  if (activeSessionId) setDraft(activeSessionId, qi.text)
                  textareaRef.current?.focus()
                }
              }}
              className="shrink-0 rounded-full border border-line bg-surface px-3 py-1 text-xs font-medium text-fg-3 shadow-2xs transition-all duration-150 hover:border-line-hard hover:bg-elevated hover:text-fg active:scale-[0.98] disabled:opacity-40"
            >
              {qi.label}
            </button>
          ))}
        </div>
      )}
      <div
        className={clsx(
          "mx-auto flex max-w-4xl items-start gap-2 rounded-xl border bg-surface/90 px-3.5 py-2.5 shadow-xs transition-all duration-150",
          disabled
            ? "border-line opacity-70"
            : "border-line hover:border-line-hard focus-within:border-blue-500/65 focus-within:bg-base focus-within:ring-2 focus-within:ring-blue-500/15",
        )}
      >
        <span className={clsx("select-none pt-px font-mono text-sm leading-6", promptColor)}>❯</span>
        <textarea
          ref={textareaRef}
          rows={2}
          value={value}
          disabled={disabled}
          onChange={(event) => {
            const v = event.target.value
            setValue(v)
            inputHistory.resetNavigation()
            if (activeSessionId) setDraft(activeSessionId, v)
          }}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          placeholder={placeholder}
          className="flex-1 resize-none bg-transparent text-sm leading-6 text-fg placeholder:text-fg-5 focus:outline-none disabled:cursor-not-allowed"
        />
        {attachmentsSupported && (
          <AttachButton onFiles={(files) => void addFiles(files)} disabled={disabled} allowed={imagesAllowed} />
        )}
        <VoiceButton
          isListening={voice.stt.isListening}
          disabled={disabled}
          onStart={voice.stt.start}
          onStop={() => void voice.stt.stop()}
        />
        <button
          type="button"
          onClick={submit}
          disabled={
            disabled ||
            busyBlocked ||
            hasPendingPermission ||
            (value.trim().length === 0 &&
              attachments.length === 0 &&
              foldedTexts.length === 0 &&
              !hasPendingReviewComments)
          }
          aria-label="Send message"
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-blue-600 text-white shadow-xs transition-all duration-150 hover:bg-blue-500 active:scale-95 disabled:cursor-not-allowed disabled:bg-elevated disabled:text-fg-5 disabled:shadow-none"
        >
          <ArrowUp className="h-4 w-4" strokeWidth={2.5} />
        </button>
      </div>

      {usesSessionConfig && capabilities?.models && (
        <div className="mx-auto mt-2 flex max-w-4xl min-w-0 flex-wrap items-center gap-2">
          {configLoading && <span className="text-[11px] text-fg-4">正在读取模型与模式…</span>}
          {configControls.map((control) => {
            const effectiveValue =
              control.configId && queuedConfig[control.configId] !== undefined
                ? queuedConfig[control.configId]
                : control.value
            return (
              <div key={control.id} className="flex min-w-0 max-w-full items-center gap-1.5 text-[11px] text-fg-4">
                <span className="shrink-0">{control.label}</span>
                {control.options.length > 0 && control.configId ? (
                  <select
                    aria-label={control.label}
                    value={effectiveValue}
                    disabled={configSaving || configLoading}
                    onChange={(event) => {
                      if (control.configId) void saveConfig(control.configId, event.target.value)
                    }}
                    className="fs-input min-w-0 max-w-full px-2 py-0.5 text-[11px] text-fg-2 disabled:opacity-50"
                  >
                    {effectiveValue && !control.options.some((option) => option.value === effectiveValue) && (
                      <option value={effectiveValue}>{effectiveValue}</option>
                    )}
                    {control.options.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                ) : (
                  <span className="max-w-48 truncate rounded-md bg-surface px-2 py-0.5 text-fg-3">
                    {effectiveValue || "当前值不可用"}
                  </span>
                )}
              </div>
            )
          })}
          {Object.keys(queuedConfig).length > 0 && (
            <span className="rounded-full bg-amber-500/12 px-2 py-0.5 text-[10px] font-medium text-warn">
              本轮结束后自动生效
            </span>
          )}
          {configError && (
            <span role="alert" className="basis-full text-[11px] text-danger">
              {configError}
            </span>
          )}
        </div>
      )}

      {voice.stt.phase === "idle" ? (
        <div className="mx-auto mt-1.5 flex max-w-4xl items-center gap-3 pl-1">
          {voice.stt.error && <span className="font-mono text-[10px] text-danger">{voice.stt.error}</span>}
          <span className="font-mono text-[10px] text-fg-5">⏎ 发送 · shift+⏎ 换行 · {inputHistory.shortcutHint}</span>
          <div className="ml-auto flex min-w-0 shrink items-center gap-1.5">
            {!usesSessionConfig && (
              <select
                value={selectedVariant}
                onChange={(e) => {
                  if (activeSessionId) setSessionVariant(activeSessionId, e.target.value)
                }}
                className="fs-input w-18 min-w-0 px-1.5 py-0.5 font-mono text-[11px] text-fg-3"
              >
                <option value="">默认</option>
                <option value="max">max</option>
                <option value="high">high</option>
              </select>
            )}
            {capabilities?.models && !usesSessionConfig && pinnedModels.length > 0 && (
              <select
                value={selectedModel}
                onChange={(e) => {
                  if (activeSessionId) setSessionModel(activeSessionId, e.target.value)
                }}
                className="fs-input w-28 min-w-0 px-1.5 py-0.5 font-mono text-[11px] text-fg-3"
              >
                <option value="">默认模型</option>
                {pinnedModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name || m.id}
                  </option>
                ))}
              </select>
            )}
          </div>
        </div>
      ) : (
        <VoiceStatusBar
          phase={voice.stt.phase}
          volumeLevel={voice.stt.volumeLevel}
          elapsed={voice.elapsed}
          editText={voice.editText}
          error={voice.stt.error}
          onCancel={voice.cancel}
          onConfirm={() => void voice.confirm()}
          className="mx-auto mt-1.5 flex max-w-4xl items-center gap-3 pl-5"
        />
      )}
    </div>
  )
}
