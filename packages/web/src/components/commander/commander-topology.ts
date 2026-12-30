import type { CommanderRepoProfile, CommanderRepoProfileStatus } from "../../lib/api-client"
import { DEFAULT_DOMAIN_GROUP, formatDomainGroupLabel } from "./commander-helpers"

export type FleetTopologyNodeKind = "repo" | "external"

export interface FleetTopologyNode {
  id: string
  kind: FleetTopologyNodeKind
  repoKey: string | null
  displayName: string
  domainGroup: string
  status: CommanderRepoProfileStatus | "external"
}

export interface FleetTopologyEdge {
  from: string
  to: string
  direction: "upstream" | "downstream"
  label?: string
}

export interface FleetTopologyGraph {
  nodes: FleetTopologyNode[]
  edges: FleetTopologyEdge[]
  internalEdgeCount: number
  externalNodeCount: number
}

export interface FleetTopologyMermaidOptions {
  includeExternal?: boolean
}

function normalizeRefKey(raw: string): string {
  let s = raw.trim()
  if (!s) return ""
  s = s.replace(/^[a-z]+:\/\//i, "")
  if (/^git@[^:]+:/i.test(s)) {
    s = s.replace(/^git@/i, "").replace(":", "/")
  }
  s = s.replace(/\.git$/i, "").replace(/\/+$/, "")
  return s.toLowerCase()
}

function extractBasename(raw: string | null | undefined): string {
  if (!raw) return ""
  const norm = normalizeRefKey(raw)
  if (!norm) return ""
  const parts = norm.split("/").filter(Boolean)
  return parts[parts.length - 1] ?? ""
}

function addUniqueNode(map: Map<string, FleetTopologyNode[]>, key: string, node: FleetTopologyNode): void {
  if (!key) return
  const list = map.get(key)
  if (!list) {
    map.set(key, [node])
    return
  }
  if (!list.some((item) => item.id === node.id)) {
    list.push(node)
  }
}

export function sanitizeMermaidLabel(raw: string): string {
  return raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(/"/g, "'")
    .replace(/</g, "‹")
    .replace(/>/g, "›")
    .replace(/`/g, "'")
    .replace(/\\/g, "/")
    .replace(/\|/g, "/")
    .replace(/\s{2,}/g, " ")
    .trim()
}

/**
 * Builds a deduplicated, self-loop-free directed dependency graph for the fleet.
 * Edge direction convention: upstream --> downstream.
 * - If A declares upstream B: edge is B --> A (direction: "upstream")
 * - If A declares downstream C: edge is A --> C (direction: "downstream")
 */
export function buildFleetTopologyGraph(profiles: readonly CommanderRepoProfile[]): FleetTopologyGraph {
  const internalNodes: FleetTopologyNode[] = []
  const seenRepoKeys = new Set<string>()
  const nodeByRepoKey = new Map<string, FleetTopologyNode>()

  const byRepoKey = new Map<string, FleetTopologyNode>()
  const byGitUrl = new Map<string, FleetTopologyNode>()
  const byDisplayName = new Map<string, FleetTopologyNode>()
  const byOwnerRepo = new Map<string, FleetTopologyNode[]>()
  const byBasename = new Map<string, FleetTopologyNode[]>()

  for (const profile of profiles) {
    if (seenRepoKeys.has(profile.repoKey)) continue
    seenRepoKeys.add(profile.repoKey)

    const node: FleetTopologyNode = {
      id: `r${internalNodes.length}`,
      kind: "repo",
      repoKey: profile.repoKey,
      displayName: profile.displayName.trim() || profile.repoKey,
      domainGroup: profile.domainGroup?.trim() || DEFAULT_DOMAIN_GROUP,
      status: profile.status,
    }
    internalNodes.push(node)
    nodeByRepoKey.set(profile.repoKey, node)

    const rawRepoKeyLower = profile.repoKey.trim().toLowerCase()
    const normRepoKey = normalizeRefKey(profile.repoKey)
    if (rawRepoKeyLower && !byRepoKey.has(rawRepoKeyLower)) byRepoKey.set(rawRepoKeyLower, node)
    if (normRepoKey && !byRepoKey.has(normRepoKey)) byRepoKey.set(normRepoKey, node)

    const normGitUrl = profile.gitUrl ? normalizeRefKey(profile.gitUrl) : ""
    if (normGitUrl && !byGitUrl.has(normGitUrl)) byGitUrl.set(normGitUrl, node)

    const displayLower = node.displayName.toLowerCase()
    if (displayLower && !byDisplayName.has(displayLower)) byDisplayName.set(displayLower, node)

    const keySegments = normRepoKey.split("/").filter(Boolean)
    if (keySegments.length >= 2) {
      addUniqueNode(byOwnerRepo, `${keySegments[keySegments.length - 2]}/${keySegments[keySegments.length - 1]}`, node)
    }

    addUniqueNode(byBasename, extractBasename(profile.repoKey), node)
    addUniqueNode(byBasename, extractBasename(node.displayName), node)
    addUniqueNode(byBasename, extractBasename(profile.gitUrl), node)
  }

  const resolveInternal = (rawRef: string): FleetTopologyNode | null => {
    const trimmed = rawRef.trim()
    if (!trimmed) return null
    const lower = trimmed.toLowerCase()
    const norm = normalizeRefKey(trimmed)

    const exactRepo = byRepoKey.get(lower) ?? byRepoKey.get(norm)
    if (exactRepo) return exactRepo

    const exactDisplay = byDisplayName.get(lower)
    if (exactDisplay) return exactDisplay

    const exactGit = byGitUrl.get(norm)
    if (exactGit) return exactGit

    if (norm.includes("/")) {
      const segs = norm.split("/").filter(Boolean)
      if (segs.length >= 2) {
        const ownerRepoMatch = byOwnerRepo.get(`${segs[segs.length - 2]}/${segs[segs.length - 1]}`)
        if (ownerRepoMatch && ownerRepoMatch.length === 1) {
          return ownerRepoMatch[0] ?? null
        }
      }
    }

    const directBase = byBasename.get(norm)
    if (directBase && directBase.length === 1) {
      return directBase[0] ?? null
    }

    const refBase = extractBasename(trimmed)
    if (refBase) {
      const baseMatches = byBasename.get(refBase)
      if (baseMatches && baseMatches.length === 1) {
        return baseMatches[0] ?? null
      }
    }

    return null
  }

  const externalNodes: FleetTopologyNode[] = []
  const externalByKey = new Map<string, FleetTopologyNode>()

  const getOrCreateExternal = (rawRef: string): FleetTopologyNode | null => {
    const trimmed = rawRef.trim()
    if (!trimmed) return null
    const key = trimmed.toLowerCase()
    const existing = externalByKey.get(key)
    if (existing) return existing

    const extNode: FleetTopologyNode = {
      id: `ext${externalNodes.length}`,
      kind: "external",
      repoKey: null,
      displayName: trimmed,
      domainGroup: "external",
      status: "external",
    }
    externalNodes.push(extNode)
    externalByKey.set(key, extNode)
    return extNode
  }

  const edges: FleetTopologyEdge[] = []
  const seenEdgeKeys = new Set<string>()
  const internalNodeIds = new Set(internalNodes.map((n) => n.id))

  const pushEdge = (from: string, to: string, direction: "upstream" | "downstream", label?: string) => {
    // Prevent self-loops
    if (!from || !to || from === to) return
    const edgeKey = `${from}->${to}`
    // Deduplicate identical directed edges (including bidirectional upstream/downstream declarations)
    if (seenEdgeKeys.has(edgeKey)) return
    seenEdgeKeys.add(edgeKey)
    edges.push(label ? { from, to, direction, label } : { from, to, direction })
  }

  for (const profile of profiles) {
    const selfNode = nodeByRepoKey.get(profile.repoKey)
    if (!selfNode) continue
    const relations = profile.structuredData?.relations
    if (!relations) continue

    for (const rawUp of relations.upstream ?? []) {
      const target = resolveInternal(rawUp) ?? getOrCreateExternal(rawUp)
      if (!target) continue
      pushEdge(target.id, selfNode.id, "upstream")
    }

    for (const rawDown of relations.downstream ?? []) {
      const target = resolveInternal(rawDown) ?? getOrCreateExternal(rawDown)
      if (!target) continue
      pushEdge(selfNode.id, target.id, "downstream")
    }
  }

  let internalEdgeCount = 0
  for (const edge of edges) {
    if (internalNodeIds.has(edge.from) && internalNodeIds.has(edge.to)) {
      internalEdgeCount += 1
    }
  }

  return {
    nodes: [...internalNodes, ...externalNodes],
    edges,
    internalEdgeCount,
    externalNodeCount: externalNodes.length,
  }
}

/**
 * Generates valid Mermaid `flowchart LR` source for the given fleet topology graph.
 * Returns empty string if there are no visible edges under the current options.
 */
export function buildFleetTopologyMermaid(graph: FleetTopologyGraph, options?: FleetTopologyMermaidOptions): string {
  const includeExternal = options?.includeExternal ?? true
  const nodeById = new Map<string, FleetTopologyNode>()
  for (const node of graph.nodes) {
    nodeById.set(node.id, node)
  }

  const visibleEdges = graph.edges.filter((edge) => {
    const fromNode = nodeById.get(edge.from)
    const toNode = nodeById.get(edge.to)
    if (!fromNode || !toNode) return false
    if (!includeExternal && (fromNode.kind === "external" || toNode.kind === "external")) {
      return false
    }
    return true
  })

  if (visibleEdges.length === 0) {
    return ""
  }

  const activeNodeIds = new Set<string>()
  for (const edge of visibleEdges) {
    activeNodeIds.add(edge.from)
    activeNodeIds.add(edge.to)
  }

  const activeRepoNodes: FleetTopologyNode[] = []
  const activeExternalNodes: FleetTopologyNode[] = []
  for (const node of graph.nodes) {
    if (!activeNodeIds.has(node.id)) continue
    if (node.kind === "repo") activeRepoNodes.push(node)
    else if (includeExternal) activeExternalNodes.push(node)
  }

  // Group internal nodes by domainGroup
  const domainGroups = new Map<string, FleetTopologyNode[]>()
  for (const node of activeRepoNodes) {
    const group = node.domainGroup || DEFAULT_DOMAIN_GROUP
    const list = domainGroups.get(group) ?? []
    list.push(node)
    domainGroups.set(group, list)
  }

  const sortedDomains = [...domainGroups.entries()].sort(([a], [b]) => {
    if (a === DEFAULT_DOMAIN_GROUP && b !== DEFAULT_DOMAIN_GROUP) return 1
    if (b === DEFAULT_DOMAIN_GROUP && a !== DEFAULT_DOMAIN_GROUP) return -1
    return a.localeCompare(b)
  })

  const lines: string[] = ["flowchart LR"]

  sortedDomains.forEach(([domain, nodes], idx) => {
    const title = sanitizeMermaidLabel(formatDomainGroupLabel(domain)) || "domain"
    lines.push(`  subgraph sg${idx}["${title}"]`)
    for (const node of nodes) {
      const label = sanitizeMermaidLabel(node.displayName) || node.id
      lines.push(`    ${node.id}["${label}"]`)
    }
    lines.push("  end")
  })

  if (includeExternal && activeExternalNodes.length > 0) {
    lines.push('  subgraph sgExt["外部依赖"]')
    for (const node of activeExternalNodes) {
      const label = sanitizeMermaidLabel(node.displayName) || node.id
      lines.push(`    ${node.id}(["${label}"])`)
    }
    lines.push("  end")
  }

  for (const edge of visibleEdges) {
    const label = edge.label ? sanitizeMermaidLabel(edge.label) : ""
    if (label) {
      lines.push(`  ${edge.from} -->|"${label}"| ${edge.to}`)
    } else {
      lines.push(`  ${edge.from} --> ${edge.to}`)
    }
  }

  lines.push("  classDef ready fill:#0f2e24,stroke:#10b981,stroke-width:1.5px,color:#d1fae5")
  lines.push("  classDef stale fill:#33260b,stroke:#f59e0b,stroke-width:1.5px,color:#fef3c7")
  lines.push("  classDef empty fill:#1e293b,stroke:#64748b,stroke-width:1.5px,color:#e2e8f0")
  lines.push("  classDef failed fill:#3b1116,stroke:#ef4444,stroke-width:1.5px,color:#fee2e2")
  lines.push("  classDef refreshing fill:#172554,stroke:#3b82f6,stroke-width:1.5px,color:#dbeafe")
  lines.push("  classDef external fill:#1f2430,stroke:#94a3b8,stroke-width:1.5px,stroke-dasharray:4 4,color:#cbd5e1")

  const statusBuckets: Record<FleetTopologyNode["status"], string[]> = {
    ready: [],
    stale: [],
    empty: [],
    failed: [],
    refreshing: [],
    external: [],
  }

  for (const node of [...activeRepoNodes, ...activeExternalNodes]) {
    statusBuckets[node.status].push(node.id)
  }

  for (const [status, ids] of Object.entries(statusBuckets)) {
    if (ids.length > 0) {
      lines.push(`  class ${ids.join(",")} ${status}`)
    }
  }

  return lines.join("\n")
}
