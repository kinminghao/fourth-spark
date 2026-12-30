import clsx from "clsx"
import {
  ArrowLeft,
  ArrowRightLeft,
  ArrowUp,
  Box,
  Check,
  ChevronDown,
  GitFork,
  Menu,
  PanelRight,
  Plus,
  Square,
  X,
} from "lucide-react"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { useNavigate, useSearchParams } from "react-router-dom"
import { useInputHistory } from "../hooks/use-input-history"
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
import { agentAvatar } from "../lib/constants"
import { deriveDecisionSnapshot } from "../lib/decision-summary"
import type { PreviewFileInfo } from "../lib/markdown-links"
import { resolveCapabilities } from "../lib/runtime-capabilities"
import { getConfigControls } from "../lib/session-config"
import { orchestrator } from "../lib/session-orchestrator"
import { isCollaboratorAgent, useCustomAgentStore } from "../stores/custom-agent-store"
import { useIssueStore } from "../stores/issue-store"
import { useLayoutStore } from "../stores/layout-store"
import { selectActiveRepoName, useRepoStore } from "../stores/repo-store"
import { EMPTY_MESSAGES, EMPTY_QUEUE, EMPTY_TODOS, useSessionStore } from "../stores/session-store"
import { applyRepoOrder, useWorkStore } from "../stores/work-store"
import { AgentBadge } from "./AgentBadge"
import { AssignTaskModal, type HandoffSource } from "./AssignTaskModal"
import { AttachButton, AttachmentStrip, shouldFoldText, useAttachments } from "./Attachments"
import { DispatchDelegationModal } from "./DispatchDelegationModal"
import { InputBar } from "./InputBar"
import { MarkdownContent } from "./MarkdownContent"
import { SessionConversationBody, StatusBadge, ViewModeSwitcher } from "./SessionConversationBody"
import { VoiceButton } from "./VoiceButton"
import { VoiceOverlay, VoiceStatusBar } from "./VoiceOverlay"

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

  const percentColor = percentage >= 80 ? "text-danger" : percentage >= 50 ? "text-warn" : "text-fg-4"

  return (
    <div className="flex items-center gap-2 font-mono text-[11px] tabular-nums text-fg-4">
      {contextLength > 0 && (
        <>
          <span title={`当前上下文 = cache_read + cache_write + input (最近一次请求)`}>
            {formatTokens(contextLength)}
          </span>
          <span className="text-fg-5">·</span>
          <span className={percentColor} title={`上下文占比 (${formatTokens(contextLimit)} 窗口)`}>
            {percentage}%
          </span>
          {showCost && <span className="text-fg-5">·</span>}
        </>
      )}
      {showCost && <span title="会话累计费用">{formatCost(cost)}</span>}
    </div>
  )
}

const MAX_NEW_HEIGHT_PX = 144

const FALLBACK_RUNTIME_SWITCH_OPTIONS: Array<{ id: string; shortLabel: string; label: string }> = [
  { id: "opencode", shortLabel: "OC", label: "OpenCode" },
  { id: "claude-code", shortLabel: "CC", label: "Claude Code" },
  { id: "antigravity", shortLabel: "AGY", label: "Antigravity" },
  { id: "codex", shortLabel: "CDX", label: "Codex" },
  { id: "claude-code", shortLabel: "CC", label: "Claude Code" },
]

function runtimeShortTag(runtimeType: string | null | undefined): string | null {
  if (runtimeType === "antigravity") return "AGY"
  if (runtimeType === "codex") return "CDX"
  if (runtimeType === "opencode") return "OC"
  if (runtimeType === "claude-code") return "CC"
  return null
}

function NewSessionInput({
  onToggleSidebar,
  capabilities,
  runtimes = [],
  allowRepoSelect = false,
}: {
  onToggleSidebar?: () => void
  capabilities?: RuntimeCapabilities
  runtimes?: RuntimeInfo[]
  allowRepoSelect?: boolean
}) {
  const navigate = useNavigate()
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
  const repos = useRepoStore((state) => state.repos)
  const setActiveRepo = useRepoStore((state) => state.setActiveRepo)
  const projectOrder = useWorkStore((state) => state.projectOrder)
  const orderedRepos = useMemo(() => applyRepoOrder(repos, projectOrder), [repos, projectOrder])
  const activeRepoId = useRepoStore((state) => state.activeRepoId)
  const activeRepo = useRepoStore((state) => state.repos.find((r) => r.id === state.activeRepoId))
  const customAgents = useCustomAgentStore((state) => state.agents)
  const visibleAgents = customAgents.filter(isCollaboratorAgent)
  const selectedAgent = visibleAgents.find((a) => a.id === customAgentId)
  const availableRuntimes = useMemo(() => runtimes.filter((r) => r.available !== false), [runtimes])
  const noRuntimeAvailable = runtimes.length > 0 && availableRuntimes.length === 0
  const runtimeSwitchOptions = useMemo(
    () =>
      runtimes.length > 0
        ? availableRuntimes.map((r) => ({
            id: r.id,
            shortLabel: r.shortLabel ?? runtimeShortTag(r.id) ?? r.id,
            label: r.name,
          }))
        : FALLBACK_RUNTIME_SWITCH_OPTIONS,
    [runtimes, availableRuntimes],
  )
  const rawRuntime =
    runtimeOverride ?? selectedAgent?.runtimeType ?? activeRepo?.runtimeType ?? availableRuntimes[0]?.id ?? "opencode"
  const effectiveRuntime =
    availableRuntimes.length > 0 && !availableRuntimes.some((r) => r.id === rawRuntime)
      ? availableRuntimes[0].id
      : rawRuntime
  const effectiveCapabilities = resolveCapabilities(effectiveRuntime, activeRepo, runtimes) ?? capabilities
  const usesSessionConfig =
    effectiveCapabilities?.sessionConfig === true ||
    effectiveRuntime === "antigravity" ||
    effectiveRuntime === "codex" ||
    effectiveRuntime === "claude-code"
  const attachmentsSupported = effectiveCapabilities?.attachments !== false
  const selectedIssueId = useIssueStore((state) => state.selectedIssueId)
  const linkedIssueLabel = useIssueStore((state) => {
    if (!issueId) return null
    const issue = state.issues.find((i) => i.id === issueId)
    return issue ? `#${issue.number} ${issue.title}` : null
  })
  const [searchParams, setSearchParams] = useSearchParams()

  const buildAgentConfigOverrides = useCallback((agent: typeof selectedAgent, runtime: string) => {
    if (!agent || (runtime !== "antigravity" && runtime !== "codex" && runtime !== "claude-code")) {
      return {}
    }
    const next: Record<string, string> = {}
    if (agent.role === "commander") {
      next.mode = "bypass"
    }
    if (agent.runtimeType === runtime) {
      if (agent.model?.trim()) next.model = agent.model.trim()
      if (agent.variant?.trim()) next.thought_level = agent.variant.trim()
      if (agent.mode?.trim()) next.mode = agent.mode.trim()
    }
    const perRt = agent.runtimeConfigs?.[runtime]
    if (perRt) {
      if (perRt.model?.trim()) next.model = perRt.model.trim()
      if (perRt.variant?.trim()) next.thought_level = perRt.variant.trim()
      if (perRt.mode?.trim()) next.mode = perRt.mode.trim()
    }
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
      const next = new URLSearchParams(searchParams)
      next.delete("draft")
      setSearchParams(next, { replace: true })
    }
  }, [searchParams, setSearchParams])

  useLayoutEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = "auto"
    el.style.height = `${Math.min(el.scrollHeight, MAX_NEW_HEIGHT_PX)}px`
  }, [draft])

  const inputHistory = useInputHistory({
    value: draft,
    onChange: setDraft,
    textareaRef,
  })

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
    inputHistory.resetNavigation()
    requestAnimationFrame(() => {
      const pos = start + fold.placeholder.length
      textarea.setSelectionRange(pos, pos)
    })
  }

  const handleRemoveFoldedText = (id: string) => {
    const fold = foldedTexts.find((f) => f._id === id)
    if (fold) {
      setDraft(draft.replace(fold.placeholder, ""))
      inputHistory.resetNavigation()
    }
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
        if (text) {
          inputHistory.record(text)
        } else {
          inputHistory.resetNavigation()
        }
        setDraft("")
        clear()
      }
    } finally {
      setSubmitting(false)
    }
  }

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (inputHistory.handleKeyDown(event)) return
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
      void createSession(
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
      ).then((session) => {
        if (session) inputHistory.record(text)
      })
      return undefined
    },
    [
      activeRepoId,
      createSession,
      inputHistory,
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
        <div className="mb-7 text-center">
          <div className="mx-auto mb-3 inline-flex h-11 w-11 items-center justify-center rounded-2xl border border-line/80 bg-surface shadow-xs">
            <span className="font-mono text-lg text-accent">❯</span>
          </div>
          <h2 className="text-base font-semibold tracking-tight text-fg">
            {activeRepo ? `在 ${activeRepo.name} 中启动新运行` : "选择仓库开始新运行"}
          </h2>
          <p className="mt-1 text-xs text-fg-4">选择协作者与执行引擎，输入你的目标指令</p>
          {allowRepoSelect && orderedRepos.length > 0 && (
            <div className="mt-3 inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface px-2.5 py-1 text-xs text-fg-3 shadow-2xs">
              <Box className="h-3.5 w-3.5 shrink-0 text-fg-4" />
              <span className="text-fg-4">目标仓库</span>
              <select
                aria-label="选择目标仓库"
                value={activeRepoId ?? ""}
                onChange={(e) => {
                  if (e.target.value) setActiveRepo(e.target.value)
                }}
                className="max-w-[200px] cursor-pointer truncate bg-transparent font-mono text-xs font-medium text-fg outline-none"
              >
                {orderedRepos.map((r) => (
                  <option key={r.id} value={r.id} className="bg-surface text-fg">
                    {r.name}
                  </option>
                ))}
              </select>
            </div>
          )}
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
            "fs-card relative rounded-2xl transition-all duration-150",
            "focus-within:border-blue-500/60 focus-within:ring-2 focus-within:ring-blue-500/15",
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
            wrapperClassName="fs-popover absolute bottom-full left-0 right-0 z-20 mb-2 overflow-hidden rounded-xl"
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
                        "flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium transition-all duration-150",
                        customAgentId === a.id
                          ? "bg-blue-500/12 text-accent ring-1 ring-inset ring-blue-500/30 shadow-2xs"
                          : "text-fg-4 hover:bg-elevated hover:text-fg-2",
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
                              ? "bg-emerald-500/12 text-success"
                              : a.runtimeType === "codex"
                                ? "bg-amber-500/12 text-warn"
                                : a.runtimeType === "claude-code"
                                  ? "bg-purple-500/12 text-purple"
                                  : "bg-blue-500/12 text-accent",
                          )}
                        >
                          {tag}
                        </span>
                      )}
                    </button>
                  )
                })}
                {visibleAgents.length > 1 && (
                  <span className="ml-auto hidden shrink-0 font-mono text-[10px] text-fg-5 md:inline">Tab 切换</span>
                )}
              </div>
              {selectedAgentDesc && (
                <p className="px-4 pb-1 text-[11px] leading-relaxed text-fg-4">{selectedAgentDesc}</p>
              )}
            </>
          )}

          <div className="flex items-start gap-2.5 px-4 py-3">
            <span className="select-none pt-px font-mono text-sm leading-6 text-success">❯</span>
            <textarea
              ref={textareaRef}
              rows={2}
              value={draft}
              disabled={!activeRepoId}
              onChange={(e) => {
                setDraft(e.target.value)
                inputHistory.resetNavigation()
              }}
              onKeyDown={handleKeyDown}
              onPaste={handlePaste}
              placeholder={
                !activeRepoId ? "请先选择一个仓库" : issueId ? "输入补充指令，或直接发送" : "让 Agent 做什么？"
              }
              className="flex-1 resize-none bg-transparent text-sm leading-6 text-fg placeholder:text-fg-5 focus:outline-none disabled:cursor-not-allowed"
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
                noRuntimeAvailable ||
                !activeRepoId ||
                (!draft.trim() && !hasContext && attachments.length === 0 && foldedTexts.length === 0)
              }
              aria-label="Start run"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-blue-600 text-white shadow-xs transition-all duration-150 hover:bg-blue-500 active:scale-95 disabled:cursor-not-allowed disabled:bg-elevated disabled:text-fg-5 disabled:shadow-none"
            >
              <ArrowUp className="h-4 w-4" strokeWidth={2.5} />
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2 border-t border-line/70 bg-base/45 px-4 py-2 rounded-b-2xl">
            {noRuntimeAvailable ? (
              <div className="flex flex-wrap items-center gap-2 text-xs text-warn">
                <span>当前尚未启用任何执行引擎</span>
                <button
                  type="button"
                  onClick={() => navigate("/settings?tab=runtimes")}
                  className="font-medium text-accent underline hover:opacity-80"
                >
                  前往安装或启用 →
                </button>
              </div>
            ) : (
              <div
                role="group"
                aria-label="选择执行引擎"
                className="inline-flex shrink-0 items-center rounded-lg border border-line/80 bg-elevated/65 p-0.5"
              >
                {runtimeSwitchOptions.map((rt) => {
                  const active = effectiveRuntime === rt.id
                  return (
                    <button
                      key={rt.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => {
                        setRuntimeOverride(rt.id)
                        setConfigOverrides(buildAgentConfigOverrides(selectedAgent, rt.id))
                      }}
                      className={clsx(
                        "rounded-md px-2 py-0.5 font-mono text-[11px] font-medium transition-all duration-150",
                        active
                          ? rt.id === "antigravity"
                            ? "bg-base text-success shadow-xs ring-1 ring-line/60"
                            : rt.id === "codex"
                              ? "bg-base text-warn shadow-xs ring-1 ring-line/60"
                              : rt.id === "claude-code"
                                ? "bg-base text-purple shadow-xs ring-1 ring-line/60"
                                : "bg-base text-accent shadow-xs ring-1 ring-line/60"
                          : "text-fg-4 hover:text-fg-2",
                      )}
                    >
                      {rt.label}
                    </button>
                  )
                })}
              </div>
            )}
            {linkedIssueLabel && (
              <>
                <span className="shrink-0 font-mono text-[11px] text-fg-4">关联</span>
                <span className="min-w-0 truncate rounded-md bg-blue-500/12 px-1.5 py-0.5 font-mono text-[11px] text-accent">
                  {linkedIssueLabel}
                </span>
                <button
                  type="button"
                  onClick={() => setIssueId("")}
                  className="shrink-0 text-fg-4 hover:text-fg"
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
                    <div key={control.id} className="flex items-center gap-1.5 text-[11px] text-fg-4">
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
                          className="fs-input px-2 py-0.5 font-mono text-[11px] text-fg-2"
                        >
                          {control.options.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <span className="rounded-md bg-surface px-2 py-0.5 font-mono text-[11px] text-fg-3">
                          {control.value}
                        </span>
                      )}
                    </div>
                  ))
                ) : defaultConfigLoading ? (
                  <span className="font-mono text-[11px] text-fg-4">正在读取模型与模式…</span>
                ) : (
                  <span className="font-mono text-[11px] text-fg-4">启动会话后可在输入框下方切换模型与模式</span>
                )}
              </div>
            ) : (
              <div className="ml-auto flex items-center gap-1.5">
                <span className="font-mono text-[11px] text-fg-4">variant</span>
                <select
                  value={selectedVariant}
                  onChange={(e) => setSelectedVariant(e.target.value)}
                  className="fs-input px-2 py-0.5 font-mono text-[11px] text-fg-2"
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
          idleHint={`⌘⏎ / ctrl+⏎ 开始运行 · ${inputHistory.shortcutHint}`}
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
      <MarkdownContent highlight={false}>{body}</MarkdownContent>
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

export interface RightPanelSummary {
  todoDone: number
  todoTotal: number
  linkCount: number
  subtaskCount: number
}

export function RunView({
  onToggleSidebar,
  onToggleRightPanel,
  onPreviewFile,
  rightPanelOpen,
  rightPanelSummary,
  sessionLinks,
  capabilities,
  runtimes,
  allowRepoSelect = false,
}: {
  onToggleSidebar?: () => void
  onToggleRightPanel?: () => void
  onPreviewFile?: (info: PreviewFileInfo) => void
  rightPanelOpen?: boolean
  rightPanelSummary?: RightPanelSummary
  sessionLinks?: SessionLinks
  capabilities?: RuntimeCapabilities
  runtimes?: RuntimeInfo[]
  allowRepoSelect?: boolean
}) {
  const navigate = useNavigate()
  const repoName = useRepoStore(selectActiveRepoName)
  const activeRepo = useRepoStore((state) => state.repos.find((r) => r.id === state.activeRepoId) ?? null)
  const runViewMode = useLayoutStore((state) => state.runViewMode)
  const setRunViewMode = useLayoutStore((state) => state.setRunViewMode)
  const toggleRunViewMode = useLayoutStore((state) => state.toggleRunViewMode)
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
  const [headerExpanded, setHeaderExpanded] = useState(false)
  const [handoffSource, setHandoffSource] = useState<HandoffSource | null>(null)
  const [delegateModalOpen, setDelegateModalOpen] = useState(false)
  const [delegationRefreshKey, setDelegationRefreshKey] = useState(0)
  const [delegationCount, setDelegationCount] = useState(0)
  const customAgents = useCustomAgentStore((state) => state.agents)
  const resolvedCustomAgent = session?.customAgentId
    ? customAgents.find((a) => a.id === session.customAgentId)
    : undefined
  const resolvedAgentName = resolvedCustomAgent?.name ?? (session?.agent?.trim() || null)
  const hasCollaborators = customAgents.some(isCollaboratorAgent)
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

  useEffect(() => {
    if (!activeSessionId) return
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
      if (event.key.toLowerCase() !== "v") return
      const target = event.target as HTMLElement | null
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return
      }
      if (document.querySelector('[role="dialog"]')) return
      event.preventDefault()
      toggleRunViewMode()
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [activeSessionId, toggleRunViewMode])

  const matchingParentId = useIssueStore((state) => state.matchingParentId)

  if (!activeSessionId) {
    if (matchingParentId) return <IssueMatchView onToggleSidebar={onToggleSidebar} />
    return (
      <NewSessionInput
        onToggleSidebar={onToggleSidebar}
        capabilities={capabilities}
        runtimes={runtimes}
        allowRepoSelect={allowRepoSelect}
      />
    )
  }

  const busy = status === "busy"
  const retrying = status === "retry"
  const stoppable = busy || retrying

  const handleOpenHandoff = () => {
    const snapshot = deriveDecisionSnapshot({
      messages,
      todos,
      sessionLinks,
      projectRoot: activeRepo?.localPath ?? null,
    })
    setHandoffSource({
      sourceAgentId: resolvedCustomAgent?.id ?? session?.customAgentId ?? null,
      sourceAgentName: resolvedAgentName,
      sessionTitle: session?.title ?? null,
      deliverySummary: snapshot.latestDelivery.textBlocks.join("\n\n").trim() || null,
      changedFiles: snapshot.changedFiles,
      links: sessionLinks,
      issueId: session?.issueId ?? null,
    })
  }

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
              {resolvedAgentName && (
                <div className="flex items-center gap-2 font-mono text-xs text-fg-4">
                  <span className="w-14 shrink-0 text-fg-5">Agent</span>
                  <AgentBadge
                    name={resolvedAgentName}
                    agentId={resolvedCustomAgent?.id ?? session?.customAgentId}
                    size="xs"
                    running={busy}
                  />
                </div>
              )}
              <div className="flex items-center gap-2">
                <span className="w-14 shrink-0 font-mono text-xs text-fg-5">View</span>
                <ViewModeSwitcher mode={runViewMode} onChange={setRunViewMode} shortcut="V" />
              </div>
              <div className="flex items-center gap-2">
                <span className="w-14 shrink-0 font-mono text-xs text-fg-5">Status</span>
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
              {activeRepoId && (
                <button
                  type="button"
                  onClick={() => {
                    setHeaderExpanded(false)
                    setDelegateModalOpen(true)
                  }}
                  className="mt-0.5 flex w-full items-center justify-center gap-1.5 rounded-md border border-violet-500/35 bg-violet-500/8 px-2.5 py-1.5 text-xs text-violet-300 transition-colors hover:bg-violet-500/15"
                >
                  <GitFork className="h-3.5 w-3.5" />
                  委派子任务（跨仓库 / 跨设备）
                  {delegationCount > 0 && (
                    <span className="rounded-full bg-violet-500/20 px-1.5 font-mono text-[10px]">
                      {delegationCount}
                    </span>
                  )}
                </button>
              )}
              {messages.length > 0 && hasCollaborators && (
                <button
                  type="button"
                  onClick={() => {
                    setHeaderExpanded(false)
                    handleOpenHandoff()
                  }}
                  className="mt-0.5 flex w-full items-center justify-center gap-1.5 rounded-md border border-line px-2.5 py-1.5 text-xs text-fg-2 transition-colors hover:border-blue-500/40 hover:text-blue-400"
                >
                  <ArrowRightLeft className="h-3.5 w-3.5" />
                  转交给其他协作者
                </button>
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
      <header className="fs-glass-base hidden h-12 shrink-0 items-center gap-2 border-b border-line px-4 md:flex">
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
                className="flex shrink-0 items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[11px] text-fg-4 transition-colors hover:bg-elevated hover:text-accent"
              >
                <ArrowLeft className="h-3 w-3" />
                父会话
              </button>
            )}
            <h2 className="min-w-0 truncate text-sm font-semibold tracking-tight text-fg">
              {session?.title?.trim() || "未命名运行"}
            </h2>
            {resolvedAgentName && (
              <AgentBadge
                name={resolvedAgentName}
                agentId={resolvedCustomAgent?.id ?? session?.customAgentId}
                size="sm"
                running={busy}
                className="shrink-0"
              />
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
            className="flex items-center gap-1.5 rounded-lg border border-line bg-surface px-2 py-1 font-mono text-xs text-fg-3 transition-colors hover:border-line-hard hover:text-fg"
          >
            <span
              className={clsx(
                "rounded px-1 py-0.5 text-[10px] font-semibold",
                linkedIssue.state === "open" ? "bg-emerald-500/12 text-success" : "bg-purple-500/12 text-purple",
              )}
            >
              #{linkedIssue.number}
            </span>
            <span className="hidden max-w-[120px] truncate sm:inline">{linkedIssue.title}</span>
          </button>
        )}
        {activeRepoId && (
          <button
            type="button"
            onClick={() => setDelegateModalOpen(true)}
            title="向本机其他仓库或互联设备派发并行子任务"
            className="flex shrink-0 items-center gap-1 rounded-lg border border-line bg-surface px-2.5 py-1 text-xs text-fg-3 transition-colors hover:border-violet-500/45 hover:bg-violet-500/10 hover:text-violet-300"
          >
            <GitFork className="h-3.5 w-3.5 text-violet-400" />
            委派
            {delegationCount > 0 && (
              <span className="ml-0.5 rounded-full bg-violet-500/18 px-1.5 font-mono text-[10px] text-violet-300">
                {delegationCount}
              </span>
            )}
          </button>
        )}
        {messages.length > 0 && hasCollaborators && (
          <button
            type="button"
            onClick={handleOpenHandoff}
            title="将当前结论与变更打包转交给另一位协作者"
            className="flex shrink-0 items-center gap-1 rounded-lg border border-line bg-surface px-2.5 py-1 text-xs text-fg-3 transition-colors hover:border-blue-500/40 hover:bg-blue-500/8 hover:text-accent"
          >
            <ArrowRightLeft className="h-3.5 w-3.5" />
            转交
          </button>
        )}
        <ViewModeSwitcher mode={runViewMode} onChange={setRunViewMode} shortcut="V" />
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
                  "flex shrink-0 items-center justify-center gap-1.5 rounded-lg border transition-colors",
                  showCapsule ? "px-2 py-1" : "p-1.5",
                  rightPanelOpen
                    ? "border-blue-500/30 bg-blue-500/12 text-accent hover:bg-blue-500/18"
                    : "border-line bg-surface text-fg-4 hover:border-line-hard hover:bg-elevated hover:text-fg",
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
            className="flex items-center gap-1.5 rounded-lg border border-red-500/30 bg-red-500/8 px-2.5 py-1 text-xs font-medium text-danger transition-colors hover:border-red-500/50 hover:bg-red-500/15 disabled:opacity-50"
          >
            <Square className="h-3 w-3 fill-current" />
            {stopping ? "停止中…" : retrying ? "停止重试" : "停止"}
          </button>
        )}
      </header>

      <SessionConversationBody
        repoId={activeRepoId}
        sessionId={activeSessionId}
        session={session}
        messages={messages}
        todos={todos}
        sessionLinks={sessionLinks}
        projectRoot={activeRepo?.localPath ?? null}
        status={status}
        outcome={outcome}
        errorReason={errorReason}
        sendError={sendError}
        mode={runViewMode}
        onModeChange={setRunViewMode}
        hasMoreMessages={Boolean(messagesMeta?.hasMore)}
        loadingMore={Boolean(messagesMeta?.loading)}
        queuedIds={queuedIds}
        canRevert={canRevert}
        showTodosInTranscript={Boolean(capabilities?.todo)}
        onLoadMore={activeSessionId && activeRepoId ? () => loadMoreMessages(activeRepoId, activeSessionId) : undefined}
        onRevert={
          activeSessionId && activeRepoId
            ? (messageId) => revertToMessage(activeRepoId, activeSessionId, messageId)
            : undefined
        }
        onContinue={
          activeRepoId && !stoppable
            ? () => void useSessionStore.getState().sendMessage(activeRepoId, "继续")
            : undefined
        }
        onNavigateIssue={
          repoName
            ? (issueId) => navigate(`/${encodeURIComponent(repoName)}/dev/issues?id=${encodeURIComponent(issueId)}`)
            : undefined
        }
        onNavigatePr={
          repoName
            ? (prId) => navigate(`/${encodeURIComponent(repoName)}/dev/pulls?id=${encodeURIComponent(prId)}`)
            : undefined
        }
        onOpenTodoPanel={onToggleRightPanel}
        onPreviewFile={onPreviewFile}
        delegationRefreshKey={delegationRefreshKey}
        onOpenDelegateModal={activeRepoId ? () => setDelegateModalOpen(true) : undefined}
        onDelegationCountChange={setDelegationCount}
      />

      <InputBar capabilities={capabilities} />

      <AssignTaskModal
        open={Boolean(handoffSource)}
        onClose={() => setHandoffSource(null)}
        defaultRepoId={activeRepoId}
        handoff={handoffSource}
      />

      {activeRepoId && activeSessionId && (
        <DispatchDelegationModal
          open={delegateModalOpen}
          onClose={() => setDelegateModalOpen(false)}
          parentSessionId={activeSessionId}
          parentRepoId={activeRepoId}
          parentSessionTitle={session?.title?.trim() || undefined}
          onDispatched={() => setDelegationRefreshKey((k) => k + 1)}
        />
      )}
    </div>
  )
}
