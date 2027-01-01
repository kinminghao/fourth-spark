import clsx from "clsx"
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Bot,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FolderGit2,
  GitBranch,
  Info,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldCheck,
  Sliders,
  Trash2,
} from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useNavigate } from "react-router-dom"
import type {
  CommanderConfig,
  CommanderConfigPatch,
  CommanderRepoProfile,
  CommanderRepoScope,
  CustomAgent,
  RuntimeInfo,
} from "../../lib/api-client"
import * as api from "../../lib/api-client"
import { useCustomAgentStore } from "../../stores/custom-agent-store"
import { usePeerStore } from "../../stores/peer-store"
import { useToastStore } from "../../stores/toast-store"
import {
  Button,
  CountBadge,
  EmptyState,
  RuntimeBadge,
  SectionCard,
  SegmentedControl,
  SelectInput,
  StatusPill,
  TextAreaInput,
  TextInput,
} from "../ui"
import {
  CANONICAL_RUNTIMES,
  formatDomainGroupLabel,
  formatRelativeTime,
  getRuntimeDisplayName,
} from "./commander-helpers"

export interface CommanderSettingsPanelProps {
  /** Fallback commander agents already fetched by CommanderPage */
  commanders?: CustomAgent[]
  /** Called after saving Commander Agent or CommanderConfig so parent page can stay in sync */
  onSaved?: () => void | Promise<void>
}

type RiskLevelKey = "L0" | "L1" | "L2" | "L3"
type RepoScopeMode = CommanderRepoScope["mode"]

interface RiskLevelMeta {
  key: RiskLevelKey
  label: string
  description: string
}

const RISK_LEVEL_ITEMS: readonly RiskLevelMeta[] = [
  {
    key: "L0",
    label: "L0（只读调研/Review）",
    description: "完全自治，适用于代码检索、只读分析与 PR Review",
  },
  {
    key: "L1",
    label: "L1（Worktree 编码）",
    description: "隔离工作树内编码、运行测试与提交草稿 PR",
  },
  {
    key: "L2",
    label: "L2（文档/单测/低风险）",
    description: "文档修订、单元测试补充与低风险改动",
  },
  {
    key: "L3",
    label: "L3（核心架构/DB/安全）",
    description: "核心架构调整、数据库 Schema、鉴权与高风险发布",
  },
]

const MIN_CONCURRENCY = 1
const MAX_CONCURRENCY = 10
const DEFAULT_CONCURRENCY = 4

const MIN_ROUNDS = 1
const MAX_ROUNDS = 10
const DEFAULT_ROUNDS = 3

const DEFAULT_FALLBACK_ORDER: readonly string[] = [...CANONICAL_RUNTIMES]

interface AgentDraft {
  name: string
  description: string
  runtimeType: string
  model: string
  systemPrompt: string
}

interface ConfigDraft {
  byRiskLevel: Record<RiskLevelKey, string>
  fallbackOrder: string[]
  maxConcurrencyInput: string
  defaultMaxRoundsInput: string
  requirePlanApprovalForL3: boolean
  globalRedlines: string[]
  repoScopeMode: RepoScopeMode
  domains: string[]
  repoKeys: string[]
}

function clampInt(value: number, fallback: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return fallback
  const rounded = Math.trunc(value)
  if (rounded < min) return min
  if (rounded > max) return max
  return rounded
}

function parseClampedInt(raw: string, fallback: number, min: number, max: number): number {
  const trimmed = raw.trim()
  if (!trimmed) return fallback
  const parsed = Number.parseInt(trimmed, 10)
  if (Number.isNaN(parsed)) return fallback
  return clampInt(parsed, fallback, min, max)
}

function normalizeFallbackOrder(order: readonly string[] | undefined): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of order ?? []) {
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  for (const canonical of CANONICAL_RUNTIMES) {
    if (!seen.has(canonical)) {
      seen.add(canonical)
      out.push(canonical)
    }
  }
  return out
}

function cleanUniqueList(items: readonly string[] | undefined): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of items ?? []) {
    const trimmed = raw.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function createAgentDraft(agent: CustomAgent): AgentDraft {
  return {
    name: agent.name ?? "",
    description: agent.description ?? "",
    runtimeType: agent.runtimeType ?? "",
    model: agent.model ?? "",
    systemPrompt: agent.systemPrompt ?? "",
  }
}

function createConfigDraft(config: CommanderConfig): ConfigDraft {
  return {
    byRiskLevel: {
      L0: config.routingPolicy.byRiskLevel?.L0 ?? "",
      L1: config.routingPolicy.byRiskLevel?.L1 ?? "",
      L2: config.routingPolicy.byRiskLevel?.L2 ?? "",
      L3: config.routingPolicy.byRiskLevel?.L3 ?? "",
    },
    fallbackOrder: normalizeFallbackOrder(config.routingPolicy.fallbackOrder),
    maxConcurrencyInput: String(
      clampInt(config.routingPolicy.maxConcurrencyPerNode, DEFAULT_CONCURRENCY, MIN_CONCURRENCY, MAX_CONCURRENCY),
    ),
    defaultMaxRoundsInput: String(
      clampInt(config.governancePolicy.defaultMaxRounds, DEFAULT_ROUNDS, MIN_ROUNDS, MAX_ROUNDS),
    ),
    requirePlanApprovalForL3: Boolean(config.governancePolicy.requirePlanApprovalForL3),
    globalRedlines: cleanUniqueList(config.governancePolicy.globalRedlines),
    repoScopeMode: config.repoScope.mode,
    domains: cleanUniqueList(config.repoScope.domains),
    repoKeys: cleanUniqueList(config.repoScope.repoKeys),
  }
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function setsEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  const setA = new Set(a)
  for (const item of b) {
    if (!setA.has(item)) return false
  }
  return true
}

function resolveBoundAgent(
  config: CommanderConfig | null,
  fetchedAgents: readonly CustomAgent[],
  fallbackCommanders: readonly CustomAgent[],
): CustomAgent | null {
  const pool: CustomAgent[] = [...fetchedAgents]
  for (const candidate of fallbackCommanders) {
    if (!pool.some((a) => a.id === candidate.id)) {
      pool.push(candidate)
    }
  }
  if (pool.length === 0) return null

  const targetId = config?.agentId?.trim() || "system-commander"
  return (
    pool.find((a) => a.id === targetId) ??
    pool.find((a) => a.id === "system-commander") ??
    pool.find((a) => a.role === "commander") ??
    null
  )
}

export function CommanderSettingsPanel({ commanders = [], onSaved }: CommanderSettingsPanelProps) {
  const navigate = useNavigate()
  const addToast = useToastStore((s) => s.addToast)
  const commanderConfigSyncVersion = usePeerStore((s) => s.commanderConfigSyncVersion)

  const [loading, setLoading] = useState(true)
  const [reloading, setReloading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)

  const [config, setConfig] = useState<CommanderConfig | null>(null)
  const [configDraft, setConfigDraft] = useState<ConfigDraft | null>(null)
  const [savingConfig, setSavingConfig] = useState(false)

  const [boundAgent, setBoundAgent] = useState<CustomAgent | null>(null)
  const [agentDraft, setAgentDraft] = useState<AgentDraft | null>(null)
  const [savingAgent, setSavingAgent] = useState(false)
  const [promptExpanded, setPromptExpanded] = useState(false)

  const [profiles, setProfiles] = useState<CommanderRepoProfile[]>([])
  const [runtimes, setRuntimes] = useState<RuntimeInfo[]>([])

  // Auxiliary inputs for list editors
  const [newRedline, setNewRedline] = useState("")
  const [newDomain, setNewDomain] = useState("")
  const [newRepoKey, setNewRepoKey] = useState("")

  const mountedRef = useRef(true)
  const commandersRef = useRef(commanders)
  commandersRef.current = commanders

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const loadAll = useCallback(
    async (mode: "initial" | "manual" | "silent" = "initial") => {
      if (mode === "manual") setReloading(true)
      else if (mode === "initial") setLoading(true)
      setLoadError(null)

      try {
        const [cfg, agentsRes, profilesRes, runtimesRes] = await Promise.all([
          api.getCommanderConfig(),
          api.listGlobalCustomAgents().catch(() => [] as CustomAgent[]),
          api.listCommanderProfiles().catch(() => null),
          api.listRuntimes().catch(() => null),
        ])
        if (!mountedRef.current) return

        setConfig(cfg)
        setConfigDraft(createConfigDraft(cfg))

        const resolvedAgent = resolveBoundAgent(cfg, agentsRes, commandersRef.current)
        setBoundAgent(resolvedAgent)
        setAgentDraft(resolvedAgent ? createAgentDraft(resolvedAgent) : null)

        if (profilesRes) setProfiles(profilesRes.items)
        if (runtimesRes) setRuntimes(runtimesRes.runtimes)
      } catch (err) {
        if (!mountedRef.current) return
        const message = err instanceof Error ? err.message : "加载指挥官配置失败"
        if (mode !== "silent") setLoadError(message)
        if (mode === "manual") {
          addToast(message, "error")
        }
      } finally {
        if (mountedRef.current) {
          setLoading(false)
          setReloading(false)
        }
      }
    },
    [addToast],
  )

  useEffect(() => {
    void loadAll("initial")
  }, [loadAll])

  // If CommanderPage finishes loading bootstrap commanders after initial mount and we didn't find an agent yet, hydrate lazily
  useEffect(() => {
    if (boundAgent || !config || commanders.length === 0) return
    const fallback = resolveBoundAgent(config, [], commanders)
    if (fallback) {
      setBoundAgent(fallback)
      setAgentDraft(createAgentDraft(fallback))
    }
  }, [boundAgent, config, commanders])

  const runtimeOptions = useMemo(() => {
    const infoById = new Map(runtimes.map((r) => [r.id, r]))
    return CANONICAL_RUNTIMES.map((id) => {
      const info = infoById.get(id)
      const suffix =
        info?.installed === false
          ? "（未安装）"
          : info?.versionSupported === false
            ? "（版本过低）"
            : info?.userDisabled
              ? "（已停用）"
              : ""
      return {
        id,
        label: `${getRuntimeDisplayName(id)}${suffix}`,
      }
    })
  }, [runtimes])

  const fleetDomains = useMemo(() => {
    const counts = new Map<string, number>()
    for (const p of profiles) {
      const group = p.domainGroup?.trim()
      if (!group) continue
      counts.set(group, (counts.get(group) ?? 0) + 1)
    }
    return Array.from(counts.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([domain, count]) => ({ domain, count }))
  }, [profiles])

  const fleetRepos = useMemo(() => {
    return [...profiles]
      .sort((a, b) => a.displayName.localeCompare(b.displayName))
      .map((p) => ({
        repoKey: p.repoKey,
        displayName: p.displayName,
        domainGroup: p.domainGroup,
      }))
  }, [profiles])

  const isSystemAgent = Boolean(boundAgent && boundAgent.isSystem >= 1)

  const isAgentDirty = useMemo(() => {
    if (!boundAgent || !agentDraft) return false
    const base = createAgentDraft(boundAgent)
    const runtimeOrModelDirty =
      agentDraft.runtimeType !== base.runtimeType || agentDraft.model.trim() !== base.model.trim()
    if (boundAgent.isSystem >= 1) {
      return runtimeOrModelDirty
    }
    return (
      runtimeOrModelDirty ||
      agentDraft.name.trim() !== base.name.trim() ||
      agentDraft.description.trim() !== base.description.trim() ||
      agentDraft.systemPrompt !== base.systemPrompt
    )
  }, [boundAgent, agentDraft])

  const configDirtySections = useMemo(() => {
    if (!config || !configDraft) return [] as string[]
    const base = createConfigDraft(config)
    const dirty: string[] = []

    const routingChanged =
      configDraft.byRiskLevel.L0 !== base.byRiskLevel.L0 ||
      configDraft.byRiskLevel.L1 !== base.byRiskLevel.L1 ||
      configDraft.byRiskLevel.L2 !== base.byRiskLevel.L2 ||
      configDraft.byRiskLevel.L3 !== base.byRiskLevel.L3 ||
      !arraysEqual(configDraft.fallbackOrder, base.fallbackOrder) ||
      parseClampedInt(configDraft.maxConcurrencyInput, DEFAULT_CONCURRENCY, MIN_CONCURRENCY, MAX_CONCURRENCY) !==
        parseClampedInt(base.maxConcurrencyInput, DEFAULT_CONCURRENCY, MIN_CONCURRENCY, MAX_CONCURRENCY)
    if (routingChanged) dirty.push("路由策略")

    const governanceChanged =
      parseClampedInt(configDraft.defaultMaxRoundsInput, DEFAULT_ROUNDS, MIN_ROUNDS, MAX_ROUNDS) !==
        parseClampedInt(base.defaultMaxRoundsInput, DEFAULT_ROUNDS, MIN_ROUNDS, MAX_ROUNDS) ||
      configDraft.requirePlanApprovalForL3 !== base.requirePlanApprovalForL3 ||
      !arraysEqual(configDraft.globalRedlines, base.globalRedlines)
    if (governanceChanged) dirty.push("治理风控")

    const scopeChanged =
      configDraft.repoScopeMode !== base.repoScopeMode ||
      (configDraft.repoScopeMode !== "all" &&
        (!setsEqual(configDraft.domains, base.domains) || !setsEqual(configDraft.repoKeys, base.repoKeys)))
    if (scopeChanged) dirty.push("管辖范围")

    return dirty
  }, [config, configDraft])

  const isConfigDirty = configDirtySections.length > 0

  const isAnyDirtyRef = useRef(false)
  isAnyDirtyRef.current = isConfigDirty || isAgentDirty
  const lastSeenSyncVersionRef = useRef(commanderConfigSyncVersion)

  useEffect(() => {
    if (commanderConfigSyncVersion === lastSeenSyncVersionRef.current) return
    lastSeenSyncVersionRef.current = commanderConfigSyncVersion
    if (isAnyDirtyRef.current) {
      addToast("收到来自其他设备的指挥官配置更新，点击「刷新」可加载最新配置", "info")
      return
    }
    void loadAll("silent")
  }, [commanderConfigSyncVersion, loadAll, addToast])

  const isDefaultFallback = useMemo(() => {
    if (!configDraft) return true
    return arraysEqual(configDraft.fallbackOrder, DEFAULT_FALLBACK_ORDER)
  }, [configDraft])

  const handleSaveAgent = async () => {
    if (!boundAgent || !agentDraft || savingAgent) return
    const systemBuiltIn = boundAgent.isSystem >= 1
    const trimmedName = agentDraft.name.trim()
    if (!systemBuiltIn && !trimmedName) {
      addToast("指挥官名称不能为空", "error")
      return
    }
    setSavingAgent(true)
    try {
      const payload = systemBuiltIn
        ? {
            runtimeType: agentDraft.runtimeType || null,
            model: agentDraft.model.trim() || null,
          }
        : {
            name: trimmedName,
            description: agentDraft.description.trim(),
            runtimeType: agentDraft.runtimeType || null,
            model: agentDraft.model.trim() || null,
            systemPrompt: agentDraft.systemPrompt,
          }
      const updated = await api.updateCustomAgent(boundAgent.id, payload)
      if (!mountedRef.current) return
      setBoundAgent(updated)
      setAgentDraft(createAgentDraft(updated))
      addToast("已保存指挥官本体设定", "success")
      if (useCustomAgentStore.getState().loaded) {
        void useCustomAgentStore.getState().loadAgents()
      }
      await onSaved?.()
    } catch (err) {
      if (mountedRef.current) {
        addToast(err instanceof Error ? err.message : "保存指挥官本体设定失败", "error")
      }
    } finally {
      if (mountedRef.current) setSavingAgent(false)
    }
  }

  const handleResetAgent = () => {
    if (!boundAgent) return
    setAgentDraft(createAgentDraft(boundAgent))
  }

  const handleSaveConfig = async () => {
    if (!config || !configDraft || savingConfig) return
    const maxConcurrencyPerNode = parseClampedInt(
      configDraft.maxConcurrencyInput,
      DEFAULT_CONCURRENCY,
      MIN_CONCURRENCY,
      MAX_CONCURRENCY,
    )
    const defaultMaxRounds = parseClampedInt(configDraft.defaultMaxRoundsInput, DEFAULT_ROUNDS, MIN_ROUNDS, MAX_ROUNDS)

    const cleanDomains = cleanUniqueList(configDraft.domains)
    const cleanRepoKeys = cleanUniqueList(configDraft.repoKeys)

    const patch: CommanderConfigPatch = {
      routingPolicy: {
        byRiskLevel: {
          L0: configDraft.byRiskLevel.L0 || null,
          L1: configDraft.byRiskLevel.L1 || null,
          L2: configDraft.byRiskLevel.L2 || null,
          L3: configDraft.byRiskLevel.L3 || null,
        },
        fallbackOrder: [...configDraft.fallbackOrder],
        maxConcurrencyPerNode,
      },
      governancePolicy: {
        defaultMaxRounds,
        requirePlanApprovalForL3: configDraft.requirePlanApprovalForL3,
        globalRedlines: cleanUniqueList(configDraft.globalRedlines),
      },
      repoScope:
        configDraft.repoScopeMode === "all"
          ? { mode: "all" }
          : {
              mode: configDraft.repoScopeMode,
              domains: cleanDomains,
              repoKeys: cleanRepoKeys,
            },
    }

    setSavingConfig(true)
    try {
      const updated = await api.updateCommanderConfig(patch, config.id)
      if (!mountedRef.current) return
      setConfig(updated)
      setConfigDraft(createConfigDraft(updated))
      addToast("已保存指挥官策略配置", "success")
      await onSaved?.()
    } catch (err) {
      if (mountedRef.current) {
        addToast(err instanceof Error ? err.message : "保存指挥官策略配置失败", "error")
      }
    } finally {
      if (mountedRef.current) setSavingConfig(false)
    }
  }

  const handleResetConfig = () => {
    if (!config) return
    setConfigDraft(createConfigDraft(config))
    setNewRedline("")
    setNewDomain("")
    setNewRepoKey("")
  }

  const moveFallbackItem = (index: number, delta: -1 | 1) => {
    setConfigDraft((prev) => {
      if (!prev) return prev
      const target = index + delta
      if (target < 0 || target >= prev.fallbackOrder.length) return prev
      const next = [...prev.fallbackOrder]
      const [moved] = next.splice(index, 1)
      next.splice(target, 0, moved)
      return { ...prev, fallbackOrder: next }
    })
  }

  const handleAddRedline = () => {
    const trimmed = newRedline.trim()
    if (!trimmed) return
    setConfigDraft((prev) => {
      if (!prev) return prev
      if (prev.globalRedlines.includes(trimmed)) {
        addToast("该红线规则已存在", "error")
        return prev
      }
      return { ...prev, globalRedlines: [...prev.globalRedlines, trimmed] }
    })
    setNewRedline("")
  }

  const handleRemoveRedline = (rule: string) => {
    setConfigDraft((prev) => {
      if (!prev) return prev
      return { ...prev, globalRedlines: prev.globalRedlines.filter((item) => item !== rule) }
    })
  }

  const toggleDomain = (domain: string) => {
    setConfigDraft((prev) => {
      if (!prev) return prev
      const exists = prev.domains.includes(domain)
      return {
        ...prev,
        domains: exists ? prev.domains.filter((d) => d !== domain) : [...prev.domains, domain],
      }
    })
  }

  const handleAddManualDomain = () => {
    const trimmed = newDomain.trim()
    if (!trimmed) return
    setConfigDraft((prev) => {
      if (!prev) return prev
      if (prev.domains.includes(trimmed)) return prev
      return { ...prev, domains: [...prev.domains, trimmed] }
    })
    setNewDomain("")
  }

  const toggleRepoKey = (repoKey: string) => {
    setConfigDraft((prev) => {
      if (!prev) return prev
      const exists = prev.repoKeys.includes(repoKey)
      return {
        ...prev,
        repoKeys: exists ? prev.repoKeys.filter((k) => k !== repoKey) : [...prev.repoKeys, repoKey],
      }
    })
  }

  const handleAddManualRepoKey = () => {
    const trimmed = newRepoKey.trim()
    if (!trimmed) return
    setConfigDraft((prev) => {
      if (!prev) return prev
      if (prev.repoKeys.includes(trimmed)) return prev
      return { ...prev, repoKeys: [...prev.repoKeys, trimmed] }
    })
    setNewRepoKey("")
  }

  const customDomains = useMemo(() => {
    if (!configDraft) return [] as string[]
    const known = new Set(fleetDomains.map((d) => d.domain))
    return configDraft.domains.filter((d) => !known.has(d))
  }, [configDraft, fleetDomains])

  const customRepoKeys = useMemo(() => {
    if (!configDraft) return [] as string[]
    const known = new Set(fleetRepos.map((r) => r.repoKey))
    return configDraft.repoKeys.filter((k) => !known.has(k))
  }, [configDraft, fleetRepos])

  if (loading) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 bg-base py-16">
        <Loader2 className="h-5 w-5 animate-spin text-fg-4" />
        <p className="text-xs text-fg-4">正在加载指挥官配置…</p>
      </div>
    )
  }

  if (loadError || !config || !configDraft) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center bg-base p-6">
        <EmptyState
          icon={<AlertTriangle className="h-6 w-6 text-danger" />}
          title="加载指挥官配置失败"
          description={loadError || "未能获取到指挥官策略配置，请检查服务连接后重试。"}
          action={
            <Button variant="primary" size="sm" onClick={() => void loadAll("manual")}>
              <RefreshCw className="h-3.5 w-3.5" />
              重新加载
            </Button>
          }
        />
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-base">
      <div className="mx-auto w-full max-w-5xl space-y-5 px-4 py-6">
        {/* Top Overview Header */}
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-brand-tint text-selected ring-1 ring-inset ring-selected/25">
              <Sliders className="h-4 w-4" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-base font-semibold text-fg">指挥官全局配置</h2>
                <StatusPill tone="neutral" className="font-mono">
                  {config.id}
                </StatusPill>
                {isConfigDirty && <StatusPill tone="warn">策略有未保存更改</StatusPill>}
              </div>
              <p className="mt-1 text-xs text-fg-4">
                管理指挥官本体引擎设定、子任务 5 级 Runtime 路由策略、治理红线与管辖仓库范围
                {config.updatedAt ? ` · 最近更新 ${formatRelativeTime(config.updatedAt)}` : ""}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" size="sm" onClick={() => void loadAll("manual")} disabled={reloading}>
              <RefreshCw className={clsx("h-3.5 w-3.5", reloading && "animate-spin")} />
              刷新
            </Button>
          </div>
        </div>

        {/* Sticky Unsaved Banner for CommanderConfig (Sections 2-4) */}
        {isConfigDirty && (
          <div
            role="status"
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-status-warning-border/40 bg-status-warning-bg px-4 py-2.5"
          >
            <div className="flex flex-wrap items-center gap-2 text-xs text-status-warning-fg">
              <AlertTriangle className="h-4 w-4 shrink-0 text-status-warning-fg" />
              <span className="font-medium">策略配置有未保存更改</span>
              <span className="text-status-warning-fg/80">（涉及：{configDirtySections.join("、")}）</span>
            </div>
            <div className="flex items-center gap-2">
              <Button variant="secondary" size="sm" onClick={handleResetConfig} disabled={savingConfig}>
                <RotateCcw className="h-3.5 w-3.5" />
                重置
              </Button>
              <Button variant="primary" size="sm" onClick={() => void handleSaveConfig()} disabled={savingConfig}>
                {savingConfig ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
                保存配置
              </Button>
            </div>
          </div>
        )}

        {/* Section 1: 指挥官本体设定 */}
        <SectionCard
          title={
            <span className="inline-flex flex-wrap items-center gap-2">
              <span>指挥官本体设定</span>
              {boundAgent && (
                <StatusPill tone="neutral" className="font-mono">
                  {boundAgent.id}
                </StatusPill>
              )}
              {boundAgent && boundAgent.isSystem >= 1 && <StatusPill tone="warn">系统内置</StatusPill>}
              {isAgentDirty && <StatusPill tone="warn">有未保存更改</StatusPill>}
            </span>
          }
          description="绑定 CustomAgent 身份，控制指挥官自身运行时的默认引擎、模型与职责 Prompt（独立保存）"
          icon={<Bot className="h-4 w-4" />}
          iconTone="accent"
          actions={
            <Button
              variant="secondary"
              size="sm"
              onClick={() => navigate(boundAgent ? `/agents/${encodeURIComponent(boundAgent.id)}` : "/agents")}
            >
              前往完整协作者详情
              <ExternalLink className="h-3.5 w-3.5" />
            </Button>
          }
        >
          {!boundAgent || !agentDraft ? (
            <div className="rounded-lg border border-dashed border-line bg-base p-4 text-xs text-fg-4">
              未找到当前绑定的指挥官协作者（ID：{config.agentId || "system-commander"}
              ）。可点击右上角前往协作者管理确认。
            </div>
          ) : (
            <div className="space-y-4">
              {isSystemAgent && (
                <div className="flex items-start gap-2 rounded-lg border border-status-info-border/30 bg-status-info-bg/70 px-3 py-2 text-xs text-fg-3">
                  <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-status-info-fg" />
                  <span>
                    系统内置指挥官（<code className="font-mono text-fg">{boundAgent.id}</code>
                    ）的名称、描述与基础职责由系统维护，可自由调整运行时与模型。
                  </span>
                </div>
              )}

              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="commander-agent-name" className="block text-xs font-medium text-fg-2">
                      指挥官名称
                    </label>
                    {isSystemAgent && <span className="text-[11px] text-fg-5">系统维护 · 只读</span>}
                  </div>
                  <TextInput
                    id="commander-agent-name"
                    aria-label="指挥官名称"
                    value={agentDraft.name}
                    disabled={isSystemAgent}
                    readOnly={isSystemAgent}
                    onChange={(e) => {
                      if (isSystemAgent) return
                      setAgentDraft((prev) => (prev ? { ...prev, name: e.target.value } : prev))
                    }}
                    placeholder="例如：总指挥官"
                    className={clsx(isSystemAgent && "cursor-not-allowed bg-elevated/40 text-fg-4")}
                  />
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="commander-agent-description" className="block text-xs font-medium text-fg-2">
                      指挥官描述
                    </label>
                    {isSystemAgent && <span className="text-[11px] text-fg-5">系统维护 · 只读</span>}
                  </div>
                  <TextInput
                    id="commander-agent-description"
                    aria-label="指挥官描述"
                    value={agentDraft.description}
                    disabled={isSystemAgent}
                    readOnly={isSystemAgent}
                    onChange={(e) => {
                      if (isSystemAgent) return
                      setAgentDraft((prev) => (prev ? { ...prev, description: e.target.value } : prev))
                    }}
                    placeholder="一句话说明指挥官的职责定位"
                    className={clsx(isSystemAgent && "cursor-not-allowed bg-elevated/40 text-fg-4")}
                  />
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="commander-agent-runtime" className="block text-xs font-medium text-fg-2">
                    指挥官自身默认 Runtime
                  </label>
                  <SelectInput
                    id="commander-agent-runtime"
                    aria-label="指挥官自身默认 Runtime"
                    value={agentDraft.runtimeType}
                    onChange={(e) => setAgentDraft((prev) => (prev ? { ...prev, runtimeType: e.target.value } : prev))}
                  >
                    <option value="">自动（跟随系统默认）</option>
                    {runtimeOptions.map((rt) => (
                      <option key={rt.id} value={rt.id}>
                        {rt.label}
                      </option>
                    ))}
                  </SelectInput>
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="commander-agent-model" className="block text-xs font-medium text-fg-2">
                    默认模型（Model）
                  </label>
                  <TextInput
                    id="commander-agent-model"
                    aria-label="指挥官默认模型"
                    value={agentDraft.model}
                    onChange={(e) => setAgentDraft((prev) => (prev ? { ...prev, model: e.target.value } : prev))}
                    placeholder="留空跟随引擎默认，如 anthropic/claude-sonnet-4-6"
                    className="font-mono text-xs"
                  />
                </div>
              </div>

              {/* Expandable System Prompt */}
              <div className="rounded-lg border border-line bg-base/70 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-medium text-fg-2">职责 Prompt（System Prompt）</span>
                    <CountBadge count={`${agentDraft.systemPrompt.length} 字符`} />
                    {isSystemAgent && <StatusPill tone="neutral">只读</StatusPill>}
                  </div>
                  <Button variant="ghost" size="xs" onClick={() => setPromptExpanded((v) => !v)}>
                    {promptExpanded ? (
                      <>
                        <ChevronDown className="h-3.5 w-3.5" />
                        收起职责 Prompt
                      </>
                    ) : (
                      <>
                        <ChevronRight className="h-3.5 w-3.5" />
                        展开职责 Prompt
                      </>
                    )}
                  </Button>
                </div>

                {promptExpanded ? (
                  <div className="mt-2.5">
                    <TextAreaInput
                      aria-label="职责 Prompt"
                      rows={10}
                      value={agentDraft.systemPrompt}
                      disabled={isSystemAgent}
                      readOnly={isSystemAgent}
                      onChange={(e) => {
                        if (isSystemAgent) return
                        setAgentDraft((prev) => (prev ? { ...prev, systemPrompt: e.target.value } : prev))
                      }}
                      placeholder="输入指挥官的系统职责、派单规范与验收要求…"
                      className={clsx(
                        "font-mono text-xs",
                        isSystemAgent && "cursor-not-allowed bg-elevated/40 text-fg-4",
                      )}
                    />
                  </div>
                ) : (
                  <p className="mt-2 line-clamp-2 font-mono text-[11px] leading-relaxed text-fg-4">
                    {agentDraft.systemPrompt.trim() ||
                      (isSystemAgent
                        ? "系统内置基础职责由系统维护，点击右侧「展开职责 Prompt」可查看。"
                        : "暂未填写职责 Prompt，点击右侧「展开职责 Prompt」进行编辑。")}
                  </p>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line/70 pt-3">
                <span className="text-xs text-fg-4">
                  {isAgentDirty ? "本体设定存在未保存改动" : "本体设定已与服务端同步"}
                </span>
                <div className="flex items-center gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={handleResetAgent}
                    disabled={!isAgentDirty || savingAgent}
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    重置本体
                  </Button>
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() => void handleSaveAgent()}
                    disabled={!isAgentDirty || savingAgent || (!isSystemAgent && !agentDraft.name.trim())}
                  >
                    {savingAgent ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
                    保存本体设定
                  </Button>
                </div>
              </div>
            </div>
          )}
        </SectionCard>

        {/* Section 2: 子任务 5 级 Runtime 路由策略 */}
        <SectionCard
          title="子任务 5 级 Runtime 路由策略"
          description="按风险等级指定默认执行引擎，并配置节点异常或引擎熔断时的自动降级顺延序列"
          icon={<GitBranch className="h-4 w-4" />}
          iconTone="purple"
        >
          <div className="space-y-5">
            {/* 2A: byRiskLevel */}
            <div className="space-y-2.5">
              <div>
                <h3 className="text-xs font-semibold text-fg">按风险等级默认 Runtime（byRiskLevel）</h3>
                <p className="mt-0.5 text-[11px] text-fg-4">
                  子任务未显式指定引擎时，指挥官按任务风险等级自动选取对应默认
                  Runtime；选择「自动/跟随仓库默认」则交由目标仓库配置决定。
                </p>
              </div>
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                {RISK_LEVEL_ITEMS.map((item) => {
                  const selectId = `commander-risk-runtime-${item.key}`
                  return (
                    <div key={item.key} className="space-y-1.5 rounded-lg border border-line bg-base/70 p-3">
                      <div className="flex items-center justify-between gap-2">
                        <label htmlFor={selectId} className="text-xs font-medium text-fg">
                          {item.label}
                        </label>
                        {configDraft.byRiskLevel[item.key] ? (
                          <RuntimeBadge runtimeType={configDraft.byRiskLevel[item.key]} />
                        ) : (
                          <span className="text-[10px] text-fg-5">跟随默认</span>
                        )}
                      </div>
                      <p className="text-[11px] text-fg-4">{item.description}</p>
                      <SelectInput
                        id={selectId}
                        aria-label={`${item.key} 默认 Runtime`}
                        value={configDraft.byRiskLevel[item.key]}
                        onChange={(e) =>
                          setConfigDraft((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  byRiskLevel: {
                                    ...prev.byRiskLevel,
                                    [item.key]: e.target.value,
                                  },
                                }
                              : prev,
                          )
                        }
                      >
                        <option value="">自动 / 跟随仓库默认</option>
                        {runtimeOptions.map((rt) => (
                          <option key={rt.id} value={rt.id}>
                            {rt.label}
                          </option>
                        ))}
                      </SelectInput>
                    </div>
                  )
                })}
              </div>
            </div>

            {/* 2B: fallbackOrder */}
            <div className="space-y-2.5 border-t border-line/70 pt-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-xs font-semibold text-fg">健康感知 Fallback 优先级序列（fallbackOrder）</h3>
                  <p className="mt-0.5 text-[11px] text-fg-4">
                    首选 Runtime 在目标节点不可用或熔断时，按此顺序自动顺延兜底
                  </p>
                </div>
                {!isDefaultFallback && (
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() =>
                      setConfigDraft((prev) => (prev ? { ...prev, fallbackOrder: [...DEFAULT_FALLBACK_ORDER] } : prev))
                    }
                  >
                    <RotateCcw className="h-3 w-3" />
                    恢复默认顺序
                  </Button>
                )}
              </div>

              <ol aria-label="Fallback 优先级序列" className="space-y-2">
                {configDraft.fallbackOrder.map((runtimeId, index) => {
                  const displayName = getRuntimeDisplayName(runtimeId)
                  return (
                    <li
                      key={runtimeId}
                      data-testid={`fallback-item-${runtimeId}`}
                      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-base/80 px-3 py-2"
                    >
                      <div className="flex items-center gap-2.5">
                        <span className="inline-flex h-5 min-w-6 items-center justify-center rounded bg-elevated px-1.5 font-mono text-[11px] font-semibold text-fg-3">
                          #{index + 1}
                        </span>
                        <RuntimeBadge runtimeType={runtimeId} />
                        <span className="text-xs font-medium text-fg">{displayName}</span>
                        <span className="font-mono text-[11px] text-fg-5">{runtimeId}</span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <Button
                          variant="secondary"
                          size="xs"
                          aria-label={`上移 ${displayName}`}
                          disabled={index === 0}
                          onClick={() => moveFallbackItem(index, -1)}
                        >
                          <ArrowUp className="h-3 w-3" />
                          上移
                        </Button>
                        <Button
                          variant="secondary"
                          size="xs"
                          aria-label={`下移 ${displayName}`}
                          disabled={index === configDraft.fallbackOrder.length - 1}
                          onClick={() => moveFallbackItem(index, 1)}
                        >
                          <ArrowDown className="h-3 w-3" />
                          下移
                        </Button>
                      </div>
                    </li>
                  )
                })}
              </ol>
            </div>

            {/* 2C: maxConcurrencyPerNode */}
            <div className="border-t border-line/70 pt-4">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="min-w-0 flex-1">
                  <label htmlFor="commander-max-concurrency" className="text-xs font-semibold text-fg">
                    单节点最大并发数（maxConcurrencyPerNode）
                  </label>
                  <p className="mt-0.5 text-[11px] text-fg-4">
                    控制全量/批量画像探索与子任务在单个节点上的并发执行上限（范围 1–10，默认 4）
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <TextInput
                    id="commander-max-concurrency"
                    aria-label="单节点最大并发数"
                    type="number"
                    min={MIN_CONCURRENCY}
                    max={MAX_CONCURRENCY}
                    step={1}
                    value={configDraft.maxConcurrencyInput}
                    onChange={(e) =>
                      setConfigDraft((prev) => (prev ? { ...prev, maxConcurrencyInput: e.target.value } : prev))
                    }
                    onBlur={() =>
                      setConfigDraft((prev) =>
                        prev
                          ? {
                              ...prev,
                              maxConcurrencyInput: String(
                                parseClampedInt(
                                  prev.maxConcurrencyInput,
                                  DEFAULT_CONCURRENCY,
                                  MIN_CONCURRENCY,
                                  MAX_CONCURRENCY,
                                ),
                              ),
                            }
                          : prev,
                      )
                    }
                    className="w-24 text-center font-mono text-xs"
                  />
                  <span className="text-xs text-fg-4">并发/节点</span>
                </div>
              </div>
            </div>
          </div>
        </SectionCard>

        {/* Section 3: 治理与风控策略 */}
        <SectionCard
          title="治理与风控策略"
          description="约束子任务追问熔断上限、高风险审批闸门与全局不可逾越的红线清单"
          icon={<ShieldCheck className="h-4 w-4" />}
          iconTone="success"
        >
          <div className="space-y-5">
            {/* 3A: defaultMaxRounds */}
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="min-w-0 flex-1">
                <label htmlFor="commander-default-max-rounds" className="text-xs font-semibold text-fg">
                  默认熔断上限（defaultMaxRounds）
                </label>
                <p className="mt-0.5 text-[11px] text-fg-4">
                  子任务纠偏追问的最大轮次，达到上限后自动停止重试并升级人工审批（范围 1–10，默认 3）
                </p>
              </div>
              <div className="flex items-center gap-2">
                <TextInput
                  id="commander-default-max-rounds"
                  aria-label="默认熔断上限"
                  type="number"
                  min={MIN_ROUNDS}
                  max={MAX_ROUNDS}
                  step={1}
                  value={configDraft.defaultMaxRoundsInput}
                  onChange={(e) =>
                    setConfigDraft((prev) => (prev ? { ...prev, defaultMaxRoundsInput: e.target.value } : prev))
                  }
                  onBlur={() =>
                    setConfigDraft((prev) =>
                      prev
                        ? {
                            ...prev,
                            defaultMaxRoundsInput: String(
                              parseClampedInt(prev.defaultMaxRoundsInput, DEFAULT_ROUNDS, MIN_ROUNDS, MAX_ROUNDS),
                            ),
                          }
                        : prev,
                    )
                  }
                  className="w-24 text-center font-mono text-xs"
                />
                <span className="text-xs text-fg-4">轮</span>
              </div>
            </div>

            {/* 3B: requirePlanApprovalForL3 */}
            <div className="flex flex-wrap items-center justify-between gap-4 border-t border-line/70 pt-4">
              <div className="min-w-0 flex-1">
                <div className="text-xs font-semibold text-fg">L3 强制方案审批闸门（requirePlanApprovalForL3）</div>
                <p className="mt-0.5 text-[11px] text-fg-4">
                  开启后，涉及核心架构、数据库变更、鉴权安全等 L3 任务在派发代码修改前必须经人工签字确认
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={configDraft.requirePlanApprovalForL3}
                aria-label="L3 强制方案审批闸门"
                onClick={() =>
                  setConfigDraft((prev) =>
                    prev ? { ...prev, requirePlanApprovalForL3: !prev.requirePlanApprovalForL3 } : prev,
                  )
                }
                className={clsx(
                  "inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors",
                  configDraft.requirePlanApprovalForL3
                    ? "border-status-success-border/45 bg-status-success-bg text-status-success-fg hover:border-status-success-border"
                    : "border-strong bg-base text-fg-4 hover:bg-elevated hover:text-fg",
                )}
              >
                <span
                  className={clsx(
                    "relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors",
                    configDraft.requirePlanApprovalForL3 ? "bg-status-success-solid" : "bg-fg-6",
                  )}
                >
                  <span
                    className={clsx(
                      "inline-block h-3 w-3 transform rounded-full bg-surface-canvas transition-transform",
                      configDraft.requirePlanApprovalForL3 ? "translate-x-3.5" : "translate-x-0.5",
                    )}
                  />
                </span>
                <span>{configDraft.requirePlanApprovalForL3 ? "已开启" : "已关闭"}</span>
              </button>
            </div>

            {/* 3C: globalRedlines */}
            <div className="space-y-3 border-t border-line/70 pt-4">
              <div className="flex items-center gap-2">
                <h3 className="text-xs font-semibold text-fg">全局红线规则（globalRedlines）</h3>
                <CountBadge count={`${configDraft.globalRedlines.length} 条`} />
              </div>
              <p className="text-[11px] text-fg-4">
                注入到指挥官治理上下文的全局硬性约束，所有派单与审批评估都会遵循以下红线。
              </p>

              <div className="flex flex-wrap items-center gap-2">
                <TextInput
                  aria-label="新增全局红线规则"
                  value={newRedline}
                  onChange={(e) => setNewRedline(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault()
                      handleAddRedline()
                    }
                  }}
                  placeholder="输入一条全局红线规则，例如：禁止在周五 18:00 后合入生产分支"
                  className="min-w-60 flex-1 text-xs"
                />
                <Button variant="secondary" size="md" onClick={handleAddRedline} disabled={!newRedline.trim()}>
                  <Plus className="h-3.5 w-3.5" />
                  添加红线
                </Button>
              </div>

              {configDraft.globalRedlines.length === 0 ? (
                <div className="rounded-lg border border-dashed border-line bg-base/60 px-3.5 py-3 text-xs text-fg-4">
                  暂未配置全局红线规则，可在上方输入并点击「添加红线」。
                </div>
              ) : (
                <ul aria-label="全局红线规则列表" className="space-y-2">
                  {configDraft.globalRedlines.map((rule, idx) => (
                    <li
                      key={rule}
                      className="flex items-center justify-between gap-3 rounded-lg border border-line bg-base/80 px-3 py-2"
                    >
                      <div className="flex min-w-0 items-start gap-2 text-xs text-fg">
                        <span className="shrink-0 font-mono text-[11px] text-fg-5">{idx + 1}.</span>
                        <span className="break-words">{rule}</span>
                      </div>
                      <Button
                        variant="dangerGhost"
                        size="xs"
                        aria-label={`删除红线：${rule}`}
                        onClick={() => handleRemoveRedline(rule)}
                      >
                        <Trash2 className="h-3 w-3" />
                        删除
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </SectionCard>

        {/* Section 4: 管辖仓库范围 */}
        <SectionCard
          title="管辖仓库范围"
          description="限定指挥官可编排的仓库边界，严格匹配后端 CommanderRepoScope（all / include / exclude）策略"
          icon={<FolderGit2 className="h-4 w-4" />}
          iconTone="warn"
        >
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="text-xs font-semibold text-fg">范围模式（repoScope.mode）</div>
                <p className="mt-0.5 text-[11px] text-fg-4">
                  {configDraft.repoScopeMode === "all"
                    ? "指挥官默认管辖集群内所有已注册仓库。"
                    : configDraft.repoScopeMode === "include"
                      ? "仅管辖命中下方业务域（domains）或指定仓库键（repoKeys）的仓库。"
                      : "管辖全部仓库，但排除命中下方业务域（domains）或指定仓库键（repoKeys）的仓库。"}
                </p>
              </div>
              <SegmentedControl<RepoScopeMode>
                ariaLabel="仓库管辖模式"
                value={configDraft.repoScopeMode}
                onChange={(mode) => setConfigDraft((prev) => (prev ? { ...prev, repoScopeMode: mode } : prev))}
                options={[
                  { value: "all", label: "全部仓库（all）" },
                  { value: "include", label: "仅限指定（include）" },
                  { value: "exclude", label: "排除指定（exclude）" },
                ]}
              />
            </div>

            {configDraft.repoScopeMode !== "all" && (
              <div className="space-y-4 border-t border-line/70 pt-4">
                {configDraft.domains.length === 0 && configDraft.repoKeys.length === 0 && (
                  <div className="flex items-center gap-2 rounded-lg border border-status-warning-border/35 bg-status-warning-bg px-3 py-2 text-xs text-status-warning-fg">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-status-warning-fg" />
                    <span>当前未选择任何业务域或仓库键，请至少添加一项以使过滤规则生效。</span>
                  </div>
                )}

                {/* 按业务域过滤 (domains) */}
                <div className="space-y-2.5 rounded-lg border border-line bg-base/70 p-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="flex items-center gap-2">
                        <h3 className="text-xs font-semibold text-fg">按业务域过滤（domains）</h3>
                        <CountBadge count={`${configDraft.domains.length} 项`} />
                      </div>
                      <p className="mt-0.5 text-[11px] text-fg-4">
                        勾选舰队已有业务域（domainGroup），或手动输入自定义业务域名
                      </p>
                    </div>
                  </div>

                  {fleetDomains.length > 0 ? (
                    <div className="flex flex-wrap gap-2">
                      {fleetDomains.map(({ domain, count }) => {
                        const checked = configDraft.domains.includes(domain)
                        return (
                          <label
                            key={domain}
                            className={clsx(
                              "inline-flex cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs transition-colors",
                              checked
                                ? "border-selected/45 bg-brand-tint text-selected"
                                : "border-line bg-surface text-fg-3 hover:bg-elevated",
                            )}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleDomain(domain)}
                              className="h-3.5 w-3.5 rounded accent-action-primary"
                            />
                            <span>{formatDomainGroupLabel(domain)}</span>
                            <span className="font-mono text-[10px] text-fg-5">
                              {domain} · {count}
                            </span>
                          </label>
                        )
                      })}
                    </div>
                  ) : (
                    <p className="text-[11px] text-fg-5">当前舰队画像中暂无已登记的业务域，可在下方手动输入。</p>
                  )}

                  {customDomains.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {customDomains.map((domain) => (
                        <span
                          key={domain}
                          className="inline-flex items-center gap-1.5 rounded-md border border-selected/35 bg-brand-tint px-2 py-0.5 text-xs text-selected"
                        >
                          <span className="font-mono">{domain}</span>
                          <button
                            type="button"
                            onClick={() => toggleDomain(domain)}
                            className="text-[11px] text-fg-4 hover:text-danger"
                          >
                            移除
                          </button>
                        </span>
                      ))}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-2">
                    <TextInput
                      aria-label="手动输入业务域"
                      value={newDomain}
                      onChange={(e) => setNewDomain(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault()
                          handleAddManualDomain()
                        }
                      }}
                      placeholder="输入业务域名称，例如：platform"
                      className="min-w-48 flex-1 text-xs"
                    />
                    <Button variant="secondary" size="sm" onClick={handleAddManualDomain} disabled={!newDomain.trim()}>
                      <Plus className="h-3.5 w-3.5" />
                      添加业务域
                    </Button>
                  </div>
                </div>

                {/* 指定仓库键 (repoKeys) */}
                <div className="space-y-2.5 rounded-lg border border-line bg-base/70 p-3.5">
                  <div className="flex items-center gap-2">
                    <h3 className="text-xs font-semibold text-fg">指定仓库键（repoKeys）</h3>
                    <CountBadge count={`${configDraft.repoKeys.length} 项`} />
                  </div>
                  <p className="text-[11px] text-fg-4">
                    可勾选当前舰队仓库，或手动输入规范化仓库键（如{" "}
                    <code className="font-mono">github.com/org/repo</code>）
                  </p>

                  {fleetRepos.length > 0 && (
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      {fleetRepos.map((repo) => {
                        const checked = configDraft.repoKeys.includes(repo.repoKey)
                        return (
                          <label
                            key={repo.repoKey}
                            className={clsx(
                              "flex cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs transition-colors",
                              checked
                                ? "border-selected/45 bg-brand-tint text-selected"
                                : "border-line bg-surface text-fg-3 hover:bg-elevated",
                            )}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleRepoKey(repo.repoKey)}
                              className="h-3.5 w-3.5 shrink-0 rounded accent-action-primary"
                            />
                            <div className="min-w-0 flex-1">
                              <div className="truncate font-medium text-fg">{repo.displayName}</div>
                              <div className="truncate font-mono text-[10px] text-fg-5">{repo.repoKey}</div>
                            </div>
                          </label>
                        )
                      })}
                    </div>
                  )}

                  {customRepoKeys.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {customRepoKeys.map((repoKey) => (
                        <span
                          key={repoKey}
                          className="inline-flex items-center gap-1.5 rounded-md border border-selected/35 bg-brand-tint px-2 py-0.5 text-xs text-selected"
                        >
                          <span className="font-mono">{repoKey}</span>
                          <button
                            type="button"
                            onClick={() => toggleRepoKey(repoKey)}
                            className="text-[11px] text-fg-4 hover:text-danger"
                          >
                            移除
                          </button>
                        </span>
                      ))}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-2">
                    <TextInput
                      aria-label="手动输入仓库键"
                      value={newRepoKey}
                      onChange={(e) => setNewRepoKey(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault()
                          handleAddManualRepoKey()
                        }
                      }}
                      placeholder="输入仓库键，例如：github.com/acme/spark-core"
                      className="min-w-56 flex-1 font-mono text-xs"
                    />
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={handleAddManualRepoKey}
                      disabled={!newRepoKey.trim()}
                    >
                      <Plus className="h-3.5 w-3.5" />
                      添加仓库键
                    </Button>
                  </div>
                </div>
              </div>
            )}
          </div>
        </SectionCard>

        {/* Bottom Action Bar for CommanderConfig */}
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-surface px-4 py-3">
          <div className="text-xs text-fg-4">
            {isConfigDirty ? (
              <span className="font-medium text-status-warning-fg">
                有未保存更改（{configDirtySections.join("、")}），点击右侧「保存配置」生效
              </span>
            ) : (
              <span>路由策略、治理风控与管辖仓库范围已同步</span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <Button variant="secondary" size="md" onClick={handleResetConfig} disabled={!isConfigDirty || savingConfig}>
              <RotateCcw className="h-3.5 w-3.5" />
              重置
            </Button>
            <Button
              variant="primary"
              size="md"
              onClick={() => void handleSaveConfig()}
              disabled={!isConfigDirty || savingConfig}
            >
              {savingConfig ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
              保存配置
            </Button>
          </div>
        </div>
      </div>
    </div>
  )
}
