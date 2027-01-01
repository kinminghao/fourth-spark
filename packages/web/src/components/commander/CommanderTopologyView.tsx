import clsx from "clsx"
import { ArrowRight, ExternalLink, FolderGit2, GitFork, Network, Sparkles } from "lucide-react"
import { useMemo, useState } from "react"
import type { CommanderRepoProfile } from "../../lib/api-client"
import { useThemeStore } from "../../stores/theme-store"
import { MermaidBlock } from "../MermaidBlock"
import { Button, CountBadge, EmptyState, StatusPill } from "../ui"
import { formatDomainGroupLabel, PROFILE_STATUS_META } from "./commander-helpers"
import { buildFleetTopologyGraph, buildFleetTopologyMermaid, type FleetTopologyNode } from "./commander-topology"

export interface CommanderTopologyViewProps {
  profiles: readonly CommanderRepoProfile[]
  onSelectProfile: (profile: CommanderRepoProfile) => void
  onTriggerRefreshMissing?: () => void
}

export function CommanderTopologyView({
  profiles,
  onSelectProfile,
  onTriggerRefreshMissing,
}: CommanderTopologyViewProps) {
  const [includeExternal, setIncludeExternal] = useState(true)
  const theme = useThemeStore((s) => s.resolved)

  const profileByRepoKey = useMemo(() => {
    const map = new Map<string, CommanderRepoProfile>()
    for (const profile of profiles) {
      map.set(profile.repoKey, profile)
    }
    return map
  }, [profiles])

  const graph = useMemo(() => buildFleetTopologyGraph(profiles), [profiles])

  const nodeById = useMemo(() => {
    const map = new Map<string, FleetTopologyNode>()
    for (const node of graph.nodes) {
      map.set(node.id, node)
    }
    return map
  }, [graph.nodes])

  const visibleEdges = useMemo(
    () =>
      graph.edges.filter((edge) => {
        const fromNode = nodeById.get(edge.from)
        const toNode = nodeById.get(edge.to)
        if (!fromNode || !toNode) return false
        if (!includeExternal && (fromNode.kind === "external" || toNode.kind === "external")) {
          return false
        }
        return true
      }),
    [graph.edges, nodeById, includeExternal],
  )

  const mermaidCode = useMemo(
    () => buildFleetTopologyMermaid(graph, { includeExternal, theme }),
    [graph, includeExternal, theme],
  )

  const repoNodes = useMemo(() => graph.nodes.filter((n) => n.kind === "repo"), [graph.nodes])

  const degreeByNodeId = useMemo(() => {
    const map = new Map<string, { upstream: number; downstream: number }>()
    for (const edge of visibleEdges) {
      const fromStat = map.get(edge.from) ?? { upstream: 0, downstream: 0 }
      fromStat.downstream += 1
      map.set(edge.from, fromStat)

      const toStat = map.get(edge.to) ?? { upstream: 0, downstream: 0 }
      toStat.upstream += 1
      map.set(edge.to, toStat)
    }
    return map
  }, [visibleEdges])

  const handleSelectNode = (node: FleetTopologyNode) => {
    if (node.kind !== "repo" || !node.repoKey) return
    const profile = profileByRepoKey.get(node.repoKey)
    if (profile) {
      onSelectProfile(profile)
    }
  }

  const hasHiddenExternalOnly = !includeExternal && graph.edges.length > 0 && visibleEdges.length === 0

  return (
    <div className="space-y-4" data-testid="commander-topology-view">
      {/* Topology Summary & Controls */}
      <section className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-surface px-4 py-3">
        <div className="flex flex-wrap items-center gap-3 text-xs">
          <div className="flex items-center gap-1.5 text-fg-2">
            <FolderGit2 className="h-3.5 w-3.5 text-link" />
            <span>内部仓节点</span>
            <CountBadge count={repoNodes.length} />
          </div>
          <div className="h-3.5 w-px bg-line" />
          <div className="flex items-center gap-1.5 text-fg-2">
            <GitFork className="h-3.5 w-3.5 text-status-success-fg" />
            <span>跨仓依赖边</span>
            <CountBadge count={graph.internalEdgeCount} />
          </div>
          <div className="h-3.5 w-px bg-line" />
          <div className="flex items-center gap-1.5 text-fg-2">
            <ExternalLink className="h-3.5 w-3.5 text-fg-4" />
            <span>外部依赖</span>
            <CountBadge count={graph.externalNodeCount} />
          </div>
        </div>

        <label className="inline-flex cursor-pointer select-none items-center gap-2 text-xs text-fg-2">
          <input
            type="checkbox"
            checked={includeExternal}
            onChange={(e) => setIncludeExternal(e.target.checked)}
            className="h-3.5 w-3.5 rounded border-strong accent-action-primary"
          />
          <span>显示外部依赖</span>
        </label>
      </section>

      {/* Mermaid Graph Panel */}
      <section className="rounded-xl border border-line bg-surface p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Network className="h-4 w-4 text-link" />
            <h3 className="text-xs font-semibold text-fg">跨仓依赖拓扑图</h3>
            <span className="text-[11px] text-fg-4">流向约定：上游 → 下游</span>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-[10px] text-fg-4">
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-full bg-status-success-solid" />
              Ready
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-full bg-status-warning-solid" />
              Stale
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-full bg-text-muted" />
              Missing
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-full bg-status-error-solid" />
              Failed
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-full border border-dashed border-selected" />
              外部依赖
            </span>
          </div>
        </div>

        {mermaidCode ? (
          <MermaidBlock code={mermaidCode} />
        ) : (
          <div className="py-8" data-testid="topology-empty-state">
            <EmptyState
              icon={<Network className="h-7 w-7 text-fg-4" />}
              title={hasHiddenExternalOnly ? "当前筛选下没有内部跨仓依赖边" : "暂未提取到仓库间依赖关系"}
              description={
                hasHiddenExternalOnly
                  ? "目前仅检测到指向外部系统的依赖，可勾选「显示外部依赖」查看完整拓扑，或刷新画像补充仓间上下游关系。"
                  : "请点击工具栏「探索缺失仓」或「全量刷新」生成 L0 仓库画像，系统会自动解析上下游关系并绘制拓扑图。"
              }
              action={
                hasHiddenExternalOnly ? (
                  <Button variant="secondary" size="sm" onClick={() => setIncludeExternal(true)}>
                    显示外部依赖
                  </Button>
                ) : onTriggerRefreshMissing ? (
                  <Button variant="tint" size="sm" onClick={onTriggerRefreshMissing}>
                    <Sparkles className="h-3.5 w-3.5" />
                    探索缺失仓
                  </Button>
                ) : undefined
              }
            />
          </div>
        )}
      </section>

      {/* Interactive Edge Breakdown & Repo Quick-Select */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {/* Dependency Edge List */}
        <section className="rounded-xl border border-line bg-surface p-4" data-testid="topology-edges-panel">
          <div className="mb-3 flex items-center justify-between gap-2">
            <h3 className="text-xs font-semibold text-fg">依赖边明细</h3>
            <CountBadge count={visibleEdges.length} />
          </div>

          {visibleEdges.length === 0 ? (
            <p className="py-6 text-center text-xs text-fg-5">暂无可展示的依赖边</p>
          ) : (
            <ul className="space-y-1.5">
              {visibleEdges.map((edge) => {
                const fromNode = nodeById.get(edge.from)
                const toNode = nodeById.get(edge.to)
                if (!fromNode || !toNode) return null
                const isInternalEdge = fromNode.kind === "repo" && toNode.kind === "repo"

                return (
                  <li
                    key={`${edge.from}->${edge.to}`}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line/70 bg-base px-2.5 py-2 text-xs"
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      {fromNode.kind === "repo" ? (
                        <button
                          type="button"
                          onClick={() => handleSelectNode(fromNode)}
                          className="max-w-[180px] truncate rounded bg-brand-tint px-1.5 py-0.5 font-medium text-selected transition-colors hover:ring-1 hover:ring-selected/45"
                          title={`查看 ${fromNode.displayName} 画像`}
                        >
                          {fromNode.displayName}
                        </button>
                      ) : (
                        <span className="max-w-[180px] truncate rounded border border-dashed border-line-hard bg-elevated/60 px-1.5 py-0.5 text-fg-3">
                          {fromNode.displayName}
                        </span>
                      )}

                      <ArrowRight className="h-3.5 w-3.5 shrink-0 text-fg-5" />

                      {toNode.kind === "repo" ? (
                        <button
                          type="button"
                          onClick={() => handleSelectNode(toNode)}
                          className="max-w-[180px] truncate rounded bg-brand-tint px-1.5 py-0.5 font-medium text-selected transition-colors hover:ring-1 hover:ring-selected/45"
                          title={`查看 ${toNode.displayName} 画像`}
                        >
                          {toNode.displayName}
                        </button>
                      ) : (
                        <span className="max-w-[180px] truncate rounded border border-dashed border-line-hard bg-elevated/60 px-1.5 py-0.5 text-fg-3">
                          {toNode.displayName}
                        </span>
                      )}
                    </div>

                    <span
                      className={clsx(
                        "shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium",
                        isInternalEdge ? "bg-status-success-bg text-status-success-fg" : "bg-elevated text-fg-4",
                      )}
                    >
                      {isInternalEdge ? "跨仓" : "外部"}
                    </span>
                  </li>
                )
              })}
            </ul>
          )}
        </section>

        {/* Fleet Repo Nodes Quick-Select */}
        <section className="rounded-xl border border-line bg-surface p-4" data-testid="topology-nodes-panel">
          <div className="mb-3 flex items-center justify-between gap-2">
            <div>
              <h3 className="text-xs font-semibold text-fg">舰队仓库节点快选</h3>
              <p className="text-[11px] text-fg-4">点击任意仓库直达画像详情与人工治理抽屉</p>
            </div>
            <CountBadge count={repoNodes.length} />
          </div>

          {repoNodes.length === 0 ? (
            <p className="py-6 text-center text-xs text-fg-5">当前筛选下没有内部仓库节点</p>
          ) : (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {repoNodes.map((node) => {
                const statusMeta = node.status !== "external" ? PROFILE_STATUS_META[node.status] : null
                const degree = degreeByNodeId.get(node.id) ?? { upstream: 0, downstream: 0 }

                return (
                  <button
                    key={node.id}
                    type="button"
                    data-topology-node={node.repoKey ?? node.id}
                    onClick={() => handleSelectNode(node)}
                    className="flex flex-col items-start gap-1.5 rounded-lg border border-line bg-base p-2.5 text-left transition-colors hover:border-selected/50 hover:bg-elevated/40"
                  >
                    <div className="flex w-full items-center justify-between gap-2">
                      <span className="min-w-0 truncate text-xs font-semibold text-fg">{node.displayName}</span>
                      {statusMeta && <StatusPill tone={statusMeta.tone}>{statusMeta.shortLabel}</StatusPill>}
                    </div>
                    <div className="flex w-full items-center justify-between gap-2 text-[10px] text-fg-4">
                      <span className="truncate">{formatDomainGroupLabel(node.domainGroup)}</span>
                      <span className="shrink-0 font-mono">
                        上游 {degree.upstream} · 下游 {degree.downstream}
                      </span>
                    </div>
                  </button>
                )
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  )
}
