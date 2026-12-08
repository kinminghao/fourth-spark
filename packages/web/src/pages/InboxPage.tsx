import clsx from "clsx"
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  ArrowLeft,
  ArrowUpRight,
  Bot,
  Box,
  CheckCheck,
  CheckCircle2,
  Clock,
  Inbox,
  Loader2,
  Mail,
  MailOpen,
  RefreshCw,
  Send,
} from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useNavigate } from "react-router-dom"
import { ExecutionBlock } from "../components/ExecutionBlock"
import { SessionDecisionView } from "../components/SessionDecisionView"
import type { InboxBucket, InboxItem } from "../lib/api-client"
import { HIGHLIGHT_DURATION_MS } from "../lib/constants"
import { relativeTime } from "../lib/date-utils"
import { useInboxStore } from "../stores/inbox-store"
import { type RunViewMode, useLayoutStore } from "../stores/layout-store"
import { useRepoStore } from "../stores/repo-store"
import { useSessionStore } from "../stores/session-store"

const BUCKETS: Array<{ key: InboxBucket; label: string }> = [
  { key: "inbox", label: "待处理" },
  { key: "running", label: "运行中" },
  { key: "snoozed", label: "延后" },
  { key: "archived", label: "归档" },
]

const QUICK_REPLIES = ["继续", "跑一下测试", "提交 PR"]

function shortRepo(name: string): string {
  const idx = name.lastIndexOf("/")
  return idx >= 0 ? name.slice(idx + 1) : name
}

function snoozePresets(): Array<{ label: string; until: () => number }> {
  return [
    { label: "1 小时后", until: () => Date.now() + 60 * 60 * 1_000 },
    { label: "3 小时后", until: () => Date.now() + 3 * 60 * 60 * 1_000 },
    {
      label: "明天 09:00",
      until: () => {
        const d = new Date()
        d.setDate(d.getDate() + 1)
        d.setHours(9, 0, 0, 0)
        return d.getTime()
      },
    },
  ]
}

function EventBadge({ item }: { item: InboxItem }) {
  if (item.liveStatus === "busy" || item.liveStatus === "retry" || item.eventType === "running") {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 rounded bg-blue-500/12 px-1.5 py-0.5 font-mono text-[10px] text-blue-400">
        <Loader2 className="h-2.5 w-2.5 animate-spin" />
        运行中
      </span>
    )
  }
  if (item.eventType === "needs_input") {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] font-medium text-amber-400">
        <AlertTriangle className="h-2.5 w-2.5" />
        需确认
      </span>
    )
  }
  if (item.eventType === "error") {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 rounded bg-red-500/15 px-1.5 py-0.5 font-mono text-[10px] font-medium text-red-400">
        <AlertTriangle className="h-2.5 w-2.5" />
        出错
      </span>
    )
  }
  return (
    <span className="inline-flex shrink-0 items-center gap-1 rounded bg-emerald-500/12 px-1.5 py-0.5 font-mono text-[10px] text-emerald-400">
      <CheckCircle2 className="h-2.5 w-2.5" />
      已交付
    </span>
  )
}

function InboxRow({ item, selected, onSelect }: { item: InboxItem; selected: boolean; onSelect: () => void }) {
  const unread = item.readAt === null && item.triageStatus === "inbox"
  const agentLabel = item.customAgentName ?? item.agent

  return (
    <li>
      <button
        type="button"
        onClick={onSelect}
        className={clsx(
          "group relative flex w-full flex-col gap-1 rounded-lg border-l-2 px-2.5 py-2 text-left transition-colors",
          selected ? "border-blue-500 bg-elevated" : "border-transparent hover:bg-elevated/55",
        )}
      >
        <div className="flex items-center gap-1.5">
          {unread ? (
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-blue-500" aria-hidden="true" />
          ) : (
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-transparent" aria-hidden="true" />
          )}
          <span
            className={clsx(
              "min-w-0 flex-1 truncate text-xs",
              unread ? "font-semibold text-fg" : "font-medium text-fg-2",
            )}
          >
            {item.sessionTitle?.trim() || "未命名任务"}
          </span>
          <span className="shrink-0 font-mono text-[10px] text-fg-5">{relativeTime(item.lastEventAt)}</span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 pl-3">
          <EventBadge item={item} />
          <span className="inline-flex max-w-[100px] items-center gap-1 truncate rounded bg-base/80 px-1.5 py-0.5 font-mono text-[10px] text-fg-4">
            <Box className="h-2.5 w-2.5 shrink-0" />
            <span className="truncate">{shortRepo(item.repoName)}</span>
          </span>
          {agentLabel && (
            <span className="inline-flex max-w-[90px] items-center gap-1 truncate font-mono text-[10px] text-fg-4">
              <Bot className="h-2.5 w-2.5 shrink-0 text-fg-5" />
              <span className="truncate">{agentLabel}</span>
            </span>
          )}
        </div>

        {item.previewText && <p className="line-clamp-1 pl-3 text-[11px] leading-snug text-fg-4">{item.previewText}</p>}
      </button>
    </li>
  )
}

function SnoozeMenu({
  open,
  onToggle,
  onSelect,
}: {
  open: boolean
  onToggle: () => void
  onSelect: (until: number) => void
}) {
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onToggle()
    }
    document.addEventListener("mousedown", handler)
    return () => document.removeEventListener("mousedown", handler)
  }, [open, onToggle])

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={onToggle}
        title="延后提醒 (H)"
        className={clsx(
          "flex items-center gap-1 rounded-md border border-line px-2 py-1 text-xs transition-colors",
          open ? "border-blue-500 bg-blue-500/10 text-blue-400" : "bg-base text-fg-3 hover:bg-elevated hover:text-fg",
        )}
      >
        <Clock className="h-3.5 w-3.5" />
        <span className="hidden sm:inline">延后</span>
        <kbd className="hidden rounded bg-elevated px-1 font-mono text-[10px] text-fg-5 lg:inline">H</kbd>
      </button>

      {open && (
        <div className="absolute right-0 top-full z-40 mt-1 w-36 overflow-hidden rounded-lg border border-line bg-surface py-1 shadow-xl">
          {snoozePresets().map((preset) => (
            <button
              key={preset.label}
              type="button"
              onClick={() => {
                onSelect(preset.until())
                onToggle()
              }}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-fg-2 transition-colors hover:bg-elevated"
            >
              <Clock className="h-3 w-3 text-fg-4" />
              <span>{preset.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

export function InboxPage() {
  const navigate = useNavigate()
  const repos = useRepoStore((s) => s.repos)
  const setActiveRepo = useRepoStore((s) => s.setActiveRepo)

  const items = useInboxStore((s) => s.items)
  const counts = useInboxStore((s) => s.counts)
  const bucket = useInboxStore((s) => s.bucket)
  const repoFilter = useInboxStore((s) => s.repoFilter)
  const agentFilter = useInboxStore((s) => s.agentFilter)
  const selectedSessionId = useInboxStore((s) => s.selectedSessionId)
  const loading = useInboxStore((s) => s.loading)
  const loaded = useInboxStore((s) => s.loaded)
  const detail = useInboxStore((s) => s.detail)

  const setBucket = useInboxStore((s) => s.setBucket)
  const setRepoFilter = useInboxStore((s) => s.setRepoFilter)
  const setAgentFilter = useInboxStore((s) => s.setAgentFilter)
  const loadInbox = useInboxStore((s) => s.loadInbox)
  const selectItem = useInboxStore((s) => s.selectItem)
  const refreshSelectedDetail = useInboxStore((s) => s.refreshSelectedDetail)
  const loadMoreDetailMessages = useInboxStore((s) => s.loadMoreDetailMessages)
  const performAction = useInboxStore((s) => s.performAction)
  const batchAction = useInboxStore((s) => s.batchAction)
  const sendReply = useInboxStore((s) => s.sendReply)

  const runViewMode = useLayoutStore((s) => s.runViewMode)
  const setRunViewMode = useLayoutStore((s) => s.setRunViewMode)

  const [snoozeOpen, setSnoozeOpen] = useState(false)
  const [replyText, setReplyText] = useState("")
  const [sendingReply, setSendingReply] = useState(false)
  const replyInputRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    void loadInbox()
  }, [loadInbox])

  // Auto-select the first item on desktop when inbox loads and nothing is selected.
  useEffect(() => {
    if (!loaded || items.length === 0 || selectedSessionId) return
    if (typeof window !== "undefined" && window.matchMedia("(min-width: 768px)").matches) {
      void selectItem(items[0].sessionId)
    }
  }, [loaded, items, selectedSessionId, selectItem])

  // Poll selected item detail periodically when the selected session is actively running.
  const selectedItem = useMemo(
    () => items.find((i) => i.sessionId === selectedSessionId) ?? null,
    [items, selectedSessionId],
  )
  const isSelectedBusy =
    selectedItem?.liveStatus === "busy" ||
    selectedItem?.liveStatus === "retry" ||
    detail?.status?.type === "busy" ||
    detail?.status?.type === "retry"

  useEffect(() => {
    if (!selectedSessionId || !isSelectedBusy) return
    const timer = setInterval(() => {
      void refreshSelectedDetail()
    }, 2_500)
    return () => clearInterval(timer)
  }, [selectedSessionId, isSelectedBusy, refreshSelectedDetail])

  // Distinct agent names present in current list for quick filtering.
  const availableAgents = useMemo(() => {
    const set = new Set<string>()
    for (const item of items) {
      const label = item.customAgentName ?? item.agent
      if (label) set.add(label)
    }
    return Array.from(set).sort()
  }, [items])

  const handleOpenWorkspace = useCallback(
    (item: InboxItem) => {
      setActiveRepo(item.repoId)
      useSessionStore.setState({ activeSessionId: item.sessionId })
      navigate(`/${encodeURIComponent(item.repoName)}/run`)
    },
    [navigate, setActiveRepo],
  )

  const handleSendReply = useCallback(
    async (textOverride?: string) => {
      const content = (textOverride ?? replyText).trim()
      if (!content || sendingReply) return
      setSendingReply(true)
      const ok = await sendReply(content)
      setSendingReply(false)
      if (ok && !textOverride) {
        setReplyText("")
      }
    },
    [replyText, sendingReply, sendReply],
  )

  // Keyboard shortcuts for single-hand triage (J/K navigate, E archive, H snooze, R reply)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return

      const key = e.key.toLowerCase()
      if (key === "j" || e.key === "ArrowDown") {
        if (items.length === 0) return
        e.preventDefault()
        const idx = items.findIndex((i) => i.sessionId === selectedSessionId)
        const nextIdx = idx < 0 ? 0 : Math.min(idx + 1, items.length - 1)
        void selectItem(items[nextIdx].sessionId)
      } else if (key === "k" || e.key === "ArrowUp") {
        if (items.length === 0) return
        e.preventDefault()
        const idx = items.findIndex((i) => i.sessionId === selectedSessionId)
        const prevIdx = idx <= 0 ? 0 : idx - 1
        void selectItem(items[prevIdx].sessionId)
      } else if (key === "e" && selectedItem) {
        e.preventDefault()
        const action = selectedItem.triageStatus === "archived" ? "unarchive" : "archive"
        void performAction(selectedItem.sessionId, action)
      } else if (key === "h" && selectedItem) {
        e.preventDefault()
        setSnoozeOpen((v) => !v)
      } else if (key === "r" && selectedItem) {
        e.preventDefault()
        replyInputRef.current?.focus()
      }
    }

    document.addEventListener("keydown", onKeyDown)
    return () => document.removeEventListener("keydown", onKeyDown)
  }, [items, selectedSessionId, selectedItem, selectItem, performAction])

  const bucketCount = (key: InboxBucket): number => {
    if (key === "inbox") return counts.inbox
    if (key === "running") return counts.running
    if (key === "snoozed") return counts.snoozed
    return counts.archived
  }

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      {/* Left column: cross-repo inbox list */}
      <aside
        className={clsx(
          "flex h-full shrink-0 flex-col border-r border-line bg-surface",
          selectedSessionId ? "hidden w-full md:flex md:w-[272px]" : "flex w-full md:w-[272px]",
        )}
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-2 border-b border-line px-3 py-2">
          <div className="flex items-center gap-1.5">
            <Inbox className="h-3.5 w-3.5 text-blue-500" />
            <span className="text-xs font-semibold tracking-wider text-fg">收件箱</span>
            {counts.unread > 0 && (
              <span className="rounded-full bg-blue-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums text-blue-400">
                {counts.unread} 未读
              </span>
            )}
          </div>
          <div className="flex items-center gap-0.5">
            {bucket === "inbox" && counts.unread > 0 && (
              <button
                type="button"
                onClick={() => void batchAction("mark_all_read")}
                title="全部标为已读"
                aria-label="全部标为已读"
                className="flex h-6 w-6 items-center justify-center rounded-md text-fg-4 transition-colors hover:bg-elevated hover:text-fg-2"
              >
                <CheckCheck className="h-3.5 w-3.5" />
              </button>
            )}
            <button
              type="button"
              onClick={() => void loadInbox()}
              disabled={loading}
              title="刷新收件箱"
              aria-label="刷新收件箱"
              className="flex h-6 w-6 items-center justify-center rounded-md text-fg-4 transition-colors hover:bg-elevated hover:text-fg-2 disabled:opacity-40"
            >
              <RefreshCw className={clsx("h-3.5 w-3.5", loading && "animate-spin")} />
            </button>
          </div>
        </div>

        {/* Buckets */}
        <div className="grid grid-cols-4 gap-0.5 border-b border-line px-2 py-1.5">
          {BUCKETS.map((b) => {
            const active = bucket === b.key
            const cnt = bucketCount(b.key)
            return (
              <button
                key={b.key}
                type="button"
                onClick={() => setBucket(b.key)}
                className={clsx(
                  "flex items-center justify-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium transition-colors",
                  active ? "bg-elevated text-fg shadow-xs" : "text-fg-4 hover:bg-elevated/50 hover:text-fg-2",
                )}
              >
                <span>{b.label}</span>
                {cnt > 0 && (
                  <span
                    className={clsx(
                      "font-mono text-[10px] tabular-nums",
                      b.key === "running" && cnt > 0 ? "text-blue-400" : active ? "text-fg-3" : "text-fg-5",
                    )}
                  >
                    {cnt}
                  </span>
                )}
              </button>
            )
          })}
        </div>

        {/* Cross-repo & Agent filters */}
        <div className="flex items-center gap-1.5 border-b border-line px-2.5 py-1.5">
          <select
            aria-label="按仓库筛选"
            value={repoFilter ?? ""}
            onChange={(e) => setRepoFilter(e.target.value || null)}
            className="min-w-0 flex-1 truncate rounded-md border border-line bg-base px-2 py-1 text-[11px] text-fg-2 outline-none focus:border-blue-500"
          >
            <option value="">全部仓库 ({repos.length})</option>
            {repos.map((r) => (
              <option key={r.id} value={r.id}>
                {shortRepo(r.name)}
              </option>
            ))}
          </select>

          <select
            aria-label="按 Agent 筛选"
            value={agentFilter ?? ""}
            onChange={(e) => setAgentFilter(e.target.value || null)}
            className="min-w-0 flex-1 truncate rounded-md border border-line bg-base px-2 py-1 text-[11px] text-fg-2 outline-none focus:border-blue-500"
          >
            <option value="">全部 Agent</option>
            {availableAgents.map((a) => (
              <option key={a} value={a}>
                {a}
              </option>
            ))}
          </select>
        </div>

        {/* Item list */}
        <div className="flex-1 overflow-y-auto px-1.5 py-1.5">
          {loading && !loaded ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="h-4 w-4 animate-spin text-fg-5" />
            </div>
          ) : items.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 px-4 py-14 text-center">
              <Inbox className="h-7 w-7 text-fg-6" />
              <p className="text-xs font-medium text-fg-3">
                {bucket === "inbox"
                  ? "收件箱已清空"
                  : bucket === "running"
                    ? "当前没有运行中的任务"
                    : bucket === "snoozed"
                      ? "暂无延后提醒"
                      : "暂无已归档记录"}
              </p>
              <p className="text-[11px] text-fg-5">
                {bucket === "inbox" ? "所有跨仓库 Agent 动态均已处理完毕" : "切换上方标签查看其他动态"}
              </p>
            </div>
          ) : (
            <ul className="space-y-0.5">
              {items.map((item) => (
                <InboxRow
                  key={item.itemKey}
                  item={item}
                  selected={item.sessionId === selectedSessionId}
                  onSelect={() => void selectItem(item.sessionId)}
                />
              ))}
            </ul>
          )}
        </div>
      </aside>

      {/* Right column: triage workspace */}
      <div className={clsx("flex min-w-0 flex-1 flex-col bg-base", !selectedSessionId && "hidden md:flex")}>
        {!selectedItem ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
            <Inbox className="h-10 w-10 text-fg-6" />
            <p className="text-sm font-medium text-fg-3">选择一条收件箱动态开始处理</p>
            <p className="font-mono text-xs text-fg-5">快捷键：J / K 切换 · E 归档 · H 延后 · R 快速回复</p>
          </div>
        ) : (
          <>
            {/* Top Triage Bar */}
            <header className="flex flex-wrap items-center gap-2 border-b border-line bg-base px-4 py-2">
              <button
                type="button"
                onClick={() => void selectItem(null)}
                aria-label="返回收件箱列表"
                className="-ml-1 flex h-7 w-7 items-center justify-center rounded-md text-fg-4 hover:bg-elevated hover:text-fg md:hidden"
              >
                <ArrowLeft className="h-4 w-4" />
              </button>

              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 items-center gap-1.5 text-xs">
                  <span className="shrink-0 rounded bg-elevated px-1.5 py-0.5 font-mono text-[10px] text-fg-3">
                    {shortRepo(selectedItem.repoName)}
                  </span>
                  <span className="text-fg-6">/</span>
                  <h2 className="min-w-0 truncate font-medium text-fg">
                    {selectedItem.sessionTitle?.trim() || "未命名任务"}
                  </h2>
                  {(selectedItem.customAgentName ?? selectedItem.agent) && (
                    <span className="hidden shrink-0 items-center gap-1 rounded bg-blue-500/10 px-1.5 py-0.5 font-mono text-[10px] text-blue-400 sm:inline-flex">
                      <Bot className="h-2.5 w-2.5" />
                      {selectedItem.customAgentName ?? selectedItem.agent}
                    </span>
                  )}
                </div>
              </div>

              {/* Triage actions */}
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void performAction(selectedItem.sessionId, selectedItem.readAt ? "unread" : "read")}
                  title={selectedItem.readAt ? "标为未读" : "标为已读"}
                  aria-label={selectedItem.readAt ? "标为未读" : "标为已读"}
                  className="flex h-7 w-7 items-center justify-center rounded-md border border-line bg-base text-fg-4 transition-colors hover:bg-elevated hover:text-fg"
                >
                  {selectedItem.readAt ? <Mail className="h-3.5 w-3.5" /> : <MailOpen className="h-3.5 w-3.5" />}
                </button>

                <SnoozeMenu
                  open={snoozeOpen}
                  onToggle={() => setSnoozeOpen((v) => !v)}
                  onSelect={(until) => void performAction(selectedItem.sessionId, "snooze", { snoozedUntil: until })}
                />

                {selectedItem.triageStatus === "archived" ? (
                  <button
                    type="button"
                    onClick={() => void performAction(selectedItem.sessionId, "unarchive")}
                    title="移回收件箱 (E)"
                    className="flex items-center gap-1 rounded-md border border-line bg-base px-2 py-1 text-xs text-fg-3 transition-colors hover:bg-elevated hover:text-fg"
                  >
                    <ArchiveRestore className="h-3.5 w-3.5" />
                    <span className="hidden sm:inline">移回收件箱</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => void performAction(selectedItem.sessionId, "archive")}
                    title="归档通知，不结束会话 (E)"
                    className="flex items-center gap-1 rounded-md border border-line bg-base px-2 py-1 text-xs text-fg-3 transition-colors hover:border-emerald-500/50 hover:bg-emerald-500/10 hover:text-emerald-400"
                  >
                    <Archive className="h-3.5 w-3.5" />
                    <span className="hidden sm:inline">归档</span>
                    <kbd className="hidden rounded bg-elevated px-1 font-mono text-[10px] text-fg-5 lg:inline">E</kbd>
                  </button>
                )}

                {/* Decision / Transcript toggle */}
                <div className="hidden items-center rounded-md border border-line bg-surface p-0.5 sm:inline-flex">
                  {(
                    [
                      ["decision", "决策"],
                      ["transcript", "完整对话"],
                    ] as Array<[RunViewMode, string]>
                  ).map(([mode, label]) => (
                    <button
                      key={mode}
                      type="button"
                      aria-pressed={runViewMode === mode}
                      onClick={() => setRunViewMode(mode)}
                      className={clsx(
                        "rounded px-2 py-0.5 text-[11px] font-medium transition-colors",
                        runViewMode === mode ? "bg-elevated text-fg shadow-xs" : "text-fg-4 hover:text-fg-2",
                      )}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                <button
                  type="button"
                  onClick={() => handleOpenWorkspace(selectedItem)}
                  title="在完整运行面板中打开"
                  className="flex items-center gap-1 rounded-md border border-line bg-base px-2 py-1 text-xs text-fg-3 transition-colors hover:border-blue-500/50 hover:text-blue-400"
                >
                  <span className="hidden lg:inline">工作区</span>
                  <ArrowUpRight className="h-3.5 w-3.5" />
                </button>
              </div>
            </header>

            {/* Main content: Decision View or Full Transcript */}
            <div className="min-h-0 flex-1 overflow-y-auto">
              {!detail || detail.loading ? (
                <div className="flex items-center justify-center py-16">
                  <Loader2 className="h-5 w-5 animate-spin text-fg-5" />
                </div>
              ) : runViewMode === "decision" ? (
                <SessionDecisionView
                  session={detail.session}
                  repoId={selectedItem.repoId}
                  sessionId={selectedItem.sessionId}
                  messages={detail.messages}
                  todos={detail.todos}
                  sessionLinks={detail.links}
                  projectRoot={selectedItem.repoLocalPath}
                  status={detail.status?.type ?? selectedItem.liveStatus}
                  outcome={
                    detail.status && "outcome" in detail.status && typeof detail.status.outcome === "string"
                      ? detail.status.outcome
                      : undefined
                  }
                  errorReason={
                    detail.status && "reason" in detail.status && typeof detail.status.reason === "string"
                      ? detail.status.reason
                      : detail.status && "message" in detail.status && typeof detail.status.message === "string"
                        ? detail.status.message
                        : undefined
                  }
                  isStreaming={Boolean(isSelectedBusy)}
                  hasMoreMessages={detail.hasMore}
                  loadingMore={detail.loadingMore}
                  onLoadMore={() => void loadMoreDetailMessages()}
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
                  onContinue={isSelectedBusy ? undefined : () => void handleSendReply("继续")}
                  onQuestionResolved={() => {
                    void refreshSelectedDetail()
                    void loadInbox({ silent: true })
                  }}
                  onNavigateIssue={(issueId) => {
                    setActiveRepo(selectedItem.repoId)
                    navigate(
                      `/${encodeURIComponent(selectedItem.repoName)}/dev/issues?id=${encodeURIComponent(issueId)}`,
                    )
                  }}
                  onNavigatePr={(prId) => {
                    setActiveRepo(selectedItem.repoId)
                    navigate(`/${encodeURIComponent(selectedItem.repoName)}/dev/pulls?id=${encodeURIComponent(prId)}`)
                  }}
                />
              ) : (
                <div className="mx-auto flex max-w-4xl flex-col gap-3 px-4 py-4">
                  {detail.hasMore && (
                    <button
                      type="button"
                      disabled={detail.loadingMore}
                      onClick={() => void loadMoreDetailMessages()}
                      className="mx-auto rounded-md border border-line px-3 py-1 font-mono text-xs text-fg-4 transition-colors hover:border-fg-5 hover:text-fg-2 disabled:opacity-50"
                    >
                      {detail.loadingMore ? "加载中…" : "加载更早的消息"}
                    </button>
                  )}
                  {detail.messages.map((message, idx) => (
                    <div key={message.id} data-message-id={message.id}>
                      <ExecutionBlock
                        message={message}
                        isStreaming={Boolean(isSelectedBusy) && idx === detail.messages.length - 1}
                      />
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Bottom Quick Reply Bar */}
            <div className="shrink-0 border-t border-line bg-surface/60 px-4 py-2.5">
              <div className="mx-auto flex max-w-4xl flex-col gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  {QUICK_REPLIES.map((phrase) => (
                    <button
                      key={phrase}
                      type="button"
                      disabled={sendingReply}
                      onClick={() => void handleSendReply(phrase)}
                      className="rounded-md border border-line bg-base px-2 py-0.5 text-[11px] text-fg-3 transition-colors hover:border-blue-500/50 hover:text-blue-400 disabled:opacity-40"
                    >
                      {phrase}
                    </button>
                  ))}
                  <span className="ml-auto hidden font-mono text-[10px] text-fg-5 sm:inline">
                    Enter 发送 · Shift+Enter 换行
                  </span>
                </div>
                <div className="flex items-end gap-2">
                  <textarea
                    ref={replyInputRef}
                    rows={1}
                    value={replyText}
                    onChange={(e) => setReplyText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                        e.preventDefault()
                        void handleSendReply()
                      }
                    }}
                    placeholder={`直接回复 ${selectedItem.customAgentName ?? selectedItem.agent ?? "Agent"}（${shortRepo(selectedItem.repoName)}）…`}
                    className="max-h-32 min-h-[36px] flex-1 resize-y rounded-lg border border-line bg-base px-3 py-2 text-xs text-fg placeholder:text-fg-5 outline-none focus:border-blue-500"
                  />
                  <button
                    type="button"
                    disabled={!replyText.trim() || sendingReply}
                    onClick={() => void handleSendReply()}
                    aria-label="发送回复"
                    className="flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-lg bg-blue-600 px-3 text-xs font-medium text-white transition-colors hover:bg-blue-500 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    {sendingReply ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
                    <span>发送</span>
                  </button>
                </div>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
