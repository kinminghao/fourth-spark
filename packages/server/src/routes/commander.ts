import { asc, desc, eq, inArray, or } from "drizzle-orm"
import { Hono } from "hono"
import type { ContentfulStatusCode } from "hono/utils/http-status"
import { z } from "zod"
import { db } from "../db/index"
import { fillDerivedSessionTitles } from "../db/query"
import { customAgents, sessions as sessionsTable } from "../db/schema"
import {
  type ApprovalStatus,
  COMMANDER_WORKSPACE_ID,
  CommanderError,
  createCommanderApproval,
  decideCommanderApproval,
  ensureCommanderWorkspace,
  getCommanderApproval,
  listCommanderApprovals,
} from "../lib/commander-service"
import { listClusterNodes, listDelegations } from "../lib/delegation-service"
import { runtimeManager } from "../lib/process-manager"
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

async function listCommanderSessionRows(limit = 50) {
  const commanderAgents = await db
    .select({ id: customAgents.id, name: customAgents.name })
    .from(customAgents)
    .where(eq(customAgents.role, "commander"))
  const commanderAgentIds = commanderAgents.map((a) => a.id)
  const agentNameMap = new Map(commanderAgents.map((a) => [a.id, a.name]))

  const whereClause =
    commanderAgentIds.length > 0
      ? or(eq(sessionsTable.repoId, COMMANDER_WORKSPACE_ID), inArray(sessionsTable.customAgentId, commanderAgentIds))
      : eq(sessionsTable.repoId, COMMANDER_WORKSPACE_ID)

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
    .orderBy(desc(sessionsTable.timeUpdated))
    .limit(limit)

  const titled = rows.map((r) => ({
    ...r,
    title: r.title ?? "",
  }))
  await fillDerivedSessionTitles(titled)

  const liveStatuses = new Map<string, string>()
  for (const client of runtimeManager.listClients(COMMANDER_WORKSPACE_ID)) {
    try {
      const map = await client.getSessionStatus()
      for (const [sid, st] of Object.entries(map)) {
        if (st?.type) liveStatuses.set(sid, st.type)
      }
    } catch {
      // ignore runtime status failures
    }
  }

  return titled.map((s) => ({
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
  }))
}

export const commanderRoutes = new Hono()

commanderRoutes.get("/bootstrap", async (c) => {
  const workspace = await ensureCommanderWorkspace()

  const [commanders, sessions, pendingApprovals, clusterNodes] = await Promise.all([
    db
      .select()
      .from(customAgents)
      .where(eq(customAgents.role, "commander"))
      .orderBy(asc(customAgents.sortOrder), asc(customAgents.createdAt)),
    listCommanderSessionRows(50),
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
    commanders,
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
      })),
    },
  })
})

commanderRoutes.get("/sessions", async (c) => {
  await ensureCommanderWorkspace()
  const sessions = await listCommanderSessionRows(80)
  return c.json({ sessions })
})

commanderRoutes.post("/sessions", async (c) => {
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

commanderRoutes.get("/approvals", async (c) => {
  const rawStatus = c.req.query("status")?.trim()
  const status =
    rawStatus && VALID_APPROVAL_STATUSES.has(rawStatus as ApprovalStatus) ? (rawStatus as ApprovalStatus) : undefined
  const sessionId = c.req.query("sessionId")?.trim() || undefined
  const items = await listCommanderApprovals({ status, sessionId, limit: 100 })
  return c.json({ items })
})

commanderRoutes.get("/approvals/:id", async (c) => {
  const item = await getCommanderApproval(c.req.param("id"))
  if (!item) return c.json({ error: "Approval not found" }, 404)
  return c.json(item)
})

commanderRoutes.post("/approvals", async (c) => {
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

commanderRoutes.post("/approvals/:id/decide", async (c) => {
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

commanderRoutes.get("/delegations", async (c) => {
  const sessionId = c.req.query("sessionId")?.trim() || undefined
  const refresh = c.req.query("refresh") !== "false"
  const items = await listDelegations({ parentSessionId: sessionId, refresh, limit: 80 })
  return c.json({ items })
})
