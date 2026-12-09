import clsx from "clsx"
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  ArrowLeft,
  ArrowRightLeft,
  ArrowUpRight,
  Box,
  CheckCheck,
  CheckCircle2,
  Clock,
  Inbox,
  Loader2,
  Mail,
  MailOpen,
  PanelRight,
  Plus,
  RefreshCw,
  Square,
} from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useNavigate } from "react-router-dom"
import { AgentBadge } from "../components/AgentBadge"
import { AssignTaskModal, type HandoffSource } from "../components/AssignTaskModal"
import { InputBar } from "../components/InputBar"
import { SessionConversationBody, StatusBadge, ViewModeSwitcher } from "../components/SessionConversationBody"
import { SidePanel } from "../components/SidePanel"
import { SwipeDrawer } from "../components/SwipeDrawer"
import {
  ActiveIndicator,
  Button,
  CountBadge,
  EmptyState,
  IconButton,
  PanelHeader,
  SegmentedControl,
  StatusPill,
} from "../components/ui"
import type { InboxBucket, InboxItem, RuntimeInfo } from "../lib/api-client"
import * as api from "../lib/api-client"
import { agentAvatar, HIGHLIGHT_DURATION_MS } from "../lib/constants"
import { relativeTime } from "../lib/date-utils"
import { deriveDecisionSnapshot } from "../lib/decision-summary"
import { countCompletedTodos } from "../lib/message-parts"
import { resolveCapabilities } from "../lib/runtime-capabilities"
import { useCustomAgentStore } from "../stores/custom-agent-store"
import { useInboxStore } from "../stores/inbox-store"
import { useLayoutStore } from "../stores/layout-store"
import { useRepoStore } from "../stores/repo-store"
import { useSessionStore } from "../stores/session-store"

const BUCKETS: Array<{ key: InboxBucket; label: string }> = [
  { key: "inbox", label: "待处理" },
  { key: "running", label: "运行中" },
  { key: "snoozed", label: "延后" },
  { key: "archived", label: "归档" },
]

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
      <StatusPill tone="accent" icon={<Loader2 className="h-2.5 w-2.5 animate-spin" />}>
        运行中
      </StatusPill>
    )
  }
  if (item.eventType === "needs_input") {
    return (
      <StatusPill tone="warn" icon={<AlertTriangle className="h-2.5 w-2.5" />}>
        需确认
      </StatusPill>
    )
  }
  if (item.eventType === "error") {
    return (
      <StatusPill tone="danger" icon={<AlertTriangle className="h-2.5 w-2.5" />}>
        出错
      </StatusPill>
    )
  }
  return (
    <StatusPill tone="success" icon={<CheckCircle2 className="h-2.5 w-2.5" />}>
      已交付
    </StatusPill>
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
          "group relative flex w-full flex-col gap-1.5 rounded-lg px-2.5 py-2 text-left transition-all duration-150",
          selected ? "bg-blue-500/10 shadow-2xs" : "hover:bg-elevated/70",
        )}
      >
        <ActiveIndicator active={selected} />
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
          <span className="shrink-0 font-mono text-[10px] tabular-nums text-fg-4">
            {relativeTime(item.lastEventAt)}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 pl-3">
          <EventBadge item={item} />
          <span className="inline-flex max-w-[100px] items-center gap-1 truncate rounded-md border border-line/70 bg-base/80 px-1.5 py-0.5 font-mono text-[10px] text-fg-4">
            <Box className="h-2.5 w-2.5 shrink-0" />
            <span className="truncate">{shortRepo(item.repoName)}</span>
          </span>
          {agentLabel && (
            <AgentBadge
              name={agentLabel}
              agentId={item.customAgentId}
              size="xs"
              running={item.liveStatus === "busy" || item.liveStatus === "retry"}
              clickable={false}
            />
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
          "flex h-7 items-center gap-1 rounded-lg px-2 text-xs font-medium transition-colors",
          open ? "bg-blue-500/12 text-accent" : "text-fg-3 hover:bg-elevated hover:text-fg",
        )}
      >
        <Clock className="h-3.5 w-3.5" />
        <span className="hidden sm:inline">延后</span>
        <kbd className="hidden rounded bg-elevated px-1 font-mono text-[10px] text-fg-4 lg:inline">H</kbd>
      </button>

      {open && (
        <div className="fs-popover absolute right-0 top-full z-40 mt-1.5 w-40 overflow-hidden rounded-xl py-1">
          {snoozePresets().map((preset) => (
            <button
              key={preset.label}
              type="button"
              onClick={() => {
                onSelect(preset.until())
                onToggle()
              }}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-fg-2 transition-colors hover:bg-elevated/80 hover:text-fg"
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
  const abortSelected = useInboxStore((s) => s.abortSelected)
  const revertSelected = useInboxStore((s) => s.revertSelected)
  const subscribeSelectedSessionStream = useInboxStore((s) => s.subscribeSelectedSessionStream)

  const runViewMode = useLayoutStore((s) => s.runViewMode)
  const setRunViewMode = useLayoutStore((s) => s.setRunViewMode)
  const sidePanelOpen = useLayoutStore((s) => s.sidePanelOpen)
  const toggleSidePanel = useLayoutStore((s) => s.toggleSidePanel)
  const allAgents = useCustomAgentStore((s) => s.agents)
  const collaborators = useMemo(() => allAgents.filter((a) => a.isSystem !== 1), [allAgents])

  const [runtimes, setRuntimes] = useState<RuntimeInfo[]>([])
  const [snoozeOpen, setSnoozeOpen] = useState(false)
  const [mobileRightOpen, setMobileRightOpen] = useState(false)
  const [assignModalOpen, setAssignModalOpen] = useState(false)
  const [handoffSource, setHandoffSource] = useState<HandoffSource | null>(null)
  const replyInputRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    void loadInbox()
  }, [loadInbox])

  useEffect(() => {
    let cancelled = false
    void api
      .listRuntimes()
      .then(({ runtimes: available }) => {
        if (!cancelled) setRuntimes(available)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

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
  const selectedRepo = useMemo(
    () => (selectedItem ? repos.find((r) => r.id === selectedItem.repoId) : undefined),
    [repos, selectedItem],
  )
  const selectedCapabilities = useMemo(
    () => resolveCapabilities(detail?.session?.runtimeType ?? selectedItem?.runtimeType, selectedRepo, runtimes),
    [detail?.session?.runtimeType, selectedItem?.runtimeType, selectedRepo, runtimes],
  )
  const detailStatus = (() => {
    const dt = detail?.status?.type
    const live = selectedItem?.liveStatus
    if (dt === "busy" || dt === "retry" || dt === "error") return dt
    if (live === "busy" || live === "retry") return live
    return dt ?? live
  })()
  const detailOutcome =
    detail?.status && "outcome" in detail.status && typeof detail.status.outcome === "string"
      ? detail.status.outcome
      : undefined
  const detailErrorReason =
    detail?.status && "reason" in detail.status && typeof detail.status.reason === "string"
      ? detail.status.reason
      : detail?.status && "message" in detail.status && typeof detail.status.message === "string"
        ? detail.status.message
        : undefined
  const detailStopping = Boolean(detail?.stopping)
  const detailStreamingConnected = Boolean(detail?.streamingConnected)
  const isSelectedBusy = detailStatus === "busy" || detailStatus === "retry"
  const isSelectedRetrying = detailStatus === "retry"

  // Subscribe directly to session-scoped SSE when the selected session is actively running
  // for real-time token/tool streaming instead of choppy snapshot polling.
  const selectedRepoId = selectedItem?.repoId ?? null
  useEffect(() => {
    if (!selectedRepoId || !selectedSessionId || !isSelectedBusy) return
    return subscribeSelectedSessionStream(selectedRepoId, selectedSessionId)
  }, [selectedRepoId, selectedSessionId, isSelectedBusy, subscribeSelectedSessionStream])

  // Gentle safety-net fallback poll only when busy AND live SSE stream is not connected.
  useEffect(() => {
    if (!selectedSessionId || !isSelectedBusy || detailStreamingConnected) return
    const timer = setInterval(() => {
      void refreshSelectedDetail()
    }, 6_000)
    return () => clearInterval(timer)
  }, [selectedSessionId, isSelectedBusy, detailStreamingConnected, refreshSelectedDetail])

  const toggleRightPanel = useCallback(() => {
    if (typeof window !== "undefined" && window.matchMedia("(max-width: 767px)").matches) {
      setMobileRightOpen((v) => !v)
    } else {
      toggleSidePanel()
    }
  }, [toggleSidePanel])

  const scrollToMessage = useCallback(
    (messageId: string) => {
      setRunViewMode("transcript")
      setMobileRightOpen(false)
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          const el = document.querySelector(`[data-message-id="${messageId}"]`)
          if (!el) return
          el.scrollIntoView({ behavior: "smooth", block: "center" })
          el.classList.add("fs-highlight")
          setTimeout(() => el.classList.remove("fs-highlight"), HIGHLIGHT_DURATION_MS)
        })
      })
    },
    [setRunViewMode],
  )

  // Escape stops a running session when focus is not inside an input (matches RunView)
  useEffect(() => {
    if (!isSelectedBusy) return
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return
      const target = event.target as HTMLElement | null
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target?.isContentEditable)
        return
      void abortSelected()
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [isSelectedBusy, abortSelected])

  // Distinct agent names present in current list for quick filtering.
  const availableAgents = useMemo(() => {
    const set = new Set<string>()
    for (const item of items) {
      const label = item.customAgentName ?? item.agent
      if (label) set.add(label)
    }
    return Array.from(set).sort()
  }, [items])

  const handleOpenHandoff = useCallback(() => {
    if (!selectedItem || !detail) return
    const snap = deriveDecisionSnapshot({
      messages: detail.messages,
      todos: detail.todos,
      sessionLinks: detail.links,
      projectRoot: selectedItem.repoLocalPath,
    })
    setHandoffSource({
      sourceAgentId: selectedItem.customAgentId,
      sourceAgentName: selectedItem.customAgentName ?? selectedItem.agent,
      sessionTitle: selectedItem.sessionTitle,
      deliverySummary: snap.latestDelivery.textBlocks.join("\n\n"),
      changedFiles: snap.changedFiles,
      links: detail.links,
      issueId: selectedItem.issueId,
    })
    setAssignModalOpen(true)
  }, [selectedItem, detail])

  const handleOpenWorkspace = useCallback(
    (item: InboxItem) => {
      setActiveRepo(item.repoId)
      useSessionStore.setState({ activeSessionId: item.sessionId })
      navigate(`/${encodeURIComponent(item.repoName)}/run`)
    },
    [navigate, setActiveRepo],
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
        <PanelHeader
          title="收件箱"
          icon={<Inbox className="h-3.5 w-3.5" />}
          badge={counts.unread > 0 ? <CountBadge count={`${counts.unread} 未读`} highlight /> : undefined}
          actions={
            <>
              {repos.length > 0 && collaborators.length > 0 && (
                <Button
                  variant="primary"
                  size="xs"
                  onClick={() => {
                    setHandoffSource(null)
                    setAssignModalOpen(true)
                  }}
                  title="派发新任务给协作者"
                  aria-label="派发新任务"
                >
                  <Plus className="h-3 w-3" />
                  <span>派活</span>
                </Button>
              )}
              {bucket === "inbox" && counts.unread > 0 && (
                <IconButton
                  size="xs"
                  onClick={() => void batchAction("mark_all_read")}
                  title="全部标为已读"
                  aria-label="全部标为已读"
                >
                  <CheckCheck className="h-3.5 w-3.5" />
                </IconButton>
              )}
              <IconButton
                size="xs"
                onClick={() => void loadInbox()}
                disabled={loading}
                title="刷新收件箱"
                aria-label="刷新收件箱"
              >
                <RefreshCw className={clsx("h-3.5 w-3.5", loading && "animate-spin")} />
              </IconButton>
            </>
          }
        />

        {/* Buckets */}
        <div className="border-b border-line px-2 py-2">
          <SegmentedControl
            ariaLabel="收件箱分类"
            size="xs"
            fullWidth
            value={bucket}
            onChange={setBucket}
            options={BUCKETS.map((b) => {
              const cnt = bucketCount(b.key)
              return {
                value: b.key,
                label: b.label,
                badge: cnt > 0 ? cnt : undefined,
                badgeHighlight: b.key === "running" && cnt > 0,
              }
            })}
          />
        </div>

        {/* Cross-repo filter + Collaborator avatar strip */}
        <div className="space-y-1.5 border-b border-line px-2.5 py-2">
          <select
            aria-label="按仓库筛选"
            value={repoFilter ?? ""}
            onChange={(e) => setRepoFilter(e.target.value || null)}
            className="fs-input w-full truncate px-2.5 py-1 text-[11px] text-fg-2"
          >
            <option value="">全部仓库 ({repos.length})</option>
            {repos.map((r) => (
              <option key={r.id} value={r.id}>
                {shortRepo(r.name)}
              </option>
            ))}
          </select>

          {(collaborators.length > 0 || availableAgents.length > 0) && (
            <div className="flex items-center gap-1 overflow-x-auto pb-0.5 scrollbar-none">
              <button
                type="button"
                onClick={() => setAgentFilter(null)}
                className={clsx(
                  "shrink-0 rounded-md px-2 py-0.5 text-[10px] font-medium transition-colors",
                  agentFilter === null
                    ? "bg-blue-500/12 text-accent"
                    : "text-fg-4 hover:bg-elevated/70 hover:text-fg-2",
                )}
              >
                全部
              </button>
              {collaborators.map((ag) => {
                const av = agentAvatar(ag.name)
                const active = agentFilter === ag.id || agentFilter === ag.name
                return (
                  <button
                    key={ag.id}
                    type="button"
                    onClick={() => setAgentFilter(active ? null : ag.id)}
                    title={`只看 ${ag.name}`}
                    className={clsx(
                      "inline-flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-medium transition-colors",
                      active
                        ? "border-blue-500/40 bg-blue-500/12 text-accent"
                        : "border-transparent bg-base/80 text-fg-3 hover:border-line hover:text-fg",
                    )}
                  >
                    <span
                      className={clsx(
                        "flex h-3.5 w-3.5 items-center justify-center rounded font-mono text-[8px] font-semibold",
                        av.bg,
                        av.text,
                      )}
                    >
                      {av.initial}
                    </span>
                    <span className="max-w-[64px] truncate">{ag.name}</span>
                  </button>
                )
              })}
            </div>
          )}
        </div>

        {/* Item list */}
        <div className="flex-1 overflow-y-auto px-1.5 py-1.5">
          {loading && !loaded ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="h-4 w-4 animate-spin text-fg-4" />
            </div>
          ) : items.length === 0 ? (
            <EmptyState
              compact
              icon={<Inbox className="h-5 w-5" />}
              title={
                bucket === "inbox"
                  ? "收件箱已清空"
                  : bucket === "running"
                    ? "当前没有运行中的任务"
                    : bucket === "snoozed"
                      ? "暂无延后提醒"
                      : "暂无已归档记录"
              }
              description={bucket === "inbox" ? "所有跨仓库 Agent 动态均已处理完毕" : "切换上方标签查看其他动态"}
            />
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
          <EmptyState
            className="flex-1"
            icon={<Inbox className="h-5 w-5" />}
            title="选择一条收件箱动态开始处理"
            description="快捷键：J / K 切换 · E 归档 · H 延后 · R 快速回复"
          />
        ) : (
          <>
            {/* Top Triage Bar */}
            <header className="fs-glass-base flex min-h-12 flex-wrap items-center gap-2 border-b border-line px-4 py-1.5">
              <IconButton onClick={() => void selectItem(null)} aria-label="返回收件箱列表" className="-ml-1 md:hidden">
                <ArrowLeft className="h-4 w-4" />
              </IconButton>

              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 items-center gap-1.5 text-xs">
                  <span className="shrink-0 rounded-md bg-elevated px-1.5 py-0.5 font-mono text-[10px] font-medium text-fg-3">
                    {shortRepo(selectedItem.repoName)}
                  </span>
                  <span className="text-fg-5">/</span>
                  <h2 className="min-w-0 truncate text-sm font-semibold tracking-tight text-fg">
                    {selectedItem.sessionTitle?.trim() || "未命名任务"}
                  </h2>
                  {(selectedItem.customAgentName ?? selectedItem.agent) && (
                    <AgentBadge
                      name={selectedItem.customAgentName ?? selectedItem.agent ?? ""}
                      agentId={selectedItem.customAgentId}
                      size="sm"
                      running={Boolean(isSelectedBusy)}
                      className="hidden sm:inline-flex"
                    />
                  )}
                </div>
              </div>

              {/* Triage actions */}
              <div className="flex shrink-0 items-center gap-1">
                <IconButton
                  onClick={() => void performAction(selectedItem.sessionId, selectedItem.readAt ? "unread" : "read")}
                  title={selectedItem.readAt ? "标为未读" : "标为已读"}
                  aria-label={selectedItem.readAt ? "标为未读" : "标为已读"}
                >
                  {selectedItem.readAt ? <Mail className="h-3.5 w-3.5" /> : <MailOpen className="h-3.5 w-3.5" />}
                </IconButton>

                {collaborators.length > 0 && detail && !detail.loading && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={handleOpenHandoff}
                    title="将当前交付摘要与改动转交给其他协作者接力"
                    className="hover:text-accent"
                  >
                    <ArrowRightLeft className="h-3.5 w-3.5" />
                    <span className="hidden xl:inline">转交</span>
                  </Button>
                )}

                <SnoozeMenu
                  open={snoozeOpen}
                  onToggle={() => setSnoozeOpen((v) => !v)}
                  onSelect={(until) => void performAction(selectedItem.sessionId, "snooze", { snoozedUntil: until })}
                />

                {selectedItem.triageStatus === "archived" ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => void performAction(selectedItem.sessionId, "unarchive")}
                    title="移回收件箱 (E)"
                  >
                    <ArchiveRestore className="h-3.5 w-3.5" />
                    <span className="hidden sm:inline">移回收件箱</span>
                  </Button>
                ) : (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => void performAction(selectedItem.sessionId, "archive")}
                    title="归档通知，不结束会话 (E)"
                    className="hover:bg-emerald-500/10 hover:text-success"
                  >
                    <Archive className="h-3.5 w-3.5" />
                    <span className="hidden sm:inline">归档</span>
                    <kbd className="hidden rounded bg-elevated px-1 font-mono text-[10px] text-fg-4 lg:inline">E</kbd>
                  </Button>
                )}

                <span className="mx-1 hidden h-4 w-px bg-line sm:inline-block" aria-hidden="true" />

                {/* Shared Decision / Transcript toggle + Status + Stop */}
                <ViewModeSwitcher mode={runViewMode} onChange={setRunViewMode} />
                <StatusBadge
                  status={detailStatus}
                  outcome={detailOutcome}
                  stopping={detailStopping}
                  reason={detailErrorReason}
                />
                {isSelectedBusy && (
                  <Button
                    variant="danger"
                    size="sm"
                    disabled={detailStopping}
                    aria-label={detailStopping ? "正在停止" : isSelectedRetrying ? "停止重试" : "停止运行"}
                    onClick={() => void abortSelected()}
                  >
                    <Square className="h-3 w-3 fill-current" />
                    <span className="hidden sm:inline">
                      {detailStopping ? "停止中…" : isSelectedRetrying ? "停止重试" : "停止"}
                    </span>
                  </Button>
                )}

                {(() => {
                  const todos = detail?.todos ?? []
                  const todoDone = todos.length > 0 ? countCompletedTodos(todos) : 0
                  const linkCount = (detail?.links?.issues?.length ?? 0) + (detail?.links?.pullRequests?.length ?? 0)
                  const parts: string[] = []
                  if (todos.length > 0) parts.push(`${todoDone}/${todos.length}`)
                  if (linkCount > 0) parts.push(`${linkCount}关联`)
                  const showCapsule = !sidePanelOpen && parts.length > 0
                  return (
                    <button
                      type="button"
                      onClick={toggleRightPanel}
                      aria-label={sidePanelOpen ? "关闭上下文抽屉" : "打开上下文抽屉"}
                      title={sidePanelOpen ? "关闭右侧上下文面板" : "展开右侧上下文面板（待办/输入/关联/变更文件）"}
                      className={clsx(
                        "flex shrink-0 items-center justify-center gap-1.5 rounded-lg border transition-colors",
                        showCapsule ? "px-2 py-1" : "p-1.5",
                        sidePanelOpen
                          ? "border-blue-500/30 bg-blue-500/12 text-accent hover:bg-blue-500/18"
                          : "border-line bg-surface text-fg-4 hover:border-line-hard hover:bg-elevated hover:text-fg",
                      )}
                    >
                      <PanelRight className="h-3.5 w-3.5 shrink-0" />
                      {showCapsule && <span className="font-mono text-[11px] tabular-nums">{parts.join(" · ")}</span>}
                    </button>
                  )
                })()}

                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => handleOpenWorkspace(selectedItem)}
                  title="在完整运行面板中打开"
                >
                  <span className="hidden lg:inline">工作区</span>
                  <ArrowUpRight className="h-3.5 w-3.5" />
                </Button>
              </div>
            </header>

            <div className="flex min-h-0 flex-1 overflow-hidden">
              <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
                {/* Shared Conversation Body (100% parity with RunView) */}
                <SessionConversationBody
                  repoId={selectedItem.repoId}
                  sessionId={selectedItem.sessionId}
                  session={detail?.session ?? null}
                  messages={detail?.messages ?? []}
                  todos={detail?.todos ?? []}
                  sessionLinks={detail?.links}
                  projectRoot={selectedItem.repoLocalPath}
                  status={detailStatus}
                  outcome={detailOutcome}
                  errorReason={detailErrorReason}
                  sendError={detail?.sendError}
                  mode={runViewMode}
                  onModeChange={setRunViewMode}
                  hasMoreMessages={Boolean(detail?.hasMore)}
                  loadingMore={Boolean(detail?.loadingMore)}
                  initialLoading={!detail || detail.loading}
                  canRevert={selectedCapabilities?.revert === true}
                  showTodosInTranscript={selectedCapabilities?.todo !== false}
                  useDirectQuestionApi
                  onLoadMore={loadMoreDetailMessages}
                  onRevert={revertSelected}
                  onContinue={isSelectedBusy ? undefined : () => void sendReply("继续")}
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
                  onOpenTodoPanel={toggleRightPanel}
                />

                {/* Shared InputBar (full parity: attachments, voice, models/config, quick inputs, drafts) */}
                <InputBar
                  capabilities={selectedCapabilities}
                  repoId={selectedItem.repoId}
                  sessionId={selectedItem.sessionId}
                  session={detail?.session ?? null}
                  messages={detail?.messages ?? []}
                  status={detailStatus}
                  onSend={sendReply}
                  textareaRef={replyInputRef}
                />
              </div>

              {sidePanelOpen && (
                <div className="hidden h-full shrink-0 md:flex">
                  <SidePanel
                    todos={detail?.todos ?? []}
                    messages={detail?.messages ?? []}
                    sessionLinks={detail?.links}
                    sessionId={selectedItem.sessionId}
                    repoId={selectedItem.repoId}
                    repoName={selectedItem.repoName}
                    readOnlyLinks
                    showSubtasks={false}
                    capabilities={selectedCapabilities}
                    onScrollToMessage={scrollToMessage}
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
                </div>
              )}

              <SwipeDrawer side="right" open={mobileRightOpen} onClose={() => setMobileRightOpen(false)}>
                <SidePanel
                  todos={detail?.todos ?? []}
                  messages={detail?.messages ?? []}
                  sessionLinks={detail?.links}
                  sessionId={selectedItem.sessionId}
                  repoId={selectedItem.repoId}
                  repoName={selectedItem.repoName}
                  readOnlyLinks
                  showSubtasks={false}
                  capabilities={selectedCapabilities}
                  onScrollToMessage={scrollToMessage}
                  onNavigateIssue={(issueId) => {
                    setMobileRightOpen(false)
                    setActiveRepo(selectedItem.repoId)
                    navigate(
                      `/${encodeURIComponent(selectedItem.repoName)}/dev/issues?id=${encodeURIComponent(issueId)}`,
                    )
                  }}
                  onNavigatePr={(prId) => {
                    setMobileRightOpen(false)
                    setActiveRepo(selectedItem.repoId)
                    navigate(`/${encodeURIComponent(selectedItem.repoName)}/dev/pulls?id=${encodeURIComponent(prId)}`)
                  }}
                />
              </SwipeDrawer>
            </div>
          </>
        )}
      </div>
      <AssignTaskModal
        open={assignModalOpen}
        onClose={() => {
          setAssignModalOpen(false)
          setHandoffSource(null)
        }}
        defaultRepoId={handoffSource ? selectedItem?.repoId : repoFilter}
        handoff={handoffSource}
      />
    </div>
  )
}
