import { and, asc, desc, eq, inArray, isNull, or, sql } from "drizzle-orm"
import { Hono } from "hono"
import type { ContentfulStatusCode } from "hono/utils/http-status"
import { z } from "zod"
import { type RuntimeCatalogResponse, runtimeDiscovery } from "../core/runtime-discovery"
import { db } from "../db/index"
import { fillDerivedSessionTitles } from "../db/query"
import { customAgents, type RuntimeHealthEntry, sessions as sessionsTable } from "../db/schema"
import { DEFAULT_COMMANDER_CONFIG_ID, getCommanderConfig, updateCommanderConfig } from "../lib/commander-config-service"
import { type CommanderProfileExplorer, commanderProfileExplorer } from "../lib/commander-profile-explorer"
import {
  deleteRepoProfile,
  getRepoProfile,
  importRepoProfiles,
  listRepoProfiles,
  updateHumanProfile,
} from "../lib/commander-repo-profile-service"
import {
  type ApprovalStatus,
  COMMANDER_WORKSPACE_ID,
  CommanderError,
  createCommanderApproval,
  decideCommanderApproval,
  ensureCommanderWorkspace,
  getCommanderAgentWorkspaceDir,
  getCommanderApproval,
  listCommanderApprovals,
} from "../lib/commander-service"
import { checkLocalRepoProfilesStaleness } from "../lib/commander-stale-detector"
import { type ClusterNodeInfo, listClusterNodes, listDelegations } from "../lib/delegation-service"
import { getLocalPeerIdentity, updateLocalPeerIdentity } from "../lib/peers/identity"
import { type PeerRow, peerManager } from "../lib/peers/peer-manager"
import type { PeerInfo } from "../lib/peers/types"
import { runtimeManager } from "../lib/process-manager"
import { runtimeDeepProbe } from "../lib/runtime-deep-probe"
import { LOCAL_NODE_KEY, type NodeHealthSource, runtimeHealthTracker } from "../lib/runtime-health"
import { launchSession, SessionLaunchError } from "../lib/session-launcher"
import { COMMANDER_AGENT_ID } from "../lib/system-agents"
import { parseBody } from "../lib/validation"
import { validateFiles } from "./sessions/schemas"

const VALID_APPROVAL_STATUSES = new Set<ApprovalStatus>(["pending", "approved", "rejected", "cancelled"])

const CreateCommanderSessionBody = z.object({
  message: z.string().min(1),
  title: z.string().max(160).optional(),
  customAgentId: z.string().optional(),
  runtimeType: z.enum(["opencode", "claude-code", "antigravity", "codex"]).optional(),
  model: z.string().optional(),
  variant: z.string().optional(),
  files: z
    .array(
      z.object({
        mime: z.string(),
        url: z.string(),
        filename: z.string().optional(),
      }),
    )
    .optional(),
  configOptions: z
    .array(
      z.object({
        configId: z.string().min(1),
        value: z.string(),
      }),
    )
    .optional(),
})

const CreateApprovalBody = z.object({
  sessionId: z.string().min(1),
  repoId: z.string().optional(),
  gateType: z.enum(["plan", "escalation", "merge", "external"]),
  riskLevel: z.enum(["L0", "L1", "L2", "L3"]).optional(),
  title: z.string().min(1).max(200),
  summary: z.string().min(1).max(4000),
  evidence: z.array(z.string().max(400)).max(20).optional(),
  risks: z.array(z.string().max(400)).max(15).optional(),
  options: z.array(z.string().max(120)).max(6).optional(),
  relatedDelegationIds: z.array(z.string()).max(20).optional(),
  relatedPrUrl: z.string().max(500).nullable().optional(),
})

const DecideApprovalBody = z.object({
  decision: z.enum(["approved", "rejected", "cancelled"]),
  note: z.string().max(2000).optional(),
  selectedOption: z.string().max(200).optional(),
})

const ProfileStructuredSchema = z.object({
  positioning: z
    .object({
      summary: z.string().max(1000).optional(),
      ownership: z.string().max(300).optional(),
      stage: z.string().max(100).optional(),
    })
    .optional(),
  capabilities: z.array(z.string().max(300)).max(50).optional(),
  nonGoals: z.array(z.string().max(300)).max(50).optional(),
  techStack: z.array(z.string().max(120)).max(50).optional(),
  envConstraints: z.array(z.string().max(300)).max(50).optional(),
  relations: z
    .object({
      upstream: z.array(z.string().max(200)).max(50).optional(),
      downstream: z.array(z.string().max(200)).max(50).optional(),
      protocols: z.array(z.string().max(200)).max(50).optional(),
    })
    .optional(),
  verifyCommands: z
    .object({
      build: z.string().max(500).optional(),
      test: z.string().max(500).optional(),
      lint: z.string().max(500).optional(),
      sources: z.array(z.string().max(300)).max(20).optional(),
    })
    .optional(),
  redlines: z
    .object({
      highRiskPaths: z.array(z.string().max(300)).max(50).optional(),
      collaborationRules: z.array(z.string().max(500)).max(50).optional(),
    })
    .optional(),
})

const UpdateCommanderConfigBody = z.object({
  agentId: z.string().min(1).max(120).nullable().optional(),
  repoScope: z
    .object({
      mode: z.enum(["all", "include", "exclude"]).optional(),
      repoKeys: z.array(z.string().min(1).max(300)).max(500).optional(),
      domains: z.array(z.string().min(1).max(120)).max(100).optional(),
    })
    .optional(),
  routingPolicy: z
    .object({
      byRiskLevel: z
        .object({
          L0: z.string().max(120).nullable().optional(),
          L1: z.string().max(120).nullable().optional(),
          L2: z.string().max(120).nullable().optional(),
          L3: z.string().max(120).nullable().optional(),
        })
        .optional(),
      fallbackOrder: z.array(z.string().min(1).max(60)).min(1).max(16).optional(),
      maxConcurrencyPerNode: z.number().int().min(1).max(64).optional(),
    })
    .optional(),
  governancePolicy: z
    .object({
      defaultMaxRounds: z.number().int().min(1).max(20).optional(),
      requirePlanApprovalForL3: z.boolean().optional(),
      globalRedlines: z.array(z.string().min(1).max(500)).max(50).optional(),
    })
    .optional(),
  updatedByPeerId: z.string().max(120).nullable().optional(),
})

const UpdateRepoProfileBody = z.object({
  displayName: z.string().min(1).max(200).optional(),
  domainGroup: z.string().min(1).max(120).optional(),
  summaryOneLiner: z.string().max(1000).nullable().optional(),
  humanNotes: z.string().max(20_000).optional(),
  pinnedFields: z.array(z.string().min(1).max(120)).max(50).optional(),
  profileMarkdown: z.string().max(100_000).nullable().optional(),
  structuredData: ProfileStructuredSchema.nullable().optional(),
  updatedByPeerId: z.string().max(120).nullable().optional(),
})

const ImportRepoProfileItemSchema = z
  .object({
    repoKey: z.string().min(1).max(300).optional(),
    repoId: z.string().min(1).max(200).optional(),
    peerId: z.string().max(120).nullable().optional(),
    displayName: z.string().min(1).max(200).optional(),
    gitUrl: z.string().max(500).nullable().optional(),
    domainGroup: z.string().min(1).max(120).optional(),
    summaryOneLiner: z.string().max(1000).nullable().optional(),
    structuredData: ProfileStructuredSchema.nullable().optional(),
    profileMarkdown: z.string().max(100_000).nullable().optional(),
    humanNotes: z.string().max(20_000).optional(),
    pinnedFields: z.array(z.string().min(1).max(120)).max(50).optional(),
    status: z.enum(["empty", "refreshing", "ready", "stale", "failed"]).optional(),
    analyzedCommitSha: z.string().max(100).nullable().optional(),
    analyzedBranch: z.string().max(200).nullable().optional(),
    analyzedPeerId: z.string().max(120).nullable().optional(),
    analyzedAt: z.number().int().nullable().optional(),
  })
  .refine((item) => Boolean(item.repoKey || item.gitUrl || item.repoId), {
    message: "Each profile item must specify repoKey, gitUrl, or repoId",
  })

const ImportRepoProfilesBody = z.union([
  z.object({
    items: z.array(ImportRepoProfileItemSchema).min(1).max(500),
    updatedByPeerId: z.string().max(120).nullable().optional(),
  }),
  z.array(ImportRepoProfileItemSchema).min(1).max(500),
])

const UpdateCommanderNodeBody = z.object({
  tags: z.array(z.string().max(40)).max(20).optional(),
  description: z.string().max(300).optional(),
})

const ProbeCommanderNodeBody = z.object({
  runtimeType: z.string().min(1).max(60).optional(),
})

const RefreshRepoProfilesBody = z.object({
  mode: z.enum(["single", "missing", "stale", "all"]).optional(),
  repo: z.string().min(1).max(300).optional(),
  force: z.boolean().optional(),
})

export interface CommanderNodeSummary {
  peerId: string
  peerName: string
  isLocal: boolean
  platform: string
  tags: string[]
  description: string
  runningCount: number
  repoCount: number
  latencyMs: number | null
  runtimes: string[]
  runtimeHealth: Record<string, RuntimeHealthEntry>
}

function toCommanderNodeSummary(node: ClusterNodeInfo): CommanderNodeSummary {
  return {
    peerId: node.peerId,
    peerName: node.peerName,
    isLocal: node.isLocal,
    platform: node.platform,
    tags: node.tags,
    description: node.description,
    runningCount: node.runningCount,
    repoCount: node.repoCount,
    latencyMs: node.latencyMs,
    runtimes: node.runtimes,
    runtimeHealth: node.runtimeHealth,
  }
}

export const COMMANDER_SESSIONS_LIMIT = 200

export function sortCommanderSessionRows<
  T extends { pinnedAt?: number | null; timeUpdated?: number | null; timeCreated?: number | null },
>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => {
    const pa = typeof a.pinnedAt === "number" ? a.pinnedAt : undefined
    const pb = typeof b.pinnedAt === "number" ? b.pinnedAt : undefined
    if (pa && !pb) return -1
    if (!pa && pb) return 1
    if (pa && pb) return pb - pa
    const ta = a.timeUpdated ?? a.timeCreated ?? 0
    const tb = b.timeUpdated ?? b.timeCreated ?? 0
    return tb - ta
  })
}

async function listCommanderSessionRows(limit = COMMANDER_SESSIONS_LIMIT) {
  const commanderAgents = await db
    .select({ id: customAgents.id, name: customAgents.name })
    .from(customAgents)
    .where(eq(customAgents.role, "commander"))
  const commanderAgentIds = commanderAgents.map((a) => a.id)
  const agentNameMap = new Map(commanderAgents.map((a) => [a.id, a.name]))

  const scopeClause =
    commanderAgentIds.length > 0
      ? or(eq(sessionsTable.repoId, COMMANDER_WORKSPACE_ID), inArray(sessionsTable.customAgentId, commanderAgentIds))
      : eq(sessionsTable.repoId, COMMANDER_WORKSPACE_ID)

  const whereClause = and(
    scopeClause,
    isNull(sessionsTable.parentId),
    sql`${sessionsTable.title} NOT LIKE '[internal]%'`,
  )

  const rows = await db
    .select({
      id: sessionsTable.id,
      repoId: sessionsTable.repoId,
      customAgentId: sessionsTable.customAgentId,
      title: sessionsTable.title,
      agent: sessionsTable.agent,
      runtimeType: sessionsTable.runtimeType,
      cost: sessionsTable.cost,
      completedAt: sessionsTable.completedAt,
      pinnedAt: sessionsTable.pinnedAt,
      timeCreated: sessionsTable.timeCreated,
      timeUpdated: sessionsTable.timeUpdated,
    })
    .from(sessionsTable)
    .where(whereClause)
    .orderBy(sql`${sessionsTable.pinnedAt} DESC NULLS LAST`, desc(sessionsTable.timeUpdated))
    .limit(limit)

  const titled = rows
    .filter((r) => !r.title?.startsWith("[internal]"))
    .map((r) => ({
      ...r,
      title: r.title ?? "",
    }))
  await fillDerivedSessionTitles(titled)

  const repoIdsForStatus = new Set<string>([COMMANDER_WORKSPACE_ID])
  for (const row of titled) {
    if (row.repoId) repoIdsForStatus.add(row.repoId)
  }

  const liveStatuses = new Map<string, string>()
  for (const repoId of repoIdsForStatus) {
    for (const client of runtimeManager.listClients(repoId)) {
      try {
        const map = await client.getSessionStatus()
        for (const [sid, st] of Object.entries(map)) {
          if (!st?.type) continue
          const prev = liveStatuses.get(sid)
          if (st.type === "busy" || st.type === "retry" || !prev || (prev === "idle" && st.type === "error")) {
            liveStatuses.set(sid, st.type)
          }
        }
      } catch {
        // ignore runtime status failures
      }
    }
  }

  return sortCommanderSessionRows(
    titled.map((s) => ({
      id: s.id,
      repoId: s.repoId ?? COMMANDER_WORKSPACE_ID,
      customAgentId: s.customAgentId ?? null,
      customAgentName: s.customAgentId ? (agentNameMap.get(s.customAgentId) ?? null) : null,
      title: s.title,
      agent: s.agent ?? null,
      runtimeType: s.runtimeType,
      cost: s.cost,
      status: liveStatuses.get(s.id) ?? "idle",
      completedAt: s.completedAt ?? null,
      pinnedAt: s.pinnedAt ?? null,
      timeCreated: s.timeCreated,
      timeUpdated: s.timeUpdated,
    })),
  )
}

export interface CommanderRouteDeps {
  getCommanderConfig?: typeof getCommanderConfig
  updateCommanderConfig?: typeof updateCommanderConfig
  listRepoProfiles?: typeof listRepoProfiles
  getRepoProfile?: typeof getRepoProfile
  updateHumanProfile?: typeof updateHumanProfile
  importRepoProfiles?: typeof importRepoProfiles
  deleteRepoProfile?: typeof deleteRepoProfile
  checkLocalRepoProfilesStaleness?: typeof checkLocalRepoProfilesStaleness
  profileExplorer?: Pick<CommanderProfileExplorer, "startRefresh" | "getRefreshJob" | "listRefreshJobs">
  listClusterNodes?: typeof listClusterNodes
  getLocalPeerIdentity?: typeof getLocalPeerIdentity
  updateLocalPeerIdentity?: typeof updateLocalPeerIdentity
  refreshLocalRuntimeCatalog?: () => Promise<RuntimeCatalogResponse>
  refreshLocalDeepHealth?: (catalog: RuntimeCatalogResponse, runtimeType?: string) => Promise<unknown>
  resetNodeHealth?: (peerId: string, runtimeType?: string) => void
  buildLocalRuntimeHealth?: (
    catalog: RuntimeCatalogResponse,
    localPeerId?: string,
  ) => Record<string, RuntimeHealthEntry>
  resolveNodeRuntimeHealth?: (node: NodeHealthSource) => Record<string, RuntimeHealthEntry>
  getPeerRow?: (peerId: string) => Promise<PeerRow | null>
  pingPeer?: (peer: PeerRow, options?: { refresh?: boolean; runtimeType?: string }) => Promise<boolean>
  toPeerInfo?: (peer: PeerRow) => PeerInfo
  broadcastPeerChange?: (reason: string) => void
}

export function createCommanderRoutes(deps: CommanderRouteDeps = {}): Hono {
  const routes = new Hono()
  const configService = {
    getCommanderConfig: deps.getCommanderConfig ?? getCommanderConfig,
    updateCommanderConfig: deps.updateCommanderConfig ?? updateCommanderConfig,
  }
  const profileService = {
    listRepoProfiles: deps.listRepoProfiles ?? listRepoProfiles,
    getRepoProfile: deps.getRepoProfile ?? getRepoProfile,
    updateHumanProfile: deps.updateHumanProfile ?? updateHumanProfile,
    importRepoProfiles: deps.importRepoProfiles ?? importRepoProfiles,
    deleteRepoProfile: deps.deleteRepoProfile ?? deleteRepoProfile,
    checkLocalRepoProfilesStaleness: deps.checkLocalRepoProfilesStaleness ?? checkLocalRepoProfilesStaleness,
  }
  const profileExplorer = deps.profileExplorer ?? commanderProfileExplorer
  const nodeService = {
    listClusterNodes: deps.listClusterNodes ?? listClusterNodes,
    getLocalPeerIdentity: deps.getLocalPeerIdentity ?? getLocalPeerIdentity,
    updateLocalPeerIdentity: deps.updateLocalPeerIdentity ?? updateLocalPeerIdentity,
    refreshLocalRuntimeCatalog:
      deps.refreshLocalRuntimeCatalog ?? (() => runtimeDiscovery.getCatalog({ refresh: true })),
    refreshLocalDeepHealth:
      deps.refreshLocalDeepHealth ??
      ((catalog: RuntimeCatalogResponse, runtimeType?: string) =>
        runtimeDeepProbe.refresh({ catalog, runtimeType, forceRefresh: true })),
    resetNodeHealth:
      deps.resetNodeHealth ??
      ((peerId: string, runtimeType?: string) => runtimeHealthTracker.resetNodeHealth(peerId, runtimeType)),
    buildLocalRuntimeHealth:
      deps.buildLocalRuntimeHealth ??
      ((catalog: RuntimeCatalogResponse, localPeerId?: string) =>
        runtimeHealthTracker.buildLocalRuntimeHealth(catalog, localPeerId)),
    resolveNodeRuntimeHealth:
      deps.resolveNodeRuntimeHealth ??
      ((node: NodeHealthSource) => runtimeHealthTracker.resolveNodeRuntimeHealth(node)),
    getPeerRow: deps.getPeerRow ?? ((peerId: string) => peerManager.getPeerRow(peerId)),
    pingPeer:
      deps.pingPeer ??
      ((peer: PeerRow, options?: { refresh?: boolean; runtimeType?: string }) => peerManager.pingPeer(peer, options)),
    toPeerInfo: deps.toPeerInfo ?? ((peer: PeerRow) => peerManager.toPeerInfo(peer)),
    broadcastPeerChange:
      deps.broadcastPeerChange ??
      ((reason: string) => peerManager.broadcastChange({ type: "peers.changed", reason, ts: Date.now() })),
  }

  routes.get("/bootstrap", async (c) => {
    const workspace = await ensureCommanderWorkspace()

    const [commanders, sessions, pendingApprovals, clusterNodes] = await Promise.all([
      db
        .select()
        .from(customAgents)
        .where(eq(customAgents.role, "commander"))
        .orderBy(asc(customAgents.sortOrder), asc(customAgents.createdAt)),
      listCommanderSessionRows(COMMANDER_SESSIONS_LIMIT),
      listCommanderApprovals({ status: "pending", limit: 50 }),
      listClusterNodes().catch(() => []),
    ])

    const defaultCommander = commanders.find((a) => a.id === COMMANDER_AGENT_ID) ?? commanders[0] ?? null
    const totalRepos = clusterNodes.reduce((sum, n) => sum + n.repoCount, 0)

    return c.json({
      workspace: {
        id: workspace.id,
        name: workspace.name,
        localPath: workspace.localPath,
        runtimeType: workspace.runtimeType ?? "opencode",
        running: runtimeManager.isRunning(workspace.id),
        runningRuntimes: runtimeManager.listRunningRuntimes(workspace.id),
      },
      commanders: commanders.map((agent) => ({
        ...agent,
        workspacePath: getCommanderAgentWorkspaceDir(agent.id),
      })),
      defaultCommanderId: defaultCommander?.id ?? COMMANDER_AGENT_ID,
      sessions,
      pendingApprovals,
      pendingApprovalsCount: pendingApprovals.length,
      clusterSummary: {
        nodeCount: clusterNodes.length,
        repoCount: totalRepos,
        nodes: clusterNodes.map((n) => ({
          peerId: n.peerId,
          peerName: n.peerName,
          isLocal: n.isLocal,
          platform: n.platform,
          tags: n.tags,
          runningCount: n.runningCount,
          repoCount: n.repoCount,
          runtimes: n.runtimes,
          runtimeHealth: n.runtimeHealth,
        })),
      },
    })
  })

  routes.get("/sessions", async (c) => {
    await ensureCommanderWorkspace()
    const sessions = await listCommanderSessionRows(COMMANDER_SESSIONS_LIMIT)
    return c.json({ sessions })
  })

  routes.post("/sessions", async (c) => {
    const [body, err] = await parseBody(c, CreateCommanderSessionBody)
    if (err) return err

    await ensureCommanderWorkspace()

    let files = []
    try {
      files = validateFiles(body.files)
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : "Invalid files" }, 400)
    }

    const targetAgentId = body.customAgentId?.trim() || COMMANDER_AGENT_ID
    const [targetAgent] = await db
      .select({ id: customAgents.id })
      .from(customAgents)
      .where(eq(customAgents.id, targetAgentId))
      .limit(1)
    if (!targetAgent) {
      return c.json({ error: `未找到指定的指挥官 Agent (${targetAgentId})` }, 404)
    }
    try {
      const launched = await launchSession({
        repoId: COMMANDER_WORKSPACE_ID,
        message: body.message,
        title: body.title,
        customAgentId: targetAgent.id,
        runtimeType: body.runtimeType,
        model: body.model,
        variant: body.variant,
        files,
        configOptions: body.configOptions,
      })

      return c.json(
        {
          ...launched.session,
          repoId: COMMANDER_WORKSPACE_ID,
          agent: launched.agent,
          customAgentId: launched.customAgentId,
          runtimeType: launched.runtimeType,
          runtimeSessionId: launched.runtimeSessionId,
        },
        201,
      )
    } catch (e) {
      if (e instanceof SessionLaunchError) {
        return c.json({ error: e.message }, e.status as ContentfulStatusCode)
      }
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 500)
    }
  })

  routes.get("/approvals", async (c) => {
    const rawStatus = c.req.query("status")?.trim()
    const status =
      rawStatus && VALID_APPROVAL_STATUSES.has(rawStatus as ApprovalStatus) ? (rawStatus as ApprovalStatus) : undefined
    const sessionId = c.req.query("sessionId")?.trim() || undefined
    const items = await listCommanderApprovals({ status, sessionId, limit: 100 })
    return c.json({ items })
  })

  routes.get("/approvals/:id", async (c) => {
    const item = await getCommanderApproval(c.req.param("id"))
    if (!item) return c.json({ error: "Approval not found" }, 404)
    return c.json(item)
  })

  routes.post("/approvals", async (c) => {
    const [body, err] = await parseBody(c, CreateApprovalBody)
    if (err) return err

    try {
      const created = await createCommanderApproval(body)
      return c.json(created, 201)
    } catch (e) {
      if (e instanceof CommanderError) {
        return c.json({ error: e.message }, e.status as ContentfulStatusCode)
      }
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 500)
    }
  })

  routes.post("/approvals/:id/decide", async (c) => {
    const id = c.req.param("id")
    const [body, err] = await parseBody(c, DecideApprovalBody)
    if (err) return err

    try {
      const result = await decideCommanderApproval(id, body)
      return c.json(result)
    } catch (e) {
      if (e instanceof CommanderError) {
        return c.json({ error: e.message }, e.status as ContentfulStatusCode)
      }
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 500)
    }
  })

  routes.get("/delegations", async (c) => {
    const sessionId = c.req.query("sessionId")?.trim() || undefined
    const refresh = c.req.query("refresh") !== "false"
    const items = await listDelegations({ parentSessionId: sessionId, refresh, limit: 80 })
    return c.json({ items })
  })

  // ---------------------------------------------------------------------------
  // Commander Cluster Node Diagnostics & Controls
  // ---------------------------------------------------------------------------

  routes.get("/nodes", async (c) => {
    const nodes = await nodeService.listClusterNodes()
    return c.json({
      nodes: nodes.map(toCommanderNodeSummary),
    })
  })

  routes.post("/nodes/:peerId/probe", async (c) => {
    const rawPeerId = c.req.param("peerId")?.trim()
    if (!rawPeerId) {
      return c.json({ error: "Missing peerId" }, 400)
    }

    let runtimeType: string | undefined
    const contentLength = c.req.header("content-length")
    const contentType = c.req.header("content-type") ?? ""
    if (contentType.includes("application/json") && contentLength !== "0") {
      const rawJson = await c.req.json().catch(() => null)
      if (rawJson !== null && rawJson !== undefined) {
        const parsed = ProbeCommanderNodeBody.safeParse(rawJson)
        if (!parsed.success) {
          return c.json({ error: "Invalid request body" }, 400)
        }
        runtimeType = parsed.data.runtimeType
      }
    }

    const self = await nodeService.getLocalPeerIdentity()
    const isLocal = rawPeerId === "local" || rawPeerId === "self" || rawPeerId === self.peerId

    if (isLocal) {
      nodeService.resetNodeHealth(LOCAL_NODE_KEY, runtimeType)
      nodeService.resetNodeHealth(self.peerId, runtimeType)

      const catalog = await nodeService.refreshLocalRuntimeCatalog()
      await nodeService.refreshLocalDeepHealth(catalog, runtimeType).catch(() => undefined)
      const clusterNodes = await nodeService.listClusterNodes().catch(() => [] as ClusterNodeInfo[])
      const foundLocal = clusterNodes.find((n) => n.isLocal)
      const refreshedHealth = nodeService.buildLocalRuntimeHealth(catalog, self.peerId)
      const refreshedRuntimes = catalog.runtimes.filter((r) => r.installed && r.enabled).map((r) => r.id)

      const node: CommanderNodeSummary = foundLocal
        ? {
            ...toCommanderNodeSummary(foundLocal),
            runtimes: refreshedRuntimes,
            runtimeHealth: refreshedHealth,
          }
        : {
            peerId: self.peerId,
            peerName: self.peerName,
            isLocal: true,
            platform: self.platform,
            tags: self.tags,
            description: self.description,
            runningCount: 0,
            repoCount: 0,
            latencyMs: 0,
            runtimes: refreshedRuntimes,
            runtimeHealth: refreshedHealth,
          }

      return c.json({ ok: true, online: true, node })
    }

    const peer = await nodeService.getPeerRow(rawPeerId)
    if (!peer) {
      return c.json({ error: `Node not found: ${rawPeerId}` }, 404)
    }

    nodeService.resetNodeHealth(peer.id, runtimeType)
    const online = await nodeService.pingPeer(peer, { refresh: true, runtimeType })
    const refreshedPeer = (await nodeService.getPeerRow(rawPeerId)) ?? peer
    const info = nodeService.toPeerInfo(refreshedPeer)
    const runtimes = info.capabilities?.runtimes ?? []
    const runtimeHealth = nodeService.resolveNodeRuntimeHealth({
      peerId: refreshedPeer.id,
      isLocal: false,
      runtimes,
      runtimeHealth: info.capabilities?.runtimeHealth,
    })

    const node: CommanderNodeSummary = {
      peerId: refreshedPeer.id,
      peerName: info.name,
      isLocal: false,
      platform: info.capabilities?.platform ?? "unknown",
      tags: info.capabilities?.tags ?? [],
      description: info.capabilities?.description ?? "",
      runningCount: info.runningCount,
      repoCount: info.repoCount,
      latencyMs: info.latencyMs,
      runtimes,
      runtimeHealth,
    }

    return c.json({ ok: online, online, node })
  })

  routes.patch("/nodes/:peerId", async (c) => {
    const rawPeerId = c.req.param("peerId")?.trim()
    if (!rawPeerId) {
      return c.json({ error: "Missing peerId" }, 400)
    }

    const [body, err] = await parseBody(c, UpdateCommanderNodeBody)
    if (err) return err

    const self = await nodeService.getLocalPeerIdentity()
    const isLocal = rawPeerId === "local" || rawPeerId === "self" || rawPeerId === self.peerId

    if (!isLocal) {
      const peer = await nodeService.getPeerRow(rawPeerId)
      if (!peer) {
        return c.json({ error: `Node not found: ${rawPeerId}` }, 404)
      }
      return c.json({ error: "仅支持更新本机节点的 tags 与 description" }, 400)
    }

    const updatedSelf = await nodeService.updateLocalPeerIdentity({
      tags: body.tags,
      description: body.description,
    })
    nodeService.broadcastPeerChange("self_updated")

    const clusterNodes = await nodeService.listClusterNodes().catch(() => [] as ClusterNodeInfo[])
    const foundLocal = clusterNodes.find((n) => n.isLocal)

    const node: CommanderNodeSummary = foundLocal
      ? {
          ...toCommanderNodeSummary(foundLocal),
          tags: updatedSelf.tags,
          description: updatedSelf.description,
        }
      : {
          peerId: updatedSelf.peerId,
          peerName: updatedSelf.peerName,
          isLocal: true,
          platform: updatedSelf.platform,
          tags: updatedSelf.tags,
          description: updatedSelf.description,
          runningCount: 0,
          repoCount: 0,
          latencyMs: 0,
          runtimes: updatedSelf.runtimes,
          runtimeHealth: nodeService.resolveNodeRuntimeHealth({
            peerId: updatedSelf.peerId,
            isLocal: true,
            runtimes: updatedSelf.runtimes,
            runtimeHealth: updatedSelf.runtimeHealth,
          }),
        }

    return c.json(node)
  })

  // ---------------------------------------------------------------------------
  // Commander Config
  // ---------------------------------------------------------------------------

  routes.get("/config", async (c) => {
    const id = c.req.query("id")?.trim() || DEFAULT_COMMANDER_CONFIG_ID
    const config = await configService.getCommanderConfig(id)
    return c.json(config)
  })

  routes.put("/config", async (c) => {
    const id = c.req.query("id")?.trim() || DEFAULT_COMMANDER_CONFIG_ID
    const [body, err] = await parseBody(c, UpdateCommanderConfigBody)
    if (err) return err

    try {
      const updated = await configService.updateCommanderConfig(body, id)
      return c.json(updated)
    } catch (e) {
      if (e instanceof CommanderError) {
        return c.json({ error: e.message }, e.status as ContentfulStatusCode)
      }
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 500)
    }
  })

  // ---------------------------------------------------------------------------
  // Commander Repo Profiles
  // ---------------------------------------------------------------------------

  routes.get("/profiles", async (c) => {
    const query = c.req.query("query")?.trim() || undefined
    const domain = c.req.query("domain")?.trim() || undefined
    const envTag = c.req.query("envTag")?.trim() || undefined
    const peer = c.req.query("peer")?.trim() || undefined
    const status = c.req.query("status")?.trim() || undefined

    const items = await profileService.listRepoProfiles({ query, domain, envTag, peer, status })
    return c.json({ items, total: items.length })
  })

  routes.post("/profiles/import", async (c) => {
    const [body, err] = await parseBody(c, ImportRepoProfilesBody)
    if (err) return err

    try {
      const items = Array.isArray(body) ? body : body.items
      const updatedByPeerId = Array.isArray(body) ? undefined : body.updatedByPeerId
      const result = await profileService.importRepoProfiles(items, { updatedByPeerId })
      return c.json(result)
    } catch (e) {
      if (e instanceof CommanderError) {
        return c.json({ error: e.message }, e.status as ContentfulStatusCode)
      }
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 500)
    }
  })

  routes.post("/profiles/check-stale", async (c) => {
    try {
      const result = await profileService.checkLocalRepoProfilesStaleness()
      return c.json(result)
    } catch (e) {
      if (e instanceof CommanderError) {
        return c.json({ error: e.message }, e.status as ContentfulStatusCode)
      }
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 500)
    }
  })

  routes.post("/profiles/refresh", async (c) => {
    let payload: z.infer<typeof RefreshRepoProfilesBody> = {}
    const rawText = await c.req.text().catch(() => "")
    if (rawText.trim().length > 0) {
      let parsedJson: unknown
      try {
        parsedJson = JSON.parse(rawText)
      } catch {
        return c.json({ error: "Invalid JSON body" }, 400)
      }
      const result = RefreshRepoProfilesBody.safeParse(parsedJson)
      if (!result.success) {
        const msg = result.error.issues
          .map((i) => {
            const path = i.path.length > 0 ? `${i.path.join(".")}: ` : ""
            return `${path}${i.message}`
          })
          .join("; ")
        return c.json({ error: msg || "Validation failed" }, 400)
      }
      payload = result.data
    }

    try {
      const job = await profileExplorer.startRefresh(payload)
      return c.json(job, 202)
    } catch (e) {
      if (e instanceof CommanderError) {
        return c.json({ error: e.message }, e.status as ContentfulStatusCode)
      }
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 500)
    }
  })

  routes.get("/profiles/refresh-jobs", (c) => {
    const items = profileExplorer.listRefreshJobs()
    return c.json({ items, total: items.length })
  })

  routes.get("/profiles/refresh-jobs/:jobId", (c) => {
    const jobId = c.req.param("jobId")
    const job = profileExplorer.getRefreshJob(jobId)
    if (!job) {
      return c.json({ error: "Refresh job not found" }, 404)
    }
    return c.json(job)
  })

  routes.get("/profiles/:repoKey", async (c) => {
    const repoKey = c.req.param("repoKey")
    const profile = await profileService.getRepoProfile(repoKey)
    if (!profile) {
      return c.json({ error: "Repository profile not found" }, 404)
    }
    return c.json(profile)
  })

  routes.patch("/profiles/:repoKey", async (c) => {
    const repoKey = c.req.param("repoKey")
    const [body, err] = await parseBody(c, UpdateRepoProfileBody)
    if (err) return err

    try {
      const updated = await profileService.updateHumanProfile(repoKey, body)
      return c.json(updated)
    } catch (e) {
      if (e instanceof CommanderError) {
        return c.json({ error: e.message }, e.status as ContentfulStatusCode)
      }
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 500)
    }
  })

  routes.delete("/profiles/:repoKey", async (c) => {
    const repoKey = c.req.param("repoKey")
    try {
      const result = await profileService.deleteRepoProfile(repoKey)
      if (!result.deleted) {
        return c.json({ error: "Repository profile not found" }, 404)
      }
      return c.json({ ok: true, ...result })
    } catch (e) {
      if (e instanceof CommanderError) {
        return c.json({ error: e.message }, e.status as ContentfulStatusCode)
      }
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 500)
    }
  })

  return routes
}

export const commanderRoutes = createCommanderRoutes()
