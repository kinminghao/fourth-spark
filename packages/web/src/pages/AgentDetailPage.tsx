import clsx from "clsx"
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  ArrowUpRight,
  Box,
  Brain,
  Briefcase,
  Check,
  CheckCircle2,
  Clipboard,
  Clock,
  Download,
  Edit3,
  Inbox,
  Loader2,
  Send,
  Sliders,
  X,
  Zap,
} from "lucide-react"
import { useCallback, useEffect, useMemo, useState } from "react"
import { useNavigate, useParams, useSearchParams } from "react-router-dom"
import { AssignTaskModal } from "../components/AssignTaskModal"
import { GUIDE_AGENT_PREFIX, MOCK_MEMORIES } from "../components/guide-mock-data"
import { InlineConfirm } from "../components/InlineConfirm"
import { Button, IconButton, ModalShell, RuntimeBadge, SegmentedControl, StatusPill } from "../components/ui"
import { useAsyncData } from "../hooks/use-async-data"
import type {
  AgentMemory,
  AgentRole,
  AgentRuntimeConfigs,
  AgentSession,
  BaseAgentOption,
  ConsolidationStats,
  CustomAgent,
  ModelInfo,
  PromptFragment,
} from "../lib/api-client"
import * as api from "../lib/api-client"
import { agentAvatar, COPY_FEEDBACK_MS } from "../lib/constants"
import { getConfigControls } from "../lib/session-config"
import { isCollaboratorAgent, useCustomAgentStore } from "../stores/custom-agent-store"
import { useInboxStore } from "../stores/inbox-store"
import { useRepoStore } from "../stores/repo-store"
import { useSessionStore } from "../stores/session-store"

const PINNED_MODELS_KEY = "pinned_models"
const SP_KEY = "__system_prompt__"

// Static class strings so Tailwind can pick them up.
const CATEGORY_PALETTE = [
  { bg: "bg-brand-tint", text: "text-selected" },
  { bg: "bg-status-info-bg", text: "text-status-info-fg" },
  { bg: "bg-status-success-bg", text: "text-status-success-fg" },
  { bg: "bg-status-running-bg", text: "text-status-running-fg" },
  { bg: "bg-status-warning-bg", text: "text-status-warning-fg" },
  { bg: "bg-status-error-bg", text: "text-status-error-fg" },
] as const

const CATEGORY_STYLE_GENERAL = { bg: "bg-elevated", text: "text-fg-4" } as const

function getCategoryStyle(category: string): { bg: string; text: string } {
  if (category === "general") return CATEGORY_STYLE_GENERAL
  let hash = 0
  for (let i = 0; i < category.length; i++) hash = ((hash << 5) - hash + category.charCodeAt(i)) | 0
  return CATEGORY_PALETTE[Math.abs(hash) % CATEGORY_PALETTE.length]
}

function formatRelativeTime(ts: number): string {
  const diff = Date.now() - ts
  const mins = Math.floor(diff / 60_000)
  if (mins < 1) return "刚刚"
  if (mins < 60) return `${mins} 分钟前`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days} 天前`
  return `${Math.floor(days / 30)} 个月前`
}

// ---------------------------------------------------------------------------
// VersionHistoryModal
// ---------------------------------------------------------------------------

const VERSION_ACTION_LABELS: Record<string, { label: string; color: string }> = {
  create: { label: "首次提取", color: "text-success" },
  update: { label: "重写", color: "text-accent" },
  merge: { label: "合并", color: "text-purple" },
  decay: { label: "衰减", color: "text-warn" },
  reinforce: { label: "强化", color: "text-success" },
  manual: { label: "手动编辑", color: "text-fg-3" },
}

function VersionHistoryModal({ memory, onClose }: { memory: AgentMemory; onClose: () => void }) {
  const versions = [...(memory.history ?? [])].reverse()

  return (
    <ModalShell
      open
      onClose={onClose}
      size="md"
      title={`版本历史 (${versions.length + 1} 个版本)`}
      icon={<Clock className="h-4 w-4" />}
    >
      <div className="space-y-3">
        <div className="rounded-xl border border-selected/35 bg-brand-tint p-3.5">
          <div className="mb-1 flex items-center gap-2 text-[11px]">
            <span className="font-semibold text-accent">当前版本</span>
            <span className="text-fg-4">{formatRelativeTime(memory.updatedAt)}</span>
            <span className="inline-flex items-center gap-0.5 font-mono tabular-nums text-fg-4">
              <Zap className="h-2.5 w-2.5 text-warn" />
              {memory.importance.toFixed(2)}
            </span>
          </div>
          <p className="text-xs leading-relaxed text-fg">{memory.content}</p>
        </div>

        {versions.map((v, i) => {
          const style = VERSION_ACTION_LABELS[v.action] ?? { label: v.action, color: "text-fg-4" }
          return (
            <div key={i} className="rounded-xl border border-line bg-base p-3.5">
              <div className="mb-1 flex items-center gap-2 text-[11px]">
                <span className={clsx("font-medium", style.color)}>{style.label}</span>
                <span className="text-fg-4">{formatRelativeTime(v.ts)}</span>
                <span className="inline-flex items-center gap-0.5 font-mono tabular-nums text-fg-4">
                  <Zap className="h-2.5 w-2.5 text-warn" />
                  {v.importance.toFixed(2)}
                </span>
                {v.source && <span className="text-fg-4">· {v.source}</span>}
              </div>
              <p className="text-xs leading-relaxed text-fg-3">{v.content}</p>
            </div>
          )
        })}

        {versions.length === 0 && <div className="py-4 text-center text-xs text-fg-4">暂无历史版本</div>}
      </div>
    </ModalShell>
  )
}

// ---------------------------------------------------------------------------
// MemoryItem
// ---------------------------------------------------------------------------

function MemoryItem({
  memory,
  categories,
  highlighted,
  onUpdate,
  onDelete,
}: {
  memory: AgentMemory
  categories: string[]
  highlighted?: boolean
  onUpdate: (memId: string, data: { content?: string; category?: string; importance?: number }) => Promise<void>
  onDelete: (memId: string) => Promise<void>
}) {
  const [editing, setEditing] = useState(false)
  const [content, setContent] = useState(memory.content)
  const [category, setCategory] = useState(memory.category)
  const [saving, setSaving] = useState(false)
  const [showHistory, setShowHistory] = useState(false)

  const style = getCategoryStyle(memory.category)
  const lastVersion = memory.history?.[memory.history.length - 1]
  const impChanged = lastVersion && Math.abs(lastVersion.importance - memory.importance) > 0.001

  const handleSave = async () => {
    setSaving(true)
    try {
      await onUpdate(memory.id, { content, category })
      setEditing(false)
    } finally {
      setSaving(false)
    }
  }

  if (editing) {
    return (
      <div className="rounded-lg border border-selected/40 bg-brand-tint/45 p-3 space-y-2">
        <textarea
          value={content}
          onChange={(e) => setContent(e.target.value)}
          rows={3}
          className="w-full resize-y rounded-md border border-strong bg-surface px-3 py-2 font-mono text-xs leading-relaxed text-fg placeholder:text-fg-4 focus:border-focus focus:outline-none"
        />
        <div className="flex items-center gap-3">
          <select
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            className="rounded-md border border-strong bg-surface px-2 py-1 text-xs text-fg focus:border-focus focus:outline-none"
          >
            {categories.map((cat) => (
              <option key={cat} value={cat}>
                {cat}
              </option>
            ))}
          </select>
          <div className="flex-1" />
          <button
            type="button"
            onClick={() => {
              setEditing(false)
              setContent(memory.content)
              setCategory(memory.category)
            }}
            className="rounded-md px-3 py-1 text-xs text-fg-4 hover:bg-elevated"
          >
            取消
          </button>
          <button
            type="button"
            onClick={() => void handleSave()}
            disabled={saving || !content.trim()}
            className="rounded-md bg-action-primary px-3 py-1 text-xs font-medium text-action-on-primary hover:bg-action-primary-hover disabled:opacity-40"
          >
            {saving ? "保存中…" : "保存"}
          </button>
        </div>
      </div>
    )
  }

  return (
    <div
      data-memory-id={memory.id}
      className={clsx(
        "group/mem rounded-lg border px-3 py-2.5 transition-colors",
        highlighted ? "border-selected/60 bg-brand-tint ring-1 ring-selected/30" : "border-line bg-base",
      )}
    >
      <div className="flex items-start gap-2">
        <span className={clsx("mt-0.5 shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium", style.bg, style.text)}>
          {memory.category}
        </span>
        <p className="min-w-0 flex-1 text-xs leading-relaxed text-fg">{memory.content}</p>
      </div>
      <div className="mt-1.5 flex items-center gap-2 text-[11px] text-fg-5">
        <span className="flex items-center gap-0.5">
          <Zap className="h-3 w-3" />
          {impChanged && lastVersion
            ? `${lastVersion.importance.toFixed(2)}→${memory.importance.toFixed(2)}`
            : memory.importance.toFixed(2)}
        </span>
        <span>·</span>
        <span>{formatRelativeTime(memory.updatedAt)}</span>
        {memory.supersededBy && (
          <>
            <span>·</span>
            <span className="text-status-warning-fg">
              {memory.supersededBy === "user-deleted"
                ? "已删除"
                : memory.supersededBy === "consolidated-out"
                  ? "已整理"
                  : "已合并"}
            </span>
          </>
        )}
        {memory.history &&
          memory.history.length > 0 &&
          (() => {
            const latest = memory.history[memory.history.length - 1]
            const versionStyle = VERSION_ACTION_LABELS[latest.action]
            return (
              <button
                type="button"
                onClick={() => setShowHistory(true)}
                data-guide={memory.id === "guide-mem-1" ? "agent-memory-version" : undefined}
                className={clsx(
                  "rounded px-1.5 py-0.5 text-[10px] font-medium transition-opacity hover:opacity-80",
                  latest.action === "update"
                    ? "bg-status-info-bg text-status-info-fg"
                    : latest.action === "merge"
                      ? "bg-status-running-bg text-status-running-fg"
                      : latest.action === "decay"
                        ? "bg-status-warning-bg text-status-warning-fg"
                        : latest.action === "reinforce"
                          ? "bg-status-success-bg text-status-success-fg"
                          : latest.action === "manual"
                            ? "bg-fg/10 text-fg-3"
                            : "bg-status-success-bg text-status-success-fg",
                )}
              >
                {versionStyle?.label ?? latest.action} · {memory.history.length}版
              </button>
            )
          })()}
        <div className="flex-1" />
        {!memory.supersededBy && (
          <div className="flex items-center gap-0.5 opacity-0 transition-opacity group-hover/mem:opacity-100">
            <InlineConfirm onConfirm={() => void onDelete(memory.id)}>
              <button type="button" onClick={() => setEditing(true)} className="rounded p-1 text-fg-5 hover:text-fg-3">
                <Edit3 className="h-3.5 w-3.5" />
              </button>
            </InlineConfirm>
          </div>
        )}
      </div>
      {showHistory && <VersionHistoryModal memory={memory} onClose={() => setShowHistory(false)} />}
    </div>
  )
}

// ---------------------------------------------------------------------------
// MemorySection
// ---------------------------------------------------------------------------

const CONSOLIDATION_INTERVAL_MS = 4 * 60 * 60 * 1_000

function formatNextRun(lastConsolidatedAt: number | null): string {
  if (!lastConsolidatedAt) return "下次：待定"
  const nextRun = lastConsolidatedAt + CONSOLIDATION_INTERVAL_MS
  const now = Date.now()
  if (nextRun <= now) return "下次：即将运行"
  const diff = nextRun - now
  const mins = Math.floor(diff / 60_000)
  if (mins < 60) return `下次：约 ${mins} 分钟后`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `下次：约 ${hours} 小时后`
  return `下次：约 ${Math.floor(hours / 24)} 天后`
}

function ConsolidationStatsBar({
  stats,
  running,
  onTrigger,
}: {
  stats: ConsolidationStats | null
  running: boolean
  onTrigger: () => void
}) {
  if (!stats) return null

  const a = stats.lastActions

  return (
    <div className="rounded-lg bg-elevated px-3 py-2 text-[11px] tabular-nums text-fg-5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span>
          {stats.lastConsolidatedAt ? `上次整理：${formatRelativeTime(stats.lastConsolidatedAt)}` : "尚未整理"}
        </span>
        <span className="text-fg-6">·</span>
        <span>{formatNextRun(stats.lastConsolidatedAt)}</span>
        <div className="flex-1" />
        <button
          type="button"
          onClick={onTrigger}
          disabled={running}
          className="rounded px-2 py-0.5 text-[10px] font-medium text-fg-4 transition-colors hover:bg-surface hover:text-fg-3 disabled:opacity-40"
        >
          {running ? "整理中…" : "立即整理"}
        </button>
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
        {a && (
          <>
            <span>
              {a.update} 更新 {a.merge} 合并 {a.delete} 清理 {a.decayed} 降权
            </span>
            <span className="text-fg-6">·</span>
          </>
        )}
        <span>活跃 {stats.totalActive} 条</span>
        <span className="text-fg-6">·</span>
        <span>衰减中 {stats.stale}</span>
      </div>
    </div>
  )
}

function MemorySection({ agentId, highlightMemoryId }: { agentId: string; highlightMemoryId?: string | null }) {
  const isMockAgent = agentId.startsWith(GUIDE_AGENT_PREFIX)
  const [filter, setFilter] = useState<string | null>(null)
  const [showSuperseded, setShowSuperseded] = useState(false)
  const [showSessions, setShowSessions] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [extracting, setExtracting] = useState(false)
  const [extractResult, setExtractResult] = useState<string | null>(null)
  const [consolidationStats, setConsolidationStats] = useState<ConsolidationStats | null>(null)
  const [consolidationRunning, setConsolidationRunning] = useState(false)

  // --- memories ---
  const {
    data: memoriesData,
    loading,
    reload: load,
  } = useAsyncData(
    () =>
      isMockAgent
        ? Promise.resolve(MOCK_MEMORIES)
        : api.listAgentMemories(agentId, { includeSuperseded: showSuperseded }),
    [agentId, showSuperseded, isMockAgent],
    { showErrorToast: !isMockAgent, errorMessage: "加载记忆失败" },
  )
  const memories = memoriesData ?? []

  // --- consolidation stats ---
  const loadStats = useCallback(() => {
    if (isMockAgent) return
    api
      .getMemoryConsolidationStats(agentId)
      .then(setConsolidationStats)
      .catch(() => setConsolidationStats(null))
  }, [agentId, isMockAgent])

  useEffect(() => {
    loadStats()
  }, [loadStats])

  useEffect(() => {
    if (!highlightMemoryId || loading) return
    const frame = requestAnimationFrame(() => {
      const escaped =
        typeof globalThis.CSS?.escape === "function"
          ? globalThis.CSS.escape(highlightMemoryId)
          : highlightMemoryId.replace(/"/g, '\\"')
      const el = document.querySelector(`[data-memory-id="${escaped}"]`)
      if (el && "scrollIntoView" in el) {
        el.scrollIntoView({ behavior: "smooth", block: "center" })
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [highlightMemoryId, loading, memories.length])

  const handleTriggerConsolidation = async () => {
    setConsolidationRunning(true)
    try {
      await api.triggerConsolidation(agentId)
    } catch {
      setConsolidationRunning(false)
      return
    }
    const pollInterval = setInterval(() => {
      api
        .getMemoryConsolidationStats(agentId)
        .then((s) => {
          setConsolidationStats(s)
          if (
            s.lastConsolidatedAt &&
            (!consolidationStats?.lastConsolidatedAt || s.lastConsolidatedAt > consolidationStats.lastConsolidatedAt)
          ) {
            clearInterval(pollInterval)
            setConsolidationRunning(false)
            void load()
          }
        })
        .catch(() => {})
    }, 5_000)
    setTimeout(() => {
      clearInterval(pollInterval)
      setConsolidationRunning(false)
    }, 300_000)
  }

  // --- sessions (loaded on demand) ---
  const { data: sessionsData, loading: sessionsLoading } = useAsyncData(
    () => api.listAgentSessions(agentId),
    [agentId, showSessions],
    { skip: !showSessions, errorMessage: "加载 Session 列表失败" },
  )
  const sessions = sessionsData ?? []

  const allActive = memories.filter((m) => !m.supersededBy)
  const active = filter ? allActive.filter((m) => m.category === filter) : allActive
  const superseded = memories.filter((m) => m.supersededBy)
  const extractedSessionIds = useMemo(() => new Set(memories.map((m) => m.sessionId).filter(Boolean)), [memories])

  const handleUpdate = async (memId: string, data: { content?: string; category?: string; importance?: number }) => {
    await api.updateAgentMemory(agentId, memId, data)
    await load()
  }

  const handleDelete = async (memId: string) => {
    await api.deleteAgentMemory(agentId, memId)
    await load()
  }

  const toggleSession = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const handleExtract = async () => {
    if (selected.size === 0) return
    setExtracting(true)
    setExtractResult(null)
    try {
      const res = await api.extractAgentMemories(agentId, [...selected])
      const r = res as Record<string, unknown>
      const results = r.results as Array<{ sessionId: string; status: string; actions?: number; error?: string }>
      if (results) {
        const ok = results.filter((x) => x.status === "ok")
        const failed = results.filter((x) => x.status !== "ok")
        if (ok.length > 0) setExtractResult(`提取成功 ${ok.reduce((s, x) => s + (x.actions ?? 0), 0)} 条记忆`)
        if (failed.length > 0)
          setExtractResult((prev) => (prev ? `${prev}；` : "") + failed.map((x) => x.error ?? x.status).join("；"))
        if (ok.length > 0) await load()
      }
      setSelected(new Set())
    } catch (err) {
      setExtractResult(`请求失败: ${err instanceof Error ? err.message : String(err)}`)
    }
    setExtracting(false)
  }

  const categories = useMemo(() => {
    const cats = new Set(allActive.map((m) => m.category))
    return [...cats].sort()
  }, [allActive])

  return (
    <section data-guide="agent-memory-section" className="rounded-xl border border-line bg-surface p-5 space-y-4">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Brain className="h-4 w-4 text-status-running-fg" />
          <h2 className="text-sm font-semibold text-fg">记忆</h2>
          {!loading && (
            <span className="rounded-full bg-elevated px-1.5 py-0.5 text-[10px] tabular-nums text-fg-4">
              {active.length}
            </span>
          )}
        </div>
      </div>

      <ConsolidationStatsBar
        stats={consolidationStats}
        running={consolidationRunning}
        onTrigger={() => void handleTriggerConsolidation()}
      />

      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={() => setFilter(null)}
          className={clsx(
            "rounded-full px-2.5 py-0.5 text-[11px] font-medium transition-colors",
            filter === null ? "bg-fg/10 text-fg" : "text-fg-4 hover:text-fg-3",
          )}
        >
          全部
        </button>
        {categories.map((cat) => {
          const s = getCategoryStyle(cat)
          return (
            <button
              key={cat}
              type="button"
              onClick={() => setFilter(filter === cat ? null : cat)}
              className={clsx(
                "rounded-full px-2.5 py-0.5 text-[11px] font-medium transition-colors",
                filter === cat ? clsx(s.bg, s.text) : "text-fg-4 hover:text-fg-3",
              )}
            >
              {cat}
            </button>
          )
        })}
      </div>

      {loading ? (
        <div className="flex items-center justify-center py-8">
          <Loader2 className="h-4 w-4 fs-spin text-fg-5" />
        </div>
      ) : active.length === 0 && superseded.length === 0 ? (
        <div className="py-8 text-center text-xs text-fg-5">暂无记忆。使用此 Agent 完成 Session 后将自动提取。</div>
      ) : (
        <div className="space-y-1.5">
          {active.map((m) => (
            <MemoryItem
              key={m.id}
              memory={m}
              categories={categories}
              highlighted={highlightMemoryId === m.id}
              onUpdate={handleUpdate}
              onDelete={handleDelete}
            />
          ))}
          {superseded.length > 0 && (
            <div className="pt-1">
              <button
                type="button"
                onClick={() => setShowSuperseded(!showSuperseded)}
                className="flex items-center gap-1 text-[11px] text-fg-5 hover:text-fg-3"
              >
                <span>{showSuperseded ? "▾" : "▸"}</span>
                已合并/已删除 ({superseded.length})
              </button>
              {showSuperseded && (
                <div className="mt-1.5 space-y-1.5 opacity-60">
                  {superseded.map((m) => (
                    <MemoryItem
                      key={m.id}
                      memory={m}
                      categories={categories}
                      onUpdate={handleUpdate}
                      onDelete={handleDelete}
                    />
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      <div className="border-t border-line pt-3">
        <button
          type="button"
          onClick={() => setShowSessions(!showSessions)}
          className="flex items-center gap-1.5 text-xs font-medium text-fg-4 hover:text-fg-3"
        >
          <Clock className="h-3.5 w-3.5" />
          <span>{showSessions ? "▾" : "▸"} 从 Session 提取记忆</span>
        </button>

        {showSessions && (
          <div className="mt-2 space-y-1.5">
            {sessionsLoading ? (
              <div className="flex items-center justify-center py-4">
                <Loader2 className="h-4 w-4 fs-spin text-fg-5" />
              </div>
            ) : sessions.length === 0 ? (
              <p className="py-4 text-center text-xs text-fg-5">暂无 Session 记录。</p>
            ) : (
              <>
                <div className="max-h-64 space-y-1 overflow-y-auto">
                  {sessions.map((s) => {
                    const extracted = extractedSessionIds.has(s.id)
                    return (
                      <label
                        key={s.id}
                        className={clsx(
                          "flex cursor-pointer items-center gap-2.5 rounded-md border px-3 py-2 transition-colors",
                          selected.has(s.id)
                            ? "border-selected/45 bg-brand-tint"
                            : "border-line bg-base hover:bg-elevated/60",
                        )}
                      >
                        <input
                          type="checkbox"
                          checked={selected.has(s.id)}
                          onChange={() => toggleSession(s.id)}
                          className="h-3.5 w-3.5 shrink-0 cursor-pointer rounded border-strong accent-action-primary"
                        />
                        <div className="min-w-0 flex-1">
                          <span className="block truncate text-xs text-fg">{s.title || s.id.slice(-8)}</span>
                          <span className="text-[11px] text-fg-5">{formatRelativeTime(s.timeCreated)}</span>
                        </div>
                        <span
                          className={clsx(
                            "shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium",
                            extracted ? "bg-status-success-bg text-status-success-fg" : "bg-elevated text-fg-5",
                          )}
                        >
                          {extracted ? "已提取" : "未提取"}
                        </span>
                      </label>
                    )
                  })}
                </div>
                {selected.size > 0 && (
                  <button
                    type="button"
                    onClick={() => void handleExtract()}
                    disabled={extracting}
                    className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-action-primary py-2 text-xs font-medium text-action-on-primary transition-colors hover:bg-action-primary-hover disabled:opacity-40"
                  >
                    {extracting ? <Loader2 className="h-3.5 w-3.5 fs-spin" /> : <Brain className="h-3.5 w-3.5" />}
                    {extracting ? "提取中…" : `提取选中 Session 的记忆 (${selected.size})`}
                  </button>
                )}
                {extractResult && (
                  <p
                    className={clsx(
                      "mt-1.5 rounded-md px-3 py-1.5 text-xs",
                      extractResult.includes("成功")
                        ? "bg-status-success-bg text-status-success-fg"
                        : "bg-status-error-bg text-status-error-fg",
                    )}
                  >
                    {extractResult}
                  </p>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </section>
  )
}

// ---------------------------------------------------------------------------
// SessionList
// ---------------------------------------------------------------------------

function shortRepoName(name: string): string {
  const idx = name.lastIndexOf("/")
  return idx >= 0 ? name.slice(idx + 1) : name
}

function CollaboratorWorkbench({
  sessions,
  loading,
  onAssign,
}: {
  sessions: AgentSession[]
  loading: boolean
  onAssign: () => void
}) {
  const navigate = useNavigate()
  const setActiveRepo = useRepoStore((s) => s.setActiveRepo)

  const activeSessions = sessions.filter(
    (s) =>
      s.liveStatus === "busy" ||
      s.liveStatus === "retry" ||
      (s.triageStatus === "inbox" && (s.eventType === "needs_input" || s.eventType === "error")),
  )
  const activeIds = new Set(activeSessions.map((s) => s.id))
  const recentSessions = sessions.filter((s) => !activeIds.has(s.id))

  const openInInbox = (s: AgentSession) => {
    const inbox = useInboxStore.getState()
    if (s.liveStatus === "busy" || s.liveStatus === "retry") {
      inbox.setBucket("running")
    } else if (s.triageStatus === "archived") {
      inbox.setBucket("archived")
    } else {
      inbox.setBucket("inbox")
    }
    navigate("/inbox")
    setTimeout(() => void useInboxStore.getState().selectItem(s.id), 150)
  }

  const openInWorkspace = (s: AgentSession) => {
    if (!s.repoId || !s.repoName) return
    setActiveRepo(s.repoId)
    useSessionStore.setState({ activeSessionId: s.id })
    navigate(`/${encodeURIComponent(s.repoName)}/run`)
  }

  const renderRow = (s: AgentSession) => {
    const isRunning = s.liveStatus === "busy" || s.liveStatus === "retry"
    const needsInput = !isRunning && s.eventType === "needs_input" && s.triageStatus === "inbox"
    const isErr = !isRunning && s.eventType === "error" && s.triageStatus === "inbox"

    return (
      <div
        key={s.id}
        className="flex items-start gap-3 rounded-lg border border-line bg-base px-4 py-3 transition-colors hover:border-selected/45"
      >
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            {isRunning ? (
              <span className="inline-flex items-center gap-1 rounded bg-status-running-bg px-1.5 py-0.5 font-mono text-[10px] text-status-running-fg">
                <Loader2 className="h-2.5 w-2.5 animate-spin" />
                运行中
              </span>
            ) : needsInput ? (
              <span className="inline-flex items-center gap-1 rounded bg-status-warning-bg px-1.5 py-0.5 font-mono text-[10px] text-status-warning-fg">
                <AlertTriangle className="h-2.5 w-2.5" />
                需确认
              </span>
            ) : isErr ? (
              <span className="inline-flex items-center gap-1 rounded bg-status-error-bg px-1.5 py-0.5 font-mono text-[10px] text-status-error-fg">
                <AlertTriangle className="h-2.5 w-2.5" />
                出错
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 rounded bg-status-success-bg px-1.5 py-0.5 font-mono text-[10px] text-status-success-fg">
                <CheckCircle2 className="h-2.5 w-2.5" />
                已交付
              </span>
            )}
            {s.repoName && (
              <span className="inline-flex items-center gap-1 rounded bg-elevated px-1.5 py-0.5 font-mono text-[10px] text-fg-3">
                <Box className="h-2.5 w-2.5 text-fg-5" />
                {shortRepoName(s.repoName)}
              </span>
            )}
            <span className="min-w-0 truncate text-xs font-medium text-fg">{s.title || s.id.slice(-8)}</span>
          </div>

          {s.previewText && <p className="mt-1 line-clamp-1 text-[11px] text-fg-4">{s.previewText}</p>}

          <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-[10px] text-fg-5">
            <span>{formatRelativeTime(s.timeUpdated || s.timeCreated)}</span>
            {s.cost > 0 && <span>· ${s.cost.toFixed(4)}</span>}
            {(s.tokensInput > 0 || s.tokensOutput > 0) && (
              <span>· {Math.round((s.tokensInput + s.tokensOutput) / 1000)}K tokens</span>
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => openInInbox(s)}
            title="在收件箱中查看决策摘要"
            className="inline-flex items-center gap-1 rounded-md border border-strong bg-surface px-2 py-1 text-[11px] text-fg-3 transition-colors hover:border-focus hover:text-link"
          >
            <Inbox className="h-3 w-3" />
            <span className="hidden sm:inline">收件箱</span>
          </button>
          {s.repoId && s.repoName && (
            <button
              type="button"
              onClick={() => openInWorkspace(s)}
              title="打开完整运行面板"
              className="inline-flex items-center gap-1 rounded-md border border-strong bg-surface px-2 py-1 text-[11px] text-fg-3 transition-colors hover:border-focus hover:text-link"
            >
              <span className="hidden sm:inline">工作区</span>
              <ArrowUpRight className="h-3 w-3" />
            </button>
          )}
        </div>
      </div>
    )
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <Loader2 className="h-5 w-5 fs-spin text-fg-5" />
      </div>
    )
  }

  if (sessions.length === 0) {
    return (
      <section className="flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-line bg-surface/50 py-14 text-center">
        <Briefcase className="h-8 w-8 text-fg-6" />
        <div>
          <p className="text-sm font-medium text-fg-3">还没有执行过任务</p>
          <p className="mt-0.5 text-xs text-fg-5">点击下方按钮直接给这位协作者派发第一个跨仓库任务</p>
        </div>
        <button
          type="button"
          onClick={onAssign}
          className="flex items-center gap-1.5 rounded-md bg-action-primary px-3.5 py-1.5 text-xs font-medium text-action-on-primary transition-colors hover:bg-action-primary-hover"
        >
          <Send className="h-3.5 w-3.5" />
          立即派发任务
        </button>
      </section>
    )
  }

  return (
    <div className="space-y-4">
      {activeSessions.length > 0 && (
        <section className="fs-card space-y-2.5 rounded-xl border-status-running-border/40 p-4">
          <div className="flex items-center gap-2">
            <Activity className="h-3.5 w-3.5 text-accent" />
            <h2 className="text-xs font-semibold uppercase tracking-wider text-fg-2">
              活跃 / 待处理 ({activeSessions.length})
            </h2>
          </div>
          <div className="space-y-2">{activeSessions.map(renderRow)}</div>
        </section>
      )}

      <section className="fs-card space-y-2.5 rounded-xl p-4">
        <div className="flex items-center gap-2">
          <Clock className="h-3.5 w-3.5 text-fg-4" />
          <h2 className="text-xs font-semibold uppercase tracking-wider text-fg-3">
            跨仓库任务记录 ({recentSessions.length})
          </h2>
        </div>
        {recentSessions.length === 0 ? (
          <p className="py-4 text-center text-xs text-fg-4">暂无其他历史记录</p>
        ) : (
          <div className="space-y-2">{recentSessions.map(renderRow)}</div>
        )}
      </section>
    </div>
  )
}

// ---------------------------------------------------------------------------
// ConfigSection — edit agent configuration
// ---------------------------------------------------------------------------

function ConfigSection({
  agent,
  fragments,
  baseAgents,
  onSave,
}: {
  agent: CustomAgent
  fragments: PromptFragment[]
  baseAgents: BaseAgentOption[]
  onSave: (data: {
    name: string
    description?: string
    runtimeType?: string | null
    baseAgent?: string
    model?: string | null
    variant?: string | null
    mode?: string | null
    runtimeConfigs?: AgentRuntimeConfigs
    memoryModel?: string | null
    role?: AgentRole
    systemPrompt?: string
    systemPromptPosition?: number
    fragmentIds?: string[]
  }) => Promise<void>
}) {
  const activeRepoId = useRepoStore((s) => s.activeRepoId)
  const [editing, setEditing] = useState(false)
  const [name, setName] = useState(agent.name)
  const [description, setDescription] = useState(agent.description ?? "")
  const [role, setRole] = useState<AgentRole>(agent.role ?? "worker")
  const [runtimeType, setRuntimeType] = useState(agent.runtimeType ?? "")
  const [baseAgent, setBaseAgent] = useState(agent.baseAgent)
  const [model, setModel] = useState(agent.model ?? "")
  const [variant, setVariant] = useState(agent.variant ?? "")
  const [mode, setMode] = useState(agent.mode ?? "")
  const [runtimeConfigs, setRuntimeConfigs] = useState<AgentRuntimeConfigs>(() => ({ ...(agent.runtimeConfigs ?? {}) }))
  const [profileTab, setProfileTab] = useState<string>("codex")
  const [profileModelChoices, setProfileModelChoices] = useState<Array<{ value: string; label: string }>>([])
  const [profileThoughtChoices, setProfileThoughtChoices] = useState<Array<{ value: string; label: string }>>([])
  const [memoryModel, setMemoryModel] = useState(agent.memoryModel ?? "")
  const [systemPrompt, setSystemPrompt] = useState(agent.systemPrompt)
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
    const repoKey = activeRepoId || "__commander__"
    const isSessionCfgTab = profileTab === "codex" || profileTab === "claude-code" || profileTab === "antigravity"
    if (!editing || !isSessionCfgTab) {
      setProfileModelChoices([])
      setProfileThoughtChoices([])
      return
    }
    let cancelled = false
    void api
      .getDefaultSessionConfig(repoKey, profileTab)
      .then((cfg) => {
        if (cancelled) return
        const controls = getConfigControls(cfg)
        setProfileModelChoices(controls.find((c) => c.configId === "model")?.options ?? [])
        setProfileThoughtChoices(controls.find((c) => c.configId === "thought_level")?.options ?? [])
      })
      .catch(() => {
        if (!cancelled) {
          setProfileModelChoices([])
          setProfileThoughtChoices([])
        }
      })
    return () => {
      cancelled = true
    }
  }, [editing, activeRepoId, profileTab])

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
        const filtered = pinnedIds.length > 0 ? models.filter((m) => pinnedIds.includes(m.id)) : models
        setPinnedModels(filtered.length > 0 ? filtered : models)
      } catch {
        if (!cancelled) setPinnedModels([])
      }
    })()
    return () => {
      cancelled = true
    }
  }, [activeRepoId])

  const [orderedItems, setOrderedItems] = useState<string[]>(() => {
    const fragIds = agent.fragments.map((f) => f.id)
    const pos = agent.systemPromptPosition ?? -1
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
    .map((id) => (id === SP_KEY ? systemPrompt : fragments.find((f) => f.id === id)?.content))
    .filter(Boolean)
    .join("\n\n---\n\n")

  const submit = async () => {
    if (!name.trim()) return
    if (!isSystem && !usesSessionConfig && !baseAgent) return
    setSaving(true)
    try {
      const nextRuntimeConfigs: AgentRuntimeConfigs = { ...runtimeConfigs }
      if (runtimeType) {
        nextRuntimeConfigs[runtimeType] = {
          ...(nextRuntimeConfigs[runtimeType] ?? {}),
          ...(model.trim() ? { model: model.trim() } : {}),
          ...(variant.trim() ? { variant: variant.trim() } : {}),
          ...(usesSessionConfig && mode.trim() ? { mode: mode.trim() } : {}),
        }
      }
      await onSave({
        name: name.trim(),
        description: description.trim() || undefined,
        role,
        runtimeType: runtimeType || null,
        baseAgent: usesSessionConfig ? baseAgent.trim() : baseAgent,
        model: model.trim() || null,
        variant: variant.trim() || null,
        mode: usesSessionConfig ? mode.trim() || null : null,
        runtimeConfigs: nextRuntimeConfigs,
        memoryModel: memoryModel.trim() || null,
        systemPrompt,
        systemPromptPosition: spPosition,
        fragmentIds: selectedIds,
      })
      setEditing(false)
    } finally {
      setSaving(false)
    }
  }

  const isSystem = agent.isSystem >= 1
  const baseAgentOptions: BaseAgentOption[] = baseAgents.some((a) => a.name === baseAgent)
    ? baseAgents
    : [{ name: baseAgent, source: "local" }, ...baseAgents]

  if (!editing) {
    return (
      <section className="rounded-xl border border-line bg-surface p-5">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-fg">配置</h2>
          <button
            type="button"
            onClick={() => setEditing(true)}
            className="flex items-center gap-1 rounded-md border border-line px-2.5 py-1 text-xs text-fg-4 transition-colors hover:bg-elevated hover:text-fg-3"
          >
            <Edit3 className="h-3 w-3" /> 编辑
          </button>
        </div>
        <div className="mt-3 space-y-2.5">
          <div className="flex items-center gap-2 text-xs">
            <span className="w-20 shrink-0 text-fg-5">角色定位</span>
            <span className="font-medium text-fg">
              {agent.role === "commander" ? "指挥官（Commander）" : "执行者（Worker）"}
            </span>
          </div>
          <div className="flex items-center gap-2 text-xs">
            <span className="w-20 shrink-0 text-fg-5">执行引擎</span>
            <span className="font-mono text-fg">
              {agent.runtimeType === "antigravity"
                ? "Antigravity"
                : agent.runtimeType === "codex"
                  ? "Codex"
                  : agent.runtimeType === "opencode"
                    ? "OpenCode"
                    : agent.runtimeType === "claude-code"
                      ? "Claude Code"
                      : "跟随仓库默认"}
            </span>
          </div>
          <div className="flex items-center gap-2 text-xs">
            <span className="w-20 shrink-0 text-fg-5">
              {agent.runtimeType === "antigravity"
                ? "AGY Agent"
                : agent.runtimeType === "claude-code"
                  ? "Claude Agent"
                  : "Base Agent"}
            </span>
            <span className="font-mono text-fg">{agent.baseAgent || "默认"}</span>
          </div>
          <div className="flex items-center gap-2 text-xs">
            <span className="w-20 shrink-0 text-fg-5">模型</span>
            <span className="font-mono text-fg">{agent.model || "默认"}</span>
          </div>
          <div className="flex items-center gap-2 text-xs">
            <span className="w-20 shrink-0 text-fg-5">
              {agent.runtimeType === "antigravity" ||
              agent.runtimeType === "codex" ||
              agent.runtimeType === "claude-code"
                ? "Thinking"
                : "Variant"}
            </span>
            <span className="font-mono text-fg">{agent.variant || "默认"}</span>
          </div>
          {(agent.runtimeType === "antigravity" ||
            agent.runtimeType === "codex" ||
            agent.runtimeType === "claude-code") && (
            <div className="flex items-center gap-2 text-xs">
              <span className="w-20 shrink-0 text-fg-5">默认模式</span>
              <span className="font-mono text-fg">{agent.mode || "默认"}</span>
            </div>
          )}
          <div className="flex items-center gap-2 text-xs">
            <span className="w-20 shrink-0 text-fg-5">记忆模型</span>
            <span className="font-mono text-fg">{agent.memoryModel || "跟随主模型"}</span>
          </div>
          {agent.runtimeConfigs && Object.keys(agent.runtimeConfigs).length > 0 && (
            <div className="flex items-start gap-2 text-xs">
              <span className="w-20 shrink-0 pt-0.5 text-fg-5">引擎预设</span>
              <div className="flex flex-wrap gap-1.5">
                {Object.entries(agent.runtimeConfigs).map(([rt, cfg]) => {
                  if (!cfg) return null
                  const summary = [
                    cfg.model ? `model=${cfg.model}` : null,
                    cfg.variant ? `thinking=${cfg.variant}` : null,
                    cfg.mode ? `mode=${cfg.mode}` : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")
                  if (!summary) return null
                  return (
                    <span
                      key={rt}
                      className="rounded-md border border-line bg-base px-2 py-0.5 font-mono text-[11px] text-fg-3"
                    >
                      <span className="font-semibold text-fg">{rt}</span>: {summary}
                    </span>
                  )
                })}
              </div>
            </div>
          )}
          {agent.fragments.length > 0 && (
            <div className="flex items-start gap-2 text-xs">
              <span className="w-20 shrink-0 pt-0.5 text-fg-5">片段</span>
              <div className="flex flex-wrap gap-1">
                {agent.fragments.map((f) => (
                  <span
                    key={f.id}
                    className="rounded bg-status-info-bg px-1.5 py-0.5 text-[10px] font-medium text-status-info-fg"
                  >
                    {f.name}
                  </span>
                ))}
              </div>
            </div>
          )}
          {agent.systemPrompt && (
            <div className="flex items-start gap-2 text-xs">
              <span className="w-20 shrink-0 pt-0.5 text-fg-5">补充指令</span>
              <p className="min-w-0 truncate font-mono text-fg-4">{agent.systemPrompt}</p>
            </div>
          )}
        </div>
      </section>
    )
  }

  return (
    <section className="rounded-xl border border-selected/35 bg-surface p-5 space-y-3">
      <h2 className="text-sm font-semibold text-fg">编辑配置</h2>
      {!isSystem && (
        <>
          <div className="flex flex-wrap gap-3">
            <label className="min-w-44 flex-1">
              <span className="text-xs font-medium text-fg-3">名称</span>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="mt-1 w-full rounded-md border border-strong bg-base px-3 py-1.5 text-sm text-fg focus:border-focus focus:outline-none"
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
        </>
      )}
      {isSystem && (
        <label className="block w-44">
          <span className="text-xs font-medium text-fg-3">执行引擎</span>
          <select
            value={runtimeType}
            onChange={(e) => {
              setRuntimeType(e.target.value)
              setModel("")
              setVariant("")
              setMode("")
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
      )}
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
      {/* Per-Runtime Independent Profiles */}
      <div className="space-y-2.5 rounded-lg border border-line bg-base/50 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <span className="text-xs font-medium text-fg-2">多引擎独立参数预设</span>
            <p className="text-[11px] text-fg-5">按执行引擎分别保存模型、Thinking 与权限模式，切换引擎时自动匹配。</p>
          </div>
          <div className="flex gap-1 rounded-lg border border-line bg-base p-0.5">
            {(
              [
                { id: "codex", label: "Codex" },
                { id: "claude-code", label: "Claude Code" },
                { id: "antigravity", label: "Antigravity" },
                { id: "opencode", label: "OpenCode" },
              ] as const
            ).map((tab) => {
              const hasCfg = Boolean(
                runtimeConfigs[tab.id]?.model || runtimeConfigs[tab.id]?.variant || runtimeConfigs[tab.id]?.mode,
              )
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setProfileTab(tab.id)}
                  className={clsx(
                    "rounded-md px-2 py-1 font-mono text-[11px] transition-colors",
                    profileTab === tab.id ? "bg-brand-tint font-semibold text-selected" : "text-fg-4 hover:text-fg-2",
                  )}
                >
                  {tab.label}
                  {hasCfg && (
                    <span className="ml-1 inline-block h-1.5 w-1.5 rounded-full bg-status-success-solid align-middle" />
                  )}
                </button>
              )
            })}
          </div>
        </div>

        {(() => {
          const cur = runtimeConfigs[profileTab] ?? {}
          const updateTabField = (field: "model" | "variant" | "mode", val: string) => {
            setRuntimeConfigs((prev) => {
              const nextEntry = { ...(prev[profileTab] ?? {}) }
              if (val.trim()) nextEntry[field] = val.trim()
              else delete nextEntry[field]
              const next = { ...prev }
              if (Object.keys(nextEntry).length > 0) next[profileTab] = nextEntry
              else delete next[profileTab]
              return next
            })
          }
          const isTabSessionConfig = profileTab !== "opencode"
          return (
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              <label className="block">
                <span className="text-[11px] text-fg-4">模型</span>
                <select
                  value={cur.model ?? ""}
                  onChange={(e) => updateTabField("model", e.target.value)}
                  className="mt-1 w-full rounded-md border border-strong bg-base px-2.5 py-1.5 font-mono text-xs text-fg focus:border-focus focus:outline-none"
                >
                  <option value="">默认模型</option>
                  {cur.model &&
                    !(isTabSessionConfig
                      ? profileModelChoices.some((m) => m.value === cur.model)
                      : pinnedModels.some((m) => m.id === cur.model)) && <option value={cur.model}>{cur.model}</option>}
                  {isTabSessionConfig
                    ? profileModelChoices.map((m) => (
                        <option key={m.value} value={m.value}>
                          {m.label}
                        </option>
                      ))
                    : pinnedModels.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.name || m.id}
                        </option>
                      ))}
                </select>
              </label>

              <label className="block">
                <span className="text-[11px] text-fg-4">{isTabSessionConfig ? "Thinking" : "Variant"}</span>
                <select
                  value={cur.variant ?? ""}
                  onChange={(e) => updateTabField("variant", e.target.value)}
                  className="mt-1 w-full rounded-md border border-strong bg-base px-2.5 py-1.5 font-mono text-xs text-fg focus:border-focus focus:outline-none"
                >
                  <option value="">默认</option>
                  {isTabSessionConfig ? (
                    profileThoughtChoices.length > 0 ? (
                      profileThoughtChoices.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label || opt.value}
                        </option>
                      ))
                    ) : (
                      <>
                        <option value="low">low</option>
                        <option value="medium">medium</option>
                        <option value="high">high</option>
                        <option value="xhigh">xhigh</option>
                        <option value="max">max</option>
                      </>
                    )
                  ) : (
                    <>
                      <option value="high">high</option>
                      <option value="max">max</option>
                    </>
                  )}
                </select>
              </label>

              {isTabSessionConfig && (
                <label className="block">
                  <span className="text-[11px] text-fg-4">权限模式</span>
                  <select
                    value={cur.mode ?? ""}
                    onChange={(e) => updateTabField("mode", e.target.value)}
                    className="mt-1 w-full rounded-md border border-strong bg-base px-2.5 py-1.5 font-mono text-xs text-fg focus:border-focus focus:outline-none"
                  >
                    <option value="">默认{agent.role === "commander" ? "（指挥官自动 Bypass）" : ""}</option>
                    <option value="bypass">bypass（免审 + 黑名单保护）</option>
                    {profileTab === "codex" ? (
                      <>
                        <option value="on-request">on-request（按需审批）</option>
                        <option value="untrusted">untrusted（严格审批）</option>
                        <option value="read-only">read-only（只读）</option>
                      </>
                    ) : profileTab === "claude-code" ? (
                      <>
                        <option value="auto">auto（智能审批）</option>
                        <option value="acceptEdits">acceptEdits（自动改文件）</option>
                        <option value="plan">plan（规划只读）</option>
                        <option value="default">default（按需审批）</option>
                      </>
                    ) : (
                      <>
                        <option value="auto">auto</option>
                        <option value="accept-edits">accept-edits</option>
                        <option value="plan">plan</option>
                        <option value="default">default</option>
                      </>
                    )}
                  </select>
                </label>
              )}
            </div>
          )
        })()}
      </div>

      <div>
        <span className="text-xs font-medium text-fg-3">记忆提取/整理模型</span>
        <select
          value={memoryModel}
          onChange={(e) => setMemoryModel(e.target.value)}
          className="mt-1 w-full rounded-md border border-strong bg-base px-3 py-1.5 font-mono text-sm text-fg focus:border-focus focus:outline-none"
        >
          <option value="">跟随主模型</option>
          {pinnedModels.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name || m.id}
            </option>
          ))}
        </select>
      </div>

      {!isSystem && (
        <>
          <div>
            <span className="text-xs font-medium text-fg-3">提示词组合</span>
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
                          className="text-[10px] leading-none text-fg-5 hover:text-fg-2 disabled:opacity-30"
                        >
                          ▲
                        </button>
                        <button
                          type="button"
                          onClick={() => moveItem(idx, 1)}
                          disabled={idx === orderedItems.length - 1}
                          className="text-[10px] leading-none text-fg-5 hover:text-fg-2 disabled:opacity-30"
                        >
                          ▼
                        </button>
                      </div>
                      <span className="flex-1 truncate text-xs font-medium text-status-warning-fg">✎ 补充指令</span>
                    </div>
                  )
                }
                const frag = fragments.find((f) => f.id === id)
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
                        className="text-[10px] leading-none text-fg-5 hover:text-fg-2 disabled:opacity-30"
                      >
                        ▲
                      </button>
                      <button
                        type="button"
                        onClick={() => moveItem(idx, 1)}
                        disabled={idx === orderedItems.length - 1}
                        className="text-[10px] leading-none text-fg-5 hover:text-fg-2 disabled:opacity-30"
                      >
                        ▼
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
              {fragments.filter((f) => !selectedIds.includes(f.id)).length > 0 && (
                <select
                  value=""
                  onChange={(e) => {
                    if (e.target.value) toggleFragment(e.target.value)
                  }}
                  className="w-full rounded border border-dashed border-strong bg-base px-2 py-1 text-xs text-fg-4 focus:border-focus focus:outline-none"
                >
                  <option value="">+ 添加片段…</option>
                  {fragments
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
              rows={4}
              className="mt-1 w-full resize-y rounded-md border border-strong bg-base px-3 py-2 font-mono text-sm leading-relaxed text-fg focus:border-focus focus:outline-none"
            />
          </label>

          {(selectedIds.length > 0 || systemPrompt) && (
            <div>
              <button
                type="button"
                onClick={() => setShowPreview(!showPreview)}
                className="flex items-center gap-1 text-xs font-medium text-fg-4 hover:text-fg-3"
              >
                <span>{showPreview ? "▾" : "▸"}</span> 预览最终提示词
              </button>
              {showPreview && (
                <pre className="mt-1 max-h-48 overflow-auto rounded border border-line bg-elevated px-3 py-2 font-mono text-xs leading-relaxed text-fg-4">
                  {preview || "(空)"}
                </pre>
              )}
            </div>
          )}
        </>
      )}

      <div className="flex justify-end gap-2 pt-1">
        <button
          type="button"
          onClick={() => setEditing(false)}
          className="rounded-md px-3 py-1.5 text-xs text-fg-4 hover:bg-elevated"
        >
          取消
        </button>
        <button
          type="button"
          onClick={() => void submit()}
          disabled={saving || !name.trim()}
          className="rounded-md bg-action-primary px-4 py-1.5 text-xs font-medium text-action-on-primary hover:bg-action-primary-hover disabled:opacity-40"
        >
          {saving ? "保存中…" : "保存"}
        </button>
      </div>
    </section>
  )
}

// ---------------------------------------------------------------------------
// AgentDetailPage
// ---------------------------------------------------------------------------

export function AgentDetailPage() {
  const { agentId } = useParams<{ agentId: string }>()
  const [searchParams] = useSearchParams()
  const navigate = useNavigate()
  const repos = useRepoStore((s) => s.repos)
  const agents = useCustomAgentStore((s) => s.agents)
  const agentsLoaded = useCustomAgentStore((s) => s.loaded)
  const agent = agents.find((a) => a.id === agentId)
  const isMockAgent = Boolean(agentId?.startsWith(GUIDE_AGENT_PREFIX))

  const urlTab = searchParams.get("tab")
  const highlightMemoryId = searchParams.get("memoryId")
  const initialTab =
    urlTab === "memory" || urlTab === "config" || urlTab === "workbench" ? urlTab : isMockAgent ? "memory" : "workbench"
  const [activeTab, setActiveTab] = useState<"workbench" | "memory" | "config">(initialTab)
  const [assignOpen, setAssignOpen] = useState(false)

  const { data: fragmentsData } = useAsyncData(() => api.listGlobalFragments(), [agentId], {
    errorMessage: "加载提示词片段失败",
  })
  const { data: baseAgentsData } = useAsyncData(() => api.listBaseAgents(), [], {
    errorMessage: "加载 Base Agent 列表失败",
  })
  const {
    data: sessionsData,
    loading: sessionsLoading,
    reload: reloadSessions,
  } = useAsyncData(
    () => (agentId && !isMockAgent ? api.listAgentSessions(agentId) : Promise.resolve([])),
    [agentId, isMockAgent],
    { errorMessage: "加载任务记录失败" },
  )

  const fragments = fragmentsData ?? []
  const agentSessions = sessionsData ?? []
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (isMockAgent) {
      setActiveTab("memory")
    } else if (urlTab === "memory" || urlTab === "config" || urlTab === "workbench") {
      setActiveTab(urlTab)
    }
  }, [isMockAgent, urlTab])

  useEffect(() => {
    if (agentsLoaded && agents.length > 0 && !agent) {
      navigate("/agents", { replace: true })
    }
  }, [agentsLoaded, agents, agent, navigate])

  const handleSave = async (data: {
    name: string
    description?: string
    role?: AgentRole
    runtimeType?: string | null
    baseAgent?: string
    model?: string | null
    variant?: string | null
    mode?: string | null
    runtimeConfigs?: AgentRuntimeConfigs
    memoryModel?: string | null
    systemPrompt?: string
    systemPromptPosition?: number
    fragmentIds?: string[]
  }) => {
    if (!agentId) return
    await api.updateCustomAgent(agentId, data)
    void useCustomAgentStore.getState().loadAgents()
  }

  const handleDelete = async () => {
    if (!agentId) return
    await api.deleteCustomAgent(agentId)
    void useCustomAgentStore.getState().loadAgents()
    navigate("/agents", { replace: true })
  }

  const handleExportDownload = async () => {
    if (!agentId || !agent) return
    const data = await api.exportCustomAgent(agentId)
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" })
    const url = URL.createObjectURL(blob)
    const a = document.createElement("a")
    a.href = url
    a.download = `${agent.name.replace(/[^a-zA-Z0-9\u4e00-\u9fff_-]/g, "_")}.json`
    a.click()
    URL.revokeObjectURL(url)
  }

  const handleExportCopy = async () => {
    if (!agentId) return
    const data = await api.exportCustomAgent(agentId)
    await navigator.clipboard.writeText(JSON.stringify(data, null, 2))
    setCopied(true)
    setTimeout(() => setCopied(false), COPY_FEEDBACK_MS)
  }

  const runningCount = useMemo(
    () => agentSessions.filter((s) => s.liveStatus === "busy" || s.liveStatus === "retry").length,
    [agentSessions],
  )
  const needsInputCount = useMemo(
    () =>
      agentSessions.filter(
        (s) => s.liveStatus !== "busy" && s.triageStatus === "inbox" && s.eventType === "needs_input",
      ).length,
    [agentSessions],
  )
  const totalCost = useMemo(() => agentSessions.reduce((acc, s) => acc + (s.cost ?? 0), 0), [agentSessions])

  if (!agent || !agentId) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <Loader2 className="h-5 w-5 fs-spin text-fg-5" />
      </div>
    )
  }

  const isSystem = agent.isSystem >= 1
  const avatar = agentAvatar(agent.name)

  return (
    <div className="flex-1 overflow-y-auto">
      <div className="mx-auto max-w-4xl space-y-5 p-6">
        {/* Collaborator Profile Header */}
        <div className="fs-card rounded-2xl p-5">
          <div className="flex flex-wrap items-center gap-3.5">
            <IconButton variant="secondary" size="md" onClick={() => navigate("/agents")} aria-label="返回协作者列表">
              <ArrowLeft className="h-4 w-4" />
            </IconButton>
            <div
              className={clsx(
                "relative flex h-11 w-11 shrink-0 items-center justify-center rounded-xl text-base font-bold shadow-xs",
                avatar.bg,
                avatar.text,
              )}
            >
              {avatar.initial}
              {runningCount > 0 && (
                <span
                  aria-hidden="true"
                  className="absolute -bottom-0.5 -right-0.5 h-3 w-3 animate-pulse rounded-full bg-status-running-solid ring-2 ring-surface"
                />
              )}
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="truncate text-lg font-semibold tracking-tight text-fg">{agent.name}</h1>
                {isSystem && <StatusPill tone="warn">系统</StatusPill>}
                <RuntimeBadge runtimeType={agent.runtimeType} />
                {runningCount > 0 && (
                  <StatusPill tone="accent" icon={<Loader2 className="h-2.5 w-2.5 animate-spin" />}>
                    {runningCount} 运行中
                  </StatusPill>
                )}
                {needsInputCount > 0 && (
                  <StatusPill tone="warn" icon={<AlertTriangle className="h-2.5 w-2.5" />}>
                    {needsInputCount} 待确认
                  </StatusPill>
                )}
              </div>
              <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-fg-4">
                <span className="font-mono">{agent.baseAgent || "default"}</span>
                {agent.model && <span className="text-fg-4">· {agent.model}</span>}
                <span className="tabular-nums text-fg-4">· {agentSessions.length} 个任务</span>
                {totalCost > 0 && <span className="font-mono tabular-nums text-fg-4">· ${totalCost.toFixed(2)}</span>}
              </p>
              {agent.description && <p className="mt-1 text-xs text-fg-4">{agent.description}</p>}
            </div>

            <div data-guide="agent-detail-actions" className="flex shrink-0 items-center gap-1.5">
              {isCollaboratorAgent(agent) && repos.length > 0 && (
                <Button variant="primary" size="md" onClick={() => setAssignOpen(true)}>
                  <Send className="h-3.5 w-3.5" />
                  派发任务
                </Button>
              )}
              <IconButton variant="secondary" size="md" onClick={() => void handleExportDownload()} title="导出 JSON">
                <Download className="h-4 w-4" />
              </IconButton>
              <IconButton variant="secondary" size="md" onClick={() => void handleExportCopy()} title="复制 JSON">
                {copied ? <Check className="h-4 w-4 text-success" /> : <Clipboard className="h-4 w-4" />}
              </IconButton>
              {!isSystem && (
                <InlineConfirm
                  onConfirm={() => void handleDelete()}
                  size="md"
                  variant="outlined"
                  triggerClassName="text-fg-4 transition-colors hover:text-danger"
                />
              )}
            </div>
          </div>

          {/* 3-Tab bar */}
          <div className="mt-4 border-t border-line/70 pt-3">
            <SegmentedControl
              ariaLabel="协作者视图"
              value={activeTab}
              onChange={setActiveTab}
              options={[
                {
                  value: "workbench",
                  label: (
                    <>
                      <Briefcase className="h-3.5 w-3.5" />
                      工作台
                    </>
                  ),
                  badge: agentSessions.length,
                },
                {
                  value: "memory",
                  label: (
                    <>
                      <Brain className="h-3.5 w-3.5" />
                      记忆
                    </>
                  ),
                },
                {
                  value: "config",
                  label: (
                    <>
                      <Sliders className="h-3.5 w-3.5" />
                      能力配置
                    </>
                  ),
                },
              ]}
            />
          </div>
        </div>

        {/* Tab content */}
        {activeTab === "workbench" && (
          <CollaboratorWorkbench
            sessions={agentSessions}
            loading={sessionsLoading}
            onAssign={() => setAssignOpen(true)}
          />
        )}

        {activeTab === "memory" && <MemorySection agentId={agentId} highlightMemoryId={highlightMemoryId} />}

        {activeTab === "config" && (
          <ConfigSection agent={agent} fragments={fragments} baseAgents={baseAgentsData ?? []} onSave={handleSave} />
        )}

        <AssignTaskModal
          open={assignOpen}
          onClose={() => setAssignOpen(false)}
          defaultAgentId={agent.id}
          onDispatched={() => reloadSessions()}
        />
      </div>
    </div>
  )
}
