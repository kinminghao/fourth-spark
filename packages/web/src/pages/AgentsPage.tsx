import type { DragEndEvent } from "@dnd-kit/core"
import { closestCenter, DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors } from "@dnd-kit/core"
import { arrayMove, rectSortingStrategy, SortableContext, useSortable } from "@dnd-kit/sortable"
import { CSS } from "@dnd-kit/utilities"
import clsx from "clsx"
import {
  AlertTriangle,
  Bot,
  Box,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Clock,
  Compass,
  Edit3,
  GripVertical,
  Loader2,
  Network,
  Plus,
  RefreshCw,
  Send,
  Sparkles,
  Upload,
  X,
} from "lucide-react"
import type React from "react"
import { useEffect, useRef, useState } from "react"
import { useNavigate, useSearchParams } from "react-router-dom"
import { AssignTaskModal } from "../components/AssignTaskModal"
import { InlineConfirm } from "../components/InlineConfirm"
import { Button, EmptyState, PageHeader, RuntimeBadge, StatusPill } from "../components/ui"
import { useAsyncData } from "../hooks/use-async-data"
import type {
  AgentOverviewItem,
  AgentRole,
  BaseAgentOption,
  CustomAgent,
  CustomAgentExport,
  ModelInfo,
  PromptFragment,
} from "../lib/api-client"
import * as api from "../lib/api-client"
import { agentAvatar } from "../lib/constants"
import { getConfigControls } from "../lib/session-config"
import { isCollaboratorAgent, useCustomAgentStore } from "../stores/custom-agent-store"
import { usePeerStore } from "../stores/peer-store"
import { useRepoStore } from "../stores/repo-store"
import { useToastStore } from "../stores/toast-store"

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const PINNED_MODELS_KEY = "pinned_models"
const SP_KEY = "__system_prompt__"

// ---------------------------------------------------------------------------
// AgentCard — card grid item
// ---------------------------------------------------------------------------

function shortRepo(name: string): string {
  const idx = name.lastIndexOf("/")
  return idx >= 0 ? name.slice(idx + 1) : name
}

function SortableAgentCard({
  agent,
  onClick,
  onAssign,
  onDelete,
}: {
  agent: AgentOverviewItem
  onClick: () => void
  onAssign: () => void
  onDelete: () => void
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: agent.id })
  const isSystem = agent.isSystem === 1
  const isCommander = agent.role === "commander"
  const avatar = agentAvatar(agent.name)
  const { stats } = agent
  const isBusy = stats.runningCount > 0

  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : undefined,
  }

  return (
    <div ref={setNodeRef} style={style} className="group">
      <div
        className={clsx(
          "fs-card-interactive flex h-full cursor-pointer flex-col rounded-xl",
          isBusy && "border-status-running-border/45 ring-1 ring-status-running-border/20",
        )}
        onClick={onClick}
      >
        <div className="flex items-start gap-2.5 p-4 pb-3">
          <button
            type="button"
            className="mt-0.5 flex h-9 w-4 shrink-0 cursor-grab items-center justify-center text-fg-5 opacity-60 transition-opacity hover:text-fg-3 group-hover:opacity-100 active:cursor-grabbing"
            {...attributes}
            {...listeners}
            onClick={(e) => e.stopPropagation()}
          >
            <GripVertical className="h-4 w-4" />
          </button>
          <div
            className={clsx(
              "relative flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-sm font-semibold shadow-2xs",
              avatar.bg,
              avatar.text,
            )}
          >
            {avatar.initial}
            {isBusy && (
              <span
                aria-hidden="true"
                className="absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 animate-pulse rounded-full bg-status-running-solid ring-2 ring-surface"
              />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span className="truncate text-sm font-semibold text-fg">{agent.name}</span>
              {isCommander && (
                <StatusPill tone="accent" icon={<Compass className="h-2.5 w-2.5" />}>
                  指挥官
                </StatusPill>
              )}
              {isSystem && <StatusPill tone="warn">系统</StatusPill>}
              <RuntimeBadge runtimeType={agent.runtimeType} />
            </div>
            <p className="mt-0.5 truncate text-[11px] text-fg-4">
              <span className="font-mono">
                {agent.baseAgent ||
                  (agent.runtimeType === "antigravity" ||
                  agent.runtimeType === "codex" ||
                  agent.runtimeType === "claude-code"
                    ? "default"
                    : "")}
              </span>
              {agent.mode && <span className="ml-1.5 text-success">· {agent.mode}</span>}
              {agent.model && <span className="ml-1.5 text-fg-4">· {agent.model}</span>}
            </p>
            {agent.description && <p className="mt-1 line-clamp-2 text-xs text-fg-4">{agent.description}</p>}

            {(stats.runningCount > 0 || stats.needsInputCount > 0 || stats.activeRepos.length > 0) && (
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                {stats.runningCount > 0 && (
                  <StatusPill tone="accent" icon={<Loader2 className="h-2.5 w-2.5 animate-spin" />}>
                    {stats.runningCount} 运行中
                  </StatusPill>
                )}
                {stats.needsInputCount > 0 && (
                  <StatusPill tone="warn" icon={<AlertTriangle className="h-2.5 w-2.5" />}>
                    {stats.needsInputCount} 待确认
                  </StatusPill>
                )}
                {stats.activeRepos.slice(0, 2).map((r) => (
                  <span
                    key={r.id}
                    className="inline-flex max-w-[110px] items-center gap-1 truncate rounded-md border border-line/70 bg-base/80 px-1.5 py-0.5 font-mono text-[10px] text-fg-4"
                  >
                    <Box className="h-2.5 w-2.5 shrink-0" />
                    <span className="truncate">{shortRepo(r.name)}</span>
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>

        <div className="mt-auto flex items-center gap-3 border-t border-line/70 bg-base/35 px-4 py-2.5 rounded-b-xl">
          <span className="flex items-center gap-1 font-mono text-[11px] tabular-nums text-fg-4">
            <Clock className="h-3 w-3" />
            <span>{stats.totalSessions} 任务</span>
          </span>
          <span className="flex items-center gap-1 font-mono text-[11px] tabular-nums text-fg-4">
            <Brain className="h-3 w-3" />
            <span>{stats.memoryCount} 记忆</span>
          </span>
          {stats.totalCost > 0 && (
            <span className="font-mono text-[10px] tabular-nums text-fg-4">${stats.totalCost.toFixed(2)}</span>
          )}
          <div className="flex-1" />
          {isCollaboratorAgent(agent) && (
            <Button
              variant="secondary"
              size="xs"
              onClick={(e) => {
                e.stopPropagation()
                onAssign()
              }}
              title={isCommander ? `进入指挥官控制室` : `派发任务给 ${agent.name}`}
              className="hover:border-selected/45 hover:text-link"
            >
              {isCommander ? (
                <>
                  <Compass className="h-2.5 w-2.5" />
                  指挥室
                </>
              ) : (
                <>
                  <Send className="h-2.5 w-2.5" />
                  派活
                </>
              )}
            </Button>
          )}
          {!isSystem && (
            <InlineConfirm
              onConfirm={onDelete}
              stopPropagation
              triggerClassName="text-fg-4 transition-opacity hover:text-danger md:opacity-0 md:group-hover:opacity-100"
            />
          )}
        </div>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// CustomAgentForm
// ---------------------------------------------------------------------------

function CustomAgentForm({
  initial,
  availableFragments,
  baseAgents,
  onSave,
  onCancel,
}: {
  initial?: CustomAgent
  availableFragments: PromptFragment[]
  baseAgents: BaseAgentOption[]
  onSave: (data: {
    name: string
    description?: string
    role?: AgentRole
    runtimeType?: string | null
    baseAgent?: string
    model?: string
    variant?: string
    mode?: string | null
    systemPrompt?: string
    systemPromptPosition?: number
    fragmentIds?: string[]
  }) => Promise<void>
  onCancel: () => void
}) {
  const activeRepoId = useRepoStore((s) => s.activeRepoId)
  const [name, setName] = useState(initial?.name ?? "")
  const [description, setDescription] = useState(initial?.description ?? "")
  const [role, setRole] = useState<AgentRole>(initial?.role ?? "worker")
  const [runtimeType, setRuntimeType] = useState(initial?.runtimeType ?? "")
  const [baseAgent, setBaseAgent] = useState(initial?.baseAgent ?? "")
  const [model, setModel] = useState(initial?.model ?? "")
  const [variant, setVariant] = useState(initial?.variant ?? "")
  const [mode, setMode] = useState(initial?.mode ?? "")
  const [systemPrompt, setSystemPrompt] = useState(initial?.systemPrompt ?? "")
  const [showPreview, setShowPreview] = useState(false)
  const [saving, setSaving] = useState(false)
  const [pinnedModels, setPinnedModels] = useState<ModelInfo[]>([])
  const [runtimes, setRuntimes] = useState<api.RuntimeInfo[]>([])
  const [sessionConfigModelChoices, setSessionConfigModelChoices] = useState<Array<{ value: string; label: string }>>(
    [],
  )
  const [sessionConfigThoughtChoices, setSessionConfigThoughtChoices] = useState<
    Array<{ value: string; label: string }>
  >([])
  const isAntigravity = runtimeType === "antigravity"
  const isCodex = runtimeType === "codex"
  const isClaudeCode = runtimeType === "claude-code"
  const usesSessionConfig = isAntigravity || isCodex || isClaudeCode

  useEffect(() => {
    let cancelled = false
    void api
      .listRuntimes()
      .then((res) => {
        if (!cancelled) setRuntimes(res.runtimes)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    if (!usesSessionConfig && !baseAgent && baseAgents.length > 0) setBaseAgent(baseAgents[0].name)
  }, [usesSessionConfig, baseAgent, baseAgents])

  useEffect(() => {
    if (!activeRepoId || !usesSessionConfig) {
      setSessionConfigModelChoices([])
      setSessionConfigThoughtChoices([])
      return
    }
    let cancelled = false
    void api
      .getDefaultSessionConfig(activeRepoId, runtimeType)
      .then((cfg) => {
        if (cancelled) return
        const controls = getConfigControls(cfg)
        const modelCtrl = controls.find((c) => c.configId === "model")
        const thoughtCtrl = controls.find((c) => c.configId === "thought_level")
        setSessionConfigModelChoices(modelCtrl?.options ?? [])
        setSessionConfigThoughtChoices(thoughtCtrl?.options ?? [])
      })
      .catch(() => {
        if (!cancelled) {
          setSessionConfigModelChoices([])
          setSessionConfigThoughtChoices([])
        }
      })
    return () => {
      cancelled = true
    }
  }, [activeRepoId, usesSessionConfig, runtimeType])

  useEffect(() => {
    if (!activeRepoId) {
      setPinnedModels([])
      return
    }
    let cancelled = false
    void (async () => {
      try {
        const [settings, models] = await Promise.all([api.getSettings(), api.listModels(activeRepoId)])
        if (cancelled) return
        const raw = settings[PINNED_MODELS_KEY]
        const pinnedIds: string[] = raw ? JSON.parse(raw) : []
        setPinnedModels(pinnedIds.length > 0 ? models.filter((m) => pinnedIds.includes(m.id)) : [])
      } catch {
        if (!cancelled) setPinnedModels([])
      }
    })()
    return () => {
      cancelled = true
    }
  }, [activeRepoId])

  const [orderedItems, setOrderedItems] = useState<string[]>(() => {
    const fragIds = initial?.fragments.map((f) => f.id) ?? []
    const pos = initial?.systemPromptPosition ?? -1
    const insertAt = pos >= 0 && pos <= fragIds.length ? pos : fragIds.length
    const items = [...fragIds]
    items.splice(insertAt, 0, SP_KEY)
    return items
  })

  const toggleFragment = (id: string) => {
    setOrderedItems((prev) => {
      if (prev.includes(id)) return prev.filter((x) => x !== id)
      const spIdx = prev.indexOf(SP_KEY)
      const items = [...prev]
      items.splice(spIdx >= 0 ? spIdx : items.length, 0, id)
      return items
    })
  }

  const moveItem = (idx: number, dir: -1 | 1) => {
    const target = idx + dir
    if (target < 0 || target >= orderedItems.length) return
    setOrderedItems((prev) => {
      const next = [...prev]
      ;[next[idx], next[target]] = [next[target], next[idx]]
      return next
    })
  }

  const selectedIds = orderedItems.filter((id) => id !== SP_KEY)
  const spPosition = (() => {
    const spIdx = orderedItems.indexOf(SP_KEY)
    if (spIdx < 0) return -1
    return orderedItems.slice(0, spIdx).filter((id) => id !== SP_KEY).length
  })()

  const preview = orderedItems
    .map((id) => (id === SP_KEY ? systemPrompt : availableFragments.find((f) => f.id === id)?.content))
    .filter(Boolean)
    .join("\n\n---\n\n")

  const submit = async () => {
    if (!name.trim()) return
    if (!usesSessionConfig && !baseAgent) return
    setSaving(true)
    try {
      await onSave({
        name: name.trim(),
        description: description.trim() || undefined,
        role,
        runtimeType: runtimeType || null,
        baseAgent: usesSessionConfig ? baseAgent.trim() : baseAgent,
        model: model.trim() || undefined,
        variant: variant.trim() || undefined,
        mode: usesSessionConfig ? mode.trim() || null : null,
        systemPrompt,
        systemPromptPosition: spPosition,
        fragmentIds: selectedIds,
      })
    } finally {
      setSaving(false)
    }
  }

  const baseAgentOptions: BaseAgentOption[] =
    baseAgents.length === 0
      ? baseAgent
        ? [{ name: baseAgent, source: "local" }]
        : []
      : baseAgent && !baseAgents.some((a) => a.name === baseAgent)
        ? [{ name: baseAgent, source: "local" }, ...baseAgents]
        : baseAgents

  return (
    <div className="space-y-3 rounded-xl border border-line bg-surface p-5">
      <div className="flex flex-wrap gap-3">
        <label className="min-w-44 flex-1">
          <span className="text-xs font-medium text-fg-3">名称</span>
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="代码审查员"
            className="mt-1 w-full rounded-md border border-strong bg-base px-3 py-1.5 text-sm text-fg placeholder:text-fg-4 focus:border-focus focus:outline-none"
          />
        </label>
        <label className="w-36">
          <span className="text-xs font-medium text-fg-3">角色定位</span>
          <select
            value={role}
            onChange={(e) => setRole(e.target.value as AgentRole)}
            className="mt-1 w-full rounded-md border border-strong bg-base px-3 py-1.5 text-sm text-fg focus:border-focus focus:outline-none"
          >
            <option value="worker">执行者（Worker）</option>
            <option value="commander">指挥官（Commander）</option>
          </select>
        </label>
        <label className="w-36">
          <span className="text-xs font-medium text-fg-3">执行引擎</span>
          <select
            value={runtimeType}
            onChange={(e) => {
              const next = e.target.value
              setRuntimeType(next)
              setModel("")
              setVariant("")
              setMode("")
              if (next === "antigravity" || next === "codex" || next === "claude-code") {
                setBaseAgent("")
              } else if (!baseAgent && baseAgents.length > 0) {
                setBaseAgent(baseAgents[0].name)
              }
            }}
            className="mt-1 w-full rounded-md border border-strong bg-base px-3 py-1.5 text-sm text-fg focus:border-focus focus:outline-none"
          >
            <option value="">跟随仓库默认</option>
            {(runtimes.length > 0
              ? runtimes
              : [
                  { id: "opencode", name: "OpenCode" },
                  { id: "antigravity", name: "Antigravity" },
                  { id: "codex", name: "Codex" },
                  { id: "claude-code", name: "Claude Code" },
                ]
            ).map((rt) => {
              const info = "available" in rt ? rt : undefined
              const suffix =
                info?.installed === false
                  ? "（未安装）"
                  : info?.versionSupported === false
                    ? "（版本过低）"
                    : info?.userDisabled
                      ? "（已停用）"
                      : ""
              return (
                <option key={rt.id} value={rt.id}>
                  {rt.name}
                  {suffix}
                </option>
              )
            })}
          </select>
        </label>
        {isAntigravity || isClaudeCode ? (
          <label className="w-36">
            <span className="text-xs font-medium text-fg-3">
              {isAntigravity ? "AGY Agent（可选）" : "Claude Agent（可选）"}
            </span>
            <input
              type="text"
              value={baseAgent}
              onChange={(e) => setBaseAgent(e.target.value)}
              placeholder="默认主 Agent"
              className="mt-1 w-full rounded-md border border-strong bg-base px-3 py-1.5 font-mono text-sm text-fg placeholder:text-fg-4 focus:border-focus focus:outline-none"
            />
          </label>
        ) : isCodex ? null : (
          <label className="w-36">
            <span className="text-xs font-medium text-fg-3">Base Agent</span>
            <select
              value={baseAgent}
              onChange={(e) => setBaseAgent(e.target.value)}
              className="mt-1 w-full rounded-md border border-strong bg-base px-3 py-1.5 text-sm text-fg focus:border-focus focus:outline-none"
            >
              {baseAgentOptions.map((a) => (
                <option key={a.name} value={a.name}>
                  {a.name}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      <label className="block">
        <span className="text-xs font-medium text-fg-3">描述（可选）</span>
        <input
          type="text"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="一句话描述这个 Agent 的用途"
          className="mt-1 w-full rounded-md border border-strong bg-base px-3 py-1.5 text-sm text-fg placeholder:text-fg-4 focus:border-focus focus:outline-none"
        />
      </label>
      <div className="flex flex-wrap gap-3">
        <div className="min-w-44 flex-1">
          <span className="text-xs font-medium text-fg-3">模型（可选）</span>
          {usesSessionConfig ? (
            <select
              value={model}
              onChange={(e) => setModel(e.target.value)}
              className="mt-1 w-full rounded-md border border-strong bg-base px-3 py-1.5 font-mono text-sm text-fg focus:border-focus focus:outline-none"
            >
              <option value="">默认模型</option>
              {model && !sessionConfigModelChoices.some((m) => m.value === model) && (
                <option value={model}>{model}</option>
              )}
              {sessionConfigModelChoices.map((m) => (
                <option key={m.value} value={m.value}>
                  {m.label}
                </option>
              ))}
            </select>
          ) : (
            <>
              <select
                value={model}
                onChange={(e) => setModel(e.target.value)}
                className="mt-1 w-full rounded-md border border-strong bg-base px-3 py-1.5 font-mono text-sm text-fg focus:border-focus focus:outline-none"
              >
                <option value="">默认模型</option>
                {pinnedModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name || m.id}
                  </option>
                ))}
              </select>
              {pinnedModels.length === 0 && (
                <p className="mt-1 text-[11px] text-fg-5">在设置的「模型」中勾选常用模型后可选择。</p>
              )}
            </>
          )}
        </div>
        <div className="w-28">
          <span className="text-xs font-medium text-fg-3">{usesSessionConfig ? "Thinking" : "Variant"}</span>
          <select
            value={variant}
            onChange={(e) => setVariant(e.target.value)}
            className="mt-1 w-full rounded-md border border-strong bg-base px-3 py-1.5 font-mono text-sm text-fg focus:border-focus focus:outline-none"
          >
            <option value="">默认</option>
            {usesSessionConfig ? (
              sessionConfigThoughtChoices.length > 0 ? (
                <>
                  {variant && !sessionConfigThoughtChoices.some((opt) => opt.value === variant) && (
                    <option value={variant}>{variant}</option>
                  )}
                  {sessionConfigThoughtChoices.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label || opt.value}
                    </option>
                  ))}
                </>
              ) : (
                <>
                  <option value="low">low</option>
                  <option value="medium">medium</option>
                  <option value="high">high</option>
                  <option value="xhigh">xhigh</option>
                  <option value="max">max</option>
                  {isCodex && (
                    <>
                      <option value="ultra">ultra</option>
                      <option value="persistent">persistent</option>
                    </>
                  )}
                </>
              )
            ) : (
              <>
                <option value="max">max</option>
                <option value="high">high</option>
              </>
            )}
          </select>
        </div>
        {usesSessionConfig && (
          <div className="w-36">
            <span className="text-xs font-medium text-fg-3">默认模式</span>
            <select
              value={mode}
              onChange={(e) => setMode(e.target.value)}
              className="mt-1 w-full rounded-md border border-strong bg-base px-3 py-1.5 font-mono text-sm text-fg focus:border-focus focus:outline-none"
            >
              <option value="">默认</option>
              {isCodex ? (
                <>
                  <option value="on-request">on-request（按需审批）</option>
                  <option value="untrusted">untrusted（严格审批）</option>
                  <option value="read-only">read-only（只读）</option>
                  <option value="bypass">bypass（免审）</option>
                </>
              ) : isClaudeCode ? (
                <>
                  <option value="default">default（按需审批）</option>
                  <option value="acceptEdits">acceptEdits（自动改文件）</option>
                  <option value="plan">plan（规划只读）</option>
                  <option value="auto">auto（智能审批）</option>
                  <option value="bypass">bypass（免审）</option>
                </>
              ) : (
                <>
                  <option value="bypass">bypass（免审）</option>
                  <option value="auto">auto</option>
                  <option value="plan">plan</option>
                  <option value="accept-edits">accept-edits</option>
                  <option value="default">default</option>
                </>
              )}
            </select>
          </div>
        )}
      </div>

      <div>
        <span className="text-xs font-medium text-fg-3">提示词组合</span>
        <p className="mt-0.5 text-[11px] text-fg-5">排序片段与补充指令的拼接顺序。</p>
        <div className="mt-1.5 space-y-1">
          {orderedItems.map((id, idx) => {
            if (id === SP_KEY) {
              return (
                <div
                  key={id}
                  className="flex items-center gap-2 rounded border border-status-warning-border/35 bg-status-warning-bg px-2 py-1"
                >
                  <div className="flex flex-col">
                    <button
                      type="button"
                      onClick={() => moveItem(idx, -1)}
                      disabled={idx === 0}
                      className="text-fg-4 hover:text-fg disabled:opacity-30"
                    >
                      <ChevronUp className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => moveItem(idx, 1)}
                      disabled={idx === orderedItems.length - 1}
                      className="text-fg-4 hover:text-fg disabled:opacity-30"
                    >
                      <ChevronDown className="h-3 w-3" />
                    </button>
                  </div>
                  <span className="flex-1 truncate text-xs font-medium text-warn">补充指令</span>
                </div>
              )
            }
            const frag = availableFragments.find((f) => f.id === id)
            if (!frag) return null
            return (
              <div
                key={id}
                className="flex items-center gap-2 rounded border border-status-info-border/35 bg-status-info-bg px-2 py-1"
              >
                <div className="flex flex-col">
                  <button
                    type="button"
                    onClick={() => moveItem(idx, -1)}
                    disabled={idx === 0}
                    className="text-fg-4 hover:text-fg disabled:opacity-30"
                  >
                    <ChevronUp className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => moveItem(idx, 1)}
                    disabled={idx === orderedItems.length - 1}
                    className="text-fg-4 hover:text-fg disabled:opacity-30"
                  >
                    <ChevronDown className="h-3 w-3" />
                  </button>
                </div>
                <span className="flex-1 truncate text-xs text-fg">{frag.name}</span>
                <button
                  type="button"
                  onClick={() => toggleFragment(id)}
                  className="text-fg-5 hover:text-status-error-fg"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            )
          })}
          {availableFragments.filter((f) => !selectedIds.includes(f.id)).length > 0 && (
            <select
              value=""
              onChange={(e) => {
                if (e.target.value) toggleFragment(e.target.value)
              }}
              className="w-full rounded border border-dashed border-strong bg-base px-2 py-1 text-xs text-fg-4 focus:border-focus focus:outline-none"
            >
              <option value="">+ 添加片段…</option>
              {availableFragments
                .filter((f) => !selectedIds.includes(f.id))
                .map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.name}
                  </option>
                ))}
            </select>
          )}
        </div>
      </div>

      <label className="block">
        <span className="text-xs font-medium text-fg-3">补充指令内容</span>
        <textarea
          value={systemPrompt}
          onChange={(e) => setSystemPrompt(e.target.value)}
          rows={3}
          placeholder="agent 级别的补充指令…"
          className="mt-1 w-full resize-y rounded-md border border-strong bg-base px-3 py-2 font-mono text-sm leading-relaxed text-fg placeholder:text-fg-4 focus:border-focus focus:outline-none"
        />
      </label>

      {(selectedIds.length > 0 || systemPrompt) && (
        <div>
          <button
            type="button"
            onClick={() => setShowPreview(!showPreview)}
            className="flex items-center gap-1 text-xs font-medium text-fg-4 hover:text-fg-2"
          >
            <ChevronRight className={clsx("h-3.5 w-3.5 transition-transform", showPreview && "rotate-90")} />
            预览最终提示词
          </button>
          {showPreview && (
            <pre className="mt-1 max-h-48 overflow-auto rounded border border-line bg-elevated px-3 py-2 font-mono text-xs leading-relaxed text-fg-4">
              {preview || "(空)"}
            </pre>
          )}
        </div>
      )}

      <div className="flex justify-end gap-2 pt-1">
        <button type="button" onClick={onCancel} className="rounded-md px-3 py-1.5 text-xs text-fg-4 hover:bg-elevated">
          取消
        </button>
        <button
          type="button"
          onClick={() => void submit()}
          disabled={saving || !name.trim()}
          className="rounded-md bg-action-primary px-4 py-1.5 text-xs font-medium text-action-on-primary transition-colors hover:bg-action-primary-hover disabled:opacity-40"
        >
          {saving ? "保存中…" : initial ? "更新" : "创建"}
        </button>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// FragmentRow / FragmentForm
// ---------------------------------------------------------------------------

function FragmentRow({
  fragment,
  highlighted,
  onEdit,
  onDelete,
}: {
  fragment: PromptFragment
  highlighted?: boolean
  onEdit: () => void
  onDelete: () => void
}) {
  return (
    <div
      data-fragment-id={fragment.id}
      className={clsx(
        "group flex items-center gap-3 rounded-lg border px-3 py-2 transition-colors",
        highlighted ? "border-selected/60 bg-brand-tint ring-1 ring-selected/30" : "border-line bg-base",
      )}
    >
      <div className="min-w-0 flex-1">
        <span className="text-xs font-medium text-fg">{fragment.name}</span>
        {fragment.content && <p className="mt-0.5 truncate font-mono text-[11px] text-fg-5">{fragment.content}</p>}
      </div>
      <div className="flex items-center gap-1">
        <InlineConfirm
          onConfirm={onDelete}
          triggerClassName="text-fg-5 opacity-0 transition-opacity hover:text-status-error-fg group-hover:opacity-100"
        >
          <button
            type="button"
            onClick={onEdit}
            className="rounded p-1 text-fg-5 opacity-0 transition-opacity hover:text-fg-3 group-hover:opacity-100"
          >
            <Edit3 className="h-3.5 w-3.5" />
          </button>
        </InlineConfirm>
      </div>
    </div>
  )
}

function FragmentForm({
  initial,
  onSave,
  onCancel,
}: {
  initial?: PromptFragment
  onSave: (data: { name: string; content: string }) => Promise<void>
  onCancel: () => void
}) {
  const [name, setName] = useState(initial?.name ?? "")
  const [content, setContent] = useState(initial?.content ?? "")
  const [saving, setSaving] = useState(false)

  const submit = async () => {
    if (!name.trim()) return
    setSaving(true)
    try {
      await onSave({ name: name.trim(), content })
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="space-y-2 rounded-lg border border-line bg-base p-3">
      <input
        type="text"
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder="片段名称"
        className="w-full rounded-md border border-strong bg-surface px-3 py-1.5 text-sm text-fg placeholder:text-fg-4 focus:border-focus focus:outline-none"
      />
      <textarea
        value={content}
        onChange={(e) => setContent(e.target.value)}
        rows={3}
        placeholder="提示词内容…"
        className="w-full resize-y rounded-md border border-strong bg-surface px-3 py-2 font-mono text-sm leading-relaxed text-fg placeholder:text-fg-4 focus:border-focus focus:outline-none"
      />
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onCancel} className="rounded-md px-3 py-1 text-xs text-fg-4 hover:bg-elevated">
          取消
        </button>
        <button
          type="button"
          onClick={() => void submit()}
          disabled={saving || !name.trim()}
          className="rounded-md bg-action-primary px-3 py-1 text-xs font-medium text-action-on-primary hover:bg-action-primary-hover disabled:opacity-40"
        >
          {saving ? "保存中…" : initial ? "更新" : "创建"}
        </button>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// ImportAgentForm
// ---------------------------------------------------------------------------

function ImportAgentForm({ onImported, onCancel }: { onImported: () => void; onCancel: () => void }) {
  const [jsonText, setJsonText] = useState("")
  const [importing, setImporting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  const doImport = async (text: string) => {
    setError(null)
    let parsed: CustomAgentExport
    try {
      parsed = JSON.parse(text) as CustomAgentExport
    } catch {
      setError("JSON 格式无效")
      return
    }
    if (parsed.type !== "fourth-spark-custom-agent" || !parsed.agent) {
      setError("不是有效的 Custom Agent 导出文件")
      return
    }
    setImporting(true)
    try {
      await api.importCustomAgent(parsed)
      onImported()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setImporting(false)
    }
  }

  const handleFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    const reader = new FileReader()
    reader.onload = () => {
      const text = reader.result as string
      setJsonText(text)
      void doImport(text)
    }
    reader.readAsText(file)
  }

  return (
    <div className="space-y-3 rounded-xl border border-line bg-surface p-5">
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium text-fg-3">导入 Custom Agent</span>
        <button type="button" onClick={onCancel} className="rounded p-1 text-fg-5 hover:text-fg-3">
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      <input ref={fileRef} type="file" accept=".json" onChange={handleFile} className="hidden" />
      <button
        type="button"
        onClick={() => fileRef.current?.click()}
        className="flex w-full items-center justify-center gap-1.5 rounded-md border border-dashed border-line py-2.5 text-xs text-fg-4 transition-colors hover:border-fg-5 hover:text-fg-3"
      >
        <Upload className="h-3.5 w-3.5" /> 上传 JSON 文件
      </button>

      <textarea
        value={jsonText}
        onChange={(e) => setJsonText(e.target.value)}
        rows={4}
        placeholder="或粘贴 JSON 内容…"
        className="w-full resize-y rounded-md border border-strong bg-base px-3 py-2 font-mono text-xs leading-relaxed text-fg placeholder:text-fg-4 focus:border-focus focus:outline-none"
      />

      {error && (
        <div className="flex items-start gap-2 rounded-lg bg-status-error-bg px-3 py-2 text-xs text-status-error-fg">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      <div className="flex justify-end gap-2">
        <button type="button" onClick={onCancel} className="rounded-md px-3 py-1.5 text-xs text-fg-4 hover:bg-elevated">
          取消
        </button>
        <button
          type="button"
          onClick={() => void doImport(jsonText)}
          disabled={importing || !jsonText.trim()}
          className="rounded-md bg-action-primary px-4 py-1.5 text-xs font-medium text-action-on-primary transition-colors hover:bg-action-primary-hover disabled:opacity-40"
        >
          {importing ? "导入中…" : "导入"}
        </button>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// BaseAgentPresetPanel
// ---------------------------------------------------------------------------

function BaseAgentPresetPanel({
  activeRepoId,
  onInstalled,
  onCancel,
}: {
  activeRepoId: string | null
  onInstalled: () => void
  onCancel: () => void
}) {
  const { data, loading, error, reload } = useAsyncData(() => api.listBaseAgentPresets(), [], {
    errorMessage: "加载基础配置失败",
  })
  const [installing, setInstalling] = useState<string | null>(null)
  const [message, setMessage] = useState<{ kind: "success" | "error"; text: string } | null>(null)
  const [restarting, setRestarting] = useState(false)
  const presets = data ?? []

  const install = async (preset: api.BaseAgentPresetInfo) => {
    setInstalling(preset.id)
    setMessage(null)
    try {
      const result = await api.installBaseAgentPreset(preset.id)
      setMessage({
        kind: "success",
        text: result.alreadyExists
          ? `配置已存在，未覆盖：${result.path}`
          : `已写入 ${result.path}；重启当前仓库运行时后生效。`,
      })
      reload()
      onInstalled()
    } catch (e) {
      setMessage({ kind: "error", text: e instanceof Error ? e.message : String(e) })
    } finally {
      setInstalling(null)
    }
  }

  const restartRuntime = async () => {
    if (!activeRepoId) {
      setMessage({ kind: "error", text: "请先选择或启动一个仓库后再重启运行时。" })
      return
    }
    setRestarting(true)
    setMessage(null)
    try {
      await api.stopRepo(activeRepoId)
      await api.startRepo(activeRepoId)
      setMessage({ kind: "success", text: "当前仓库运行时已重启。" })
    } catch (e) {
      setMessage({ kind: "error", text: e instanceof Error ? e.message : String(e) })
    } finally {
      setRestarting(false)
    }
  }

  return (
    <div className="space-y-3 rounded-xl border border-line bg-surface p-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <span className="text-xs font-medium text-fg-3">新增基础配置</span>
          <p className="mt-0.5 text-[11px] text-fg-5">把内置的 Base Agent 配置写入本机 OpenCode 配置目录。</p>
        </div>
        <button type="button" onClick={onCancel} className="rounded p-1 text-fg-5 hover:text-fg-3">
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {loading ? (
        <div className="flex items-center gap-2 py-3 text-xs text-fg-4">
          <Loader2 className="h-3.5 w-3.5 fs-spin" /> 加载中…
        </div>
      ) : error ? (
        <div className="flex items-start gap-2 rounded-lg bg-status-error-bg px-3 py-2 text-xs text-status-error-fg">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{error}</span>
        </div>
      ) : presets.length === 0 ? (
        <p className="py-3 text-xs text-fg-5">当前没有可用的基础配置。</p>
      ) : (
        <div className="space-y-2">
          {presets.map((preset) => (
            <div key={preset.id} className="flex items-center gap-3 rounded-lg border border-line/60 px-3 py-2.5">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-medium text-fg">{preset.label}</span>
                  {preset.installed && (
                    <span className="rounded bg-status-success-bg px-1.5 py-0.5 text-[10px] font-medium text-status-success-fg">
                      已安装
                    </span>
                  )}
                </div>
                <p className="mt-0.5 text-[11px] text-fg-5">{preset.description}</p>
                <p className="mt-0.5 font-mono text-[10px] text-fg-6">agent: {preset.agentName}</p>
              </div>
              <button
                type="button"
                onClick={() => void install(preset)}
                disabled={preset.installed || installing !== null}
                className="shrink-0 rounded-md border border-line px-3 py-1.5 text-xs font-medium text-fg-3 transition-colors hover:bg-elevated disabled:opacity-40"
              >
                {installing === preset.id ? "添加中…" : preset.installed ? "已安装" : "添加"}
              </button>
            </div>
          ))}
        </div>
      )}

      {message && (
        <div
          className={clsx(
            "flex items-start gap-2 rounded-lg px-3 py-2 text-xs",
            message.kind === "success"
              ? "bg-status-success-bg text-status-success-fg"
              : "bg-status-error-bg text-status-error-fg",
          )}
        >
          {message.kind === "success" ? (
            <Check className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          ) : (
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          )}
          <span>{message.text}</span>
        </div>
      )}

      {presets.some((preset) => preset.installed) && (
        <div className="flex items-center justify-between gap-3 border-t border-line/60 pt-3">
          <p className="text-[11px] text-fg-5">运行时需要重启才会加载新 Agent；重启会中断当前仓库进行中的会话。</p>
          <button
            type="button"
            onClick={() => void restartRuntime()}
            disabled={restarting}
            className="shrink-0 rounded-md border border-line px-3 py-1.5 text-xs font-medium text-fg-3 transition-colors hover:bg-elevated disabled:opacity-40"
          >
            {restarting ? "重启中…" : "重启当前仓库运行时"}
          </button>
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// AgentsPage (main)
// ---------------------------------------------------------------------------

export function AgentsPage() {
  const navigate = useNavigate()
  const activeRepoId = useRepoStore((s) => s.activeRepoId)
  const [searchParams] = useSearchParams()
  const urlSection = searchParams.get("section")
  const highlightFragmentId = searchParams.get("fragmentId")
  const repos = useRepoStore((s) => s.repos)
  const [showAgentForm, setShowAgentForm] = useState(false)
  const [showFragForm, setShowFragForm] = useState(false)
  const [editingFrag, setEditingFrag] = useState<PromptFragment | null>(null)
  const [showImport, setShowImport] = useState(false)
  const [showBaseConfig, setShowBaseConfig] = useState(false)
  const [fragsOpen, setFragsOpen] = useState(() => urlSection === "fragments" || Boolean(highlightFragmentId))
  const [assignTargetAgentId, setAssignTargetAgentId] = useState<string | null>(null)
  const [assignModalOpen, setAssignModalOpen] = useState(false)

  const {
    data: agentsData,
    loading,
    reload: load,
  } = useAsyncData(
    async () => {
      const [a, f, b] = await Promise.all([
        api.listCustomAgentsOverview(),
        api.listGlobalFragments(),
        api.listBaseAgents().catch(() => []),
      ])
      return { agents: a, fragments: f, baseAgents: b }
    },
    [],
    { errorMessage: "加载 Agent 列表失败" },
  )

  const agents = agentsData?.agents ?? []
  const fragments = agentsData?.fragments ?? []
  const baseAgents = agentsData?.baseAgents ?? []

  useEffect(() => {
    if (urlSection === "fragments" || highlightFragmentId) {
      setFragsOpen(true)
    }
  }, [urlSection, highlightFragmentId])

  useEffect(() => {
    if (!highlightFragmentId || loading || !fragsOpen) return
    const frame = requestAnimationFrame(() => {
      const escaped =
        typeof globalThis.CSS?.escape === "function"
          ? globalThis.CSS.escape(highlightFragmentId)
          : highlightFragmentId.replace(/"/g, '\\"')
      const el = document.querySelector(`[data-fragment-id="${escaped}"]`)
      if (el && "scrollIntoView" in el) {
        el.scrollIntoView({ behavior: "smooth", block: "center" })
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [highlightFragmentId, loading, fragsOpen, fragments.length])

  const visibleAgents = agents.filter(isCollaboratorAgent)

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } }),
    useSensor(KeyboardSensor),
  )

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event
    if (!over || active.id === over.id) return

    const oldIndex = visibleAgents.findIndex((a) => a.id === active.id)
    const newIndex = visibleAgents.findIndex((a) => a.id === over.id)
    if (oldIndex === -1 || newIndex === -1) return

    const reordered = arrayMove(visibleAgents, oldIndex, newIndex)
    const items = reordered.map((a, i) => ({ id: a.id, sortOrder: i }))

    void api.reorderCustomAgents(items).then(() => {
      load()
      void useCustomAgentStore.getState().loadAgents()
    })
  }

  const handleCreateAgent = async (data: {
    name: string
    description?: string
    role?: AgentRole
    runtimeType?: string | null
    baseAgent?: string
    model?: string
    variant?: string
    mode?: string | null
    systemPrompt?: string
    systemPromptPosition?: number
    fragmentIds?: string[]
  }) => {
    await api.createGlobalCustomAgent(data)
    setShowAgentForm(false)
    load()
    void useCustomAgentStore.getState().loadAgents()
  }

  const handleDeleteAgent = async (id: string) => {
    await api.deleteCustomAgent(id)
    load()
    void useCustomAgentStore.getState().loadAgents()
  }

  const handleCreateFrag = async (data: { name: string; content: string }) => {
    await api.createGlobalFragment(data)
    setShowFragForm(false)
    load()
  }

  const handleUpdateFrag = async (data: { name: string; content: string }) => {
    if (!editingFrag) return
    await api.updateFragment(editingFrag.id, data)
    setEditingFrag(null)
    load()
  }

  const handleDeleteFrag = async (id: string) => {
    await api.deleteFragment(id)
    load()
  }

  const peers = usePeerStore((s) => s.peers)
  const peerSyncing = usePeerStore((s) => s.syncing)
  const syncAllPeers = usePeerStore((s) => s.syncAll)
  const addToast = useToastStore((s) => s.addToast)
  const onlinePeerCount = peers.filter((p) => p.enabled && p.status === "online").length

  const handlePeerSync = async () => {
    try {
      const results = await syncAllPeers()
      const ok = results.filter((r) => r.ok).length
      if (results.length === 0) {
        addToast("当前没有在线的互联设备", "info")
      } else {
        addToast(
          `已与 ${ok}/${results.length} 台设备同步 Agent、片段与记忆`,
          ok === results.length ? "success" : "warning",
        )
        load()
      }
    } catch (err) {
      addToast(err instanceof Error ? err.message : "同步失败", "error")
    }
  }

  return (
    <div className="flex-1 overflow-y-auto">
      <div className="mx-auto max-w-5xl space-y-6 p-6">
        {/* Header */}
        <PageHeader
          icon={<Bot className="h-4 w-4" />}
          title="协作者团队"
          description="全局通用的 AI 协作者，可跨所有仓库与互联设备派发任务、自动同步配置与经验记忆。"
          actions={
            <div data-guide="agents-header" className="flex flex-wrap items-center justify-end gap-2">
              {peers.length > 0 && (
                <Button
                  variant="secondary"
                  size="md"
                  disabled={peerSyncing || onlinePeerCount === 0}
                  onClick={() => void handlePeerSync()}
                  title="点击立即与所有在线互联设备同步 Agent、Prompt 片段与记忆"
                >
                  {peerSyncing ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : onlinePeerCount > 0 ? (
                    <RefreshCw className="h-3.5 w-3.5 text-status-success-fg" />
                  ) : (
                    <Network className="h-3.5 w-3.5 text-fg-4" />
                  )}
                  <span>{onlinePeerCount > 0 ? `已联 ${onlinePeerCount} 台设备` : "对端离线"}</span>
                </Button>
              )}
              {repos.length > 0 && visibleAgents.length > 0 && (
                <Button
                  variant="tint"
                  size="md"
                  onClick={() => {
                    setAssignTargetAgentId(null)
                    setAssignModalOpen(true)
                  }}
                >
                  <Send className="h-3.5 w-3.5" /> 派发任务
                </Button>
              )}
              <Button
                variant="secondary"
                size="md"
                onClick={() => {
                  setShowBaseConfig(true)
                  setShowAgentForm(false)
                  setShowImport(false)
                }}
              >
                <Sparkles className="h-3.5 w-3.5" /> 新增基础配置
              </Button>
              <Button
                variant="secondary"
                size="md"
                onClick={() => {
                  setShowImport(true)
                  setShowAgentForm(false)
                  setShowBaseConfig(false)
                }}
              >
                <Upload className="h-3.5 w-3.5" /> 导入
              </Button>
              <Button
                variant="primary"
                size="md"
                onClick={() => {
                  setShowAgentForm(true)
                  setShowImport(false)
                  setShowBaseConfig(false)
                }}
              >
                <Plus className="h-3.5 w-3.5" /> 创建
              </Button>
            </div>
          }
        />

        {/* Create / Import forms */}
        {showAgentForm && (
          <CustomAgentForm
            availableFragments={fragments}
            baseAgents={baseAgents}
            onSave={handleCreateAgent}
            onCancel={() => setShowAgentForm(false)}
          />
        )}
        {showImport && (
          <ImportAgentForm
            onImported={() => {
              setShowImport(false)
              load()
              void useCustomAgentStore.getState().loadAgents()
            }}
            onCancel={() => setShowImport(false)}
          />
        )}
        {showBaseConfig && (
          <BaseAgentPresetPanel
            activeRepoId={activeRepoId}
            onInstalled={() => {
              load()
              void useCustomAgentStore.getState().loadAgents()
            }}
            onCancel={() => setShowBaseConfig(false)}
          />
        )}

        {/* Agent cards grid */}
        {loading ? (
          <div className="flex flex-col items-center gap-2.5 py-16 text-fg-4">
            <Loader2 className="h-5 w-5 animate-spin" />
            <p className="text-xs">加载中…</p>
          </div>
        ) : visibleAgents.length === 0 && !showAgentForm ? (
          <div className="fs-card rounded-2xl border-dashed">
            <EmptyState
              icon={<Brain className="h-5 w-5" />}
              title="还没有协作者 Agent"
              description="点击下方按钮打造你的第一位全局协作者。"
              action={
                <Button variant="primary" size="md" onClick={() => setShowAgentForm(true)}>
                  <Plus className="h-3.5 w-3.5" />
                  创建协作者
                </Button>
              }
            />
          </div>
        ) : (
          <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
            <SortableContext items={visibleAgents.map((a) => a.id)} strategy={rectSortingStrategy}>
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {visibleAgents.map((a) => (
                  <SortableAgentCard
                    key={a.id}
                    agent={a}
                    onClick={() => navigate(`/agents/${encodeURIComponent(a.id)}`)}
                    onAssign={() => {
                      if (a.role === "commander") {
                        navigate("/commander")
                        return
                      }
                      setAssignTargetAgentId(a.id)
                      setAssignModalOpen(true)
                    }}
                    onDelete={() => void handleDeleteAgent(a.id)}
                  />
                ))}
              </div>
            </SortableContext>
          </DndContext>
        )}

        <AssignTaskModal
          open={assignModalOpen}
          onClose={() => setAssignModalOpen(false)}
          defaultAgentId={assignTargetAgentId}
          onDispatched={() => load()}
        />

        {/* Prompt Fragments (collapsible) */}
        <section data-guide="agents-fragments" className="fs-card overflow-hidden rounded-xl">
          <button
            type="button"
            onClick={() => setFragsOpen(!fragsOpen)}
            className="flex w-full items-center justify-between px-5 py-4 text-left"
          >
            <div>
              <h2 className="text-sm font-semibold text-fg">提示词片段</h2>
              <p className="mt-0.5 text-xs text-fg-4">可复用的提示词模块，可在多个 Agent 间共享。</p>
            </div>
            <ChevronDown
              className={clsx("h-4 w-4 shrink-0 text-fg-4 transition-transform", fragsOpen && "rotate-180")}
            />
          </button>

          {fragsOpen && (
            <div className="border-t border-line px-5 pb-5 pt-3">
              <div className="space-y-1.5">
                {fragments.map((f) =>
                  editingFrag?.id === f.id ? (
                    <FragmentForm
                      key={f.id}
                      initial={f}
                      onSave={handleUpdateFrag}
                      onCancel={() => setEditingFrag(null)}
                    />
                  ) : (
                    <FragmentRow
                      key={f.id}
                      fragment={f}
                      highlighted={highlightFragmentId === f.id}
                      onEdit={() => setEditingFrag(f)}
                      onDelete={() => void handleDeleteFrag(f.id)}
                    />
                  ),
                )}
                {showFragForm ? (
                  <FragmentForm onSave={handleCreateFrag} onCancel={() => setShowFragForm(false)} />
                ) : (
                  <button
                    type="button"
                    onClick={() => setShowFragForm(true)}
                    className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-line py-2 text-xs text-fg-4 transition-colors hover:border-fg-5 hover:text-fg-3"
                  >
                    <Plus className="h-3.5 w-3.5" /> 添加片段
                  </button>
                )}
              </div>
            </div>
          )}
        </section>
      </div>
    </div>
  )
}
