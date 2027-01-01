import clsx from "clsx"
import {
  Activity,
  AlertTriangle,
  Box,
  CheckCircle2,
  Clock,
  Cpu,
  Edit3,
  Gauge,
  KeyRound,
  Laptop,
  Loader2,
  Monitor,
  RefreshCw,
  Save,
  Server,
  ShieldAlert,
  Tag,
  Wifi,
  X,
  XCircle,
} from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { CommanderNodeSummary, RuntimeHealthEntry } from "../../lib/api-client"
import * as api from "../../lib/api-client"
import { useToastStore } from "../../stores/toast-store"
import { Button, EmptyState, RuntimeBadge, StatusPill, TextInput } from "../ui"
import {
  AUTH_STATUS_META,
  CANONICAL_RUNTIMES,
  formatCooldownRemaining,
  formatPlatformLabel,
  getRuntimeDisplayName,
  HEALTH_LEVEL_META,
  QUOTA_STATUS_META,
} from "./commander-helpers"

export interface CommanderNodesHealthSummary {
  nodeCount: number
  repoCount: number
  runningCount: number
  healthyRuntimes: number
  degradedRuntimes: number
  unavailableRuntimes: number
  unhealthyCount: number
}

export interface CommanderNodesPanelProps {
  onSummaryChange?: (summary: CommanderNodesHealthSummary) => void
}

function getOrderedRuntimeIds(node: CommanderNodeSummary): string[] {
  const ordered: string[] = [...CANONICAL_RUNTIMES]
  for (const key of Object.keys(node.runtimeHealth ?? {})) {
    if (!ordered.includes(key)) ordered.push(key)
  }
  return ordered
}

function resolveRuntimeEntry(node: CommanderNodeSummary, runtimeId: string): RuntimeHealthEntry {
  const existing = node.runtimeHealth?.[runtimeId]
  if (existing) return existing
  const enabled = node.runtimes.includes(runtimeId)
  return enabled
    ? {
        installed: true,
        enabled: true,
        health: "healthy",
        checkedAt: Date.now(),
      }
    : {
        installed: false,
        enabled: false,
        health: "unavailable",
        reason: "节点未上报该引擎状态",
        checkedAt: Date.now(),
      }
}

export function computeNodesHealthSummary(nodes: readonly CommanderNodeSummary[]): CommanderNodesHealthSummary {
  let repoCount = 0
  let runningCount = 0
  let healthyRuntimes = 0
  let degradedRuntimes = 0
  let unavailableRuntimes = 0

  for (const node of nodes) {
    repoCount += node.repoCount
    runningCount += node.runningCount
    for (const rtId of getOrderedRuntimeIds(node)) {
      const entry = resolveRuntimeEntry(node, rtId)
      if (entry.health === "healthy") healthyRuntimes += 1
      else if (entry.health === "degraded") degradedRuntimes += 1
      else unavailableRuntimes += 1
    }
  }

  return {
    nodeCount: nodes.length,
    repoCount,
    runningCount,
    healthyRuntimes,
    degradedRuntimes,
    unavailableRuntimes,
    unhealthyCount: degradedRuntimes + unavailableRuntimes,
  }
}

function parseTagsInput(raw: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of raw.split(/[,，]/)) {
    const trimmed = part.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

export function CommanderNodesPanel({ onSummaryChange }: CommanderNodesPanelProps) {
  const addToast = useToastStore((s) => s.addToast)

  const [nodes, setNodes] = useState<CommanderNodeSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [probingKey, setProbingKey] = useState<string | null>(null)
  const [nowMs, setNowMs] = useState(() => Date.now())

  // Local node inline edit state
  const [editingPeerId, setEditingPeerId] = useState<string | null>(null)
  const [tagsDraft, setTagsDraft] = useState("")
  const [descriptionDraft, setDescriptionDraft] = useState("")
  const [savingMeta, setSavingMeta] = useState(false)

  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const loadNodes = useCallback(
    async (manual = false) => {
      if (manual) setRefreshing(true)
      try {
        const res = await api.listCommanderNodes()
        if (!mountedRef.current) return
        const sorted = [...res.nodes].sort((a, b) => {
          if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1
          return a.peerName.localeCompare(b.peerName)
        })
        setNodes(sorted)
        setNowMs(Date.now())
        onSummaryChange?.(computeNodesHealthSummary(sorted))
      } catch (err) {
        if (manual) {
          addToast(err instanceof Error ? err.message : "加载集群节点失败", "error")
        }
      } finally {
        if (mountedRef.current) {
          setLoading(false)
          setRefreshing(false)
        }
      }
    },
    [addToast, onSummaryChange],
  )

  useEffect(() => {
    void loadNodes(false)
  }, [loadNodes])

  // Tick countdown clock only when at least one runtime has an active cooldown or quota reset timer
  const hasActiveCountdown = useMemo(() => {
    return nodes.some((node) =>
      Object.values(node.runtimeHealth ?? {}).some(
        (entry) =>
          (typeof entry.cooldownUntil === "number" && entry.cooldownUntil > nowMs) ||
          (typeof entry.quotaResetAt === "number" && entry.quotaResetAt > nowMs),
      ),
    )
  }, [nodes, nowMs])

  useEffect(() => {
    if (!hasActiveCountdown) return
    const timer = setInterval(() => {
      setNowMs(Date.now())
    }, 1_000)
    return () => clearInterval(timer)
  }, [hasActiveCountdown])

  const summary = useMemo(() => computeNodesHealthSummary(nodes), [nodes])

  const handleProbe = async (node: CommanderNodeSummary, runtimeType?: string) => {
    const key = runtimeType ? `${node.peerId}:${runtimeType}` : node.peerId
    if (probingKey) return
    setProbingKey(key)
    try {
      const result = await api.probeCommanderNode(node.peerId, runtimeType)
      if (!mountedRef.current) return
      setNodes((prev) => {
        const next = prev.map((n) => (n.peerId === node.peerId ? result.node : n))
        onSummaryChange?.(computeNodesHealthSummary(next))
        return next
      })
      setNowMs(Date.now())
      if (result.online) {
        addToast(
          runtimeType
            ? `已重新探测 ${node.peerName} 的 ${getRuntimeDisplayName(runtimeType)} 并重置熔断状态`
            : `已重新探测节点 ${node.peerName} 并解除运行时熔断`,
          "success",
        )
      } else {
        addToast(`节点 ${node.peerName} 当前离线或不可达`, "error")
      }
    } catch (err) {
      addToast(err instanceof Error ? err.message : "重新探测节点失败", "error")
    } finally {
      if (mountedRef.current) setProbingKey(null)
    }
  }

  const startEditingLocal = (node: CommanderNodeSummary) => {
    setEditingPeerId(node.peerId)
    setTagsDraft(node.tags.join(", "))
    setDescriptionDraft(node.description ?? "")
  }

  const cancelEditingLocal = () => {
    setEditingPeerId(null)
  }

  const handleSaveLocalMeta = async (node: CommanderNodeSummary) => {
    if (savingMeta) return
    setSavingMeta(true)
    try {
      const tags = parseTagsInput(tagsDraft)
      const description = descriptionDraft.trim()
      const updated = await api.updateCommanderNode(node.peerId, { tags, description })
      if (!mountedRef.current) return
      setNodes((prev) => {
        const next = prev.map((n) => (n.peerId === node.peerId ? updated : n))
        onSummaryChange?.(computeNodesHealthSummary(next))
        return next
      })
      setEditingPeerId(null)
      addToast("已保存本机节点标签与描述", "success")
    } catch (err) {
      addToast(err instanceof Error ? err.message : "保存本机节点信息失败", "error")
    } finally {
      if (mountedRef.current) setSavingMeta(false)
    }
  }

  if (loading) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <Loader2 className="h-5 w-5 animate-spin text-fg-4" />
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-base">
      <div className="mx-auto w-full max-w-6xl space-y-4 px-4 py-5">
        {/* Top Summary Header */}
        <section className="rounded-xl border border-line bg-surface p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-brand-tint text-selected">
                <Server className="h-4 w-4" />
              </div>
              <div>
                <h2 className="text-sm font-semibold text-fg">集群节点与运行时健康矩阵</h2>
                <p className="text-xs text-fg-4">
                  实时观测各节点的安装态、启用态、登录态、额度余量与运行健康态；未登录、额度耗尽或故障引擎自动不可用，支持手动重探刷新
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                <StatusPill tone="accent" icon={<Server className="h-3 w-3" />}>
                  {summary.nodeCount} 节点
                </StatusPill>
                <StatusPill tone="neutral" icon={<Box className="h-3 w-3" />}>
                  {summary.repoCount} 仓库
                </StatusPill>
                <StatusPill tone="success" icon={<CheckCircle2 className="h-3 w-3" />}>
                  健康 {summary.healthyRuntimes}
                </StatusPill>
                {summary.degradedRuntimes > 0 && (
                  <StatusPill tone="warn" icon={<AlertTriangle className="h-3 w-3" />}>
                    降级 {summary.degradedRuntimes}
                  </StatusPill>
                )}
                {summary.unavailableRuntimes > 0 && (
                  <StatusPill tone="danger" icon={<XCircle className="h-3 w-3" />}>
                    不可用 {summary.unavailableRuntimes}
                  </StatusPill>
                )}
              </div>

              <Button variant="secondary" size="sm" disabled={refreshing} onClick={() => void loadNodes(true)}>
                <RefreshCw className={clsx("h-3.5 w-3.5", refreshing && "animate-spin")} />
                刷新节点状态
              </Button>
            </div>
          </div>
        </section>

        {/* Node Cards */}
        {nodes.length === 0 ? (
          <div className="rounded-xl border border-line bg-surface py-12">
            <EmptyState
              icon={<Server className="h-7 w-7 text-fg-4" />}
              title="暂未获取到集群节点"
              description="请检查后端服务状态或点击右上角重新刷新。"
            />
          </div>
        ) : (
          <div className="space-y-4">
            {nodes.map((node) => {
              const runtimeIds = getOrderedRuntimeIds(node)
              const isProbingNode = probingKey === node.peerId
              const isEditingThis = editingPeerId === node.peerId
              const parsedPreviewTags = isEditingThis ? parseTagsInput(tagsDraft) : []
              const nodeUnhealthyCount = runtimeIds.reduce((count, rtId) => {
                const entry = resolveRuntimeEntry(node, rtId)
                return count + (entry.health === "healthy" ? 0 : 1)
              }, 0)

              return (
                <section
                  key={node.peerId}
                  data-node-card={node.peerId}
                  className="overflow-hidden rounded-xl border border-line bg-surface"
                >
                  {/* Node Card Header */}
                  <div className="border-b border-line/80 bg-elevated/30 px-4 py-3.5">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className={clsx(
                              "inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-mono text-[10px] font-semibold ring-1 ring-inset",
                              node.isLocal
                                ? "bg-status-info-bg text-status-info-fg ring-status-info-border/35"
                                : "bg-status-running-bg text-status-running-fg ring-status-running-border/35",
                            )}
                          >
                            {node.isLocal ? <Laptop className="h-3 w-3" /> : <Monitor className="h-3 w-3" />}
                            {node.isLocal ? "[LOCAL]" : "[PEER]"}
                          </span>
                          <h3 className="truncate text-sm font-semibold text-fg">{node.peerName}</h3>
                          <span className="font-mono text-[10px] text-fg-5">{node.peerId}</span>
                          {nodeUnhealthyCount > 0 && (
                            <StatusPill tone="warn" icon={<ShieldAlert className="h-3 w-3" />}>
                              {nodeUnhealthyCount} 引擎异常/未就绪
                            </StatusPill>
                          )}
                        </div>

                        {/* Metrics strip */}
                        <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-fg-3">
                          <span className="inline-flex items-center gap-1">
                            <Cpu className="h-3.5 w-3.5 text-fg-4" />
                            平台：{formatPlatformLabel(node.platform)}
                          </span>
                          <span className="inline-flex items-center gap-1 font-mono">
                            <Wifi className="h-3.5 w-3.5 text-fg-4" />
                            延迟：{node.latencyMs !== null ? `${node.latencyMs} ms` : "—"}
                          </span>
                          <span className="inline-flex items-center gap-1 font-mono">
                            <Activity className="h-3.5 w-3.5 text-fg-4" />
                            当前负载：{node.runningCount} 运行中
                          </span>
                          <span className="inline-flex items-center gap-1 font-mono">
                            <Box className="h-3.5 w-3.5 text-fg-4" />
                            仓库数：{node.repoCount}
                          </span>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        {node.isLocal && !isEditingThis && (
                          <Button variant="secondary" size="sm" onClick={() => startEditingLocal(node)}>
                            <Edit3 className="h-3.5 w-3.5" />
                            编辑标签与描述
                          </Button>
                        )}

                        <Button
                          variant="tint"
                          size="sm"
                          disabled={probingKey !== null}
                          onClick={() => void handleProbe(node)}
                        >
                          <RefreshCw className={clsx("h-3.5 w-3.5", isProbingNode && "animate-spin")} />
                          {isProbingNode ? "探测中…" : "重新探测 / 解除熔断"}
                        </Button>
                      </div>
                    </div>

                    {/* Tags & Description (Display or Local Inline Editor) */}
                    {isEditingThis ? (
                      <div className="mt-3 rounded-lg border border-selected/45 bg-base p-3">
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                          <div>
                            <label htmlFor={`node-tags-${node.peerId}`} className="text-[11px] font-medium text-fg-3">
                              节点能力标签（逗号分隔，如 macos, xcode, gpu）
                            </label>
                            <TextInput
                              id={`node-tags-${node.peerId}`}
                              value={tagsDraft}
                              onChange={(e) => setTagsDraft(e.target.value)}
                              placeholder="macos, xcode, docker"
                              className="mt-1 text-xs"
                            />
                            {parsedPreviewTags.length > 0 && (
                              <div className="mt-1.5 flex flex-wrap gap-1">
                                {parsedPreviewTags.map((t) => (
                                  <span
                                    key={t}
                                    className="rounded bg-brand-tint px-1.5 py-0.5 font-mono text-[10px] text-selected"
                                  >
                                    {t}
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>

                          <div>
                            <label htmlFor={`node-desc-${node.peerId}`} className="text-[11px] font-medium text-fg-3">
                              节点描述
                            </label>
                            <TextInput
                              id={`node-desc-${node.peerId}`}
                              value={descriptionDraft}
                              onChange={(e) => setDescriptionDraft(e.target.value)}
                              placeholder="描述该机器的硬件规格、环境或擅长任务"
                              className="mt-1 text-xs"
                            />
                          </div>
                        </div>

                        <div className="mt-3 flex items-center justify-end gap-2">
                          <Button variant="ghost" size="xs" disabled={savingMeta} onClick={cancelEditingLocal}>
                            <X className="h-3.5 w-3.5" />
                            取消
                          </Button>
                          <Button
                            variant="primary"
                            size="xs"
                            disabled={savingMeta}
                            onClick={() => void handleSaveLocalMeta(node)}
                          >
                            {savingMeta ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Save className="h-3.5 w-3.5" />
                            )}
                            {savingMeta ? "保存中…" : "保存本机信息"}
                          </Button>
                        </div>
                      </div>
                    ) : (
                      (node.tags.length > 0 || node.description) && (
                        <div className="mt-2.5 flex flex-wrap items-center gap-2 text-xs text-fg-3">
                          {node.tags.length > 0 && (
                            <div className="flex flex-wrap items-center gap-1">
                              <Tag className="h-3 w-3 text-fg-5" />
                              {node.tags.map((tag) => (
                                <span
                                  key={tag}
                                  className="rounded border border-line bg-base px-1.5 py-0.5 font-mono text-[10px] text-fg-2"
                                >
                                  {tag}
                                </span>
                              ))}
                            </div>
                          )}
                          {node.description && <span className="text-fg-4">{node.description}</span>}
                        </div>
                      )
                    )}
                  </div>

                  {/* 4-Runtime 3D Health Matrix */}
                  <div className="p-4">
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                      {runtimeIds.map((rtId) => {
                        const entry = resolveRuntimeEntry(node, rtId)
                        const healthMeta = HEALTH_LEVEL_META[entry.health]
                        const cooldownText = formatCooldownRemaining(entry.cooldownUntil, nowMs)
                        const quotaResetText = formatCooldownRemaining(entry.quotaResetAt, nowMs)
                        const isProbingRt = probingKey === `${node.peerId}:${rtId}`
                        const needsRecovery = entry.health !== "healthy" || Boolean(cooldownText)
                        const authMeta = entry.authStatus ? AUTH_STATUS_META[entry.authStatus] : null
                        const quotaMeta = entry.quotaStatus ? QUOTA_STATUS_META[entry.quotaStatus] : null
                        const quotaPercent =
                          typeof entry.quotaMinRemainingPercent === "number"
                            ? Math.min(100, Math.max(0, Math.round(entry.quotaMinRemainingPercent)))
                            : null
                        const hasQuotaPercent = quotaPercent !== null

                        return (
                          <div
                            key={rtId}
                            data-runtime-health={`${node.peerId}:${rtId}`}
                            className={clsx(
                              "flex flex-col rounded-xl border p-3 transition-colors",
                              entry.health === "healthy"
                                ? "border-status-success-border/35 bg-status-success-bg/50"
                                : entry.health === "degraded"
                                  ? "border-status-warning-border/40 bg-status-warning-bg/60"
                                  : "border-status-error-border/40 bg-status-error-bg/60",
                            )}
                          >
                            {/* Runtime title + health pill */}
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex min-w-0 items-center gap-1.5">
                                <RuntimeBadge runtimeType={rtId} />
                              </div>
                              <StatusPill tone={healthMeta.tone}>{healthMeta.label}</StatusPill>
                            </div>

                            {/* Version */}
                            <div className="mt-2 truncate font-mono text-[11px] text-fg-4" title={entry.version}>
                              {entry.version ? `版本：${entry.version}` : "版本：未上报"}
                            </div>

                            {/* Installed / Enabled / Health grid */}
                            <dl className="mt-2.5 grid grid-cols-3 gap-1.5 rounded-lg border border-line/70 bg-base/80 p-2 text-center text-[10px]">
                              <div>
                                <dt className="text-fg-5">安装</dt>
                                <dd
                                  className={clsx(
                                    "mt-0.5 font-medium",
                                    entry.installed ? "text-status-success-fg" : "text-fg-5",
                                  )}
                                >
                                  {entry.installed ? "已安装" : "未安装"}
                                </dd>
                              </div>
                              <div>
                                <dt className="text-fg-5">启用</dt>
                                <dd
                                  className={clsx(
                                    "mt-0.5 font-medium",
                                    entry.enabled ? "text-status-success-fg" : "text-fg-5",
                                  )}
                                >
                                  {entry.enabled ? "已启用" : "已停用"}
                                </dd>
                              </div>
                              <div>
                                <dt className="text-fg-5">健康态</dt>
                                <dd
                                  className={clsx(
                                    "mt-0.5 font-medium",
                                    entry.health === "healthy"
                                      ? "text-status-success-fg"
                                      : entry.health === "degraded"
                                        ? "text-status-warning-fg"
                                        : "text-status-error-fg",
                                  )}
                                >
                                  {healthMeta.label}
                                </dd>
                              </div>
                            </dl>

                            {/* Deep probe dimensions: Auth & Quota (when installed & enabled and reported) */}
                            {entry.installed && entry.enabled && (authMeta || quotaMeta || hasQuotaPercent) && (
                              <div className="mt-2 space-y-1.5 rounded-lg border border-line/70 bg-base/70 px-2.5 py-2 text-[10px]">
                                {authMeta && (
                                  <div className="flex items-center justify-between gap-1.5">
                                    <span className="inline-flex items-center gap-1 text-fg-5">
                                      <KeyRound className="h-3 w-3 shrink-0" />
                                      登录态
                                    </span>
                                    <span className={clsx("truncate font-medium", authMeta.className)}>
                                      {authMeta.label}
                                      {entry.authMethod ? ` · ${entry.authMethod}` : ""}
                                    </span>
                                  </div>
                                )}

                                {(quotaMeta || hasQuotaPercent) && (
                                  <div className="space-y-1">
                                    <div className="flex items-center justify-between gap-1.5">
                                      <span className="inline-flex items-center gap-1 text-fg-5">
                                        <Gauge className="h-3 w-3 shrink-0" />
                                        额度余量
                                      </span>
                                      <span
                                        className={clsx(
                                          "font-mono font-medium tabular-nums",
                                          quotaMeta?.className ?? "text-fg-3",
                                        )}
                                      >
                                        {quotaPercent !== null
                                          ? `剩余 ${quotaPercent}%`
                                          : (quotaMeta?.label ?? "未检测")}
                                      </span>
                                    </div>
                                    {quotaPercent !== null && (
                                      <div className="h-1.5 overflow-hidden rounded-full bg-elevated">
                                        <div
                                          className={clsx(
                                            "h-full rounded-full transition-all",
                                            quotaPercent <= 0
                                              ? "bg-status-error-solid"
                                              : quotaPercent <= 10
                                                ? "bg-status-warning-solid"
                                                : "bg-status-success-solid",
                                          )}
                                          style={{ width: `${quotaPercent}%` }}
                                        />
                                      </div>
                                    )}
                                    {entry.quotaSummary && (
                                      <div className="truncate text-[10px] text-fg-4" title={entry.quotaSummary}>
                                        {entry.quotaSummary}
                                      </div>
                                    )}
                                    {quotaResetText && (
                                      <div className="inline-flex items-center gap-1 font-mono text-[10px] text-fg-4">
                                        <Clock className="h-2.5 w-2.5 shrink-0" />
                                        额度重置：{quotaResetText}
                                      </div>
                                    )}
                                  </div>
                                )}
                              </div>
                            )}

                            {/* Reason */}
                            {entry.reason && (
                              <div className="mt-2.5 flex items-start gap-1.5 rounded-md bg-base/80 px-2 py-1.5 text-[11px] leading-snug text-fg-3">
                                <AlertTriangle
                                  className={clsx(
                                    "mt-0.5 h-3 w-3 shrink-0",
                                    entry.health === "degraded" ? "text-status-warning-fg" : "text-status-error-fg",
                                  )}
                                />
                                <span className="break-words">{entry.reason}</span>
                              </div>
                            )}

                            {/* Cooldown countdown */}
                            {cooldownText && (
                              <div className="mt-2 inline-flex items-center gap-1 rounded-md border border-status-warning-border/35 bg-status-warning-bg px-2 py-1 font-mono text-[10px] font-medium text-status-warning-fg">
                                <Clock className="h-3 w-3 shrink-0" />
                                熔断冷却倒计时：{cooldownText}
                              </div>
                            )}

                            {/* Per-runtime recovery action */}
                            {needsRecovery && (
                              <div className="mt-auto pt-2.5">
                                <button
                                  type="button"
                                  disabled={probingKey !== null}
                                  onClick={() => void handleProbe(node, rtId)}
                                  className="inline-flex w-full items-center justify-center gap-1 rounded-lg border border-strong bg-base px-2 py-1 text-[11px] font-medium text-fg-2 transition-colors hover:border-focus hover:text-link disabled:opacity-50"
                                >
                                  <RefreshCw className={clsx("h-3 w-3", isProbingRt && "animate-spin")} />
                                  {isProbingRt ? "探测中…" : cooldownText ? "解除熔断并重探" : "重探该引擎"}
                                </button>
                              </div>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  </div>
                </section>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
