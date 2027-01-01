import clsx from "clsx"
import { ArrowRightLeft, Loader2, Send, Sparkles, X } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import type { CustomAgent, SessionLinks } from "../lib/api-client"
import * as api from "../lib/api-client"
import { agentAvatar } from "../lib/constants"
import type { ChangedFileItem } from "../lib/decision-summary"
import { buildHandoffPrompt } from "../lib/handoff"
import {
  loadPinnedRepos,
  loadRepoDispatchUsage,
  type RepoUsageEntry,
  rankReposForPicker,
  recordRepoDispatch,
  togglePinnedRepo,
} from "../lib/repo-picker-prefs"
import { isCollaboratorAgent, useCustomAgentStore } from "../stores/custom-agent-store"
import { useInboxStore } from "../stores/inbox-store"
import { useRepoStore } from "../stores/repo-store"
import { useToastStore } from "../stores/toast-store"
import { useWorkStore } from "../stores/work-store"
import { AttachButton, AttachmentStrip, extractClipboardFiles, useAttachments } from "./Attachments"
import { TargetRepoPicker } from "./TargetRepoPicker"

export interface HandoffSource {
  sourceAgentId?: string | null
  sourceAgentName?: string | null
  sessionTitle?: string | null
  deliverySummary?: string | null
  changedFiles?: readonly ChangedFileItem[]
  links?: SessionLinks
  issueId?: string | null
}

export interface AssignTaskModalProps {
  open: boolean
  onClose: () => void
  /** Pre-selected collaborator agent id */
  defaultAgentId?: string | null
  /** Pre-selected target repo id */
  defaultRepoId?: string | null
  /** Optional linked issue id */
  issueId?: string | null
  /** Optional pre-filled instruction text */
  defaultInstruction?: string
  /** If provided, modal enters cross-Agent handoff mode with context preview */
  handoff?: HandoffSource | null
  /** Callback invoked after the background task is successfully dispatched */
  onDispatched?: (result: { repoId: string; sessionId: string; agent: CustomAgent }) => void
}

const HANDOFF_PRESETS = [
  "请审查上一轮的改动和实现细节，指出潜在 Bug、边界问题或改进建议。",
  "请基于上一轮的结论继续完成剩余实现，并补齐单元测试验证。",
  "请检查上述改动并整理提交 PR。",
]

function shortRepo(name: string): string {
  const idx = name.lastIndexOf("/")
  return idx >= 0 ? name.slice(idx + 1) : name
}

export function AssignTaskModal({
  open,
  onClose,
  defaultAgentId,
  defaultRepoId,
  issueId,
  defaultInstruction = "",
  handoff,
  onDispatched,
}: AssignTaskModalProps) {
  const repos = useRepoStore((s) => s.repos)
  const activeRepoId = useRepoStore((s) => s.activeRepoId)
  const allAgents = useCustomAgentStore((s) => s.agents)
  const agentsLoaded = useCustomAgentStore((s) => s.loaded)
  const loadAgents = useCustomAgentStore((s) => s.loadAgents)
  const projectOrder = useWorkStore((s) => s.projectOrder)
  const overviewProjects = useWorkStore((s) => s.overview?.projects)
  const inboxItems = useInboxStore((s) => s.items)

  // Exclude internal utility/background system agents (isSystem >= 2) while keeping user agents (0) & 默认助手 (1)
  const collaborators = useMemo(() => allAgents.filter(isCollaboratorAgent), [allAgents])

  const [selectedAgentId, setSelectedAgentId] = useState<string>("")
  const [selectedRepoId, setSelectedRepoId] = useState<string>("")
  const [pinnedRepoIds, setPinnedRepoIds] = useState<string[]>([])
  const [repoUsage, setRepoUsage] = useState<Record<string, RepoUsageEntry>>({})
  const [instruction, setInstruction] = useState<string>("")
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [dragOver, setDragOver] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const wasOpenRef = useRef(false)

  const selectedRepoForCaps = useMemo(() => repos.find((r) => r.id === selectedRepoId) ?? null, [repos, selectedRepoId])
  const imagesAllowed = selectedRepoForCaps?.capabilities?.attachments !== false
  const {
    attachments,
    promptFiles,
    error: attachError,
    setError: setAttachError,
    addFiles,
    remove: removeAttachment,
    clear: clearAttachments,
  } = useAttachments(imagesAllowed)

  const handleModalPaste = (event: React.ClipboardEvent<HTMLElement>) => {
    const files = extractClipboardFiles(event.clipboardData)
    if (files.length === 0) return
    event.preventDefault()
    if (!imagesAllowed) {
      setAttachError("当前模型不支持图片")
      return
    }
    void addFiles(files)
  }

  const { activityCounts, runningCounts } = useMemo(() => {
    const activity: Record<string, number> = {}
    const running: Record<string, number> = {}
    for (const proj of overviewProjects ?? []) {
      if (proj.activeSessionCount > 0) {
        activity[proj.repoId] = (activity[proj.repoId] ?? 0) + proj.activeSessionCount
      }
      if (proj.runningCount > 0) {
        running[proj.repoId] = proj.runningCount
      }
    }
    for (const item of inboxItems) {
      activity[item.repoId] = (activity[item.repoId] ?? 0) + 1
    }
    return { activityCounts: activity, runningCounts: running }
  }, [overviewProjects, inboxItems])

  useEffect(() => {
    if (!open) return
    if (!agentsLoaded) void loadAgents()
  }, [open, agentsLoaded, loadAgents])

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false
      return
    }
    if (wasOpenRef.current) return
    wasOpenRef.current = true

    const latestPinned = loadPinnedRepos()
    const latestUsage = loadRepoDispatchUsage()
    setPinnedRepoIds(latestPinned)
    setRepoUsage(latestUsage)

    // Pick sensible default agent: explicit default > first collaborator different from handoff source > first
    const candidateAgent =
      (defaultAgentId && collaborators.find((a) => a.id === defaultAgentId)?.id) ??
      (handoff?.sourceAgentId ? collaborators.find((a) => a.id !== handoff.sourceAgentId)?.id : undefined) ??
      collaborators[0]?.id ??
      ""
    setSelectedAgentId(candidateAgent)

    const validDefault = defaultRepoId && repos.some((r) => r.id === defaultRepoId) ? defaultRepoId : null
    const validActive = activeRepoId && repos.some((r) => r.id === activeRepoId) ? activeRepoId : null
    const topRanked =
      rankReposForPicker(repos, {
        pinnedIds: latestPinned,
        usage: latestUsage,
        projectOrder,
        activityCounts,
        runningCounts,
      })[0]?.repo.id ?? ""
    setSelectedRepoId(validDefault ?? validActive ?? topRanked)
    setInstruction(defaultInstruction || (handoff ? HANDOFF_PRESETS[0] : ""))
    clearAttachments()
    setError(null)
    setDragOver(false)
    setTimeout(() => textareaRef.current?.focus(), 40)
  }, [
    open,
    defaultAgentId,
    defaultRepoId,
    activeRepoId,
    repos,
    collaborators,
    handoff,
    defaultInstruction,
    projectOrder,
    activityCounts,
    runningCounts,
    clearAttachments,
  ])

  useEffect(() => {
    if (!open || selectedAgentId || collaborators.length === 0) return
    const fallbackAgent =
      (defaultAgentId && collaborators.find((a) => a.id === defaultAgentId)?.id) ??
      (handoff?.sourceAgentId ? collaborators.find((a) => a.id !== handoff.sourceAgentId)?.id : undefined) ??
      collaborators[0]?.id ??
      ""
    if (fallbackAgent) setSelectedAgentId(fallbackAgent)
  }, [open, selectedAgentId, collaborators, defaultAgentId, handoff])

  useEffect(() => {
    if (!open) return
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && !submitting) onClose()
    }
    document.addEventListener("keydown", handler)
    return () => document.removeEventListener("keydown", handler)
  }, [open, submitting, onClose])

  if (!open) return null

  const selectedAgent = collaborators.find((a) => a.id === selectedAgentId) ?? null
  const selectedRepo = selectedRepoForCaps
  const isHandoff = Boolean(handoff)
  const canSubmit = Boolean(
    selectedAgent && selectedRepo && (instruction.trim() || promptFiles.length > 0) && !submitting,
  )

  const handleSubmit = async () => {
    const trimmed = instruction.trim()
    if (!selectedAgent || !selectedRepo || (!trimmed && promptFiles.length === 0) || submitting) return

    setSubmitting(true)
    setError(null)
    try {
      const prompt = handoff
        ? buildHandoffPrompt({
            sourceAgentName: handoff.sourceAgentName,
            sessionTitle: handoff.sessionTitle,
            deliverySummary: handoff.deliverySummary,
            changedFiles: handoff.changedFiles,
            links: handoff.links,
            instruction: trimmed,
          })
        : trimmed

      const created = await api.createSession(
        selectedRepo.id,
        prompt,
        undefined,
        undefined,
        selectedAgent.variant ?? undefined,
        issueId ?? handoff?.issueId ?? undefined,
        selectedAgent.id,
        imagesAllowed && promptFiles.length > 0 ? promptFiles : undefined,
        undefined,
        selectedAgent.runtimeType ?? undefined,
      )

      setRepoUsage(recordRepoDispatch(selectedRepo.id))
      useToastStore
        .getState()
        .addToast(
          `${isHandoff ? "已转交给" : "已派发给"} ${selectedAgent.name}（${shortRepo(selectedRepo.name)}）后台执行`,
          "success",
        )
      void useInboxStore.getState().loadInbox({ silent: true })
      onDispatched?.({ repoId: selectedRepo.id, sessionId: created.id, agent: selectedAgent })
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : "派发任务失败")
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div
      className="fs-backdrop fixed inset-0 z-50 flex items-end justify-center bg-surface-scrim/55 p-0 backdrop-blur-sm sm:items-center sm:p-4"
      onClick={() => {
        if (!submitting) onClose()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={isHandoff ? "转交给其他协作者" : "派发新任务"}
        className="fs-modal flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-t-2xl sm:rounded-2xl"
        onClick={(e) => e.stopPropagation()}
        onPaste={handleModalPaste}
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-line px-4 py-3">
          <div className="flex items-center gap-2">
            {isHandoff ? <ArrowRightLeft className="h-4 w-4 text-link" /> : <Sparkles className="h-4 w-4 text-link" />}
            <h3 className="text-sm font-semibold text-fg">
              {isHandoff ? "转交给其他协作者（Handoff）" : "派发任务给协作者"}
            </h3>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            aria-label="关闭"
            className="flex h-7 w-7 items-center justify-center rounded-md text-fg-4 transition-colors hover:bg-elevated hover:text-fg"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
          {/* Handoff context preview */}
          {handoff && (
            <div className="rounded-lg border border-status-info-border/35 bg-status-info-bg/70 px-3 py-2.5 text-xs">
              <div className="flex flex-wrap items-center gap-1.5 font-medium text-status-info-fg">
                <span>自动附带交接上下文</span>
                {handoff.sourceAgentName && (
                  <span className="rounded border border-status-info-border/30 bg-status-info-bg px-1.5 py-0.5 font-mono text-[10px]">
                    来自 {handoff.sourceAgentName}
                  </span>
                )}
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-[11px] text-fg-4">
                {handoff.sessionTitle && <span className="truncate">原任务：{handoff.sessionTitle}</span>}
                {(handoff.changedFiles?.length ?? 0) > 0 && <span>· {handoff.changedFiles?.length} 个修改文件</span>}
                {(handoff.links?.pullRequests?.length ?? 0) > 0 && (
                  <span>· {handoff.links?.pullRequests.length} 个 PR</span>
                )}
                {handoff.deliverySummary && <span>· 含交付摘要</span>}
              </div>
            </div>
          )}

          {/* Select Collaborator Agent */}
          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <label className="text-xs font-medium text-fg-3">选择协作者</label>
              {selectedAgent?.runtimeType && (
                <span className="font-mono text-[10px] text-fg-5">
                  引擎：{selectedAgent.runtimeType}
                  {selectedAgent.model ? ` · ${selectedAgent.model}` : ""}
                </span>
              )}
            </div>
            {collaborators.length === 0 ? (
              <p className="rounded-lg border border-dashed border-line px-3 py-4 text-center text-xs text-fg-5">
                还没有可用的全局 Custom Agent，请先在「Agents」页面创建。
              </p>
            ) : (
              <div className="grid max-h-40 grid-cols-2 gap-1.5 overflow-y-auto sm:grid-cols-3">
                {collaborators.map((agent) => {
                  const av = agentAvatar(agent.name)
                  const active = agent.id === selectedAgentId
                  return (
                    <button
                      key={agent.id}
                      type="button"
                      onClick={() => setSelectedAgentId(agent.id)}
                      className={clsx(
                        "flex items-center gap-2 rounded-lg border px-2.5 py-2 text-left transition-colors",
                        active
                          ? "border-selected bg-brand-tint text-selected"
                          : "border-line bg-base/70 text-fg-2 hover:border-fg-5",
                      )}
                    >
                      <span
                        className={clsx(
                          "flex h-6 w-6 shrink-0 items-center justify-center rounded-md font-mono text-[11px] font-semibold",
                          av.bg,
                          av.text,
                        )}
                      >
                        {av.initial}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-xs font-medium">{agent.name}</span>
                        {agent.description && (
                          <span className="block truncate text-[10px] text-fg-5">{agent.description}</span>
                        )}
                      </span>
                    </button>
                  )
                })}
              </div>
            )}
          </div>

          {/* Select Target Repo */}
          <TargetRepoPicker
            repos={repos}
            selectedRepoId={selectedRepoId}
            onSelect={setSelectedRepoId}
            pinnedIds={pinnedRepoIds}
            onTogglePin={(repoId) => setPinnedRepoIds(togglePinnedRepo(repoId))}
            usage={repoUsage}
            projectOrder={projectOrder}
            activityCounts={activityCounts}
            runningCounts={runningCounts}
          />

          {/* Task Instruction */}
          <div>
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <label htmlFor="assign-instruction" className="text-xs font-medium text-fg-3">
                {isHandoff ? "交接指令" : "任务说明"}
              </label>
              <div className="flex items-center gap-2">
                <AttachButton onFiles={(files) => void addFiles(files)} disabled={submitting} allowed={imagesAllowed} />
                <span className="font-mono text-[10px] text-fg-5">支持粘贴/拖拽图片 · ⌘/Ctrl + Enter 派发</span>
              </div>
            </div>
            {isHandoff && (
              <div className="mb-2 flex flex-wrap gap-1">
                {HANDOFF_PRESETS.map((preset, idx) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => setInstruction(preset)}
                    className="rounded-md border border-strong bg-base px-2 py-0.5 text-[11px] text-fg-4 transition-colors hover:border-selected/60 hover:text-link"
                  >
                    {idx === 0 ? "审查代码" : idx === 1 ? "继续实现" : "整理提 PR"}
                  </button>
                ))}
              </div>
            )}
            <AttachmentStrip attachments={attachments} error={attachError} onRemove={removeAttachment} />
            <textarea
              id="assign-instruction"
              ref={textareaRef}
              rows={4}
              value={instruction}
              onChange={(e) => setInstruction(e.target.value)}
              onDragOver={(e) => {
                if (!imagesAllowed || submitting) return
                if (Array.from(e.dataTransfer?.types ?? []).includes("Files")) {
                  e.preventDefault()
                  setDragOver(true)
                }
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => {
                setDragOver(false)
                if (!imagesAllowed || submitting) return
                const dropped = Array.from(e.dataTransfer?.files ?? [])
                if (dropped.length === 0) return
                e.preventDefault()
                void addFiles(dropped)
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault()
                  void handleSubmit()
                }
              }}
              placeholder={
                selectedAgent
                  ? `告诉 ${selectedAgent.name} 要完成什么任务…（可直接粘贴或拖拽截图）`
                  : "输入任务指令…（可直接粘贴或拖拽截图）"
              }
              className={clsx(
                "w-full resize-y rounded-lg border bg-base px-3 py-2 text-xs leading-relaxed text-fg placeholder:text-fg-4 outline-none transition-colors focus:border-focus",
                dragOver ? "border-selected ring-2 ring-selected/25" : "border-strong",
              )}
            />
          </div>

          {error && (
            <div className="rounded-lg border border-status-error-border/40 bg-status-error-bg px-3 py-2 text-xs text-status-error-fg">
              {error}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex shrink-0 items-center justify-between border-t border-line bg-base/40 px-4 py-3">
          <span className="text-[11px] text-fg-5">后台启动，留在当前页；完成后自动推送到收件箱</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={submitting}
              onClick={onClose}
              className="rounded-lg border border-strong bg-action-secondary px-3 py-1.5 text-xs text-action-on-secondary transition-colors hover:bg-action-secondary-hover"
            >
              取消
            </button>
            <button
              type="button"
              disabled={!canSubmit}
              onClick={() => void handleSubmit()}
              className="flex items-center gap-1.5 rounded-lg bg-action-primary px-3.5 py-1.5 text-xs font-medium text-action-on-primary transition-colors hover:bg-action-primary-hover active:bg-action-primary-pressed disabled:cursor-not-allowed disabled:opacity-40"
            >
              {submitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
              <span>{isHandoff ? "确认转交" : "后台派发"}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
