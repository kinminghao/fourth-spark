import clsx from "clsx"
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpRight,
  Bell,
  BellOff,
  Bot,
  Box,
  CalendarClock,
  CheckCircle2,
  Clock,
  Edit3,
  History,
  Loader2,
  Pause,
  Play,
  Plus,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Trash2,
  XCircle,
} from "lucide-react"
import { useCallback, useEffect, useMemo, useState } from "react"
import { useNavigate, useSearchParams } from "react-router-dom"
import { AgentBadge } from "../components/AgentBadge"
import { PeerBadge } from "../components/PeerBadge"
import {
  ActiveIndicator,
  Button,
  ConfirmDialog,
  CountBadge,
  EmptyState,
  IconButton,
  ModalShell,
  PanelHeader,
  RuntimeBadge,
  SearchInput,
  SegmentedControl,
  StatusPill,
} from "../components/ui"
import type {
  CreateScheduledTaskPayload,
  CronPreviewResponse,
  InboxNotifyPolicy,
  OverlapPolicy,
  ScheduledTask,
  ScheduledTaskRun,
  ScheduledTaskRunStatus,
  ScheduleType,
} from "../lib/api-client"
import * as api from "../lib/api-client"
import { relativeTime } from "../lib/date-utils"
import { isCollaboratorAgent, useCustomAgentStore } from "../stores/custom-agent-store"
import { usePeerStore } from "../stores/peer-store"
import { useRepoStore } from "../stores/repo-store"
import { useSessionStore } from "../stores/session-store"
import { useToastStore } from "../stores/toast-store"

type FilterTab = "all" | "enabled" | "paused" | "ai"

const INBOX_NOTIFY_POLICY_OPTIONS: Array<{ value: InboxNotifyPolicy; label: string; shortLabel: string }> = [
  { value: "errors_only", label: "仅出错或需确认时通知（推荐）", shortLabel: "仅异常/需确认" },
  { value: "always", label: "始终通知收件箱", shortLabel: "始终通知" },
  { value: "never", label: "不通知收件箱（仅在定时任务页查看）", shortLabel: "不通知" },
]

function inboxNotifyPolicyShortLabel(policy: InboxNotifyPolicy | undefined): string {
  return INBOX_NOTIFY_POLICY_OPTIONS.find((o) => o.value === policy)?.shortLabel ?? "仅异常/需确认"
}

const CRON_PRESETS: Array<{ label: string; expr: string }> = [
  { label: "每天 09:00", expr: "0 9 * * *" },
  { label: "工作日 09:30", expr: "30 9 * * 1-5" },
  { label: "每小时", expr: "0 * * * *" },
  { label: "每 30 分钟", expr: "*/30 * * * *" },
  { label: "每周一 10:00", expr: "0 10 * * 1" },
]

function shortRepo(name: string): string {
  const idx = name.lastIndexOf("/")
  return idx >= 0 ? name.slice(idx + 1) : name
}

function formatDateTime(ms: number | null | undefined): string {
  if (!ms) return "—"
  const d = new Date(ms)
  return d.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  })
}

function formatDateTimeFull(ms: number | null | undefined): string {
  if (!ms) return "—"
  return new Date(ms).toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  })
}

function formatDuration(startedAt: number, finishedAt: number | null): string {
  if (!finishedAt) return "进行中"
  const sec = Math.max(0, Math.round((finishedAt - startedAt) / 1000))
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  const rem = sec % 60
  return rem > 0 ? `${min}m ${rem}s` : `${min}m`
}

function toDatetimeLocalValue(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function RunStatusPill({ status }: { status: ScheduledTaskRunStatus | null }) {
  if (!status) {
    return <StatusPill tone="neutral">未执行</StatusPill>
  }
  if (status === "running") {
    return (
      <StatusPill tone="accent" icon={<Loader2 className="h-2.5 w-2.5 animate-spin" />}>
        运行中
      </StatusPill>
    )
  }
  if (status === "succeeded") {
    return (
      <StatusPill tone="success" icon={<CheckCircle2 className="h-2.5 w-2.5" />}>
        成功
      </StatusPill>
    )
  }
  if (status === "skipped") {
    return (
      <StatusPill tone="warn" icon={<Clock className="h-2.5 w-2.5" />}>
        已跳过
      </StatusPill>
    )
  }
  return (
    <StatusPill tone="danger" icon={<XCircle className="h-2.5 w-2.5" />}>
      失败
    </StatusPill>
  )
}

interface TaskModalProps {
  open: boolean
  editing: ScheduledTask | null
  defaultTimezone: string
  onClose: () => void
  onSaved: (task: ScheduledTask) => void
}

function ScheduledTaskModal({ open, editing, defaultTimezone, onClose, onSaved }: TaskModalProps) {
  const repos = useRepoStore((s) => s.repos)
  const activeRepoId = useRepoStore((s) => s.activeRepoId)
  const allAgents = useCustomAgentStore((s) => s.agents)
  const collaborators = useMemo(() => allAgents.filter(isCollaboratorAgent), [allAgents])
  const addToast = useToastStore((s) => s.addToast)

  const [name, setName] = useState("")
  const [description, setDescription] = useState("")
  const [repoId, setRepoId] = useState("")
  const [customAgentId, setCustomAgentId] = useState("")
  const [runtimeType, setRuntimeType] = useState("")
  const [prompt, setPrompt] = useState("")
  const [scheduleType, setScheduleType] = useState<ScheduleType>("cron")
  const [cronExpr, setCronExpr] = useState("0 9 * * 1-5")
  const [runAtLocal, setRunAtLocal] = useState(() => toDatetimeLocalValue(Date.now() + 60 * 60 * 1000))
  const [timezone, setTimezone] = useState(defaultTimezone)
  const [overlapPolicy, setOverlapPolicy] = useState<OverlapPolicy>("skip")
  const [inboxNotifyPolicy, setInboxNotifyPolicy] = useState<InboxNotifyPolicy>("errors_only")
  const [maxConsecutiveFailures, setMaxConsecutiveFailures] = useState(3)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [preview, setPreview] = useState<CronPreviewResponse | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)

  useEffect(() => {
    if (!open) return
    if (editing) {
      setName(editing.name)
      setDescription(editing.description)
      setRepoId(editing.repoId)
      setCustomAgentId(editing.customAgentId ?? "")
      setRuntimeType(editing.runtimeType ?? "")
      setPrompt(editing.prompt)
      setScheduleType(editing.scheduleType)
      setCronExpr(editing.cronExpr ?? "0 9 * * 1-5")
      setRunAtLocal(toDatetimeLocalValue(editing.runAt ?? Date.now() + 60 * 60 * 1000))
      setTimezone(editing.timezone || defaultTimezone)
      setOverlapPolicy(editing.overlapPolicy)
      setInboxNotifyPolicy(editing.inboxNotifyPolicy ?? "errors_only")
      setMaxConsecutiveFailures(editing.maxConsecutiveFailures)
    } else {
      setName("")
      setDescription("")
      setRepoId(activeRepoId ?? repos[0]?.id ?? "")
      setCustomAgentId(collaborators[0]?.id ?? "")
      setRuntimeType("")
      setPrompt("")
      setScheduleType("cron")
      setCronExpr("0 9 * * 1-5")
      setRunAtLocal(toDatetimeLocalValue(Date.now() + 60 * 60 * 1000))
      setTimezone(defaultTimezone)
      setOverlapPolicy("skip")
      setInboxNotifyPolicy("errors_only")
      setMaxConsecutiveFailures(3)
    }
    setError(null)
  }, [open, editing, activeRepoId, repos, collaborators, defaultTimezone])

  useEffect(() => {
    if (!open || scheduleType !== "cron" || !cronExpr.trim()) {
      setPreview(null)
      return
    }
    let cancelled = false
    const timer = setTimeout(() => {
      setPreviewLoading(true)
      void api
        .previewCronExpr(cronExpr.trim(), timezone.trim() || undefined, 3)
        .then((res) => {
          if (!cancelled) setPreview(res)
        })
        .catch((err) => {
          if (!cancelled) {
            setPreview({
              valid: false,
              nextRuns: [],
              error: err instanceof Error ? err.message : "Cron 表达式无效",
            })
          }
        })
        .finally(() => {
          if (!cancelled) setPreviewLoading(false)
        })
    }, 260)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [open, scheduleType, cronExpr, timezone])

  const handleSubmit = async () => {
    if (!name.trim()) {
      setError("请输入任务名称")
      return
    }
    if (!repoId) {
      setError("请选择目标仓库")
      return
    }
    if (!prompt.trim()) {
      setError("请输入要让 Agent 执行的指令")
      return
    }

    let parsedRunAt: number | null = null
    if (scheduleType === "once") {
      const ts = Date.parse(runAtLocal)
      if (Number.isNaN(ts)) {
        setError("请选择有效的执行时间")
        return
      }
      parsedRunAt = ts
    } else if (!cronExpr.trim()) {
      setError("请输入 5 段 Cron 表达式")
      return
    }

    setSaving(true)
    setError(null)
    const payload: CreateScheduledTaskPayload = {
      name: name.trim(),
      description: description.trim(),
      repoId,
      customAgentId: customAgentId || null,
      runtimeType: runtimeType || null,
      prompt: prompt.trim(),
      scheduleType,
      cronExpr: scheduleType === "cron" ? cronExpr.trim() : null,
      runAt: scheduleType === "once" ? parsedRunAt : null,
      timezone: timezone.trim() || defaultTimezone,
      overlapPolicy,
      inboxNotifyPolicy,
      maxConsecutiveFailures,
    }

    try {
      const saved = editing
        ? await api.updateScheduledTask(editing.id, payload)
        : await api.createScheduledTask(payload)
      addToast(editing ? "定时任务已更新" : "定时任务已创建并启用", "success")
      onSaved(saved)
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存失败")
    } finally {
      setSaving(false)
    }
  }

  return (
    <ModalShell
      open={open}
      onClose={() => {
        if (!saving) onClose()
      }}
      title={editing ? "编辑定时任务" : "新建定时任务"}
      subtitle="按计划自动在指定仓库中唤醒 Agent 新建独立会话执行，可在执行记录中随时查看，并按需推送到收件箱"
      icon={<CalendarClock className="h-4 w-4 text-accent" />}
      size="lg"
      footer={
        <div className="flex items-center justify-end gap-2">
          <Button variant="ghost" size="sm" disabled={saving} onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" size="sm" disabled={saving} onClick={() => void handleSubmit()}>
            {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {editing ? "保存修改" : "创建并启用"}
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="sched-name" className="mb-1 block text-xs font-medium text-fg-2">
              任务名称
            </label>
            <input
              id="sched-name"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如：每日构建健康巡检"
              className="fs-input w-full px-3 py-1.5 text-xs"
            />
          </div>
          <div>
            <label htmlFor="sched-desc" className="mb-1 block text-xs font-medium text-fg-2">
              备注说明（可选）
            </label>
            <input
              id="sched-desc"
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="简短描述用途"
              className="fs-input w-full px-3 py-1.5 text-xs"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div>
            <label htmlFor="sched-repo" className="mb-1 block text-xs font-medium text-fg-2">
              目标仓库
            </label>
            <select
              id="sched-repo"
              value={repoId}
              onChange={(e) => setRepoId(e.target.value)}
              className="fs-input w-full px-2.5 py-1.5 text-xs"
            >
              {repos.length === 0 && <option value="">暂无仓库</option>}
              {repos.map((r) => (
                <option key={r.id} value={r.id}>
                  {shortRepo(r.name)}
                  {r.isLocal === false && r.peerName ? ` (${r.peerName})` : ""}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="sched-agent" className="mb-1 block text-xs font-medium text-fg-2">
              执行 Agent
            </label>
            <select
              id="sched-agent"
              value={customAgentId}
              onChange={(e) => setCustomAgentId(e.target.value)}
              className="fs-input w-full px-2.5 py-1.5 text-xs"
            >
              <option value="">默认助手</option>
              {collaborators.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="sched-runtime" className="mb-1 block text-xs font-medium text-fg-2">
              运行时覆盖
            </label>
            <select
              id="sched-runtime"
              value={runtimeType}
              onChange={(e) => setRuntimeType(e.target.value)}
              className="fs-input w-full px-2.5 py-1.5 text-xs"
            >
              <option value="">继承 Agent / 仓库</option>
              <option value="antigravity">Antigravity</option>
              <option value="codex">Codex</option>
              <option value="opencode">OpenCode</option>
              <option value="claude-code">Claude Code</option>
            </select>
          </div>
        </div>

        {/* Schedule Config */}
        <div className="rounded-xl border border-line bg-base/55 p-3.5">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-fg-2">调度规则</span>
            <SegmentedControl
              ariaLabel="调度类型"
              size="xs"
              value={scheduleType}
              onChange={setScheduleType}
              options={[
                { value: "cron", label: "Cron 周期" },
                { value: "once", label: "单次定时" },
              ]}
            />
          </div>

          {scheduleType === "cron" ? (
            <div className="space-y-2.5">
              <div className="flex flex-wrap gap-1.5">
                {CRON_PRESETS.map((p) => (
                  <button
                    key={p.expr}
                    type="button"
                    onClick={() => setCronExpr(p.expr)}
                    className={clsx(
                      "rounded-full border px-2.5 py-0.5 text-[11px] transition-colors",
                      cronExpr.trim() === p.expr
                        ? "border-selected/50 bg-brand-tint font-medium text-selected"
                        : "border-line bg-surface text-fg-4 hover:border-line-hard hover:text-fg-2",
                    )}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                <div className="sm:col-span-2">
                  <label htmlFor="sched-cron" className="mb-1 block font-mono text-[10px] text-fg-4">
                    5 段 Cron（分 时 日 月 周）
                  </label>
                  <input
                    id="sched-cron"
                    type="text"
                    value={cronExpr}
                    onChange={(e) => setCronExpr(e.target.value)}
                    placeholder="0 9 * * 1-5"
                    className="fs-input w-full px-3 py-1.5 font-mono text-xs"
                  />
                </div>
                <div>
                  <label htmlFor="sched-tz" className="mb-1 block font-mono text-[10px] text-fg-4">
                    时区（IANA）
                  </label>
                  <input
                    id="sched-tz"
                    type="text"
                    value={timezone}
                    onChange={(e) => setTimezone(e.target.value)}
                    placeholder="Asia/Shanghai"
                    className="fs-input w-full px-2.5 py-1.5 font-mono text-xs"
                  />
                </div>
              </div>

              <div className="rounded-lg border border-line/70 bg-surface/70 px-3 py-2 text-[11px]">
                {previewLoading ? (
                  <span className="inline-flex items-center gap-1.5 text-fg-4">
                    <Loader2 className="h-3 w-3 animate-spin" />
                    解析 Cron 表达式…
                  </span>
                ) : preview?.valid ? (
                  <div className="space-y-1">
                    <div className="flex items-center gap-1.5 font-medium text-success">
                      <CheckCircle2 className="h-3 w-3 shrink-0" />
                      <span>{preview.description}</span>
                      <span className="font-mono text-[10px] text-fg-4">({preview.timezone})</span>
                    </div>
                    {preview.nextRuns.length > 0 && (
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[10px] text-fg-4">
                        <span>接下来 3 次：</span>
                        {preview.nextRuns.map((ts) => (
                          <span key={ts} className="rounded bg-elevated px-1.5 py-0.5 text-fg-2 tabular-nums">
                            {formatDateTime(ts)}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                ) : preview && !preview.valid ? (
                  <span className="inline-flex items-center gap-1.5 text-danger">
                    <AlertTriangle className="h-3 w-3 shrink-0" />
                    {preview.error || "Cron 表达式格式无效"}
                  </span>
                ) : (
                  <span className="text-fg-4">输入 5 段 Cron 表达式查看下次触发时间预览</span>
                )}
              </div>
            </div>
          ) : (
            <div className="space-y-2.5">
              <div className="flex flex-wrap gap-1.5">
                {[
                  { label: "10 分钟后", ms: () => Date.now() + 10 * 60 * 1000 },
                  { label: "1 小时后", ms: () => Date.now() + 60 * 60 * 1000 },
                  {
                    label: "明天 09:00",
                    ms: () => {
                      const d = new Date()
                      d.setDate(d.getDate() + 1)
                      d.setHours(9, 0, 0, 0)
                      return d.getTime()
                    },
                  },
                ].map((opt) => (
                  <button
                    key={opt.label}
                    type="button"
                    onClick={() => setRunAtLocal(toDatetimeLocalValue(opt.ms()))}
                    className="rounded-full border border-line bg-surface px-2.5 py-0.5 text-[11px] text-fg-3 transition-colors hover:border-line-hard hover:text-fg"
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
              <div>
                <label htmlFor="sched-run-at" className="mb-1 block text-[11px] text-fg-4">
                  触发时间（执行一次后自动停用）
                </label>
                <input
                  id="sched-run-at"
                  type="datetime-local"
                  value={runAtLocal}
                  onChange={(e) => setRunAtLocal(e.target.value)}
                  className="fs-input w-full px-3 py-1.5 font-mono text-xs"
                />
              </div>
            </div>
          )}
        </div>

        <div>
          <label htmlFor="sched-prompt" className="mb-1 block text-xs font-medium text-fg-2">
            执行指令（Prompt）
          </label>
          <textarea
            id="sched-prompt"
            rows={4}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="清楚描述 Agent 到点后要执行的步骤、检查项与交付要求…"
            className="fs-input w-full resize-y px-3 py-2 text-xs leading-relaxed"
          />
        </div>

        <div>
          <label htmlFor="sched-inbox-notify" className="mb-1 block text-xs font-medium text-fg-2">
            收件箱通知策略
          </label>
          <select
            id="sched-inbox-notify"
            value={inboxNotifyPolicy}
            onChange={(e) => setInboxNotifyPolicy(e.target.value as InboxNotifyPolicy)}
            className="fs-input w-full px-2.5 py-1.5 text-xs"
          >
            {INBOX_NOTIFY_POLICY_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
          <p className="mt-1 text-[11px] text-fg-4">
            无论选择哪种策略，所有触发记录均可在本页的「执行记录」中直接查看与打开会话。
          </p>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="sched-overlap" className="mb-1 block text-xs font-medium text-fg-2">
              防重入策略
            </label>
            <select
              id="sched-overlap"
              value={overlapPolicy}
              onChange={(e) => setOverlapPolicy(e.target.value as OverlapPolicy)}
              className="fs-input w-full px-2.5 py-1.5 text-xs"
            >
              <option value="skip">上次会话仍在运行时跳过本次（推荐）</option>
              <option value="allow">允许并发新建会话</option>
            </select>
          </div>
          <div>
            <label htmlFor="sched-max-fail" className="mb-1 block text-xs font-medium text-fg-2">
              连续失败自动暂停阈值
            </label>
            <input
              id="sched-max-fail"
              type="number"
              min={1}
              max={20}
              value={maxConsecutiveFailures}
              onChange={(e) => setMaxConsecutiveFailures(Math.min(20, Math.max(1, Number(e.target.value) || 3)))}
              className="fs-input w-full px-3 py-1.5 font-mono text-xs"
            />
          </div>
        </div>

        {error && (
          <div className="flex items-center gap-2 rounded-lg border border-status-error-border/40 bg-status-error-bg px-3 py-2 text-xs text-status-error-fg">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span>{error}</span>
          </div>
        )}
      </div>
    </ModalShell>
  )
}

export function SchedulesPage() {
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const urlTaskId = searchParams.get("id")
  const setActiveRepo = useRepoStore((s) => s.setActiveRepo)
  const addToast = useToastStore((s) => s.addToast)

  const [tasks, setTasks] = useState<ScheduledTask[]>([])
  const [defaultTimezone, setDefaultTimezone] = useState("Asia/Shanghai")
  const [loading, setLoading] = useState(true)
  const [filterTab, setFilterTab] = useState<FilterTab>("all")
  const [search, setSearch] = useState("")
  const [selectedId, setSelectedId] = useState<string | null>(() => urlTaskId)
  const [runs, setRuns] = useState<ScheduledTaskRun[]>([])
  const [runsLoading, setRunsLoading] = useState(false)
  const [triggeringId, setTriggeringId] = useState<string | null>(null)
  const [togglingId, setTogglingId] = useState<string | null>(null)
  const [updatingPolicyId, setUpdatingPolicyId] = useState<string | null>(null)
  const [modalOpen, setModalOpen] = useState(false)
  const [editingTask, setEditingTask] = useState<ScheduledTask | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<ScheduledTask | null>(null)
  const [deleting, setDeleting] = useState(false)

  const peerScope = usePeerStore((s) => s.peerScope)
  const loadTasks = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true)
      try {
        const res = await api.listScheduledTasks()
        setTasks(res.tasks)
        if (res.defaultTimezone) setDefaultTimezone(res.defaultTimezone)
      } catch (err) {
        if (!silent) {
          addToast(err instanceof Error ? err.message : "加载定时任务失败", "error")
        }
      } finally {
        if (!silent) setLoading(false)
      }
    },
    [addToast, peerScope],
  )

  const loadDetail = useCallback(async (id: string) => {
    setRunsLoading(true)
    try {
      const res = await api.getScheduledTask(id)
      setTasks((prev) => prev.map((t) => (t.id === id ? res.task : t)))
      setRuns(res.runs)
    } catch {
      // ignore transient error
    } finally {
      setRunsLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadTasks()
    const timer = setInterval(() => {
      void loadTasks(true)
    }, 15_000)
    return () => clearInterval(timer)
  }, [loadTasks])

  useEffect(() => {
    if (!urlTaskId) return
    setSelectedId(urlTaskId)
  }, [urlTaskId])

  useEffect(() => {
    if (!selectedId) {
      setRuns([])
      return
    }
    void loadDetail(selectedId)
  }, [selectedId, loadDetail])

  const filteredTasks = useMemo(() => {
    const q = search.trim().toLowerCase()
    return tasks.filter((t) => {
      if (filterTab === "enabled" && !t.enabled) return false
      if (filterTab === "paused" && t.enabled) return false
      if (filterTab === "ai" && t.createdBy !== "ai") return false
      if (!q) return true
      return (
        t.name.toLowerCase().includes(q) ||
        t.prompt.toLowerCase().includes(q) ||
        t.repoName.toLowerCase().includes(q) ||
        (t.customAgentName ?? "").toLowerCase().includes(q)
      )
    })
  }, [tasks, filterTab, search])

  // Auto-select first task on desktop
  useEffect(() => {
    if (loading || filteredTasks.length === 0) return
    if (selectedId && tasks.some((t) => t.id === selectedId)) return
    if (typeof window !== "undefined" && window.matchMedia("(min-width: 768px)").matches) {
      setSelectedId(filteredTasks[0].id)
    }
  }, [loading, filteredTasks, selectedId, tasks])

  const selectedTask = useMemo(() => tasks.find((t) => t.id === selectedId) ?? null, [tasks, selectedId])

  const counts = useMemo(
    () => ({
      all: tasks.length,
      enabled: tasks.filter((t) => t.enabled).length,
      paused: tasks.filter((t) => !t.enabled).length,
      ai: tasks.filter((t) => t.createdBy === "ai").length,
    }),
    [tasks],
  )

  const handleToggleEnabled = async (task: ScheduledTask) => {
    setTogglingId(task.id)
    try {
      const updated = await api.updateScheduledTask(task.id, { enabled: !task.enabled })
      setTasks((prev) => prev.map((t) => (t.id === task.id ? updated : t)))
      addToast(updated.enabled ? `已启用「${updated.name}」` : `已暂停「${updated.name}」`, "success")
    } catch (err) {
      addToast(err instanceof Error ? err.message : "切换状态失败", "error")
    } finally {
      setTogglingId(null)
    }
  }

  const handleChangeNotifyPolicy = async (task: ScheduledTask, nextPolicy: InboxNotifyPolicy) => {
    if (nextPolicy === task.inboxNotifyPolicy) return
    setUpdatingPolicyId(task.id)
    try {
      const updated = await api.updateScheduledTask(task.id, { inboxNotifyPolicy: nextPolicy })
      setTasks((prev) => prev.map((t) => (t.id === task.id ? updated : t)))
      addToast(`已将「${updated.name}」收件箱通知调整为「${inboxNotifyPolicyShortLabel(nextPolicy)}」`, "success")
    } catch (err) {
      addToast(err instanceof Error ? err.message : "更新通知策略失败", "error")
    } finally {
      setUpdatingPolicyId(null)
    }
  }

  const handleTriggerNow = async (task: ScheduledTask) => {
    setTriggeringId(task.id)
    try {
      const res = await api.triggerScheduledTask(task.id)
      addToast(`已触发「${task.name}」开始执行`, "success")
      await Promise.all([loadTasks(true), loadDetail(task.id)])
      if (res.sessionId && selectedId !== task.id) {
        setSelectedId(task.id)
      }
    } catch (err) {
      addToast(err instanceof Error ? err.message : "立即触发失败", "error")
    } finally {
      setTriggeringId(null)
    }
  }

  const handleDelete = async () => {
    if (!confirmDelete) return
    setDeleting(true)
    try {
      await api.deleteScheduledTask(confirmDelete.id)
      setTasks((prev) => prev.filter((t) => t.id !== confirmDelete.id))
      if (selectedId === confirmDelete.id) setSelectedId(null)
      addToast(`已删除定时任务「${confirmDelete.name}」`, "success")
      setConfirmDelete(null)
    } catch (err) {
      addToast(err instanceof Error ? err.message : "删除失败", "error")
    } finally {
      setDeleting(false)
    }
  }

  const handleOpenSession = (repoId: string, repoName: string, sessionId: string) => {
    setActiveRepo(repoId)
    useSessionStore.setState({ activeSessionId: sessionId })
    navigate(`/${encodeURIComponent(repoName)}/run`)
  }

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      {/* Left Column: Task List */}
      <aside
        className={clsx(
          "flex h-full shrink-0 flex-col border-r border-line bg-surface",
          selectedId ? "hidden w-full md:flex md:w-[320px]" : "flex w-full md:w-[320px]",
        )}
      >
        <PanelHeader
          title="定时任务"
          icon={<CalendarClock className="h-3.5 w-3.5" />}
          badge={counts.enabled > 0 ? <CountBadge count={`${counts.enabled} 启用`} highlight /> : undefined}
          actions={
            <>
              <Button
                variant="primary"
                size="xs"
                onClick={() => {
                  setEditingTask(null)
                  setModalOpen(true)
                }}
              >
                <Plus className="h-3 w-3" />
                <span>新建</span>
              </Button>
              <IconButton
                size="xs"
                onClick={() => void loadTasks()}
                disabled={loading}
                title="刷新列表"
                aria-label="刷新列表"
              >
                <RefreshCw className={clsx("h-3.5 w-3.5", loading && "animate-spin")} />
              </IconButton>
            </>
          }
        />

        <div className="space-y-2 border-b border-line px-2.5 py-2">
          <SegmentedControl
            ariaLabel="筛选定时任务"
            size="xs"
            fullWidth
            value={filterTab}
            onChange={setFilterTab}
            options={[
              { value: "all", label: "全部", badge: counts.all > 0 ? counts.all : undefined },
              { value: "enabled", label: "启用中", badge: counts.enabled > 0 ? counts.enabled : undefined },
              { value: "paused", label: "已暂停", badge: counts.paused > 0 ? counts.paused : undefined },
              { value: "ai", label: "AI 创建", badge: counts.ai > 0 ? counts.ai : undefined },
            ]}
          />
          <SearchInput value={search} onChange={setSearch} placeholder="搜索任务、仓库或 Agent…" />
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {loading ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="h-4 w-4 animate-spin text-fg-4" />
            </div>
          ) : filteredTasks.length === 0 ? (
            <EmptyState
              compact
              icon={<CalendarClock className="h-4 w-4" />}
              title={tasks.length === 0 ? "暂无定时任务" : "没有匹配的任务"}
              description={
                tasks.length === 0
                  ? "点击右上角「新建」，或直接在对话中让 AI 为你创建定时任务"
                  : "尝试切换筛选条件或搜索词"
              }
              action={
                tasks.length === 0 ? (
                  <Button
                    variant="primary"
                    size="xs"
                    onClick={() => {
                      setEditingTask(null)
                      setModalOpen(true)
                    }}
                  >
                    <Plus className="h-3 w-3" />
                    新建定时任务
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <ul className="space-y-1">
              {filteredTasks.map((task) => {
                const active = task.id === selectedId
                return (
                  <li key={task.id}>
                    <button
                      type="button"
                      onClick={() => setSelectedId(task.id)}
                      className={clsx(
                        "group relative flex w-full flex-col gap-1.5 rounded-xl px-3 py-2.5 text-left transition-all duration-150",
                        active ? "bg-brand-tint shadow-2xs" : "hover:bg-elevated/70",
                      )}
                    >
                      <ActiveIndicator active={active} />
                      <div className="flex items-center gap-1.5">
                        <span
                          className={clsx(
                            "h-2 w-2 shrink-0 rounded-full",
                            !task.enabled
                              ? "bg-fg-5"
                              : task.lastStatus === "running"
                                ? "animate-pulse bg-status-running-solid"
                                : task.consecutiveFailures > 0
                                  ? "bg-status-warning-solid"
                                  : "bg-status-success-solid",
                          )}
                        />
                        <span className="min-w-0 flex-1 truncate text-xs font-semibold text-fg">{task.name}</span>
                        {task.createdBy === "ai" && (
                          <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-status-running-bg px-1.5 py-0.5 text-[9px] font-medium text-status-running-fg ring-1 ring-inset ring-status-running-border/35">
                            <Sparkles className="h-2.5 w-2.5" />
                            AI
                          </span>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5 pl-3.5">
                        <span className="inline-flex items-center gap-1 rounded-md border border-line/70 bg-base/80 px-1.5 py-0.5 font-mono text-[10px] text-fg-3">
                          <Clock className="h-2.5 w-2.5 text-fg-4" />
                          {task.scheduleLabel}
                        </span>
                        <span className="inline-flex max-w-[110px] items-center gap-1 truncate rounded-md border border-line/70 bg-base/80 px-1.5 py-0.5 font-mono text-[10px] text-fg-4">
                          <Box className="h-2.5 w-2.5 shrink-0" />
                          <span className="truncate">{shortRepo(task.repoName)}</span>
                        </span>
                        <PeerBadge peerName={task.peerName} isLocal={task.isLocal} />
                        {task.customAgentName && (
                          <AgentBadge
                            name={task.customAgentName}
                            agentId={task.customAgentId}
                            size="xs"
                            clickable={false}
                          />
                        )}
                      </div>

                      <div className="flex items-center justify-between gap-2 pl-3.5 text-[10px] text-fg-4">
                        <span className="truncate font-mono tabular-nums">
                          {task.enabled && task.nextRunAt
                            ? `下次：${formatDateTime(task.nextRunAt)}`
                            : !task.enabled
                              ? "已暂停"
                              : "暂无后续计划"}
                        </span>
                        <RunStatusPill status={task.lastStatus} />
                      </div>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </aside>

      {/* Right Column: Detail & Run History */}
      <div className={clsx("flex min-w-0 flex-1 flex-col bg-base", !selectedId && "hidden md:flex")}>
        {!selectedTask ? (
          <EmptyState
            className="flex-1"
            icon={<CalendarClock className="h-5 w-5" />}
            title="选择一条定时任务查看详情与执行记录"
            description="支持手动创建，也可以在任意对话中让 AI 通过 MCP 自动为你编排定时任务"
            action={
              <Button
                variant="primary"
                size="sm"
                onClick={() => {
                  setEditingTask(null)
                  setModalOpen(true)
                }}
              >
                <Plus className="h-3.5 w-3.5" />
                新建定时任务
              </Button>
            }
          />
        ) : (
          <>
            <header className="fs-glass-base flex min-h-12 flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2">
              <div className="flex min-w-0 items-center gap-2">
                <IconButton onClick={() => setSelectedId(null)} aria-label="返回列表" className="-ml-1 md:hidden">
                  <ArrowLeft className="h-4 w-4" />
                </IconButton>
                <h1 className="min-w-0 truncate text-sm font-semibold tracking-tight text-fg">{selectedTask.name}</h1>
                <StatusPill tone={selectedTask.enabled ? "success" : "neutral"}>
                  {selectedTask.enabled ? "启用中" : "已暂停"}
                </StatusPill>
                {selectedTask.createdBy === "ai" && (
                  <StatusPill tone="purple" icon={<Sparkles className="h-2.5 w-2.5" />}>
                    AI 创建
                  </StatusPill>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <Button
                  variant="primary"
                  size="sm"
                  disabled={triggeringId === selectedTask.id}
                  onClick={() => void handleTriggerNow(selectedTask)}
                >
                  {triggeringId === selectedTask.id ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Play className="h-3.5 w-3.5" />
                  )}
                  立即运行
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={togglingId === selectedTask.id}
                  onClick={() => void handleToggleEnabled(selectedTask)}
                >
                  {selectedTask.enabled ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
                  {selectedTask.enabled ? "暂停" : "启用"}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setEditingTask(selectedTask)
                    setModalOpen(true)
                  }}
                >
                  <Edit3 className="h-3.5 w-3.5" />
                  编辑
                </Button>
                <IconButton
                  onClick={() => setConfirmDelete(selectedTask)}
                  title="删除定时任务"
                  aria-label="删除定时任务"
                  className="hover:bg-status-error-bg hover:text-status-error-fg"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </IconButton>
              </div>
            </header>

            <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
              <div className="mx-auto max-w-4xl space-y-5">
                {/* Auto-paused / Failure Banner */}
                {selectedTask.lastError && (
                  <div className="flex items-start gap-2.5 rounded-xl border border-status-warning-border/40 bg-status-warning-bg px-4 py-3 text-xs text-status-warning-fg">
                    <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <p className="font-medium">最近一次异常 / 跳过说明</p>
                      <p className="break-words text-fg-2">{selectedTask.lastError}</p>
                    </div>
                  </div>
                )}

                {/* Key Metadata Grid */}
                <section className="fs-card grid grid-cols-1 gap-4 rounded-2xl p-4 sm:grid-cols-2 lg:grid-cols-4">
                  <div className="space-y-1">
                    <span className="text-[11px] text-fg-4">目标仓库</span>
                    <div className="flex items-center gap-1.5 text-xs font-medium text-fg">
                      <Box className="h-3.5 w-3.5 shrink-0 text-fg-4" />
                      <span className="truncate font-mono">{selectedTask.repoName}</span>
                    </div>
                  </div>
                  <div className="space-y-1">
                    <span className="text-[11px] text-fg-4">执行 Agent / 运行时</span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {selectedTask.customAgentName ? (
                        <AgentBadge
                          name={selectedTask.customAgentName}
                          agentId={selectedTask.customAgentId}
                          size="xs"
                        />
                      ) : (
                        <span className="inline-flex items-center gap-1 text-xs font-medium text-fg-2">
                          <Bot className="h-3.5 w-3.5 text-fg-4" />
                          默认助手
                        </span>
                      )}
                      <RuntimeBadge runtimeType={selectedTask.effectiveRuntimeType} compact />
                    </div>
                  </div>
                  <div className="space-y-1">
                    <span className="text-[11px] text-fg-4">调度计划</span>
                    <div className="space-y-0.5">
                      <p className="text-xs font-medium text-fg">{selectedTask.scheduleLabel}</p>
                      <p className="font-mono text-[10px] text-fg-4">
                        {selectedTask.scheduleType === "cron"
                          ? `${selectedTask.cronExpr} · ${selectedTask.timezone}`
                          : formatDateTimeFull(selectedTask.runAt)}
                      </p>
                    </div>
                  </div>
                  <div className="space-y-1">
                    <span className="text-[11px] text-fg-4">下次执行 / 累计次数</span>
                    <div className="space-y-0.5">
                      <p className="font-mono text-xs font-medium tabular-nums text-fg">
                        {selectedTask.enabled && selectedTask.nextRunAt
                          ? formatDateTimeFull(selectedTask.nextRunAt)
                          : "已暂停"}
                      </p>
                      <p className="font-mono text-[10px] tabular-nums text-fg-4">
                        已触发 {selectedTask.runCount} 次 · 连续失败 {selectedTask.consecutiveFailures}/
                        {selectedTask.maxConsecutiveFailures}
                      </p>
                    </div>
                  </div>
                </section>

                {/* Prompt & Guardrails Card */}
                <section className="fs-card space-y-3 rounded-2xl p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h2 className="text-xs font-semibold text-fg">执行指令（Prompt）</h2>
                    <div className="flex flex-wrap items-center gap-2 text-[11px] text-fg-4">
                      <label className="inline-flex items-center gap-1 text-fg-3">
                        {selectedTask.inboxNotifyPolicy === "never" ? (
                          <BellOff className="h-3 w-3 text-fg-4" />
                        ) : (
                          <Bell className="h-3 w-3 text-fg-4" />
                        )}
                        <span>收件箱：</span>
                        <select
                          aria-label="收件箱通知策略"
                          value={selectedTask.inboxNotifyPolicy ?? "errors_only"}
                          disabled={updatingPolicyId === selectedTask.id}
                          onChange={(e) =>
                            void handleChangeNotifyPolicy(selectedTask, e.target.value as InboxNotifyPolicy)
                          }
                          className="rounded-md border border-strong bg-base px-1.5 py-0.5 text-[11px] text-fg-2 transition-colors hover:border-fg-3 focus:border-focus focus:outline-none disabled:opacity-60"
                        >
                          {INBOX_NOTIFY_POLICY_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.shortLabel}
                            </option>
                          ))}
                        </select>
                      </label>
                      <span>·</span>
                      <span>防重入：{selectedTask.overlapPolicy === "skip" ? "运行中跳过" : "允许并发"}</span>
                      <span>·</span>
                      <span>连续失败 {selectedTask.maxConsecutiveFailures} 次自动暂停</span>
                      {selectedTask.createdBySessionId && (
                        <>
                          <span>·</span>
                          <button
                            type="button"
                            onClick={() => {
                              if (selectedTask.createdBySessionId) {
                                handleOpenSession(
                                  selectedTask.repoId,
                                  selectedTask.repoName,
                                  selectedTask.createdBySessionId,
                                )
                              }
                            }}
                            className="inline-flex items-center gap-0.5 text-accent hover:underline"
                          >
                            来源会话
                            <ArrowUpRight className="h-3 w-3" />
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                  {selectedTask.description && <p className="text-xs text-fg-3">{selectedTask.description}</p>}
                  <pre className="max-h-60 overflow-y-auto whitespace-pre-wrap break-words rounded-xl border border-line/80 bg-term p-3.5 font-mono text-xs leading-relaxed text-fg-2">
                    {selectedTask.prompt}
                  </pre>
                </section>

                {/* Run History */}
                <section className="fs-card overflow-hidden rounded-2xl">
                  <div className="flex items-center justify-between border-b border-line px-4 py-3">
                    <div className="flex items-center gap-2">
                      <History className="h-3.5 w-3.5 text-fg-4" />
                      <h2 className="text-xs font-semibold text-fg">执行记录</h2>
                      <CountBadge count={runs.length} />
                    </div>
                    <IconButton
                      size="xs"
                      onClick={() => void loadDetail(selectedTask.id)}
                      disabled={runsLoading}
                      title="刷新执行记录"
                      aria-label="刷新执行记录"
                    >
                      <RefreshCw className={clsx("h-3.5 w-3.5", runsLoading && "animate-spin")} />
                    </IconButton>
                  </div>

                  {runsLoading && runs.length === 0 ? (
                    <div className="flex items-center justify-center py-10">
                      <Loader2 className="h-4 w-4 animate-spin text-fg-4" />
                    </div>
                  ) : runs.length === 0 ? (
                    <div className="py-10 text-center text-xs text-fg-4">
                      暂无执行记录，点击右上角「立即运行」可马上测试触发一次。
                    </div>
                  ) : (
                    <ul className="divide-y divide-line/70">
                      {runs.map((run) => (
                        <li
                          key={run.id}
                          className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 transition-colors hover:bg-elevated/40"
                        >
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <RunStatusPill status={run.status} />
                              <span className="rounded bg-elevated px-1.5 py-0.5 font-mono text-[10px] text-fg-3">
                                {run.triggerType === "manual" ? "手动触发" : "定时触发"}
                              </span>
                              <span className="font-mono text-[11px] tabular-nums text-fg-3">
                                {formatDateTimeFull(run.startedAt)}
                              </span>
                              <span className="font-mono text-[10px] tabular-nums text-fg-4">
                                · {formatDuration(run.startedAt, run.finishedAt)} ({relativeTime(run.startedAt)})
                              </span>
                            </div>
                            {run.error && <p className="break-words text-xs text-danger">{run.error}</p>}
                          </div>

                          {run.sessionId && (
                            <Button
                              variant="secondary"
                              size="xs"
                              onClick={() => {
                                if (run.sessionId) {
                                  handleOpenSession(selectedTask.repoId, selectedTask.repoName, run.sessionId)
                                }
                              }}
                            >
                              查看会话
                              <ArrowUpRight className="h-3 w-3" />
                            </Button>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              </div>
            </div>
          </>
        )}
      </div>

      <ScheduledTaskModal
        open={modalOpen}
        editing={editingTask}
        defaultTimezone={defaultTimezone}
        onClose={() => setModalOpen(false)}
        onSaved={(saved) => {
          setTasks((prev) => {
            const exists = prev.some((t) => t.id === saved.id)
            return exists ? prev.map((t) => (t.id === saved.id ? saved : t)) : [saved, ...prev]
          })
          setSelectedId(saved.id)
          void loadDetail(saved.id)
        }}
      />

      <ConfirmDialog
        open={confirmDelete !== null}
        title="确认删除定时任务？"
        description={confirmDelete ? `将删除「${confirmDelete.name}」及其调度记录（已产生的历史会话不受影响）。` : ""}
        confirmLabel="确认删除"
        loading={deleting}
        onCancel={() => setConfirmDelete(null)}
        onConfirm={() => void handleDelete()}
      />
    </div>
  )
}
