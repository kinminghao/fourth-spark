import clsx from "clsx"
import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  ArrowRightLeft,
  ArrowUpRight,
  CalendarClock,
  CheckCircle2,
  Clock,
  Inbox,
  Loader2,
  Mail,
  MailOpen,
  PanelRight,
  RotateCcw,
  Square,
  Star,
} from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useNavigate } from "react-router-dom"
import { AgentBadge } from "../components/AgentBadge"
import { AssignTaskModal, type HandoffSource } from "../components/AssignTaskModal"
import { FilePreviewModal } from "../components/FilePreviewContent"
import { InputBar } from "../components/InputBar"
import { type DetailTab, IssueDetailWithTabs } from "../components/IssueDetailWithTabs"
import { MarkdownContent } from "../components/MarkdownContent"
import { PrDetailPanel } from "../components/PrDetailPanel"
import { SessionConversationBody, StatusBadge, ViewModeSwitcher } from "../components/SessionConversationBody"
import { type PreviewFileInfo, SidePanel } from "../components/SidePanel"
import { SwipeDrawer } from "../components/SwipeDrawer"
import { Button, EmptyState, IconButton } from "../components/ui"
import { WorkProjectView } from "../components/work/WorkProjectView"
import { WorkSidebar } from "../components/work/WorkSidebar"
import { WorkViewList } from "../components/work/WorkViewList"
import type { InboxItem, RuntimeInfo, WorkListItem, WorkViewId } from "../lib/api-client"
import * as api from "../lib/api-client"
import { HIGHLIGHT_DURATION_MS } from "../lib/constants"
import { deriveDecisionSnapshot, getLatestDeliveryAssistantMessage } from "../lib/decision-summary"
import { getDirname } from "../lib/markdown-links"
import { countCompletedTodos } from "../lib/message-parts"
import { resolveCapabilities } from "../lib/runtime-capabilities"
import { isCollaboratorAgent, useCustomAgentStore } from "../stores/custom-agent-store"
import { useInboxStore } from "../stores/inbox-store"
import { useLayoutStore } from "../stores/layout-store"
import { useRepoStore } from "../stores/repo-store"
import { useSessionStore } from "../stores/session-store"
import { PROJECT_TAB_LABELS, useWorkStore, WORK_VIEW_LABELS, type WorkBackTarget } from "../stores/work-store"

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
          open ? "bg-brand-tint text-selected" : "text-fg-3 hover:bg-elevated hover:text-fg",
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

  // Inbox store
  const items = useInboxStore((s) => s.items)
  const bookmarkedItems = useInboxStore((s) => s.bookmarkedItems)
  const counts = useInboxStore((s) => s.counts)
  const bucket = useInboxStore((s) => s.bucket)
  const agentFilter = useInboxStore((s) => s.agentFilter)
  const sourceFilter = useInboxStore((s) => s.sourceFilter)
  const selectedSessionId = useInboxStore((s) => s.selectedSessionId)
  const loading = useInboxStore((s) => s.loading)
  const loaded = useInboxStore((s) => s.loaded)
  const detail = useInboxStore((s) => s.detail)

  const setBucket = useInboxStore((s) => s.setBucket)
  const setAgentFilter = useInboxStore((s) => s.setAgentFilter)
  const setSourceFilter = useInboxStore((s) => s.setSourceFilter)
  const toggleSourceFilter = useInboxStore((s) => s.toggleSourceFilter)
  const loadInbox = useInboxStore((s) => s.loadInbox)
  const selectItem = useInboxStore((s) => s.selectItem)
  const refreshSelectedDetail = useInboxStore((s) => s.refreshSelectedDetail)
  const loadMoreDetailMessages = useInboxStore((s) => s.loadMoreDetailMessages)
  const performAction = useInboxStore((s) => s.performAction)
  const performEntityAction = useInboxStore((s) => s.performEntityAction)
  const batchAction = useInboxStore((s) => s.batchAction)
  const sendReply = useInboxStore((s) => s.sendReply)
  const abortSelected = useInboxStore((s) => s.abortSelected)
  const revertSelected = useInboxStore((s) => s.revertSelected)
  const subscribeSelectedSessionStream = useInboxStore((s) => s.subscribeSelectedSessionStream)

  // Work store
  const overview = useWorkStore((s) => s.overview)
  const projectOrder = useWorkStore((s) => s.projectOrder)
  const stage = useWorkStore((s) => s.stage)
  const viewFilters = useWorkStore((s) => s.viewFilters)
  const viewData = useWorkStore((s) => s.viewData)
  const viewLoading = useWorkStore((s) => s.viewLoading)
  const issueDetail = useWorkStore((s) => s.issueDetail)
  const prDetail = useWorkStore((s) => s.prDetail)

  const loadOverview = useWorkStore((s) => s.loadOverview)
  const reorderProjects = useWorkStore((s) => s.reorderProjects)
  const openProject = useWorkStore((s) => s.openProject)
  const switchProjectTab = useWorkStore((s) => s.switchProjectTab)
  const openView = useWorkStore((s) => s.openView)
  const setViewFilters = useWorkStore((s) => s.setViewFilters)
  const refreshActiveView = useWorkStore((s) => s.refreshActiveView)
  const openInboxItem = useWorkStore((s) => s.openInboxItem)
  const openSessionDetail = useWorkStore((s) => s.openSessionDetail)
  const openIssueDetail = useWorkStore((s) => s.openIssueDetail)
  const openPrDetail = useWorkStore((s) => s.openPrDetail)
  const updateLoadedIssue = useWorkStore((s) => s.updateLoadedIssue)
  const goBack = useWorkStore((s) => s.goBack)
  const resetToInbox = useWorkStore((s) => s.resetToInbox)

  // Shared layout & agents
  const runViewMode = useLayoutStore((s) => s.runViewMode)
  const setRunViewMode = useLayoutStore((s) => s.setRunViewMode)
  const toggleRunViewMode = useLayoutStore((s) => s.toggleRunViewMode)
  const sidePanelOpen = useLayoutStore((s) => s.sidePanelOpen)
  const toggleSidePanel = useLayoutStore((s) => s.toggleSidePanel)
  const allAgents = useCustomAgentStore((s) => s.agents)
  const collaborators = useMemo(() => allAgents.filter(isCollaboratorAgent), [allAgents])

  const [runtimes, setRuntimes] = useState<RuntimeInfo[]>([])
  const [snoozeOpen, setSnoozeOpen] = useState(false)
  const [mobileRightOpen, setMobileRightOpen] = useState(false)
  const [previewFile, setPreviewFile] = useState<PreviewFileInfo | null>(null)
  const [assignModalOpen, setAssignModalOpen] = useState(false)
  const [assignDefaults, setAssignDefaults] = useState<{
    repoId?: string | null
    issueId?: string | null
    instruction?: string
  }>({})
  const [handoffSource, setHandoffSource] = useState<HandoffSource | null>(null)
  const [issueTab, setIssueTab] = useState<DetailTab>("issue")
  const [issuePrNumber, setIssuePrNumber] = useState<number | null>(null)
  const replyInputRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    void loadInbox()
    void loadOverview()
  }, [loadInbox, loadOverview])

  // Keep work overview (and active running/attention view) refreshed whenever inbox counts change.
  const activeWorkViewId = stage.kind === "view" ? stage.viewId : null
  useEffect(() => {
    if (!loaded) return
    void loadOverview({ silent: true })
    if (activeWorkViewId === "running" || activeWorkViewId === "attention") {
      void refreshActiveView()
    }
  }, [loaded, counts.inbox, counts.running, counts.unread, activeWorkViewId, loadOverview, refreshActiveView])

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

  // Reset issue sub-tab when switching to a different issue
  const activeIssueId = stage.kind === "issue" ? stage.issueId : null
  useEffect(() => {
    if (activeIssueId !== null) {
      setIssueTab("issue")
      setIssuePrNumber(null)
    }
  }, [activeIssueId])

  // Auto-select first inbox item on desktop when starting on empty inbox stage
  useEffect(() => {
    if (stage.kind !== "inbox" || !loaded || items.length === 0 || selectedSessionId) return
    if (typeof window !== "undefined" && window.matchMedia("(min-width: 768px)").matches) {
      void openInboxItem(items[0])
    }
  }, [stage.kind, loaded, items, selectedSessionId, openInboxItem])

  // Resolve currently displayed session item (from inbox list, bookmarks, OR detail.item when opened from View/Project)
  const selectedItem = useMemo(() => {
    if (stage.kind !== "inbox" && stage.kind !== "session") return null
    const targetSessionId = stage.kind === "session" ? stage.sessionId : selectedSessionId
    if (!targetSessionId) return null
    const fromList = items.find((i) => i.sessionId === targetSessionId && (i.itemType ?? "session") === "session")
    if (fromList) return fromList
    const fromBookmarks = bookmarkedItems.find(
      (i) => i.sessionId === targetSessionId && (i.itemType ?? "session") === "session",
    )
    if (fromBookmarks) return fromBookmarks
    if (detail?.sessionId === targetSessionId) return detail.item
    return null
  }, [stage, items, bookmarkedItems, selectedSessionId, detail])

  const activeEntityInboxKey = useMemo(() => {
    if (stage.kind === "issue") return stage.inboxItemKey ?? `issue:${stage.issueId}`
    if (stage.kind === "pr") return stage.inboxItemKey ?? `pr:${stage.prId}`
    return null
  }, [stage])

  const activeEntityInboxItem = useMemo(() => {
    if (!activeEntityInboxKey) return null
    return (
      items.find((i) => i.itemKey === activeEntityInboxKey) ??
      bookmarkedItems.find((i) => i.itemKey === activeEntityInboxKey) ??
      null
    )
  }, [activeEntityInboxKey, items, bookmarkedItems])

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
  const latestDeliveryMessageId = useMemo(
    () => getLatestDeliveryAssistantMessage(detail?.messages ?? [])?.id ?? null,
    [detail?.messages],
  )

  // Subscribe to session-scoped SSE when viewing an actively running session
  const selectedRepoId = selectedItem?.repoId ?? null
  const activeSessionId = selectedItem?.sessionId ?? null
  useEffect(() => {
    if (!selectedRepoId || !activeSessionId || !isSelectedBusy) return
    return subscribeSelectedSessionStream(selectedRepoId, activeSessionId)
  }, [selectedRepoId, activeSessionId, isSelectedBusy, subscribeSelectedSessionStream])

  // Fallback poll when busy and SSE stream not connected
  useEffect(() => {
    if (!activeSessionId || !isSelectedBusy || detailStreamingConnected) return
    const timer = setInterval(() => {
      void refreshSelectedDetail()
    }, 6_000)
    return () => clearInterval(timer)
  }, [activeSessionId, isSelectedBusy, detailStreamingConnected, refreshSelectedDetail])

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

  // Escape stops running session when viewing a session
  useEffect(() => {
    if (!isSelectedBusy || !selectedItem) return
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return
      const target = event.target as HTMLElement | null
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target?.isContentEditable)
        return
      void abortSelected()
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [isSelectedBusy, selectedItem, abortSelected])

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
    setAssignDefaults({ repoId: selectedItem.repoId })
    setAssignModalOpen(true)
  }, [selectedItem, detail])

  const handleOpenWorkspace = useCallback(
    (item: InboxItem) => {
      if (item.repoId === "__commander__") {
        navigate(`/commander?session=${encodeURIComponent(item.sessionId)}`)
        return
      }
      setActiveRepo(item.repoId)
      useSessionStore.setState({ activeSessionId: item.sessionId })
      navigate(`/${encodeURIComponent(item.repoName)}/run`)
    },
    [navigate, setActiveRepo],
  )

  const handleRefreshAll = useCallback(() => {
    void loadInbox()
    void loadOverview()
    if (stage.kind === "view" || stage.kind === "project") void refreshActiveView()
  }, [loadInbox, loadOverview, stage.kind, refreshActiveView])

  const handleOpenAssignModal = useCallback(
    (opts?: { repoId?: string | null; issueId?: string | null; instruction?: string }) => {
      setHandoffSource(null)
      setAssignDefaults(opts ?? {})
      setAssignModalOpen(true)
    },
    [],
  )

  const handleToggleBookmarkItem = useCallback(
    (item: InboxItem) => {
      const nextAction = item.triageStatus === "bookmarked" ? "unbookmark" : "bookmark"
      if ((item.itemType ?? "session") === "session" && item.sessionId) {
        void performAction(item.sessionId, nextAction)
      } else {
        void performEntityAction(item.itemKey, nextAction)
      }
    },
    [performAction, performEntityAction],
  )

  const handleToggleActiveBookmark = useCallback(() => {
    if (selectedItem) {
      const nextAction = selectedItem.triageStatus === "bookmarked" ? "unbookmark" : "bookmark"
      void performAction(selectedItem.sessionId, nextAction)
      return
    }
    if (activeEntityInboxKey) {
      const nextAction = activeEntityInboxItem?.triageStatus === "bookmarked" ? "unbookmark" : "bookmark"
      void performEntityAction(activeEntityInboxKey, nextAction)
    }
  }, [selectedItem, activeEntityInboxKey, activeEntityInboxItem, performAction, performEntityAction])

  const handleSelectViewItem = useCallback(
    (item: WorkListItem) => {
      const currentBack: WorkBackTarget | undefined =
        stage.kind === "project"
          ? {
              kind: "project",
              label: `${shortRepo(stage.repoName)} · ${PROJECT_TAB_LABELS[stage.tab]}`,
              repoId: stage.repoId,
              repoName: stage.repoName,
              tab: stage.tab,
              filters: { ...viewFilters },
            }
          : stage.kind === "view"
            ? {
                kind: "view",
                label: stage.title || WORK_VIEW_LABELS[stage.viewId],
                viewId: stage.viewId,
                repoId: viewFilters.repoId,
                filters: { ...viewFilters },
              }
            : undefined

      if (item.kind === "session") {
        const repo = repos.find((r) => r.id === item.repoId)
        void openSessionDetail({
          repoId: item.repoId,
          repoName: item.repoName,
          repoLocalPath: repo?.localPath,
          sessionId: item.id,
          title: item.title,
          agent: item.agent,
          customAgentId: item.customAgentId,
          customAgentName: item.customAgentName,
          runtimeType: item.runtimeType,
          liveStatus: item.liveStatus,
          issueId: item.issueId,
          from: currentBack,
        })
        return
      }
      if (item.kind === "issue") {
        void openIssueDetail({
          repoId: item.repoId,
          repoName: item.repoName,
          issueId: item.id,
          issueNumber: item.number,
          from: currentBack,
        })
        return
      }
      void openPrDetail({
        repoId: item.repoId,
        repoName: item.repoName,
        prId: item.id,
        prNumber: item.number,
        from: currentBack,
      })
    },
    [stage, viewFilters, repos, openSessionDetail, openIssueDetail, openPrDetail],
  )

  // Keyboard shortcuts for fast inbox triage (J/K navigate, E archive, H snooze, R reply, V view mode)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return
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
      if (document.querySelector('[role="dialog"]')) return

      const key = e.key.toLowerCase()
      const activeKey =
        stage.kind === "inbox"
          ? (stage.itemKey ?? (selectedSessionId ? `session:${selectedSessionId}` : null))
          : stage.kind === "issue" || stage.kind === "pr"
            ? (stage.inboxItemKey ?? null)
            : null

      if (key === "j" || e.key === "ArrowDown") {
        if (items.length === 0 || stage.kind === "view" || stage.kind === "project") return
        e.preventDefault()
        const idx = items.findIndex((i) => i.itemKey === activeKey)
        const nextIdx = idx < 0 ? 0 : Math.min(idx + 1, items.length - 1)
        void openInboxItem(items[nextIdx])
      } else if (key === "k" || e.key === "ArrowUp") {
        if (items.length === 0 || stage.kind === "view" || stage.kind === "project") return
        e.preventDefault()
        const idx = items.findIndex((i) => i.itemKey === activeKey)
        const prevIdx = idx <= 0 ? 0 : idx - 1
        void openInboxItem(items[prevIdx])
      } else if (key === "e") {
        if (selectedItem && stage.kind === "inbox") {
          e.preventDefault()
          const action = selectedItem.triageStatus === "archived" ? "unarchive" : "archive"
          void performAction(selectedItem.sessionId, action)
        } else if (activeEntityInboxItem) {
          e.preventDefault()
          const action = activeEntityInboxItem.triageStatus === "archived" ? "unarchive" : "archive"
          void performEntityAction(activeEntityInboxItem.itemKey, action)
        }
      } else if (key === "s" && (selectedItem || activeEntityInboxKey)) {
        e.preventDefault()
        handleToggleActiveBookmark()
      } else if (key === "h" && (selectedItem || activeEntityInboxItem)) {
        e.preventDefault()
        setSnoozeOpen((v) => !v)
      } else if (key === "r" && selectedItem) {
        e.preventDefault()
        replyInputRef.current?.focus()
      } else if (key === "v" && !e.shiftKey && selectedItem && (stage.kind === "inbox" || stage.kind === "session")) {
        e.preventDefault()
        toggleRunViewMode()
      }
    }

    document.addEventListener("keydown", onKeyDown)
    return () => document.removeEventListener("keydown", onKeyDown)
  }, [
    items,
    stage,
    selectedSessionId,
    selectedItem,
    activeEntityInboxKey,
    activeEntityInboxItem,
    openInboxItem,
    performAction,
    performEntityAction,
    handleToggleActiveBookmark,
    toggleRunViewMode,
  ])

  const hasRightContent =
    stage.kind === "view" ||
    stage.kind === "project" ||
    stage.kind === "issue" ||
    stage.kind === "pr" ||
    stage.kind === "session" ||
    Boolean(selectedSessionId)

  const handleMobileBack = useCallback(() => {
    if ((stage.kind === "session" || stage.kind === "issue" || stage.kind === "pr") && stage.from) {
      void goBack()
      return
    }
    resetToInbox()
    void selectItem(null)
  }, [stage, goBack, resetToInbox, selectItem])

  // Helper to open linked issue/pr from a session right inside the workbench
  const openLinkedIssueInWorkbench = useCallback(
    (repoId: string, repoName: string, issueId: string) => {
      const linked = detail?.links?.issues?.find((i) => i.id === issueId)
      const parsedNum = linked?.number ?? Number(issueId.split("_").pop())
      if (Number.isFinite(parsedNum) && parsedNum > 0) {
        void openIssueDetail({ repoId, repoName, issueId, issueNumber: parsedNum })
      } else {
        setActiveRepo(repoId)
        navigate(`/${encodeURIComponent(repoName)}/dev/issues?id=${encodeURIComponent(issueId)}`)
      }
    },
    [detail?.links?.issues, openIssueDetail, setActiveRepo, navigate],
  )

  const openLinkedPrInWorkbench = useCallback(
    (repoId: string, repoName: string, prId: string) => {
      const linked = detail?.links?.pullRequests?.find((p) => p.id === prId)
      const parsedNum = linked?.number ?? Number(prId.split("_pr_").pop())
      if (Number.isFinite(parsedNum) && parsedNum > 0) {
        void openPrDetail({ repoId, repoName, prId, prNumber: parsedNum })
      } else {
        setActiveRepo(repoId)
        navigate(`/${encodeURIComponent(repoName)}/dev/pulls?id=${encodeURIComponent(prId)}`)
      }
    },
    [detail?.links?.pullRequests, openPrDetail, setActiveRepo, navigate],
  )

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      {/* Left column: unified three-section Work Sidebar */}
      <WorkSidebar
        className={clsx(hasRightContent ? "hidden w-full md:flex md:w-[280px]" : "flex w-full md:w-[280px]")}
        repos={repos}
        collaborators={collaborators}
        inboxItems={items}
        bookmarkedItems={bookmarkedItems}
        inboxCounts={counts}
        inboxBucket={bucket}
        agentFilter={agentFilter}
        sourceFilter={sourceFilter}
        inboxLoading={loading}
        inboxLoaded={loaded}
        overview={overview}
        projectOrder={projectOrder}
        stage={stage}
        selectedSessionId={selectedSessionId}
        onChangeBucket={(next) => {
          setBucket(next)
          resetToInbox()
        }}
        onChangeAgentFilter={setAgentFilter}
        onChangeSourceFilter={setSourceFilter}
        onToggleSourceFilter={toggleSourceFilter}
        onMarkAllRead={() => void batchAction("mark_all_read")}
        onRefreshAll={handleRefreshAll}
        onOpenAssignModal={(repoId) => handleOpenAssignModal({ repoId })}
        onSelectInboxItem={(item) => void openInboxItem(item)}
        onToggleBookmarkItem={handleToggleBookmarkItem}
        onSelectView={(viewId: WorkViewId) => void openView(viewId)}
        onSelectProject={(repoId, repoName) => void openProject(repoId, repoName)}
        onReorderProjects={(orderedRepoIds) => void reorderProjects(orderedRepoIds)}
      />

      {/* Right column: polymorphic workbench canvas */}
      <div className={clsx("flex min-w-0 flex-1 flex-col bg-base", !hasRightContent && "hidden md:flex")}>
        {stage.kind === "project" ? (
          <WorkProjectView
            repoId={stage.repoId}
            repoName={stage.repoName}
            projectSummary={overview?.projects.find((p) => p.repoId === stage.repoId)}
            tab={stage.tab}
            filters={viewFilters}
            data={viewData}
            loading={viewLoading}
            collaborators={collaborators}
            onBackMobile={handleMobileBack}
            onSwitchTab={(tab) => void switchProjectTab(tab)}
            onChangeFilters={(patch) => void setViewFilters(patch)}
            onRefresh={() => void refreshActiveView()}
            onOpenAssign={handleOpenAssignModal}
            onOpenWorkspace={() => {
              setActiveRepo(stage.repoId)
              navigate(`/${encodeURIComponent(stage.repoName)}/run`)
            }}
            onSelectItem={handleSelectViewItem}
          />
        ) : stage.kind === "view" ? (
          <WorkViewList
            viewId={stage.viewId}
            title={stage.title}
            filters={viewFilters}
            data={viewData}
            loading={viewLoading}
            repos={repos}
            collaborators={collaborators}
            onBackMobile={handleMobileBack}
            onChangeFilters={(patch) => void setViewFilters(patch)}
            onRefresh={() => void refreshActiveView()}
            onOpenAssign={handleOpenAssignModal}
            onSelectItem={handleSelectViewItem}
          />
        ) : stage.kind === "issue" ? (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {/* Context Breadcrumb + Optional Inbox Triage Bar */}
            <div className="fs-glass-base flex min-h-11 shrink-0 flex-wrap items-center gap-2 border-b border-line px-4 py-1.5">
              {stage.from ? (
                <button
                  type="button"
                  onClick={() => void goBack()}
                  className="flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-fg-3 transition-colors hover:bg-elevated hover:text-fg"
                >
                  <ArrowLeft className="h-3.5 w-3.5" />
                  <span>{stage.from.label}</span>
                </button>
              ) : (
                <IconButton onClick={handleMobileBack} aria-label="返回工作台侧栏" className="-ml-1 md:hidden">
                  <ArrowLeft className="h-4 w-4" />
                </IconButton>
              )}

              <span className="rounded-md bg-elevated px-1.5 py-0.5 font-mono text-[10px] font-medium text-fg-3">
                {shortRepo(stage.repoName)}
              </span>
              <span className="text-xs text-fg-5">/</span>
              <span className="font-mono text-xs text-fg-3">Issue #{stage.issueNumber}</span>

              <div className="ml-auto flex items-center gap-1">
                {activeEntityInboxKey && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={handleToggleActiveBookmark}
                    title={activeEntityInboxItem?.triageStatus === "bookmarked" ? "取消收藏 (S)" : "加入收藏 (S)"}
                    className={clsx(
                      activeEntityInboxItem?.triageStatus === "bookmarked"
                        ? "bg-status-warning-bg text-status-warning-fg hover:bg-status-warning-bg/80"
                        : "hover:text-status-warning-fg",
                    )}
                  >
                    <Star
                      className={clsx(
                        "h-3.5 w-3.5",
                        activeEntityInboxItem?.triageStatus === "bookmarked" &&
                          "fill-status-warning-fg text-status-warning-fg",
                      )}
                    />
                    <span className="hidden sm:inline">
                      {activeEntityInboxItem?.triageStatus === "bookmarked" ? "已收藏" : "收藏"}
                    </span>
                    <kbd className="hidden rounded bg-elevated px-1 font-mono text-[10px] text-fg-4 lg:inline">S</kbd>
                  </Button>
                )}
                {activeEntityInboxItem && (
                  <>
                    <SnoozeMenu
                      open={snoozeOpen}
                      onToggle={() => setSnoozeOpen((v) => !v)}
                      onSelect={(until) =>
                        void performEntityAction(activeEntityInboxItem.itemKey, "snooze", { snoozedUntil: until })
                      }
                    />
                    {activeEntityInboxItem.triageStatus === "archived" ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => void performEntityAction(activeEntityInboxItem.itemKey, "unarchive")}
                        title="移回待处理 (E)"
                      >
                        <ArchiveRestore className="h-3.5 w-3.5" />
                        <span className="hidden sm:inline">移回收件箱</span>
                      </Button>
                    ) : (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => void performEntityAction(activeEntityInboxItem.itemKey, "archive")}
                        title="归档动态 (E)"
                      >
                        <Archive className="h-3.5 w-3.5" />
                        <span className="hidden sm:inline">归档</span>
                      </Button>
                    )}
                  </>
                )}
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setActiveRepo(stage.repoId)
                    navigate(
                      `/${encodeURIComponent(stage.repoName)}/dev/issues?id=${encodeURIComponent(stage.issueId)}`,
                    )
                  }}
                  title="在完整研发页打开"
                >
                  <span className="hidden sm:inline">研发页</span>
                  <ArrowUpRight className="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>

            {issueDetail.loading ? (
              <div className="flex flex-1 items-center justify-center">
                <Loader2 className="h-5 w-5 animate-spin text-fg-4" />
              </div>
            ) : issueDetail.issue ? (
              <IssueDetailWithTabs
                issue={issueDetail.issue}
                milestone={issueDetail.milestone ?? undefined}
                repoIdOverride={stage.repoId}
                repoNameOverride={stage.repoName}
                onIssueUpdated={(updated) => {
                  updateLoadedIssue(updated)
                  void loadOverview({ silent: true })
                }}
                tab={issueTab}
                prNumber={issuePrNumber}
                onTabChange={setIssueTab}
                onSelectPr={setIssuePrNumber}
                onBackToPrList={() => setIssuePrNumber(null)}
                onBack={handleMobileBack}
              />
            ) : (
              <EmptyState
                className="flex-1"
                icon={<Inbox className="h-5 w-5" />}
                title={issueDetail.error ?? "Issue 未找到"}
              />
            )}
          </div>
        ) : stage.kind === "pr" ? (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {/* Context Breadcrumb + Optional Inbox Triage Bar */}
            <div className="fs-glass-base flex min-h-11 shrink-0 flex-wrap items-center gap-2 border-b border-line px-4 py-1.5">
              {stage.from ? (
                <button
                  type="button"
                  onClick={() => void goBack()}
                  className="flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-fg-3 transition-colors hover:bg-elevated hover:text-fg"
                >
                  <ArrowLeft className="h-3.5 w-3.5" />
                  <span>{stage.from.label}</span>
                </button>
              ) : (
                <IconButton onClick={handleMobileBack} aria-label="返回工作台侧栏" className="-ml-1 md:hidden">
                  <ArrowLeft className="h-4 w-4" />
                </IconButton>
              )}

              <span className="rounded-md bg-elevated px-1.5 py-0.5 font-mono text-[10px] font-medium text-fg-3">
                {shortRepo(stage.repoName)}
              </span>
              <span className="text-xs text-fg-5">/</span>
              <span className="font-mono text-xs text-fg-3">PR #{stage.prNumber}</span>

              <div className="ml-auto flex items-center gap-1">
                {activeEntityInboxKey && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={handleToggleActiveBookmark}
                    title={activeEntityInboxItem?.triageStatus === "bookmarked" ? "取消收藏 (S)" : "加入收藏 (S)"}
                    className={clsx(
                      activeEntityInboxItem?.triageStatus === "bookmarked"
                        ? "bg-status-warning-bg text-status-warning-fg hover:bg-status-warning-bg/80"
                        : "hover:text-status-warning-fg",
                    )}
                  >
                    <Star
                      className={clsx(
                        "h-3.5 w-3.5",
                        activeEntityInboxItem?.triageStatus === "bookmarked" &&
                          "fill-status-warning-fg text-status-warning-fg",
                      )}
                    />
                    <span className="hidden sm:inline">
                      {activeEntityInboxItem?.triageStatus === "bookmarked" ? "已收藏" : "收藏"}
                    </span>
                    <kbd className="hidden rounded bg-elevated px-1 font-mono text-[10px] text-fg-4 lg:inline">S</kbd>
                  </Button>
                )}
                {activeEntityInboxItem && (
                  <>
                    <SnoozeMenu
                      open={snoozeOpen}
                      onToggle={() => setSnoozeOpen((v) => !v)}
                      onSelect={(until) =>
                        void performEntityAction(activeEntityInboxItem.itemKey, "snooze", { snoozedUntil: until })
                      }
                    />
                    {activeEntityInboxItem.triageStatus === "archived" ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => void performEntityAction(activeEntityInboxItem.itemKey, "unarchive")}
                        title="移回待处理 (E)"
                      >
                        <ArchiveRestore className="h-3.5 w-3.5" />
                        <span className="hidden sm:inline">移回收件箱</span>
                      </Button>
                    ) : (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => void performEntityAction(activeEntityInboxItem.itemKey, "archive")}
                        title="归档动态 (E)"
                      >
                        <Archive className="h-3.5 w-3.5" />
                        <span className="hidden sm:inline">归档</span>
                      </Button>
                    )}
                  </>
                )}
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setActiveRepo(stage.repoId)
                    navigate(`/${encodeURIComponent(stage.repoName)}/dev/pulls?id=${encodeURIComponent(stage.prId)}`)
                  }}
                  title="在完整 PR 页打开"
                >
                  <span className="hidden sm:inline">PR 页</span>
                  <ArrowUpRight className="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>

            {prDetail.loading ? (
              <div className="flex flex-1 items-center justify-center">
                <Loader2 className="h-5 w-5 animate-spin text-fg-4" />
              </div>
            ) : prDetail.pr ? (
              <PrDetailPanel
                pr={prDetail.pr}
                repoIdOverride={stage.repoId}
                repoNameOverride={stage.repoName}
                onMerged={() => {
                  void loadOverview({ silent: true })
                  void openPrDetail({
                    repoId: stage.repoId,
                    repoName: stage.repoName,
                    prId: stage.prId,
                    prNumber: stage.prNumber,
                    inboxItemKey: stage.inboxItemKey,
                    from: stage.from,
                  })
                }}
                onBack={handleMobileBack}
                onNavigateToIssue={(issueId, issueNumber) => {
                  if (issueNumber != null) {
                    void openIssueDetail({
                      repoId: stage.repoId,
                      repoName: stage.repoName,
                      issueId,
                      issueNumber,
                      from: stage.from,
                    })
                  } else {
                    openLinkedIssueInWorkbench(stage.repoId, stage.repoName, issueId)
                  }
                }}
              />
            ) : (
              <EmptyState
                className="flex-1"
                icon={<Inbox className="h-5 w-5" />}
                title={prDetail.error ?? "PR 未找到"}
              />
            )}
          </div>
        ) : !selectedItem ? (
          <EmptyState
            className="flex-1"
            icon={<Inbox className="h-5 w-5" />}
            title="选择收件箱动态、跨仓视图或任意项目开始工作"
            description="快捷键：J / K 切换 · E 完成 · H 延后 · R 快速回复 · V 切换视图"
          />
        ) : (
          <>
            {/* Top Triage Bar for Session */}
            <header className="fs-glass-base flex min-h-12 flex-wrap items-center gap-2 border-b border-line px-4 py-1.5">
              {stage.kind === "session" && stage.from ? (
                <button
                  type="button"
                  onClick={() => void goBack()}
                  className="flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-fg-3 transition-colors hover:bg-elevated hover:text-fg"
                >
                  <ArrowLeft className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">{stage.from.label}</span>
                </button>
              ) : (
                <IconButton onClick={handleMobileBack} aria-label="返回工作台侧栏" className="-ml-1 md:hidden">
                  <ArrowLeft className="h-4 w-4" />
                </IconButton>
              )}

              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 items-center gap-1.5 text-xs">
                  <span className="shrink-0 rounded-md bg-elevated px-1.5 py-0.5 font-mono text-[10px] font-medium text-fg-3">
                    {shortRepo(selectedItem.repoName)}
                  </span>
                  <span className="text-fg-5">/</span>
                  <h2 className="min-w-0 truncate text-sm font-semibold tracking-tight text-fg">
                    {selectedItem.sessionTitle?.trim() || "未命名任务"}
                  </h2>
                  {selectedItem.source === "scheduled" && selectedItem.scheduledTaskId && (
                    <button
                      type="button"
                      onClick={() => {
                        if (selectedItem.scheduledTaskId) {
                          navigate(`/schedules?id=${encodeURIComponent(selectedItem.scheduledTaskId)}`)
                        }
                      }}
                      title="前往定时任务页面查看执行记录与通知策略"
                      className="hidden shrink-0 items-center gap-1 rounded-md border border-status-warning-border/40 bg-status-warning-bg px-1.5 py-0.5 text-[10px] font-medium text-status-warning-fg transition-colors hover:bg-status-warning-bg/80 sm:inline-flex"
                    >
                      <CalendarClock className="h-3 w-3" />
                      <span>定时任务</span>
                    </button>
                  )}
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
                {!detail?.external && (
                  <IconButton
                    onClick={() => void performAction(selectedItem.sessionId, selectedItem.readAt ? "unread" : "read")}
                    title={selectedItem.readAt ? "标为未读" : "标为已读"}
                    aria-label={selectedItem.readAt ? "标为未读" : "标为已读"}
                  >
                    {selectedItem.readAt ? <Mail className="h-3.5 w-3.5" /> : <MailOpen className="h-3.5 w-3.5" />}
                  </IconButton>
                )}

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

                <Button
                  variant="ghost"
                  size="sm"
                  onClick={handleToggleActiveBookmark}
                  title={selectedItem.triageStatus === "bookmarked" ? "取消收藏 (S)" : "收进「收藏」栏目 (S)"}
                  className={clsx(
                    selectedItem.triageStatus === "bookmarked"
                      ? "bg-status-warning-bg text-status-warning-fg hover:bg-status-warning-bg/80"
                      : "hover:text-status-warning-fg",
                  )}
                >
                  <Star
                    className={clsx(
                      "h-3.5 w-3.5",
                      selectedItem.triageStatus === "bookmarked" && "fill-status-warning-fg text-status-warning-fg",
                    )}
                  />
                  <span className="hidden sm:inline">
                    {selectedItem.triageStatus === "bookmarked" ? "已收藏" : "收藏"}
                  </span>
                  <kbd className="hidden rounded bg-elevated px-1 font-mono text-[10px] text-fg-4 lg:inline">S</kbd>
                </Button>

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
                    title="重新打开，移回待处理 (E)"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    <span className="hidden sm:inline">重新打开</span>
                  </Button>
                ) : (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => void performAction(selectedItem.sessionId, "archive")}
                    title="标记完成，同步更新工作区状态 (E)"
                    className="hover:bg-status-success-bg hover:text-status-success-fg"
                  >
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    <span className="hidden sm:inline">完成</span>
                    <kbd className="hidden rounded bg-elevated px-1 font-mono text-[10px] text-fg-4 lg:inline">E</kbd>
                  </Button>
                )}

                <span className="mx-1 hidden h-4 w-px bg-line sm:inline-block" aria-hidden="true" />

                <ViewModeSwitcher mode={runViewMode} onChange={setRunViewMode} shortcut="V" />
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
                          ? "border-selected/40 bg-brand-tint text-selected hover:bg-brand-tint/80"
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
                  enableParagraphComments
                  onLoadMore={loadMoreDetailMessages}
                  onRevert={revertSelected}
                  onContinue={isSelectedBusy ? undefined : () => void sendReply("继续")}
                  onQuestionResolved={() => {
                    void refreshSelectedDetail()
                    void loadInbox({ silent: true })
                  }}
                  onNavigateIssue={(issueId) =>
                    openLinkedIssueInWorkbench(selectedItem.repoId, selectedItem.repoName, issueId)
                  }
                  onNavigatePr={(prId) => openLinkedPrInWorkbench(selectedItem.repoId, selectedItem.repoName, prId)}
                  onOpenTodoPanel={toggleRightPanel}
                  onPreviewFile={setPreviewFile}
                />

                <InputBar
                  capabilities={selectedCapabilities}
                  repoId={selectedItem.repoId}
                  sessionId={selectedItem.sessionId}
                  session={detail?.session ?? null}
                  messages={detail?.messages ?? []}
                  status={detailStatus}
                  enableParagraphComments={runViewMode === "decision"}
                  annotationMessageId={latestDeliveryMessageId}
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
                    onNavigateIssue={(issueId) =>
                      openLinkedIssueInWorkbench(selectedItem.repoId, selectedItem.repoName, issueId)
                    }
                    onNavigatePr={(prId) => openLinkedPrInWorkbench(selectedItem.repoId, selectedItem.repoName, prId)}
                    onPreviewFile={setPreviewFile}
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
                    openLinkedIssueInWorkbench(selectedItem.repoId, selectedItem.repoName, issueId)
                  }}
                  onNavigatePr={(prId) => {
                    setMobileRightOpen(false)
                    openLinkedPrInWorkbench(selectedItem.repoId, selectedItem.repoName, prId)
                  }}
                  onPreviewFile={(info) => {
                    setMobileRightOpen(false)
                    setPreviewFile(info)
                  }}
                />
              </SwipeDrawer>
            </div>
          </>
        )}
      </div>

      {previewFile && (
        <FilePreviewModal
          file={previewFile}
          onClose={() => setPreviewFile(null)}
          fileContext={{
            repoId: selectedItem?.repoId,
            sessionId: selectedItem?.sessionId,
            projectRoot: selectedItem?.repoLocalPath ?? null,
          }}
          renderMarkdown={(md, currentFile) => (
            <MarkdownContent
              fileContext={{
                repoId: selectedItem?.repoId,
                sessionId: selectedItem?.sessionId,
                projectRoot: selectedItem?.repoLocalPath ?? null,
                baseDir: currentFile.path ? getDirname(currentFile.path) : undefined,
                onPreviewFile: setPreviewFile,
              }}
            >
              {md}
            </MarkdownContent>
          )}
        />
      )}

      <AssignTaskModal
        open={assignModalOpen}
        onClose={() => {
          setAssignModalOpen(false)
          setHandoffSource(null)
          setAssignDefaults({})
        }}
        defaultRepoId={handoffSource ? selectedItem?.repoId : assignDefaults.repoId}
        issueId={assignDefaults.issueId}
        defaultInstruction={assignDefaults.instruction}
        handoff={handoffSource}
        onDispatched={() => {
          void loadOverview({ silent: true })
          if (stage.kind === "view" || stage.kind === "project") void refreshActiveView()
        }}
      />
    </div>
  )
}
