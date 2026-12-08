import clsx from "clsx"
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUp,
  Check,
  ChevronDown,
  Menu,
  PanelRight,
  Plus,
  RotateCcw,
  Square,
  X,
} from "lucide-react"
import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import ReactMarkdown from "react-markdown"
import { useNavigate, useSearchParams } from "react-router-dom"
import remarkGfm from "remark-gfm"
import { useVoiceInput } from "../hooks/use-voice-input"
import type {
  Message as ApiMessage,
  ModelInfo,
  RuntimeCapabilities,
  RuntimeInfo,
  Session,
  SessionConfig,
  SessionLinks,
} from "../lib/api-client"
import { getDefaultSessionConfig, listModels } from "../lib/api-client"
import { agentAvatar, HIGHLIGHT_DURATION_MS } from "../lib/constants"
import { resolveCapabilities } from "../lib/runtime-capabilities"
import { getConfigControls } from "../lib/session-config"
import { orchestrator } from "../lib/session-orchestrator"
import { useCustomAgentStore } from "../stores/custom-agent-store"
import { useIssueStore } from "../stores/issue-store"
import { type RunViewMode, useLayoutStore } from "../stores/layout-store"
import { selectActiveRepoName, useRepoStore } from "../stores/repo-store"
import { EMPTY_MESSAGES, EMPTY_QUEUE, EMPTY_TODOS, useSessionStore } from "../stores/session-store"
import { AttachButton, AttachmentStrip, shouldFoldText, useAttachments } from "./Attachments"
import { ExecutionBlock } from "./ExecutionBlock"
import { InputBar } from "./InputBar"
import { SessionDecisionView } from "./SessionDecisionView"
import { TodoProgressCompact } from "./TodoProgress"
import { VoiceButton } from "./VoiceButton"
import { VoiceOverlay, VoiceStatusBar } from "./VoiceOverlay"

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

function StatusBadge({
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
          "flex items-center gap-1.5 rounded border border-line px-2 py-0.5 font-mono text-xs",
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
          "flex items-center gap-1.5 rounded border border-line px-2 py-0.5 font-mono text-xs",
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
      className={clsx("flex items-center gap-1.5 rounded border border-line px-2 py-0.5 font-mono text-xs", meta.color)}
      title={status === "error" && reason ? reason : undefined}
    >
      <span className={clsx("leading-none", meta.spin && "fs-spin")}>{meta.glyph}</span>
      <span>{meta.label}</span>
    </span>
  )
}

const DEFAULT_CONTEXT_LIMIT = 1_000_000

import { formatCost, formatTokens } from "../lib/format"

function getLastAssistantTokens(messages: readonly ApiMessage[]) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.role === "assistant" && m.tokens) {
      const t = m.tokens
      if (t.cache && (t.cache.read > 0 || t.cache.write > 0)) return t
      if (t.input > 0 || t.output > 0) return t
    }
  }
  return null
}

function ContextInfo({
  session,
  messages,
  contextLimit,
  costTracking,
}: {
  session: Session | null
  messages: readonly ApiMessage[]
  contextLimit: number
  costTracking?: boolean
}) {
  const sessionTokens =
    session?.tokens && (session.tokens.input > 0 || session.tokens.output > 0 || (session.tokens.cache?.read ?? 0) > 0)
      ? session.tokens
      : null
  const lastTokens = getLastAssistantTokens(messages) ?? sessionTokens
  const showCost =
    costTracking !== false && typeof session?.cost === "number" && (session.cost > 0 || lastTokens !== null)
  const cost = session?.cost ?? 0
  if (!lastTokens && !showCost) return null

  const contextLength = lastTokens
    ? lastTokens.input + (lastTokens.cache?.read ?? 0) + (lastTokens.cache?.write ?? 0)
    : 0
  const percentage = contextLength > 0 ? Math.min(Math.round((contextLength / contextLimit) * 100), 999) : 0

  const percentColor = percentage >= 80 ? "text-red-400" : percentage >= 50 ? "text-amber-400" : "text-fg-5"

  return (
    <div className="flex items-center gap-2 font-mono text-[11px] text-fg-5">
      {contextLength > 0 && (
        <>
          <span title={`当前上下文 = cache_read + cache_write + input (最近一次请求)`}>
            {formatTokens(contextLength)}
          </span>
          <span className="text-fg-6">·</span>
          <span className={percentColor} title={`上下文占比 (${formatTokens(contextLimit)} 窗口)`}>
            {percentage}%
          </span>
          {showCost && <span className="text-fg-6">·</span>}
        </>
      )}
      {showCost && <span title="会话累计费用">{formatCost(cost)}</span>}
    </div>
  )
}

const MAX_NEW_HEIGHT_PX = 144
const STICK_TO_BOTTOM_THRESHOLD_PX = 64

const RUNTIME_SWITCH_OPTIONS: Array<{ id: string; shortLabel: string; label: string }> = [
  { id: "opencode", shortLabel: "OC", label: "OpenCode" },
  { id: "antigravity", shortLabel: "AGY", label: "Antigravity" },
]

function runtimeShortTag(runtimeType: string | null | undefined): string | null {
  if (runtimeType === "antigravity") return "AGY"
  if (runtimeType === "opencode") return "OC"
  if (runtimeType === "claude-code") return "CC"
  return null
}

function NewSessionInput({
  onToggleSidebar,
  capabilities,
  runtimes = [],
}: {
  onToggleSidebar?: () => void
  capabilities?: RuntimeCapabilities
  runtimes?: RuntimeInfo[]
}) {
  const [draft, setDraft] = useState("")
  const [submitting, setSubmitting] = useState(false)
  const [customAgentId, setCustomAgentId] = useState("")
  const [runtimeOverride, setRuntimeOverride] = useState<string | null>(null)
  const [selectedVariant, setSelectedVariant] = useState("")
  const [issueId, setIssueId] = useState("")
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const [models, setModels] = useState<ModelInfo[]>([])
  const [defaultConfig, setDefaultConfig] = useState<SessionConfig | null>(null)
  const [defaultConfigLoading, setDefaultConfigLoading] = useState(false)
  const [configOverrides, setConfigOverrides] = useState<Record<string, string>>({})
  const createSession = useSessionStore((state) => state.createSession)
  const sendError = useSessionStore((state) => state.sendError)
  const activeRepoId = useRepoStore((state) => state.activeRepoId)
  const activeRepo = useRepoStore((state) => state.repos.find((r) => r.id === state.activeRepoId))
  const customAgents = useCustomAgentStore((state) => state.agents)
  const visibleAgents = customAgents.filter((a) => a.isSystem < 2)
  const selectedAgent = visibleAgents.find((a) => a.id === customAgentId)
  const effectiveRuntime = runtimeOverride ?? selectedAgent?.runtimeType ?? activeRepo?.runtimeType ?? "opencode"
  const effectiveCapabilities = resolveCapabilities(effectiveRuntime, activeRepo, runtimes) ?? capabilities
  const usesSessionConfig = effectiveCapabilities?.sessionConfig === true || effectiveRuntime === "antigravity"
  const attachmentsSupported = effectiveCapabilities?.attachments !== false
  const selectedIssueId = useIssueStore((state) => state.selectedIssueId)
  const linkedIssueLabel = useIssueStore((state) => {
    if (!issueId) return null
    const issue = state.issues.find((i) => i.id === issueId)
    return issue ? `#${issue.number} ${issue.title}` : null
  })
  const [searchParams, setSearchParams] = useSearchParams()

  const buildAgentConfigOverrides = useCallback((agent: typeof selectedAgent, runtime: string) => {
    if (!agent || runtime !== "antigravity" || agent.runtimeType !== "antigravity") return {}
    const next: Record<string, string> = {}
    if (agent.model?.trim()) next.model = agent.model.trim()
    if (agent.variant?.trim()) next.thought_level = agent.variant.trim()
    if (agent.mode?.trim()) next.mode = agent.mode.trim()
    return next
  }, [])

  const selectCustomAgent = useCallback(
    (agentId: string) => {
      setCustomAgentId(agentId)
      setRuntimeOverride(null)
      const picked = visibleAgents.find((a) => a.id === agentId)
      const nextRuntime = picked?.runtimeType ?? activeRepo?.runtimeType ?? "opencode"
      setConfigOverrides(buildAgentConfigOverrides(picked, nextRuntime))
    },
    [visibleAgents, activeRepo?.runtimeType, buildAgentConfigOverrides],
  )

  useEffect(() => {
    setRuntimeOverride(null)
  }, [activeRepoId])

  useEffect(() => {
    if (visibleAgents.length > 0 && !customAgentId) {
      setCustomAgentId(visibleAgents[0].id)
    }
  }, [visibleAgents, customAgentId])

  useEffect(() => {
    if (!activeRepoId || !effectiveCapabilities?.models || usesSessionConfig) {
      setModels([])
      return
    }
    let cancelled = false
    void listModels(activeRepoId)
      .then((m) => {
        if (!cancelled) setModels(m)
      })
      .catch(() => {
        if (!cancelled) setModels([])
      })
    return () => {
      cancelled = true
    }
  }, [activeRepoId, effectiveCapabilities?.models, usesSessionConfig])

  useEffect(() => {
    if (!activeRepoId || !usesSessionConfig) {
      setDefaultConfig(null)
      setDefaultConfigLoading(false)
      setConfigOverrides({})
      return
    }
    let cancelled = false
    setDefaultConfigLoading(true)
    void getDefaultSessionConfig(activeRepoId, effectiveRuntime)
      .then((cfg) => {
        if (cancelled) return
        setDefaultConfig(cfg.configOptions.length > 0 ? cfg : null)
        setConfigOverrides(buildAgentConfigOverrides(selectedAgent, effectiveRuntime))
      })
      .catch(() => {
        if (!cancelled) setDefaultConfig(null)
      })
      .finally(() => {
        if (!cancelled) setDefaultConfigLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [activeRepoId, usesSessionConfig, effectiveRuntime, selectedAgent, buildAgentConfigOverrides])

  const defaultConfigControls = defaultConfig ? getConfigControls(defaultConfig) : []

  const imagesAllowed = attachmentsSupported && (models.length === 0 || models.some((m) => m.supportsImage !== false))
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
    if (selectedIssueId) {
      setIssueId(selectedIssueId)
      useIssueStore.getState().setSelectedIssue(null)
    }
  }, [selectedIssueId])

  useEffect(() => {
    const paramDraft = searchParams.get("draft")
    if (paramDraft) {
      setDraft(paramDraft)
      setSearchParams({}, { replace: true })
    }
  }, [searchParams, setSearchParams])

  useLayoutEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = "auto"
    el.style.height = `${Math.min(el.scrollHeight, MAX_NEW_HEIGHT_PX)}px`
  }, [draft])

  const selectedAgentDesc = visibleAgents.find((a) => a.id === customAgentId)?.description
  const hasContext = Boolean(issueId)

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
    const start = textarea.selectionStart ?? draft.length
    const end = textarea.selectionEnd ?? draft.length
    const newValue = draft.slice(0, start) + fold.placeholder + draft.slice(end)
    setDraft(newValue)
    requestAnimationFrame(() => {
      const pos = start + fold.placeholder.length
      textarea.setSelectionRange(pos, pos)
    })
  }

  const handleRemoveFoldedText = (id: string) => {
    const fold = foldedTexts.find((f) => f._id === id)
    if (fold) setDraft(draft.replace(fold.placeholder, ""))
    removeFoldedText(id)
  }

  const submit = async () => {
    if (submitting) return
    const text = expandFoldedTexts(draft.trim())
    if (!activeRepoId || (!text && !hasContext && attachments.length === 0)) return
    setSubmitting(true)
    try {
      const initialConfigOptions = usesSessionConfig
        ? Object.entries(configOverrides)
            .filter(([, v]) => v.length > 0)
            .map(([configId, value]) => ({ configId, value }))
        : undefined
      const session = await createSession(
        activeRepoId!,
        text,
        undefined,
        undefined,
        usesSessionConfig ? undefined : selectedVariant || undefined,
        issueId || undefined,
        customAgentId || undefined,
        attachmentsSupported && promptFiles.length > 0 ? promptFiles : undefined,
        initialConfigOptions && initialConfigOptions.length > 0 ? initialConfigOptions : undefined,
        effectiveRuntime,
      )
      if (session) {
        setDraft("")
        clear()
      }
    } finally {
      setSubmitting(false)
    }
  }

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (visibleAgents.length > 1 && event.key === "Tab") {
      event.preventDefault()
      const currentIdx = visibleAgents.findIndex((a) => a.id === customAgentId)
      const nextIdx = event.shiftKey
        ? (currentIdx - 1 + visibleAgents.length) % visibleAgents.length
        : (currentIdx + 1) % visibleAgents.length
      selectCustomAgent(visibleAgents[nextIdx].id)
      return
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault()
      submit()
    }
  }

  const handleVoiceSubmit = useCallback(
    (text: string): undefined => {
      if (!activeRepoId) return undefined
      const initialConfigOptions = usesSessionConfig
        ? Object.entries(configOverrides)
            .filter(([, v]) => v.length > 0)
            .map(([configId, value]) => ({ configId, value }))
        : undefined
      createSession(
        activeRepoId,
        text,
        undefined,
        undefined,
        usesSessionConfig ? undefined : selectedVariant || undefined,
        issueId || undefined,
        customAgentId || undefined,
        undefined,
        initialConfigOptions && initialConfigOptions.length > 0 ? initialConfigOptions : undefined,
        effectiveRuntime,
      )
      return undefined
    },
    [
      activeRepoId,
      createSession,
      issueId,
      customAgentId,
      selectedVariant,
      usesSessionConfig,
      configOverrides,
      effectiveRuntime,
    ],
  )

  const voice = useVoiceInput(handleVoiceSubmit)

  return (
    <div className="relative flex flex-1 flex-col items-center justify-center bg-term">
      <button
        type="button"
        onClick={onToggleSidebar}
        aria-label="Open sidebar"
        className="absolute left-3 top-3 rounded-lg p-2 text-fg-3 hover:bg-elevated md:hidden"
      >
        <Menu className="h-5 w-5" />
      </button>

      <div className="w-full max-w-2xl px-6">
        <div className="mb-8 text-center">
          <div className="font-mono text-2xl text-fg-6">
            <span className="text-emerald-500/60">❯</span>
            <span className="fs-blink text-fg-4"> ▋</span>
          </div>
        </div>

        <AttachmentStrip
          attachments={attachments}
          foldedTexts={foldedTexts}
          error={attachError}
          onRemove={remove}
          onRemoveFoldedText={handleRemoveFoldedText}
        />

        <div
          data-guide="run-new-input"
          className={clsx(
            "relative rounded-xl border bg-base/80 shadow-sm transition-colors",
            "border-line focus-within:border-fg-5",
          )}
        >
          <VoiceOverlay
            phase={voice.stt.phase}
            transcript={voice.stt.transcript}
            interimTranscript={voice.stt.interimTranscript}
            editText={voice.editText}
            onEditTextChange={voice.setEditText}
            onTextareaKeyDown={voice.handleTextareaKeyDown}
            textareaRef={voice.textareaRef}
            wrapperClassName="absolute bottom-full left-0 right-0 z-20 mb-2 overflow-hidden rounded-xl border border-line bg-surface/95 backdrop-blur-sm"
          />

          {visibleAgents.length > 0 && (
            <>
              <div className="flex items-center gap-1.5 overflow-x-auto px-4 pt-3 pb-1 scrollbar-none">
                {visibleAgents.map((a) => {
                  const avatar = agentAvatar(a.name)
                  const tag = runtimeShortTag(a.runtimeType)
                  return (
                    <button
                      key={a.id}
                      type="button"
                      aria-label={`选择代理 ${a.name}`}
                      aria-pressed={customAgentId === a.id}
                      onClick={() => selectCustomAgent(a.id)}
                      className={clsx(
                        "flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium transition-colors",
                        customAgentId === a.id
                          ? "bg-blue-500/15 text-blue-400 ring-1 ring-inset ring-blue-500/30"
                          : "text-fg-4 hover:bg-elevated hover:text-fg-3",
                      )}
                    >
                      <span
                        className={clsx(
                          "inline-flex h-4 w-4 items-center justify-center rounded-full text-[10px] font-bold",
                          avatar.bg,
                          avatar.text,
                        )}
                      >
                        {avatar.initial}
                      </span>
                      {a.name}
                      {tag && (
                        <span
                          className={clsx(
                            "rounded px-1 py-px font-mono text-[9px] leading-tight",
                            a.runtimeType === "antigravity"
                              ? "bg-emerald-500/15 text-emerald-400"
                              : a.runtimeType === "claude-code"
                                ? "bg-purple-500/15 text-purple-400"
                                : "bg-blue-500/15 text-blue-400",
                          )}
                        >
                          {tag}
                        </span>
                      )}
                    </button>
                  )
                })}
                {visibleAgents.length > 1 && (
                  <span className="hidden shrink-0 ml-auto font-mono text-[10px] text-fg-6 md:inline">Tab 切换</span>
                )}
              </div>
              {selectedAgentDesc && (
                <p className="px-4 pb-1 text-[11px] leading-relaxed text-fg-5">{selectedAgentDesc}</p>
              )}
            </>
          )}

          <div className="flex items-start gap-2 px-4 py-3">
            <span className={clsx("select-none pt-px font-mono text-sm leading-6", "text-emerald-400")}>❯</span>
            <textarea
              ref={textareaRef}
              rows={1}
              value={draft}
              disabled={!activeRepoId}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={handleKeyDown}
              onPaste={handlePaste}
              placeholder={
                !activeRepoId ? "请先选择一个仓库" : issueId ? "输入补充指令，或直接发送" : "让 Agent 做什么？"
              }
              className="flex-1 resize-none bg-transparent font-mono text-sm leading-6 text-fg placeholder:text-fg-6 focus:outline-none disabled:cursor-not-allowed"
            />
            {attachmentsSupported && (
              <AttachButton onFiles={(files) => void addFiles(files)} disabled={!activeRepoId} allowed />
            )}
            <VoiceButton
              isListening={voice.stt.isListening}
              disabled={!activeRepoId}
              onStart={voice.stt.start}
              onStop={() => void voice.stt.stop()}
            />
            <button
              type="button"
              onClick={submit}
              disabled={
                submitting ||
                !activeRepoId ||
                (!draft.trim() && !hasContext && attachments.length === 0 && foldedTexts.length === 0)
              }
              aria-label="Start run"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-emerald-600 text-white transition-colors duration-150 hover:bg-emerald-500 disabled:cursor-not-allowed disabled:bg-fg-6/30 disabled:text-fg-5"
            >
              <ArrowUp className="h-4 w-4" strokeWidth={2.5} />
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2 border-t border-line/60 px-4 py-1.5">
            <div
              role="group"
              aria-label="选择执行引擎"
              className="inline-flex shrink-0 items-center rounded-md border border-line bg-surface p-0.5"
            >
              {RUNTIME_SWITCH_OPTIONS.map((rt) => {
                const active = effectiveRuntime === rt.id
                return (
                  <button
                    key={rt.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setRuntimeOverride(rt.id)}
                    className={clsx(
                      "rounded px-2 py-0.5 font-mono text-[11px] font-medium transition-colors",
                      active
                        ? rt.id === "antigravity"
                          ? "bg-emerald-500/15 text-emerald-400"
                          : "bg-blue-500/15 text-blue-400"
                        : "text-fg-5 hover:text-fg-3",
                    )}
                  >
                    {rt.label}
                  </button>
                )
              })}
            </div>
            {linkedIssueLabel && (
              <>
                <span className="shrink-0 font-mono text-[11px] text-fg-5">关联</span>
                <span className="min-w-0 truncate rounded bg-blue-500/10 px-1.5 py-0.5 font-mono text-[11px] text-blue-400">
                  {linkedIssueLabel}
                </span>
                <button
                  type="button"
                  onClick={() => setIssueId("")}
                  className="shrink-0 text-fg-5 hover:text-fg-3"
                  aria-label="取消关联"
                >
                  <X className="h-3 w-3" />
                </button>
              </>
            )}
            {usesSessionConfig ? (
              <div className="ml-auto flex flex-wrap items-center gap-2">
                {defaultConfigControls.length > 0 ? (
                  defaultConfigControls.map((control) => (
                    <div key={control.id} className="flex items-center gap-1.5 text-[11px] text-fg-5">
                      <span>{control.label}</span>
                      {control.options.length > 0 && control.configId ? (
                        <select
                          aria-label={control.label}
                          value={configOverrides[control.configId] ?? control.value}
                          onChange={(e) => {
                            if (control.configId) {
                              setConfigOverrides((prev) => ({ ...prev, [control.configId!]: e.target.value }))
                            }
                          }}
                          className="rounded border border-line bg-surface px-2 py-0.5 font-mono text-[11px] text-fg-4 focus:border-fg-5 focus:outline-none"
                        >
                          {control.options.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <span className="rounded bg-surface px-2 py-0.5 font-mono text-[11px] text-fg-4">
                          {control.value}
                        </span>
                      )}
                    </div>
                  ))
                ) : defaultConfigLoading ? (
                  <span className="font-mono text-[11px] text-fg-5">正在读取模型与模式…</span>
                ) : (
                  <span className="font-mono text-[11px] text-fg-5">启动会话后可在输入框下方切换模型与模式</span>
                )}
              </div>
            ) : (
              <div className="ml-auto flex items-center gap-1.5">
                <span className="font-mono text-[11px] text-fg-5">variant</span>
                <select
                  value={selectedVariant}
                  onChange={(e) => setSelectedVariant(e.target.value)}
                  className="rounded border border-line bg-surface px-2 py-0.5 font-mono text-[11px] text-fg-4 focus:border-fg-5 focus:outline-none"
                >
                  <option value="">默认</option>
                  <option value="max">max</option>
                  <option value="high">high</option>
                </select>
              </div>
            )}
          </div>
        </div>

        <VoiceStatusBar
          phase={voice.stt.phase}
          volumeLevel={voice.stt.volumeLevel}
          elapsed={voice.elapsed}
          editText={voice.editText}
          error={voice.stt.error}
          onCancel={voice.cancel}
          onConfirm={() => void voice.confirm()}
          idleHint="⌘⏎ / ctrl+⏎ 开始运行"
          className="mt-2 flex items-center justify-center gap-2"
        />

        {sendError && (
          <div className="mt-3 rounded-lg border border-red-500/20 bg-red-500/10 px-4 py-2 font-mono text-xs text-red-400">
            {sendError}
          </div>
        )}
      </div>
    </div>
  )
}

function IssueBody({ body }: { body?: string }) {
  if (!body) return <p className="py-10 text-center font-mono text-xs text-fg-5">该 Issue 没有描述内容</p>
  return (
    <div className="markdown-body leading-relaxed">
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{body}</ReactMarkdown>
    </div>
  )
}

function IssueHeader({
  issue,
}: {
  issue: { number: number; title: string; state: string; labels?: Array<{ id: number; name: string; color: string }> }
}) {
  return (
    <div>
      <div className="flex items-center gap-2">
        <span
          className={clsx(
            "shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold",
            issue.state === "open" ? "bg-emerald-500/15 text-emerald-400" : "bg-purple-500/15 text-purple-400",
          )}
        >
          #{issue.number} {issue.state}
        </span>
        {issue.labels?.map((l) => (
          <span
            key={l.id}
            className="rounded px-1.5 py-0.5 text-[10px] font-medium"
            style={{ backgroundColor: `#${l.color}20`, color: `#${l.color}` }}
          >
            {l.name}
          </span>
        ))}
      </div>
      <h2 className="mt-0.5 truncate text-sm font-medium text-fg">{issue.title}</h2>
    </div>
  )
}

function IssueMatchView({ onToggleSidebar }: { onToggleSidebar?: () => void }) {
  const parentId = useIssueStore((s) => s.matchingParentId)
  const candidateId = useIssueStore((s) => s.matchingCandidateId)
  const parent = useIssueStore((s) => s.issues.find((i) => i.id === parentId))
  const candidate = useIssueStore((s) => s.issues.find((i) => i.id === candidateId))
  const exitMatchMode = useIssueStore((s) => s.exitMatchMode)
  const linkChild = useIssueStore((s) => s.linkChild)
  const activeRepoId = useRepoStore((s) => s.activeRepoId)
  const [linking, setLinking] = useState(false)

  if (!parent) return null

  const handleConfirm = async () => {
    if (!candidate || !activeRepoId) return
    setLinking(true)
    await linkChild(activeRepoId, parent.number, candidate.number)
    setLinking(false)
  }

  return (
    <div className="flex flex-1 flex-col overflow-hidden bg-term">
      <header className="flex items-center gap-3 border-b border-line bg-base px-4 py-2.5">
        <button
          type="button"
          onClick={onToggleSidebar}
          aria-label="Open sidebar"
          className="-ml-1 rounded-lg p-1.5 text-fg-3 hover:bg-elevated md:hidden"
        >
          <Menu className="h-5 w-5" />
        </button>
        <span className="text-xs font-medium text-fg-4">匹配子任务</span>
        <span className="font-mono text-xs text-fg-3">父: #{parent.number}</span>
        <div className="flex-1" />
        <button
          type="button"
          aria-label="退出匹配模式"
          onClick={exitMatchMode}
          className="flex h-8 items-center gap-1.5 rounded-md border border-line px-2.5 text-xs text-fg-3 transition-colors hover:border-fg-5 hover:text-fg"
        >
          <X className="h-3.5 w-3.5" />
          退出匹配
        </button>
      </header>

      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden border-b border-line md:border-b-0 md:border-r">
          <div className="border-b border-line/60 px-4 py-2.5">
            <IssueHeader issue={parent} />
          </div>
          <div className="flex-1 overflow-y-auto px-6 py-6">
            <IssueBody body={parent.body} />
          </div>
        </div>

        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {candidate ? (
            <>
              <div className="border-b border-line/60 px-4 py-2.5">
                <IssueHeader issue={candidate} />
              </div>
              <div className="flex-1 overflow-y-auto px-6 py-6">
                <IssueBody body={candidate.body} />
              </div>
            </>
          ) : (
            <div className="flex flex-1 items-center justify-center">
              <p className="font-mono text-xs text-fg-5">← 从左侧列表选择候选 Issue</p>
            </div>
          )}
        </div>
      </div>

      {candidate && (
        <div className="flex items-center justify-center gap-3 border-t border-line bg-base px-4 py-3">
          <button
            type="button"
            aria-label={linking ? "关联中" : `确认将 #${candidate.number} 设为 #${parent.number} 的子任务`}
            onClick={() => void handleConfirm()}
            disabled={linking}
            className="flex items-center gap-1.5 rounded-md bg-blue-600 px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-blue-500 disabled:opacity-50"
          >
            <Check className="h-3.5 w-3.5" />
            {linking ? "关联中…" : `确认: 将 #${candidate.number} 设为 #${parent.number} 的子任务`}
          </button>
        </div>
      )}
    </div>
  )
}

function ViewModeSwitcher({ mode, onChange }: { mode: RunViewMode; onChange: (mode: RunViewMode) => void }) {
  return (
    <div
      role="group"
      aria-label="切换对话视图模式"
      className="inline-flex shrink-0 items-center rounded-md border border-line bg-surface p-0.5"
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

export interface RightPanelSummary {
  todoDone: number
  todoTotal: number
  linkCount: number
  subtaskCount: number
}

export function RunView({
  onToggleSidebar,
  onToggleRightPanel,
  rightPanelOpen,
  rightPanelSummary,
  sessionLinks,
  capabilities,
  runtimes,
}: {
  onToggleSidebar?: () => void
  onToggleRightPanel?: () => void
  rightPanelOpen?: boolean
  rightPanelSummary?: RightPanelSummary
  sessionLinks?: SessionLinks
  capabilities?: RuntimeCapabilities
  runtimes?: RuntimeInfo[]
}) {
  const navigate = useNavigate()
  const repoName = useRepoStore(selectActiveRepoName)
  const activeRepo = useRepoStore((state) => state.repos.find((r) => r.id === state.activeRepoId) ?? null)
  const runViewMode = useLayoutStore((state) => state.runViewMode)
  const setRunViewMode = useLayoutStore((state) => state.setRunViewMode)
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const session = useSessionStore((state) => state.sessions.find((item) => item.id === state.activeSessionId) ?? null)
  const messages = useSessionStore((state) => {
    const id = state.activeSessionId
    return id ? (state.messages[id] ?? EMPTY_MESSAGES) : EMPTY_MESSAGES
  })
  const todos = useSessionStore((state) => {
    const id = state.activeSessionId
    return id ? (state.todos[id] ?? EMPTY_TODOS) : EMPTY_TODOS
  })
  const status = useSessionStore((state) => {
    const id = state.activeSessionId
    return id ? state.sessionStatuses[id] : undefined
  })
  const queuedIds = useSessionStore((state) => {
    const id = state.activeSessionId
    return id ? (state.queuedMessageIds[id] ?? EMPTY_QUEUE) : EMPTY_QUEUE
  })
  const errorReason = useSessionStore((state) => {
    const id = state.activeSessionId
    return id ? state.errorReasons[id] : undefined
  })
  const outcome = useSessionStore((state) => {
    const id = state.activeSessionId
    return id ? state.sessionOutcomes[id] : undefined
  })
  const stopping = useSessionStore((state) => {
    const id = state.activeSessionId
    return id ? Boolean(state.stoppingSessions[id]) : false
  })
  const messagesMeta = useSessionStore((state) => {
    const id = state.activeSessionId
    return id ? state.messagesMeta[id] : undefined
  })
  const loadMoreMessages = useSessionStore((state) => state.loadMoreMessages)
  const sendError = useSessionStore((state) => state.sendError)
  const abortSession = useSessionStore((state) => state.abortSession)
  const revertToMessage = useSessionStore((state) => state.revertToMessage)
  const activeRepoId = useRepoStore((state) => state.activeRepoId)
  const canRevert = capabilities?.revert === true
  const [revertingId, setRevertingId] = useState<string | null>(null)
  const [headerExpanded, setHeaderExpanded] = useState(false)
  const linkedIssue = useIssueStore((state) =>
    session?.issueId ? state.issues.find((i) => i.id === session.issueId) : undefined,
  )
  const [models, setModels] = useState<ModelInfo[]>([])
  useEffect(() => {
    if (!activeRepoId) {
      setModels([])
      return
    }
    let cancelled = false
    void listModels(activeRepoId)
      .then((m) => {
        if (!cancelled) setModels(m)
      })
      .catch(() => {
        if (!cancelled) setModels([])
      })
    return () => {
      cancelled = true
    }
  }, [activeRepoId])

  const contextLimit = (() => {
    const modelId = session?.model?.modelID
    if (!modelId) return DEFAULT_CONTEXT_LIMIT
    const matched = models.find((m) => m.id.endsWith(`/${modelId}`))
    return matched?.contextLimit ?? DEFAULT_CONTEXT_LIMIT
  })()

  useEffect(() => {
    if (!activeSessionId) return
    orchestrator.activateSession(activeSessionId)
    return () => orchestrator.deactivateSession(activeSessionId)
  }, [activeSessionId])

  const scrollRef = useRef<HTMLDivElement>(null)
  const stickToBottomRef = useRef(true)
  const [showScrollToBottom, setShowScrollToBottom] = useState(false)

  // Must fire before the scroll effect below — React runs effects in definition order
  useEffect(() => {
    stickToBottomRef.current = true
    setShowScrollToBottom(false)
  }, [activeSessionId])

  useEffect(() => {
    const element = scrollRef.current
    if (element && stickToBottomRef.current) {
      element.scrollTop = element.scrollHeight
    }
  }, [messages])

  useEffect(() => {
    if (status !== "busy" && status !== "retry") return
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return
      const target = event.target as HTMLElement | null
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target?.isContentEditable)
        return
      if (activeRepoId) void abortSession(activeRepoId)
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [status, abortSession, activeRepoId])

  const matchingParentId = useIssueStore((state) => state.matchingParentId)

  if (!activeSessionId) {
    if (matchingParentId) return <IssueMatchView onToggleSidebar={onToggleSidebar} />
    return <NewSessionInput onToggleSidebar={onToggleSidebar} capabilities={capabilities} runtimes={runtimes} />
  }

  const busy = status === "busy"
  const retrying = status === "retry"
  const stoppable = busy || retrying

  return (
    <div className="flex flex-1 flex-col overflow-hidden bg-term">
      {/* ── Mobile header (< md) ── */}
      <header className="border-b border-line bg-base md:hidden">
        <div className="flex items-center gap-2 px-3 py-2" onClick={() => setHeaderExpanded((v) => !v)}>
          <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              onClick={onToggleSidebar}
              aria-label="Open sidebar"
              className="-ml-1 rounded-lg p-1.5 text-fg-3 hover:bg-elevated"
            >
              <Menu className="h-5 w-5" />
            </button>
            <button
              type="button"
              onClick={() => useSessionStore.setState({ activeSessionId: null })}
              aria-label="新建运行"
              title="新建运行"
              className="rounded-lg p-1.5 text-fg-3 hover:bg-elevated"
            >
              <Plus className="h-5 w-5" />
            </button>
          </div>
          <div className="min-w-0 flex-1">
            {session?.parentID && (
              <button
                type="button"
                aria-label="返回父会话"
                onClick={(e) => {
                  e.stopPropagation()
                  if (activeRepoId) void useSessionStore.getState().setActiveSession(activeRepoId, session.parentID!)
                }}
                className="mb-0.5 flex items-center gap-1 text-[11px] text-fg-4 transition-colors hover:text-blue-400"
              >
                <ArrowLeft className="h-3 w-3" />
                返回父会话
              </button>
            )}
            <h2 className="text-sm font-medium leading-snug text-fg">{session?.title?.trim() || "untitled run"}</h2>
          </div>
          {stoppable && (
            <span
              className={clsx(
                "h-2 w-2 shrink-0 rounded-full",
                retrying ? "bg-amber-400 animate-pulse" : "bg-amber-400 animate-pulse",
              )}
            />
          )}
          {!stoppable && status === "error" && <span className="h-2 w-2 shrink-0 rounded-full bg-red-400" />}
          <ChevronDown
            className={clsx(
              "h-4 w-4 shrink-0 text-fg-5 transition-transform duration-200",
              headerExpanded && "rotate-180",
            )}
          />
        </div>
        <div
          className={clsx(
            "grid transition-[grid-template-rows] duration-200 ease-in-out",
            headerExpanded ? "grid-rows-[1fr]" : "grid-rows-[0fr]",
          )}
        >
          <div className="overflow-hidden">
            <div className="flex flex-col gap-2.5 border-t border-line/60 px-4 py-3">
              {session?.agent && (
                <div className="flex items-center gap-2 font-mono text-xs text-fg-4">
                  <span className="w-14 shrink-0 text-fg-5">Agent</span>
                  <span className="truncate">{session.agent}</span>
                </div>
              )}
              <div className="flex items-center gap-2">
                <span className="w-14 shrink-0 font-mono text-xs text-fg-5">View</span>
                <ViewModeSwitcher mode={runViewMode} onChange={setRunViewMode} />
              </div>
              <div className="flex items-center gap-2">
                <span className="w-14 shrink-0 font-mono text-xs text-fg-5">Status</span>
                <ViewModeSwitcher mode={runViewMode} onChange={setRunViewMode} />
                <StatusBadge status={status} outcome={outcome} stopping={stopping} reason={errorReason} />
              </div>
              <div className="flex items-center gap-2">
                <span className="w-14 shrink-0 font-mono text-xs text-fg-5">Context</span>
                <ContextInfo
                  session={session}
                  messages={messages}
                  contextLimit={contextLimit}
                  costTracking={capabilities?.costTracking}
                />
              </div>
              {linkedIssue && (
                <div className="flex items-center gap-2">
                  <span className="w-14 shrink-0 font-mono text-xs text-fg-5">Issue</span>
                  <button
                    type="button"
                    aria-label={`查看 Issue #${linkedIssue.number}: ${linkedIssue.title}`}
                    onClick={() => navigate(`/${encodeURIComponent(repoName!)}/dev/issues?id=${linkedIssue.id}`)}
                    className="flex items-center gap-1.5 truncate font-mono text-xs text-fg-3 transition-colors hover:text-blue-400"
                  >
                    <span
                      className={clsx(
                        "shrink-0 rounded px-1 py-0.5 text-[10px] font-semibold",
                        linkedIssue.state === "open"
                          ? "bg-emerald-500/15 text-emerald-400"
                          : "bg-purple-500/15 text-purple-400",
                      )}
                    >
                      #{linkedIssue.number}
                    </span>
                    <span className="truncate">{linkedIssue.title}</span>
                  </button>
                </div>
              )}
              {stoppable && (
                <button
                  type="button"
                  disabled={stopping}
                  aria-label={stopping ? "正在停止" : retrying ? "停止重试" : "停止运行"}
                  onClick={() => activeRepoId && void abortSession(activeRepoId)}
                  className="mt-0.5 flex w-full items-center justify-center gap-1.5 rounded-md border border-line px-2.5 py-1.5 font-mono text-xs text-fg-2 transition-colors hover:border-red-500/50 hover:text-red-400 disabled:opacity-50"
                >
                  <Square className="h-3 w-3 fill-current" />
                  {stopping ? "stopping…" : retrying ? "stop retry" : "stop"}
                </button>
              )}
            </div>
          </div>
        </div>
      </header>

      {/* ── Desktop header (md+) ── */}
      <header className="hidden items-center gap-2.5 border-b border-line bg-base px-4 py-2 md:flex">
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            {session?.parentID && (
              <button
                type="button"
                aria-label="返回父会话"
                title="返回父会话"
                onClick={() =>
                  activeRepoId && void useSessionStore.getState().setActiveSession(activeRepoId, session.parentID!)
                }
                className="flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 text-[11px] text-fg-4 transition-colors hover:bg-elevated hover:text-blue-400"
              >
                <ArrowLeft className="h-3 w-3" />
                父会话
              </button>
            )}
            <h2 className="min-w-0 truncate text-sm font-medium text-fg">{session?.title?.trim() || "untitled run"}</h2>
            {session?.agent && (
              <span className="shrink-0 rounded bg-elevated px-1.5 py-0.5 font-mono text-[10px] text-fg-4">
                {session.agent}
              </span>
            )}
          </div>
          <ContextInfo
            session={session}
            messages={messages}
            contextLimit={contextLimit}
            costTracking={capabilities?.costTracking}
          />
        </div>
        {linkedIssue && (
          <button
            type="button"
            aria-label={`查看 Issue #${linkedIssue.number}: ${linkedIssue.title}`}
            onClick={() => navigate(`/${encodeURIComponent(repoName!)}/dev/issues?id=${linkedIssue.id}`)}
            className="flex items-center gap-1 rounded-md border border-line px-2 py-1 font-mono text-xs text-fg-3 transition-colors hover:border-fg-5 hover:text-fg"
          >
            <span
              className={clsx(
                "rounded px-1 py-0.5 text-[10px] font-semibold",
                linkedIssue.state === "open"
                  ? "bg-emerald-500/15 text-emerald-400"
                  : "bg-purple-500/15 text-purple-400",
              )}
            >
              #{linkedIssue.number}
            </span>
            <span className="hidden max-w-[120px] truncate sm:inline">{linkedIssue.title}</span>
          </button>
        )}
        <ViewModeSwitcher mode={runViewMode} onChange={setRunViewMode} />
        <StatusBadge status={status} outcome={outcome} stopping={stopping} reason={errorReason} />
        {onToggleRightPanel &&
          (() => {
            const parts: string[] = []
            if (rightPanelSummary) {
              if (rightPanelSummary.todoTotal > 0) {
                parts.push(`${rightPanelSummary.todoDone}/${rightPanelSummary.todoTotal}`)
              }
              if (rightPanelSummary.linkCount > 0) {
                parts.push(`${rightPanelSummary.linkCount}关联`)
              }
              if (rightPanelSummary.subtaskCount > 0) {
                parts.push(`${rightPanelSummary.subtaskCount}子任务`)
              }
            }
            const showCapsule = !rightPanelOpen && parts.length > 0
            return (
              <button
                type="button"
                data-guide="run-right-toggle"
                onClick={onToggleRightPanel}
                aria-label={rightPanelOpen ? "关闭侧边栏" : "打开侧边栏"}
                title={rightPanelOpen ? "关闭右侧上下文面板" : "展开右侧上下文面板"}
                className={clsx(
                  "flex shrink-0 items-center justify-center gap-1.5 rounded-md border border-line transition-colors",
                  showCapsule ? "px-2 py-1" : "p-1.5",
                  rightPanelOpen
                    ? "bg-blue-500/10 text-blue-500 hover:bg-blue-500/20"
                    : "text-fg-4 hover:bg-elevated hover:text-fg-2",
                )}
              >
                <PanelRight className="h-4 w-4 shrink-0" />
                {showCapsule && <span className="font-mono text-[11px] tabular-nums">{parts.join(" · ")}</span>}
              </button>
            )
          })()}
        {stoppable && (
          <button
            type="button"
            disabled={stopping}
            aria-label={stopping ? "正在停止" : retrying ? "停止重试" : "停止运行"}
            onClick={() => activeRepoId && void abortSession(activeRepoId)}
            className="flex items-center gap-1.5 rounded-md border border-line px-2.5 py-1 font-mono text-xs text-fg-2 transition-colors hover:border-red-500/50 hover:text-red-400 disabled:opacity-50"
          >
            <Square className="h-3 w-3 fill-current" />
            {stopping ? "stopping…" : retrying ? "stop retry" : "stop"}
          </button>
        )}
      </header>

      <div className="relative min-h-0 flex-1">
        <div
          ref={scrollRef}
          onScroll={() => {
            const element = scrollRef.current
            if (!element) return
            const atBottom =
              element.scrollHeight - element.clientHeight - element.scrollTop <= STICK_TO_BOTTOM_THRESHOLD_PX
            stickToBottomRef.current = atBottom
            setShowScrollToBottom(!atBottom)

            if (element.scrollTop < 200 && activeSessionId && messagesMeta?.hasMore && !messagesMeta.loading) {
              const prevHeight = element.scrollHeight
              loadMoreMessages(activeRepoId!, activeSessionId).then(() => {
                requestAnimationFrame(() => {
                  if (scrollRef.current) {
                    scrollRef.current.scrollTop = scrollRef.current.scrollHeight - prevHeight
                  }
                })
              })
            }
          }}
          className="h-full overflow-y-auto"
        >
          {messages.length === 0 ? (
            <div className="mx-auto flex max-w-4xl flex-col gap-3 px-4 py-4">
              {messagesMeta?.loading && (
                <div className="flex justify-center py-2">
                  <span className="inline-block h-4 w-4 animate-spin rounded-full border-2 border-fg-5 border-t-transparent" />
                </div>
              )}
              <p className="py-10 text-center font-mono text-xs text-fg-6">
                <span className="text-emerald-500/60">❯</span> waiting for input
                <span className="fs-blink"> ▋</span>
              </p>
            </div>
          ) : runViewMode === "decision" ? (
            <SessionDecisionView
              session={session}
              messages={messages}
              todos={todos}
              sessionLinks={sessionLinks}
              projectRoot={activeRepo?.localPath ?? null}
              status={status}
              outcome={outcome}
              errorReason={errorReason}
              isStreaming={busy}
              hasMoreMessages={Boolean(messagesMeta?.hasMore)}
              loadingMore={Boolean(messagesMeta?.loading)}
              onLoadMore={
                activeSessionId && activeRepoId ? () => void loadMoreMessages(activeRepoId, activeSessionId) : undefined
              }
              onOpenTranscript={(focusMessageId) => {
                setRunViewMode("transcript")
                if (focusMessageId) {
                  requestAnimationFrame(() => {
                    requestAnimationFrame(() => {
                      const el = document.querySelector(`[data-message-id="${focusMessageId}"]`)
                      if (!el) return
                      el.scrollIntoView({ behavior: "smooth", block: "center" })
                      el.classList.add("fs-highlight")
                      setTimeout(() => el.classList.remove("fs-highlight"), HIGHLIGHT_DURATION_MS)
                    })
                  })
                }
              }}
              onContinue={
                activeRepoId && !stoppable
                  ? () => void useSessionStore.getState().sendMessage(activeRepoId, "继续")
                  : undefined
              }
              onNavigateIssue={
                repoName
                  ? (issueId) =>
                      navigate(`/${encodeURIComponent(repoName)}/dev/issues?id=${encodeURIComponent(issueId)}`)
                  : undefined
              }
              onNavigatePr={
                repoName
                  ? (prId) => navigate(`/${encodeURIComponent(repoName)}/dev/pulls?id=${encodeURIComponent(prId)}`)
                  : undefined
              }
              onOpenTodoPanel={onToggleRightPanel}
            />
          ) : (
            <div className="mx-auto flex max-w-4xl flex-col gap-3 px-4 py-4">
              {messagesMeta?.loading && (
                <div className="flex justify-center py-2">
                  <span className="inline-block h-4 w-4 animate-spin rounded-full border-2 border-fg-5 border-t-transparent" />
                </div>
              )}
              {messagesMeta && !messagesMeta.loading && messagesMeta.hasMore && (
                <button
                  type="button"
                  aria-label="加载更早的消息"
                  onClick={() => activeSessionId && activeRepoId && loadMoreMessages(activeRepoId, activeSessionId)}
                  className="mx-auto rounded-md border border-line px-3 py-1 font-mono text-xs text-fg-4 transition-colors hover:border-fg-5 hover:text-fg-2"
                >
                  加载更早的消息
                </button>
              )}
              {messages.map((message, index) => (
                <Fragment key={message.id}>
                  {index > 0 && message.role === "user" && (
                    <div className="group/revert relative border-t border-line py-2">
                      {canRevert && !stoppable && (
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
                            await revertToMessage(activeRepoId!, activeSessionId!, message.id)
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
                    />
                  </div>
                </Fragment>
              ))}
              {capabilities?.todo && todos.length > 0 && (
                <TodoProgressCompact todos={[...todos]} onClick={onToggleRightPanel} />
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

      {runViewMode === "transcript" && status === "error" && errorReason && (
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

      <InputBar capabilities={capabilities} />
    </div>
  )
}
