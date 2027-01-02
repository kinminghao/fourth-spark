import clsx from "clsx"
import {
  AlertTriangle,
  ArrowUp,
  Box,
  CheckCircle2,
  Compass,
  ExternalLink,
  FolderGit2,
  GitFork,
  Info,
  Loader2,
  Menu,
  Monitor,
  PanelRight,
  Plus,
  RefreshCw,
  Repeat2,
  Server,
  ShieldCheck,
  Sliders,
  Sparkles,
  Square,
} from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useLocation, useNavigate, useSearchParams } from "react-router-dom"
import { CommanderApprovalCard } from "../components/CommanderApprovalCard"
import { CommanderFleetPanel, type CommanderFleetSummary } from "../components/commander/CommanderFleetPanel"
import { type CommanderNodesHealthSummary, CommanderNodesPanel } from "../components/commander/CommanderNodesPanel"
import { CommanderSettingsPanel } from "../components/commander/CommanderSettingsPanel"
import { OrchestrationRoundsBar } from "../components/OrchestrationRoundsBar"
import { SessionConversationBody, StatusBadge, ViewModeSwitcher } from "../components/SessionConversationBody"
import {
  CollapsibleSessionSidebar,
  filterAndSortSessions,
  type SessionFilter,
  SessionListItem,
  SessionListPanel,
  useFirstVisitSwipePeekHint,
} from "../components/SessionListPanel"
import { EmptyState, RuntimeBadge, StatusPill } from "../components/ui"
import { useSwipeDrawer } from "../hooks/use-swipe-drawer"
import type {
  Message as ApiMessage,
  CommanderApproval,
  CommanderBootstrapResponse,
  CommanderRepoProfile,
  CommanderSessionSummary,
  CustomAgent,
  ModelInfo,
  RuntimeInfo,
  Session,
  SessionConfig,
  TaskDelegation,
  Todo,
} from "../lib/api-client"
import * as api from "../lib/api-client"
import { COMMANDER_WORKSPACE_ID } from "../lib/api-client"
import { buildDelegationOrchestrationView, formatRoundRange } from "../lib/delegation-clusters"
import { getConfigControls } from "../lib/session-config"
import { useDraftStore } from "../stores/draft-store"
import { useLayoutStore } from "../stores/layout-store"
import { useToastStore } from "../stores/toast-store"

type CommanderTab = "console" | "fleet" | "nodes" | "settings"

function resolveCommanderTab(pathname: string): CommanderTab {
  if (pathname === "/commander/fleet" || pathname.startsWith("/commander/fleet/")) return "fleet"
  if (pathname === "/commander/nodes" || pathname.startsWith("/commander/nodes/")) return "nodes"
  if (pathname === "/commander/settings" || pathname.startsWith("/commander/settings/")) return "settings"
  return "console"
}

function summarizeProfiles(items: readonly CommanderRepoProfile[]): CommanderFleetSummary {
  const summary: CommanderFleetSummary = {
    total: items.length,
    ready: 0,
    stale: 0,
    empty: 0,
    failed: 0,
    refreshing: 0,
  }
  for (const item of items) {
    if (item.status === "ready") summary.ready += 1
    else if (item.status === "stale") summary.stale += 1
    else if (item.status === "empty") summary.empty += 1
    else if (item.status === "failed") summary.failed += 1
    else if (item.status === "refreshing") summary.refreshing += 1
  }
  return summary
}

function summarizeBootstrapNodes(boot: CommanderBootstrapResponse): CommanderNodesHealthSummary {
  let healthyRuntimes = 0
  let degradedRuntimes = 0
  let unavailableRuntimes = 0
  let runningCount = 0

  for (const node of boot.clusterSummary.nodes) {
    runningCount += node.runningCount
    const healthMap = node.runtimeHealth
    if (healthMap) {
      for (const entry of Object.values(healthMap)) {
        if (entry.health === "healthy") healthyRuntimes += 1
        else if (entry.health === "degraded") degradedRuntimes += 1
        else unavailableRuntimes += 1
      }
    }
  }

  return {
    nodeCount: boot.clusterSummary.nodeCount,
    repoCount: boot.clusterSummary.repoCount,
    runningCount,
    healthyRuntimes,
    degradedRuntimes,
    unavailableRuntimes,
    unhealthyCount: degradedRuntimes + unavailableRuntimes,
  }
}

const POLL_ACTIVE_MS = 2_500
const POLL_IDLE_MS = 8_000
const SESSION_CONFIG_RUNTIMES = new Set(["codex", "claude-code", "antigravity"])

const QUICK_SCENARIOS = [
  {
    title: "跨仓库调研并出方案",
    prompt:
      "先只读调研当前注册的所有仓库与在线节点情况，告诉我哪些仓库近期最活跃、待处理 Issue/PR 最多，并给出本周优先事项建议（无需改代码）。",
  },
  {
    title: "拆解需求 · 契约派单 · 证据验收",
    prompt:
      "我有一个跨模块需求，请你先只读调研相关仓库，给出方案并通过 request_human_approval(gate_type='plan') 让我签字确认；批准后再按验收契约并行派发给执行者 Agent。",
  },
  {
    title: "巡检开放 PR 风险",
    prompt:
      "检查所有已注册仓库里当前处于 open 状态的 PR，按风险等级（L0-L3）整理一份 1 分钟决策简报，标注哪些可以优先合入、哪些有阻塞或风险。",
  },
]

function formatRelative(ts: number | null | undefined): string {
  if (!ts) return ""
  const diff = Math.max(0, Date.now() - ts)
  const mins = Math.floor(diff / 60_000)
  if (mins < 1) return "刚刚"
  if (mins < 60) return `${mins} 分钟前`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours} 小时前`
  return new Date(ts).toLocaleDateString()
}

function buildCommanderConfigOverrides(agent: CustomAgent | undefined, runtime: string): Record<string, string> {
  if (!SESSION_CONFIG_RUNTIMES.has(runtime)) return {}
  // Commanders run in an isolated control room and govern high-risk actions via Human Approval Gates,
  // so SessionConfig runtimes default to blacklist-protected `bypass` mode unless overridden.
  const next: Record<string, string> = { mode: "bypass" }
  if (agent) {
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
  }
  return next
}

function runtimeCapabilityHint(runtime: string): string {
  if (runtime === "opencode") {
    return "OpenCode：原生免审执行，支持子任务完成后自动唤醒指挥官回来验收汇报（autoWakeParent）。"
  }
  if (runtime === "codex") {
    return "Codex：指挥官默认开启 Bypass（免审 + 高危命令黑名单），支持子任务完成后自动唤醒指挥官回来验收汇报。"
  }
  if (runtime === "claude-code") {
    return "Claude Code：指挥官默认开启 Bypass（免审 + 高危命令黑名单），支持原生 MCP、费用统计与子任务完成自动唤醒。"
  }
  if (runtime === "antigravity") {
    return "Antigravity：指挥官默认开启 Bypass（免审 + 高危命令黑名单），支持实时思考档位切换与子任务完成自动唤醒。"
  }
  return ""
}

export function CommanderPage() {
  const navigate = useNavigate()
  const location = useLocation()
  const [searchParams, setSearchParams] = useSearchParams()
  const addToast = useToastStore((s) => s.addToast)
  const viewMode = useLayoutStore((s) => s.runViewMode)
  const setViewMode = useLayoutStore((s) => s.setRunViewMode)
  const commanderPanelCollapsed = useLayoutStore((s) => s.commanderPanelCollapsed)
  const toggleCommanderPanel = useLayoutStore((s) => s.toggleCommanderPanel)
  const showPeekHint = useFirstVisitSwipePeekHint()

  const activeTab = resolveCommanderTab(location.pathname)

  const [bootstrap, setBootstrap] = useState<CommanderBootstrapResponse | null>(null)
  const [runtimes, setRuntimes] = useState<RuntimeInfo[]>([])
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)

  const [sessions, setSessions] = useState<CommanderSessionSummary[]>([])
  const [approvals, setApprovals] = useState<CommanderApproval[]>([])
  const [delegations, setDelegations] = useState<TaskDelegation[]>([])
  const [fleetSummary, setFleetSummary] = useState<CommanderFleetSummary | null>(null)
  const [nodesSummary, setNodesSummary] = useState<CommanderNodesHealthSummary | null>(null)

  const selectedSessionId = searchParams.get("session")?.trim() || null
  const [selectedCommanderId, setSelectedCommanderId] = useState<string>("")
  const [selectedRuntime, setSelectedRuntime] = useState<string>("")

  // Pre-launch runtime configuration state
  const [defaultConfig, setDefaultConfig] = useState<SessionConfig | null>(null)
  const [defaultConfigLoading, setDefaultConfigLoading] = useState(false)
  const [configOverrides, setConfigOverrides] = useState<Record<string, string>>({})
  const [openCodeModels, setOpenCodeModels] = useState<ModelInfo[]>([])
  const [openCodeModel, setOpenCodeModel] = useState("")
  const [openCodeVariant, setOpenCodeVariant] = useState("")

  // Active conversation state
  const [activeSession, setActiveSession] = useState<Session | null>(null)
  const [activeSessionConfig, setActiveSessionConfig] = useState<SessionConfig | null>(null)
  const [messages, setMessages] = useState<ApiMessage[]>([])
  const [todos, setTodos] = useState<Todo[]>([])
  const [sessionStatus, setSessionStatus] = useState<string>("idle")
  const [sessionOutcome, setSessionOutcome] = useState<string | undefined>(undefined)
  const [sessionReason, setSessionReason] = useState<string | undefined>(undefined)
  const [loadingMessages, setLoadingMessages] = useState(false)
  const [updatingConfigId, setUpdatingConfigId] = useState<string | null>(null)

  // Composer & UI state
  const [newThreadDraft, setNewThreadDraft] = useState("")
  const sessionDraft = useDraftStore((s) => (selectedSessionId ? (s.drafts[selectedSessionId] ?? "") : ""))
  const setSessionDraft = useDraftStore((s) => s.setDraft)
  const clearSessionDraft = useDraftStore((s) => s.clearDraft)
  const draft = selectedSessionId ? sessionDraft : newThreadDraft
  const setDraft = useCallback(
    (value: string) => {
      if (selectedSessionId) {
        setSessionDraft(selectedSessionId, value)
      } else {
        setNewThreadDraft(value)
      }
    },
    [selectedSessionId, setSessionDraft],
  )
  const [sending, setSending] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [sessionFilter, setSessionFilter] = useState<SessionFilter>("active")
  const [sessionSearch, setSessionSearch] = useState("")
  const [mobileSessionsOpen, setMobileSessionsOpen] = useState(false)
  const [rightPanelOpen, setRightPanelOpen] = useState(true)
  const [rightTab, setRightTab] = useState<"approvals" | "delegations">("approvals")
  const [approvalFilter, setApprovalFilter] = useState<"pending" | "all">("pending")
  const [delegationRefreshKey, setDelegationRefreshKey] = useState(0)

  const mountedRef = useRef(true)
  const convReqSeqRef = useRef(0)
  const composerRef = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const loadGovernance = useCallback(
    async (manual = false) => {
      if (manual) setRefreshing(true)
      try {
        const [boot, allApprovals, allDelegations, runtimeRes, profileRes] = await Promise.all([
          api.getCommanderBootstrap(),
          api.listCommanderApprovals(),
          api.listCommanderDelegations({ refresh: true }),
          api.listRuntimes().catch(() => ({ runtimes: [] as RuntimeInfo[], defaultRuntime: "opencode" })),
          api.listCommanderProfiles().catch(() => null),
        ])
        if (!mountedRef.current) return
        setBootstrap(boot)
        setSessions(boot.sessions)
        setApprovals(allApprovals.items)
        setDelegations(allDelegations.items)
        if (runtimeRes.runtimes.length > 0) setRuntimes(runtimeRes.runtimes)
        if (profileRes) setFleetSummary(summarizeProfiles(profileRes.items))
        setNodesSummary((prev) => prev ?? summarizeBootstrapNodes(boot))
        setSelectedCommanderId((prev) => prev || boot.defaultCommanderId)
      } catch (err) {
        if (manual) {
          addToast(err instanceof Error ? err.message : "加载指挥官状态失败", "error")
        }
      } finally {
        if (mountedRef.current) {
          setLoading(false)
          setRefreshing(false)
        }
      }
    },
    [addToast],
  )

  useEffect(() => {
    void loadGovernance(false)
  }, [loadGovernance])

  const commanders = bootstrap?.commanders ?? []
  const selectedCommander = useMemo(
    () => commanders.find((c) => c.id === selectedCommanderId) ?? commanders[0],
    [commanders, selectedCommanderId],
  )

  const availableRuntimes = useMemo(() => runtimes.filter((r) => r.available !== false), [runtimes])
  const noRuntimeAvailable = runtimes.length > 0 && availableRuntimes.length === 0

  const effectiveRuntime = useMemo(() => {
    const raw =
      selectedRuntime ||
      selectedCommander?.runtimeType ||
      availableRuntimes[0]?.id ||
      bootstrap?.workspace.runtimeType ||
      "opencode"
    if (availableRuntimes.length > 0 && !availableRuntimes.some((r) => r.id === raw)) {
      return availableRuntimes[0].id
    }
    return raw
  }, [selectedRuntime, selectedCommander?.runtimeType, availableRuntimes, bootstrap?.workspace.runtimeType])

  const usesSessionConfig = SESSION_CONFIG_RUNTIMES.has(effectiveRuntime)

  // Hydrate pre-launch config options whenever commander or runtime changes
  useEffect(() => {
    if (selectedSessionId) return
    if (!usesSessionConfig) {
      setDefaultConfig(null)
      setDefaultConfigLoading(false)
      setConfigOverrides({})
      const oc = selectedCommander?.runtimeConfigs?.opencode
      const fallbackModel =
        oc?.model ??
        (selectedCommander?.runtimeType === "opencode" || !selectedCommander?.runtimeType
          ? (selectedCommander?.model ?? "")
          : "")
      const fallbackVariant =
        oc?.variant ??
        (selectedCommander?.runtimeType === "opencode" || !selectedCommander?.runtimeType
          ? (selectedCommander?.variant ?? "")
          : "")
      setOpenCodeModel(fallbackModel)
      setOpenCodeVariant(fallbackVariant)

      let cancelled = false
      void api
        .listModels(COMMANDER_WORKSPACE_ID)
        .then((list) => {
          if (!cancelled) setOpenCodeModels(list)
        })
        .catch(() => {
          if (!cancelled) setOpenCodeModels([])
        })
      return () => {
        cancelled = true
      }
    }

    let cancelled = false
    setDefaultConfigLoading(true)
    setConfigOverrides(buildCommanderConfigOverrides(selectedCommander, effectiveRuntime))
    void api
      .getDefaultSessionConfig(COMMANDER_WORKSPACE_ID, effectiveRuntime)
      .then((cfg) => {
        if (cancelled) return
        setDefaultConfig(cfg.configOptions.length > 0 ? cfg : null)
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
  }, [selectedSessionId, usesSessionConfig, effectiveRuntime, selectedCommander])

  const defaultConfigControls = useMemo(() => (defaultConfig ? getConfigControls(defaultConfig) : []), [defaultConfig])

  const activeSessionSummary = useMemo(
    () => sessions.find((s) => s.id === selectedSessionId) ?? null,
    [sessions, selectedSessionId],
  )

  const activeRepoId = activeSessionSummary?.repoId || COMMANDER_WORKSPACE_ID

  const loadConversation = useCallback(async (sessionId: string, repoId: string, silent = false) => {
    const reqSeq = ++convReqSeqRef.current
    if (!silent) setLoadingMessages(true)
    try {
      const [snap, msgPage, liveCfg] = await Promise.all([
        api.getSessionSnapshot(repoId, sessionId).catch(() => null),
        api.getMessages(repoId, sessionId, { limit: 120 }),
        api.getSessionConfig(repoId, sessionId).catch(() => null),
      ])
      if (!mountedRef.current || convReqSeqRef.current !== reqSeq) return
      setMessages(msgPage.messages)
      if (liveCfg && liveCfg.configOptions.length > 0) {
        setActiveSessionConfig(liveCfg)
      } else if (!silent) {
        setActiveSessionConfig(null)
      }
      if (snap) {
        setActiveSession(snap.session)
        setTodos(snap.todos)
        const st = snap.status
        setSessionStatus(st?.type ?? "idle")
        setSessionOutcome(st && "outcome" in st && typeof st.outcome === "string" ? st.outcome : undefined)
        const reason =
          st && "reason" in st && typeof st.reason === "string"
            ? st.reason
            : st && "message" in st && typeof st.message === "string"
              ? st.message
              : undefined
        setSessionReason(reason)
      }
    } catch {
      // ignore transient poll errors
    } finally {
      if (mountedRef.current && convReqSeqRef.current === reqSeq && !silent) {
        setLoadingMessages(false)
      }
    }
  }, [])

  useEffect(() => {
    if (!selectedSessionId) {
      convReqSeqRef.current += 1
      setActiveSession(null)
      setActiveSessionConfig(null)
      setMessages([])
      setTodos([])
      setSessionStatus("idle")
      setSessionOutcome(undefined)
      setSessionReason(undefined)
      setLoadingMessages(false)
      return
    }
    void loadConversation(selectedSessionId, activeRepoId, false)
  }, [selectedSessionId, activeRepoId, loadConversation])

  const isBusy = sessionStatus === "busy" || sessionStatus === "retry"
  const hasActiveDelegation = delegations.some((d) => d.status === "running" || d.status === "needs_input")

  useEffect(() => {
    const interval = isBusy || hasActiveDelegation ? POLL_ACTIVE_MS : POLL_IDLE_MS
    const timer = setInterval(() => {
      void loadGovernance(false)
      if (selectedSessionId) {
        void loadConversation(selectedSessionId, activeRepoId, true)
      }
    }, interval)
    return () => clearInterval(timer)
  }, [isBusy, hasActiveDelegation, selectedSessionId, activeRepoId, loadGovernance, loadConversation])

  const selectSession = useCallback(
    (sessionId: string | null) => {
      convReqSeqRef.current += 1
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev)
          if (sessionId) next.set("session", sessionId)
          else next.delete("session")
          return next
        },
        { replace: true },
      )
      if (!sessionId) {
        requestAnimationFrame(() => composerRef.current?.focus())
      }
    },
    [setSearchParams],
  )

  const handleSend = async () => {
    const text = draft.trim()
    if (!text || sending) return
    setSending(true)
    try {
      if (!selectedSessionId) {
        const configOptions = usesSessionConfig
          ? Object.entries(configOverrides)
              .filter(([, v]) => v.trim().length > 0)
              .map(([configId, value]) => ({ configId, value: value.trim() }))
          : undefined
        const created = await api.createCommanderSession({
          message: text,
          customAgentId: selectedCommander?.id || selectedCommanderId || undefined,
          runtimeType: effectiveRuntime,
          ...(!usesSessionConfig && openCodeModel ? { model: openCodeModel } : {}),
          ...(!usesSessionConfig && openCodeVariant ? { variant: openCodeVariant } : {}),
          ...(configOptions && configOptions.length > 0 ? { configOptions } : {}),
        })
        setNewThreadDraft("")
        selectSession(created.id)
        setSessionStatus("busy")
        await loadGovernance(false)
        await loadConversation(created.id, COMMANDER_WORKSPACE_ID, false)
      } else {
        if (activeSessionSummary?.completedAt) {
          setSessions((prev) => prev.map((s) => (s.id === selectedSessionId ? { ...s, completedAt: null } : s)))
        }
        await api.sendMessage(activeRepoId, selectedSessionId, text)
        clearSessionDraft(selectedSessionId)
        setSessionStatus("busy")
        await loadConversation(selectedSessionId, activeRepoId, true)
      }
    } catch (err) {
      addToast(err instanceof Error ? err.message : "发送指令失败", "error")
    } finally {
      setSending(false)
    }
  }

  const handleAbort = async () => {
    if (!selectedSessionId || stopping) return
    setStopping(true)
    try {
      await api.abortSession(activeRepoId, selectedSessionId)
      setSessionStatus("idle")
      await loadConversation(selectedSessionId, activeRepoId, true)
    } catch (err) {
      addToast(err instanceof Error ? err.message : "停止失败", "error")
    } finally {
      setStopping(false)
    }
  }

  const handleActiveConfigChange = async (configId: string, value: string) => {
    if (!selectedSessionId || updatingConfigId) return
    setUpdatingConfigId(configId)
    try {
      await api.setSessionConfig(activeRepoId, selectedSessionId, configId, value)
      const refreshed = await api.getSessionConfig(activeRepoId, selectedSessionId).catch(() => null)
      if (refreshed && refreshed.configOptions.length > 0) {
        setActiveSessionConfig(refreshed)
      }
      addToast(
        configId === "mode" && value === "bypass" ? "已切换为 Bypass（免审）模式" : "已更新指挥官会话参数",
        "success",
      )
    } catch (err) {
      addToast(err instanceof Error ? err.message : "更新会话参数失败", "error")
    } finally {
      setUpdatingConfigId(null)
    }
  }

  const activeConfigControls = useMemo(
    () => (activeSessionConfig ? getConfigControls(activeSessionConfig) : []),
    [activeSessionConfig],
  )

  const handleRenameSession = useCallback(
    async (session: CommanderSessionSummary, title: string) => {
      const targetRepoId = session.repoId || COMMANDER_WORKSPACE_ID
      setSessions((prev) => prev.map((s) => (s.id === session.id ? { ...s, title } : s)))
      setActiveSession((prev) => (prev && prev.id === session.id ? { ...prev, title } : prev))
      try {
        await api.renameSession(targetRepoId, session.id, title)
      } catch (err) {
        addToast(err instanceof Error ? err.message : "重命名失败", "error")
        await loadGovernance(false)
      }
    },
    [addToast, loadGovernance],
  )

  const handleToggleCompleteSession = useCallback(
    async (session: CommanderSessionSummary) => {
      const targetRepoId = session.repoId || COMMANDER_WORKSPACE_ID
      const completedAt = session.completedAt ? null : Date.now()
      setSessions((prev) => prev.map((s) => (s.id === session.id ? { ...s, completedAt } : s)))
      try {
        await api.updateSessionCompleted(targetRepoId, session.id, completedAt)
      } catch (err) {
        addToast(err instanceof Error ? err.message : "更新完成状态失败", "error")
        await loadGovernance(false)
      }
    },
    [addToast, loadGovernance],
  )

  const handleTogglePinSession = useCallback(
    async (session: CommanderSessionSummary) => {
      const targetRepoId = session.repoId || COMMANDER_WORKSPACE_ID
      const pinnedAt = session.pinnedAt ? null : Date.now()
      setSessions((prev) => prev.map((s) => (s.id === session.id ? { ...s, pinnedAt } : s)))
      try {
        await api.updateSessionPinned(targetRepoId, session.id, pinnedAt)
      } catch (err) {
        addToast(err instanceof Error ? err.message : "更新置顶状态失败", "error")
        await loadGovernance(false)
      }
    },
    [addToast, loadGovernance],
  )

  const visibleSessions = useMemo(
    () =>
      filterAndSortSessions(sessions, {
        filter: sessionFilter,
        search: sessionSearch,
        getSearchTexts: (s) => [s.customAgentName, s.runtimeType],
      }),
    [sessions, sessionFilter, sessionSearch],
  )

  const pendingApprovalsBySession = useMemo(() => {
    const map = new Map<string, number>()
    for (const a of approvals) {
      if (a.status === "pending") {
        map.set(a.sessionId, (map.get(a.sessionId) ?? 0) + 1)
      }
    }
    return map
  }, [approvals])

  const consoleSwipeHandlers = useSwipeDrawer({
    onSwipeRight: () => setMobileSessionsOpen(true),
    disabled: mobileSessionsOpen || activeTab !== "console",
  })

  const pendingApprovals = useMemo(() => approvals.filter((a) => a.status === "pending"), [approvals])
  const sessionPendingApprovals = useMemo(
    () => (selectedSessionId ? pendingApprovals.filter((a) => a.sessionId === selectedSessionId) : []),
    [pendingApprovals, selectedSessionId],
  )
  const visibleApprovals = useMemo(
    () => (approvalFilter === "pending" ? pendingApprovals : approvals),
    [approvalFilter, pendingApprovals, approvals],
  )
  const visibleDelegations = useMemo(() => {
    if (!selectedSessionId) return delegations
    const mine = delegations.filter((d) => d.parentSessionId === selectedSessionId)
    return mine.length > 0 ? mine : delegations
  }, [delegations, selectedSessionId])
  const delegationOrchestration = useMemo(
    () => buildDelegationOrchestrationView(visibleDelegations),
    [visibleDelegations],
  )

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center">
        <Loader2 className="h-5 w-5 animate-spin text-fg-4" />
      </div>
    )
  }

  const staleOrFailedProfiles = (fleetSummary?.stale ?? 0) + (fleetSummary?.failed ?? 0)
  const hasUnavailableRuntime = (nodesSummary?.unavailableRuntimes ?? 0) > 0
  const hasDegradedRuntime = (nodesSummary?.degradedRuntimes ?? 0) > 0

  return (
    <div className="flex h-full min-h-0 flex-col bg-base">
      {/* Top Command Bar + 4-Tab Workbench Navigation */}
      <header className="shrink-0 border-b border-line bg-surface">
        <div className="flex flex-wrap items-center gap-3 px-4 py-2.5">
          <div className="flex items-center gap-2">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-brand-tint text-selected">
              <Compass className="h-4 w-4" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-sm font-semibold text-fg">总指挥官</h1>
                <StatusPill tone="accent" icon={<ShieldCheck className="h-3 w-3" />}>
                  全局编排工作台
                </StatusPill>
              </div>
              <p className="text-[11px] text-fg-4">只做拆解、派单、证据验收与审批汇总 · 不直接改业务仓库代码</p>
            </div>
          </div>

          <div className="ml-auto flex flex-wrap items-center gap-2">
            {activeTab === "console" && (
              <button
                type="button"
                aria-label="打开指挥线程列表"
                onClick={() => setMobileSessionsOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-base px-2.5 py-1.5 text-xs text-fg-2 hover:bg-elevated md:hidden"
              >
                <Menu className="h-3.5 w-3.5 text-fg-4" />
                <span className="max-w-[120px] truncate">
                  {activeSessionSummary?.title || `指挥线程 (${visibleSessions.length})`}
                </span>
              </button>
            )}

            {bootstrap && (
              <div className="hidden items-center gap-2 rounded-lg border border-line bg-base px-2.5 py-1 text-[11px] text-fg-3 sm:flex">
                <Monitor className="h-3.5 w-3.5 text-fg-4" />
                <span>{bootstrap.clusterSummary.nodeCount} 节点</span>
                <span className="text-fg-5">·</span>
                <Box className="h-3.5 w-3.5 text-fg-4" />
                <span>{bootstrap.clusterSummary.repoCount} 仓库</span>
              </div>
            )}

            {pendingApprovals.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  if (activeTab !== "console") navigate("/commander")
                  setRightPanelOpen(true)
                  setRightTab("approvals")
                  setApprovalFilter("pending")
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-status-warning-border/45 bg-status-warning-bg px-2.5 py-1 text-xs font-medium text-status-warning-fg transition-colors hover:border-status-warning-border"
              >
                <AlertTriangle className="h-3.5 w-3.5" />
                {pendingApprovals.length} 待审批
              </button>
            )}

            {activeTab === "console" && (
              <>
                <button
                  type="button"
                  onClick={() => selectSession(null)}
                  className="inline-flex items-center gap-1 rounded-lg bg-action-primary px-2.5 py-1.5 text-xs font-medium text-action-on-primary transition-colors hover:bg-action-primary-hover"
                >
                  <Plus className="h-3.5 w-3.5" />
                  新指挥线程
                </button>

                <button
                  type="button"
                  onClick={() => void loadGovernance(true)}
                  disabled={refreshing}
                  title="刷新状态"
                  className="inline-flex items-center gap-1 rounded-lg border border-line bg-base px-2 py-1.5 text-xs text-fg-3 hover:bg-elevated hover:text-fg disabled:opacity-50"
                >
                  <RefreshCw className={clsx("h-3.5 w-3.5", refreshing && "animate-spin")} />
                  <span className="hidden sm:inline">刷新</span>
                </button>

                <button
                  type="button"
                  onClick={() => setRightPanelOpen((v) => !v)}
                  title="切换审批与委派面板"
                  className={clsx(
                    "inline-flex items-center gap-1 rounded-lg border px-2 py-1.5 text-xs transition-colors",
                    rightPanelOpen
                      ? "border-selected/45 bg-brand-tint text-selected"
                      : "border-strong bg-base text-fg-3 hover:bg-elevated",
                  )}
                >
                  <PanelRight className="h-3.5 w-3.5" />
                  <span className="hidden lg:inline">审批/委派</span>
                </button>
              </>
            )}
          </div>
        </div>

        {/* Primary 4-Tab Workbench Navigation */}
        <nav
          aria-label="指挥官工作台导航"
          className="flex items-center gap-1 overflow-x-auto border-t border-line/70 px-4 py-1.5"
        >
          <button
            type="button"
            aria-current={activeTab === "console" ? "page" : undefined}
            onClick={() => navigate("/commander")}
            className={clsx(
              "inline-flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors",
              activeTab === "console"
                ? "bg-brand-tint text-selected ring-1 ring-inset ring-selected/35"
                : "text-fg-3 hover:bg-elevated/70 hover:text-fg",
            )}
          >
            <Compass className="h-3.5 w-3.5" />
            <span>指挥台</span>
            {pendingApprovals.length > 0 && (
              <span className="rounded-full bg-status-warning-bg px-1.5 py-0.5 font-mono text-[10px] font-semibold leading-none text-status-warning-fg">
                {pendingApprovals.length}
              </span>
            )}
          </button>

          <button
            type="button"
            aria-current={activeTab === "fleet" ? "page" : undefined}
            onClick={() => navigate("/commander/fleet")}
            className={clsx(
              "inline-flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors",
              activeTab === "fleet"
                ? "bg-brand-tint text-selected ring-1 ring-inset ring-selected/35"
                : "text-fg-3 hover:bg-elevated/70 hover:text-fg",
            )}
          >
            <FolderGit2 className="h-3.5 w-3.5" />
            <span>舰队画像</span>
            {fleetSummary && (
              <span
                className={clsx(
                  "rounded-full px-1.5 py-0.5 font-mono text-[10px] font-semibold leading-none",
                  staleOrFailedProfiles > 0 ? "bg-status-warning-bg text-status-warning-fg" : "bg-elevated text-fg-3",
                )}
                title={
                  staleOrFailedProfiles > 0
                    ? `已就绪 ${fleetSummary.ready}/${fleetSummary.total}，过期/失败 ${staleOrFailedProfiles}`
                    : `已就绪 ${fleetSummary.ready}/${fleetSummary.total}`
                }
              >
                {fleetSummary.ready}/{fleetSummary.total}
              </span>
            )}
          </button>

          <button
            type="button"
            aria-current={activeTab === "nodes" ? "page" : undefined}
            onClick={() => navigate("/commander/nodes")}
            className={clsx(
              "inline-flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors",
              activeTab === "nodes"
                ? "bg-brand-tint text-selected ring-1 ring-inset ring-selected/35"
                : "text-fg-3 hover:bg-elevated/70 hover:text-fg",
            )}
          >
            <Server className="h-3.5 w-3.5" />
            <span>集群与运行时</span>
            {(hasUnavailableRuntime || hasDegradedRuntime) && (
              <span
                title={`不可用引擎 ${nodesSummary?.unavailableRuntimes ?? 0}，降级引擎 ${nodesSummary?.degradedRuntimes ?? 0}`}
                className={clsx(
                  "inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 font-mono text-[10px] font-semibold leading-none",
                  hasUnavailableRuntime
                    ? "bg-status-error-bg text-status-error-fg"
                    : "bg-status-warning-bg text-status-warning-fg",
                )}
              >
                <AlertTriangle className="h-2.5 w-2.5" />
                {nodesSummary?.unhealthyCount}
              </span>
            )}
          </button>

          <button
            type="button"
            aria-current={activeTab === "settings" ? "page" : undefined}
            onClick={() => navigate("/commander/settings")}
            className={clsx(
              "inline-flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors",
              activeTab === "settings"
                ? "bg-brand-tint text-selected ring-1 ring-inset ring-selected/35"
                : "text-fg-3 hover:bg-elevated/70 hover:text-fg",
            )}
          >
            <Sliders className="h-3.5 w-3.5" />
            <span>指挥官配置</span>
          </button>
        </nav>
      </header>

      {activeTab === "fleet" ? (
        <CommanderFleetPanel onSummaryChange={setFleetSummary} />
      ) : activeTab === "nodes" ? (
        <CommanderNodesPanel onSummaryChange={setNodesSummary} />
      ) : activeTab === "settings" ? (
        <CommanderSettingsPanel commanders={commanders} onSaved={() => loadGovernance(false)} />
      ) : (
        /* Main 3-Pane Body */
        <div className="flex min-h-0 flex-1 overflow-hidden" {...consoleSwipeHandlers}>
          {/* Left Sidebar: Commander Threads (shared with RunPage) */}
          <CollapsibleSessionSidebar
            collapsed={commanderPanelCollapsed}
            onToggleCollapsed={toggleCommanderPanel}
            mobileOpen={mobileSessionsOpen}
            onCloseMobile={() => setMobileSessionsOpen(false)}
            expandTitle="展开指挥线程"
            collapseTitle="收起指挥线程"
            renderPanel={({ onCloseMobile }) => (
              <SessionListPanel
                title="指挥线程"
                icon={<Compass className="h-3.5 w-3.5" />}
                filter={sessionFilter}
                onFilterChange={setSessionFilter}
                filterAriaLabel="筛选指挥线程"
                search={sessionSearch}
                onSearchChange={setSessionSearch}
                searchPlaceholder="搜索指挥线程…"
                onNew={() => {
                  selectSession(null)
                  onCloseMobile?.()
                }}
                newButtonTitle="新建指挥线程"
                isEmpty={visibleSessions.length === 0}
                emptyIcon={<Compass className="h-4 w-4" />}
                emptyTitle={
                  sessions.length === 0
                    ? "暂无指挥线程"
                    : sessionSearch.trim()
                      ? "没有匹配的指挥线程"
                      : "暂无进行中的指挥线程"
                }
                emptyDescription={
                  sessions.length === 0
                    ? "点击右上角 + 或在右侧下达目标即可启动"
                    : sessionSearch.trim()
                      ? "尝试更换搜索关键词"
                      : "可切换「全部」查看已完成的指挥线程"
                }
              >
                {visibleSessions.map((s, idx) => (
                  <SessionListItem
                    key={s.id}
                    session={s}
                    isActive={s.id === selectedSessionId}
                    peekHint={showPeekHint && idx === 0}
                    status={s.status}
                    defaultTitle="未命名指挥线程"
                    defaultAgentLabel="总指挥官"
                    agentLabel={s.customAgentName ?? (s.agent?.trim() || "总指挥官")}
                    customAgentId={s.customAgentId}
                    pendingBadgeCount={pendingApprovalsBySession.get(s.id)}
                    onSelect={() => {
                      selectSession(s.id)
                      onCloseMobile?.()
                    }}
                    onRename={(title) => void handleRenameSession(s, title)}
                    onToggleComplete={() => void handleToggleCompleteSession(s)}
                    onTogglePin={() => void handleTogglePinSession(s)}
                  />
                ))}
              </SessionListPanel>
            )}
          />

          {/* Center Pane: Conversation or Launchpad */}
          <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
            {!selectedSessionId ? (
              <div className="flex flex-1 flex-col items-center justify-center overflow-y-auto px-4 py-8">
                <div className="w-full max-w-2xl space-y-5">
                  <div className="text-center">
                    <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-brand-tint text-selected">
                      <Compass className="h-6 w-6" />
                    </div>
                    <h2 className="mt-3 text-lg font-semibold text-fg">向总指挥官下达目标</h2>
                    <p className="mt-1 text-xs text-fg-4">
                      指挥官会在隔离控制室中跨仓库只读调研、按契约并行派发执行者、验证证据，并只在 4
                      个人工闸门停下来等你拍板。
                    </p>
                  </div>

                  {/* Commander & Runtime + Per-Runtime Parameter Controls */}
                  <div className="space-y-3 rounded-xl border border-line bg-surface p-4">
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <label className="block">
                        <span className="text-[11px] font-medium text-fg-4">指挥官 Agent</span>
                        <select
                          value={selectedCommanderId}
                          onChange={(e) => {
                            setSelectedCommanderId(e.target.value)
                            setSelectedRuntime("")
                          }}
                          className="mt-1 w-full rounded-lg border border-strong bg-base px-2.5 py-1.5 text-xs text-fg focus:border-focus focus:outline-none"
                        >
                          {commanders.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name} {c.runtimeType ? `(默认 ${c.runtimeType})` : ""}
                            </option>
                          ))}
                        </select>
                      </label>

                      <div>
                        <span className="text-[11px] font-medium text-fg-4">执行引擎</span>
                        {noRuntimeAvailable ? (
                          <div className="mt-1 flex items-center gap-2 rounded-lg border border-status-warning-border/35 bg-status-warning-bg px-2.5 py-1.5 text-xs text-status-warning-fg">
                            <span>暂无可用引擎</span>
                            <button
                              type="button"
                              onClick={() => navigate("/settings?tab=runtimes")}
                              className="ml-auto font-medium text-accent underline"
                            >
                              前往设置 →
                            </button>
                          </div>
                        ) : (
                          <div
                            role="group"
                            aria-label="选择指挥官执行引擎"
                            className="mt-1 flex flex-wrap gap-1 rounded-lg border border-line bg-base p-0.5"
                          >
                            {(availableRuntimes.length > 0
                              ? availableRuntimes
                              : [
                                  { id: "opencode", name: "OpenCode" },
                                  { id: "claude-code", name: "Claude Code" },
                                  { id: "codex", name: "Codex" },
                                  { id: "antigravity", name: "Antigravity" },
                                ]
                            ).map((rt) => {
                              const active = effectiveRuntime === rt.id
                              return (
                                <button
                                  key={rt.id}
                                  type="button"
                                  aria-pressed={active}
                                  onClick={() => setSelectedRuntime(rt.id)}
                                  className={clsx(
                                    "flex-1 rounded-md px-2 py-1 font-mono text-[11px] font-medium transition-colors",
                                    active
                                      ? "bg-brand-tint text-selected ring-1 ring-selected/35"
                                      : "text-fg-4 hover:bg-elevated hover:text-fg-2",
                                  )}
                                >
                                  {rt.name}
                                </button>
                              )
                            })}
                          </div>
                        )}
                      </div>
                    </div>

                    {/* Per-runtime parameter controls */}
                    <div className="flex flex-wrap items-center gap-3 border-t border-line/70 pt-3">
                      {usesSessionConfig ? (
                        defaultConfigControls.length > 0 ? (
                          defaultConfigControls.map((control) => (
                            <label key={control.id} className="flex items-center gap-1.5 text-[11px] text-fg-4">
                              <span className="shrink-0">{control.label}</span>
                              {control.options.length > 0 && control.configId ? (
                                <select
                                  aria-label={control.label}
                                  value={configOverrides[control.configId] ?? control.value}
                                  onChange={(e) => {
                                    const cid = control.configId
                                    if (cid) {
                                      setConfigOverrides((prev) => ({ ...prev, [cid]: e.target.value }))
                                    }
                                  }}
                                  className="rounded-md border border-strong bg-base px-2 py-1 font-mono text-[11px] text-fg focus:border-focus focus:outline-none"
                                >
                                  {control.options.map((opt) => (
                                    <option key={opt.value} value={opt.value}>
                                      {opt.label}
                                    </option>
                                  ))}
                                </select>
                              ) : (
                                <span className="rounded bg-elevated px-2 py-0.5 font-mono text-[11px] text-fg-3">
                                  {control.value}
                                </span>
                              )}
                            </label>
                          ))
                        ) : defaultConfigLoading ? (
                          <span className="flex items-center gap-1.5 text-[11px] text-fg-4">
                            <Loader2 className="h-3 w-3 animate-spin" />
                            正在读取 {effectiveRuntime} 模型与权限模式…
                          </span>
                        ) : (
                          <div className="flex flex-wrap items-center gap-3 text-[11px] text-fg-4">
                            <label className="flex items-center gap-1.5">
                              <span>权限模式</span>
                              <select
                                aria-label="权限模式"
                                value={configOverrides.mode ?? "bypass"}
                                onChange={(e) => setConfigOverrides((prev) => ({ ...prev, mode: e.target.value }))}
                                className="rounded-md border border-strong bg-base px-2 py-1 font-mono text-[11px] text-fg focus:border-focus focus:outline-none"
                              >
                                <option value="bypass">Bypass (免审)</option>
                                {effectiveRuntime === "codex" ? (
                                  <>
                                    <option value="on-request">Standard (按需审批)</option>
                                    <option value="untrusted">Safe (严格审批)</option>
                                    <option value="read-only">Read Only (只读)</option>
                                  </>
                                ) : effectiveRuntime === "claude-code" ? (
                                  <>
                                    <option value="auto">Auto (智能审批)</option>
                                    <option value="acceptEdits">Accept Edits</option>
                                    <option value="plan">Plan (规划只读)</option>
                                    <option value="default">Standard (按需审批)</option>
                                  </>
                                ) : (
                                  <>
                                    <option value="auto">Auto</option>
                                    <option value="accept-edits">Accept Edits</option>
                                    <option value="plan">Plan</option>
                                    <option value="default">Default</option>
                                  </>
                                )}
                              </select>
                            </label>
                          </div>
                        )
                      ) : (
                        <>
                          <label className="flex items-center gap-1.5 text-[11px] text-fg-4">
                            <span>模型</span>
                            <select
                              aria-label="OpenCode 模型"
                              value={openCodeModel}
                              onChange={(e) => setOpenCodeModel(e.target.value)}
                              className="max-w-[240px] rounded-md border border-strong bg-base px-2 py-1 font-mono text-[11px] text-fg focus:border-focus focus:outline-none"
                            >
                              <option value="">默认模型</option>
                              {openCodeModel && !openCodeModels.some((m) => m.id === openCodeModel) && (
                                <option value={openCodeModel}>{openCodeModel}</option>
                              )}
                              {openCodeModels.map((m) => (
                                <option key={m.id} value={m.id}>
                                  {m.name || m.id}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label className="flex items-center gap-1.5 text-[11px] text-fg-4">
                            <span>思考档位</span>
                            <select
                              aria-label="OpenCode Variant"
                              value={openCodeVariant}
                              onChange={(e) => setOpenCodeVariant(e.target.value)}
                              className="rounded-md border border-strong bg-base px-2 py-1 font-mono text-[11px] text-fg focus:border-focus focus:outline-none"
                            >
                              <option value="">默认 (high)</option>
                              <option value="high">high</option>
                              <option value="max">max</option>
                            </select>
                          </label>
                        </>
                      )}
                    </div>

                    {/* Runtime capability hint */}
                    <div className="flex items-center gap-1.5 rounded-lg bg-base/80 px-2.5 py-1.5 text-[11px] text-fg-4">
                      <Info className="h-3.5 w-3.5 shrink-0 text-status-info-fg" />
                      <span>{runtimeCapabilityHint(effectiveRuntime)}</span>
                    </div>
                  </div>

                  {/* Quick scenario templates */}
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                    {QUICK_SCENARIOS.map((sc) => (
                      <button
                        key={sc.title}
                        type="button"
                        onClick={() => setDraft(sc.prompt)}
                        className="flex flex-col rounded-xl border border-line bg-surface p-3 text-left transition-colors hover:border-selected/45 hover:bg-elevated/50"
                      >
                        <div className="flex items-center gap-1.5 text-xs font-medium text-fg">
                          <Sparkles className="h-3.5 w-3.5 text-link" />
                          <span>{sc.title}</span>
                        </div>
                        <p className="mt-1 line-clamp-2 text-[11px] leading-relaxed text-fg-4">{sc.prompt}</p>
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            ) : (
              <>
                {/* Active thread header with live SessionConfig controls */}
                <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line bg-surface/60 px-4 py-2">
                  <span className="min-w-0 truncate text-xs font-semibold text-fg">
                    {activeSessionSummary?.title || activeSession?.title || "指挥线程"}
                  </span>
                  <StatusBadge
                    status={sessionStatus}
                    outcome={sessionOutcome}
                    stopping={stopping}
                    reason={sessionReason}
                  />
                  {activeSessionSummary?.runtimeType && <RuntimeBadge runtimeType={activeSessionSummary.runtimeType} />}

                  {activeConfigControls.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {activeConfigControls.map((control) => {
                        const canSwitchWhileBusy = control.configId === "mode"
                        const disabled =
                          updatingConfigId !== null || (isBusy && !canSwitchWhileBusy) || control.options.length === 0
                        return control.configId && control.options.length > 0 ? (
                          <select
                            key={control.id}
                            aria-label={control.label}
                            title={`${control.label}${isBusy && canSwitchWhileBusy ? "（运行中可切 Bypass）" : ""}`}
                            value={control.value}
                            disabled={disabled}
                            onChange={(e) => {
                              if (control.configId) {
                                void handleActiveConfigChange(control.configId, e.target.value)
                              }
                            }}
                            className={clsx(
                              "rounded-md border px-2 py-0.5 font-mono text-[11px] focus:border-focus focus:outline-none disabled:opacity-50",
                              control.configId === "mode" && control.value === "bypass"
                                ? "border-status-success-border/40 bg-status-success-bg text-status-success-fg"
                                : "border-strong bg-base text-fg-2",
                            )}
                          >
                            {control.options.map((opt) => (
                              <option key={opt.value} value={opt.value}>
                                {opt.label}
                              </option>
                            ))}
                          </select>
                        ) : null
                      })}
                    </div>
                  )}

                  <div className="ml-auto flex items-center gap-2">
                    <ViewModeSwitcher mode={viewMode} onChange={setViewMode} />
                    {isBusy && (
                      <button
                        type="button"
                        onClick={() => void handleAbort()}
                        disabled={stopping}
                        className="inline-flex items-center gap-1 rounded-md border border-status-error-border/45 bg-status-error-bg px-2 py-1 text-[11px] font-medium text-status-error-fg hover:border-status-error-border disabled:opacity-50"
                      >
                        <Square className="h-3 w-3 fill-current" />
                        停止
                      </button>
                    )}
                  </div>
                </div>

                {/* Conversation stream (reuses SessionConversationBody + embedded DelegationPanel) */}
                <SessionConversationBody
                  repoId={activeRepoId}
                  sessionId={selectedSessionId}
                  session={activeSession}
                  messages={messages}
                  todos={todos}
                  status={sessionStatus}
                  outcome={sessionOutcome}
                  errorReason={sessionReason}
                  mode={viewMode}
                  onModeChange={setViewMode}
                  initialLoading={loadingMessages}
                  useDirectQuestionApi
                  delegationRefreshKey={delegationRefreshKey}
                  onQuestionResolved={() => {
                    void loadConversation(selectedSessionId, activeRepoId, true)
                  }}
                />

                {/* Inline pending approval callout for this session */}
                {sessionPendingApprovals.length > 0 && (
                  <div className="max-h-72 shrink-0 space-y-2 overflow-y-auto border-t border-status-warning-border/35 bg-status-warning-bg/45 px-4 py-3">
                    {sessionPendingApprovals.map((apr) => (
                      <CommanderApprovalCard
                        key={apr.id}
                        approval={apr}
                        compact
                        onDecided={() => {
                          setDelegationRefreshKey((k) => k + 1)
                          void loadGovernance(false)
                          void loadConversation(selectedSessionId, activeRepoId, true)
                        }}
                      />
                    ))}
                  </div>
                )}
              </>
            )}

            {/* Bottom Composer */}
            <div className="shrink-0 border-t border-line bg-surface p-3">
              <div className="mx-auto flex max-w-4xl items-end gap-2">
                <textarea
                  ref={composerRef}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault()
                      void handleSend()
                    }
                  }}
                  rows={2}
                  placeholder={
                    selectedSessionId
                      ? "继续向指挥官下达指令或补充约束…（Enter 发送，Shift+Enter 换行）"
                      : "描述你的目标、涉及仓库或约束条件，启动新的指挥官线程…"
                  }
                  className="min-h-[44px] flex-1 resize-none rounded-xl border border-strong bg-base px-3 py-2 text-sm text-fg placeholder:text-fg-4 focus:border-focus focus:outline-none"
                />
                <button
                  type="button"
                  disabled={sending || noRuntimeAvailable || !draft.trim()}
                  onClick={() => void handleSend()}
                  className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-action-primary text-action-on-primary transition-colors hover:bg-action-primary-hover disabled:opacity-40"
                  title="发送指令"
                >
                  {sending ? <Loader2 className="h-4 w-4 animate-spin" /> : <ArrowUp className="h-4 w-4" />}
                </button>
              </div>
            </div>
          </main>

          {/* Right Governance Drawer: Human Gates & Delegations */}
          {rightPanelOpen && (
            <aside className="flex w-80 shrink-0 flex-col border-l border-line bg-surface/60 lg:w-96">
              <div className="flex items-center gap-1 border-b border-line px-2 py-2">
                <button
                  type="button"
                  onClick={() => setRightTab("approvals")}
                  className={clsx(
                    "flex flex-1 items-center justify-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-medium transition-colors",
                    rightTab === "approvals" ? "bg-elevated text-fg" : "text-fg-4 hover:text-fg-2",
                  )}
                >
                  <ShieldCheck className="h-3.5 w-3.5" />
                  人工闸门
                  {pendingApprovals.length > 0 && (
                    <span className="rounded-full bg-status-warning-bg px-1.5 font-mono text-[10px] font-semibold text-status-warning-fg">
                      {pendingApprovals.length}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => setRightTab("delegations")}
                  className={clsx(
                    "flex flex-1 items-center justify-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-medium transition-colors",
                    rightTab === "delegations" ? "bg-elevated text-fg" : "text-fg-4 hover:text-fg-2",
                  )}
                >
                  <GitFork className="h-3.5 w-3.5" />
                  委派任务 ({visibleDelegations.length})
                </button>
              </div>

              {rightTab === "approvals" ? (
                <div className="flex min-h-0 flex-1 flex-col">
                  <div className="flex items-center gap-1 border-b border-line/70 px-3 py-1.5 text-[11px]">
                    <button
                      type="button"
                      onClick={() => setApprovalFilter("pending")}
                      className={clsx(
                        "rounded-md px-2 py-0.5 font-medium",
                        approvalFilter === "pending"
                          ? "bg-status-warning-bg text-status-warning-fg"
                          : "text-fg-4 hover:text-fg-2",
                      )}
                    >
                      待审批 ({pendingApprovals.length})
                    </button>
                    <button
                      type="button"
                      onClick={() => setApprovalFilter("all")}
                      className={clsx(
                        "rounded-md px-2 py-0.5 font-medium",
                        approvalFilter === "all" ? "bg-elevated text-fg" : "text-fg-4 hover:text-fg-2",
                      )}
                    >
                      全部 ({approvals.length})
                    </button>
                  </div>

                  <div className="flex-1 space-y-2.5 overflow-y-auto p-3">
                    {visibleApprovals.length === 0 ? (
                      <EmptyState
                        icon={<CheckCircle2 className="h-6 w-6 text-status-success-fg" />}
                        title={approvalFilter === "pending" ? "暂无待审批闸门" : "还没有审批记录"}
                        description="指挥官在方案签字、熔断升级、合入验收或外部发布时，会把结构化决策卡推送到这里。"
                      />
                    ) : (
                      visibleApprovals.map((apr) => (
                        <CommanderApprovalCard
                          key={apr.id}
                          approval={apr}
                          compact
                          onOpenSession={(sid) => selectSession(sid)}
                          onDecided={() => {
                            setDelegationRefreshKey((k) => k + 1)
                            void loadGovernance(false)
                            if (selectedSessionId) {
                              void loadConversation(selectedSessionId, activeRepoId, true)
                            }
                          }}
                        />
                      ))
                    )}
                  </div>
                </div>
              ) : (
                <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                  {(delegationOrchestration.waves.length > 1 || delegationOrchestration.reusedSessionCount > 0) && (
                    <OrchestrationRoundsBar
                      waves={delegationOrchestration.waves}
                      totalSessions={delegationOrchestration.clusters.length}
                      reusedSessionCount={delegationOrchestration.reusedSessionCount}
                      compact
                    />
                  )}
                  <div className="flex-1 space-y-2 overflow-y-auto p-3">
                    {delegationOrchestration.clusters.length === 0 ? (
                      <EmptyState
                        icon={<GitFork className="h-6 w-6 text-fg-4" />}
                        title="暂无委派子任务"
                        description="指挥官拆解需求并通过 dispatch_task 派发给各仓库后，会在这里按子会话聚类展示阶段命名、风险等级和编排轮次。"
                      />
                    ) : (
                      delegationOrchestration.clusters.map((cluster) => {
                        const d = cluster.primaryDelegation
                        return (
                          <div key={cluster.sessionKey} className="rounded-xl border border-line bg-surface p-3">
                            <div className="flex items-start gap-2">
                              <span
                                className={clsx(
                                  "mt-1 h-2 w-2 shrink-0 rounded-full",
                                  cluster.overallStatus === "running"
                                    ? "animate-pulse bg-status-running-solid"
                                    : cluster.overallStatus === "needs_input"
                                      ? "bg-status-warning-solid"
                                      : cluster.overallStatus === "completed"
                                        ? "bg-status-success-solid"
                                        : cluster.overallStatus === "failed"
                                          ? "bg-status-error-solid"
                                          : "bg-fg-5",
                                )}
                              />
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="rounded bg-elevated px-1.5 py-0.5 font-mono text-[10px] font-semibold text-fg-3">
                                    会话 #{cluster.sessionIndex}
                                  </span>
                                  <span className="rounded bg-status-running-bg px-1.5 py-0.5 font-mono text-[10px] text-status-running-fg">
                                    {formatRoundRange(cluster.roundRange)}
                                  </span>
                                  {cluster.isReused && (
                                    <span className="inline-flex items-center gap-0.5 rounded bg-status-running-bg px-1.5 py-0.5 text-[10px] font-medium text-status-running-fg">
                                      <Repeat2 className="h-2.5 w-2.5" />
                                      复用 {cluster.steps.length} 阶段
                                    </span>
                                  )}
                                </div>
                                {!cluster.isReused && (
                                  <div className="mt-1 truncate text-xs font-semibold text-fg" title={d.title}>
                                    {d.title}
                                  </div>
                                )}
                                <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10px] text-fg-4">
                                  <span className="rounded bg-elevated px-1.5 py-0.5 font-mono">
                                    {cluster.targetRepoName}
                                  </span>
                                  {!cluster.isReused && d.riskLevel && (
                                    <span className="rounded bg-status-info-bg px-1.5 py-0.5 font-mono text-status-info-fg">
                                      {d.riskLevel}
                                    </span>
                                  )}
                                  {!cluster.isReused && (
                                    <span
                                      className={clsx(
                                        "rounded px-1.5 py-0.5 font-mono",
                                        (d.followupCount ?? 0) >= (d.maxRounds ?? 3)
                                          ? "bg-status-error-bg text-status-error-fg"
                                          : "bg-elevated text-fg-4",
                                      )}
                                      title="追问轮次 / 熔断上限"
                                    >
                                      轮次 {d.followupCount ?? 0}/{d.maxRounds ?? 3}
                                    </span>
                                  )}
                                </div>
                              </div>
                            </div>

                            {cluster.isReused && (
                              <div className="mt-2 ml-1.5 space-y-1 border-l border-status-running-border/40 pl-2.5">
                                {cluster.steps.map((step) => (
                                  <div key={step.key} className="rounded-md bg-base/60 px-2 py-1 text-[11px]">
                                    <div className="flex items-center gap-1.5 text-[10px] text-fg-4">
                                      <span
                                        className={clsx(
                                          "h-1.5 w-1.5 shrink-0 rounded-full",
                                          step.status === "running"
                                            ? "animate-pulse bg-status-running-solid"
                                            : step.status === "completed"
                                              ? "bg-status-success-solid"
                                              : step.status === "failed"
                                                ? "bg-status-error-solid"
                                                : step.status === "needs_input"
                                                  ? "bg-status-warning-solid"
                                                  : "bg-fg-5",
                                        )}
                                      />
                                      <span className="font-mono text-status-running-fg">第 {step.globalRound} 轮</span>
                                      <span className="font-mono">阶段 {step.phase}</span>
                                      <span className="rounded bg-status-info-bg px-1 font-mono text-status-info-fg">
                                        {step.riskLevel}
                                      </span>
                                      <span className="ml-auto font-mono text-fg-5">
                                        {step.followupCount}/{step.maxRounds}
                                      </span>
                                    </div>
                                    <div className="mt-0.5 truncate font-medium text-fg" title={step.title}>
                                      {step.title}
                                    </div>
                                  </div>
                                ))}
                              </div>
                            )}

                            {d.acceptanceCriteria && d.acceptanceCriteria.length > 0 && (
                              <ul className="mt-2 space-y-0.5 border-t border-line/60 pt-1.5 text-[11px] text-fg-4">
                                {d.acceptanceCriteria.slice(0, 3).map((c, idx) => (
                                  <li key={idx} className="truncate">
                                    · {c}
                                  </li>
                                ))}
                                {d.acceptanceCriteria.length > 3 && (
                                  <li className="text-[10px] text-fg-5">
                                    +{d.acceptanceCriteria.length - 3} 项验收标准
                                  </li>
                                )}
                              </ul>
                            )}

                            <div className="mt-2 flex items-center justify-between text-[10px] text-fg-5">
                              <span>{formatRelative(cluster.lastUpdatedAt)}</span>
                              {cluster.childSessionId && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    navigate(
                                      `/run?repo=${encodeURIComponent(cluster.qualifiedRepoId)}&session=${encodeURIComponent(cluster.childSessionId)}`,
                                    )
                                  }
                                  className="inline-flex items-center gap-1 text-[11px] font-medium text-link hover:underline"
                                >
                                  <ExternalLink className="h-3 w-3" />
                                  查看子会话
                                </button>
                              )}
                            </div>
                          </div>
                        )
                      })
                    )}
                  </div>
                </div>
              )}
            </aside>
          )}
        </div>
      )}
    </div>
  )
}
