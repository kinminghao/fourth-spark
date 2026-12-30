import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm"
import { Hono } from "hono"
import { z } from "zod"
import { isSessionConfigRuntime } from "../core/runtime-capabilities"
import { db } from "../db/index"
import {
  agentMemories,
  customAgentFragments,
  customAgents,
  inboxStates,
  promptFragments,
  repos,
  sessions as sessionsTable,
} from "../db/schema"
import { mergeAgentRuntimeConfigs, normalizeRuntimeConfigs } from "../lib/agent-runtime-config"
import { validateBaseAgent } from "../lib/base-agents"
import { extractPeerScopeParam, isPeerForwardedRequest, peerManager } from "../lib/peers/peer-manager"
import { notifyAssetChanged, recordSyncTombstone } from "../lib/peers/sync-engine"
import { qualifyId } from "../lib/peers/types"
import { runtimeManager } from "../lib/process-manager"
import { MAX_CONTENT_LENGTH, MAX_NAME_LENGTH, parseBody } from "../lib/validation"

const RuntimeTypeSchema = z.enum(["opencode", "antigravity", "claude-code", "codex"])
const AgentRoleSchema = z.enum(["worker", "commander"])
const AgentRuntimeConfigSchema = z.object({
  baseAgent: z.string().max(120).nullable().optional(),
  model: z.string().max(200).nullable().optional(),
  variant: z.string().max(64).nullable().optional(),
  mode: z.string().max(64).nullable().optional(),
})
const AgentRuntimeConfigsSchema = z.record(RuntimeTypeSchema, AgentRuntimeConfigSchema).optional()

const CreateCustomAgentBody = z.object({
  name: z.string().min(1).max(MAX_NAME_LENGTH),
  description: z.string().max(MAX_CONTENT_LENGTH).optional(),
  role: AgentRoleSchema.optional(),
  runtimeType: RuntimeTypeSchema.nullable().optional(),
  baseAgent: z.string().optional(),
  model: z.string().optional(),
  variant: z.string().optional(),
  mode: z.string().max(64).nullable().optional(),
  runtimeConfigs: AgentRuntimeConfigsSchema,
  systemPrompt: z.string().max(MAX_CONTENT_LENGTH).optional(),
  systemPromptPosition: z.number().int().optional(),
  fragmentIds: z.array(z.string()).optional(),
})

const UpdateCustomAgentBody = z.object({
  name: z.string().max(MAX_NAME_LENGTH).optional(),
  description: z.string().max(MAX_CONTENT_LENGTH).optional(),
  role: AgentRoleSchema.optional(),
  runtimeType: RuntimeTypeSchema.nullable().optional(),
  baseAgent: z.string().optional(),
  model: z.string().nullable().optional(),
  variant: z.string().nullable().optional(),
  mode: z.string().max(64).nullable().optional(),
  runtimeConfigs: AgentRuntimeConfigsSchema,
  memoryModel: z.string().nullable().optional(),
  systemPrompt: z.string().max(MAX_CONTENT_LENGTH).optional(),
  systemPromptPosition: z.number().int().optional(),
  sortOrder: z.number().int().optional(),
  fragmentIds: z.array(z.string()).optional(),
})

const ReorderBody = z.object({
  items: z.array(z.object({ id: z.string(), sortOrder: z.number().int() })).min(1),
})

const ImportCustomAgentBody = z.object({
  version: z.number().optional(),
  type: z.literal("fourth-spark-custom-agent"),
  agent: z.object({
    name: z.string().min(1).max(MAX_NAME_LENGTH),
    role: AgentRoleSchema.optional(),
    runtimeType: RuntimeTypeSchema.nullable().optional(),
    baseAgent: z.string().optional(),
    model: z.string().nullable().optional(),
    variant: z.string().nullable().optional(),
    mode: z.string().max(64).nullable().optional(),
    runtimeConfigs: AgentRuntimeConfigsSchema,
    systemPrompt: z.string().max(MAX_CONTENT_LENGTH).optional(),
  }),
  fragments: z
    .array(
      z.object({
        name: z.string().max(MAX_NAME_LENGTH).optional(),
        content: z.string().max(MAX_CONTENT_LENGTH).optional(),
      }),
    )
    .optional(),
})

type FragmentInfo = { id: string; name: string; content: string }

async function attachFragments<T extends { id: string }>(agents: T[]): Promise<(T & { fragments: FragmentInfo[] })[]> {
  if (agents.length === 0) return []
  const ids = agents.map((a) => a.id)
  const joins = await db
    .select({
      customAgentId: customAgentFragments.customAgentId,
      position: customAgentFragments.position,
      id: promptFragments.id,
      name: promptFragments.name,
      content: promptFragments.content,
    })
    .from(customAgentFragments)
    .innerJoin(promptFragments, eq(customAgentFragments.fragmentId, promptFragments.id))
    .where(inArray(customAgentFragments.customAgentId, ids))
    .orderBy(asc(customAgentFragments.position))

  const map = new Map<string, FragmentInfo[]>()
  for (const j of joins) {
    const list = map.get(j.customAgentId) ?? []
    list.push({ id: j.id, name: j.name, content: j.content })
    map.set(j.customAgentId, list)
  }
  return agents.map((a) => ({ ...a, fragments: map.get(a.id) ?? [] }))
}

async function syncFragmentIds(agentId: string, fragmentIds: string[]) {
  await db.delete(customAgentFragments).where(eq(customAgentFragments.customAgentId, agentId))
  if (fragmentIds.length > 0) {
    await db
      .insert(customAgentFragments)
      .values(fragmentIds.map((fid, i) => ({ customAgentId: agentId, fragmentId: fid, position: i })))
  }
}

export const globalCustomAgents = new Hono()

globalCustomAgents.get("/", async (c) => {
  const rows = await db.select().from(customAgents).orderBy(asc(customAgents.sortOrder), asc(customAgents.createdAt))
  return c.json(await attachFragments(rows))
})

globalCustomAgents.get("/overview", async (c) => {
  const agentRows = await db
    .select()
    .from(customAgents)
    .orderBy(asc(customAgents.sortOrder), asc(customAgents.createdAt))
  const withFragments = await attachFragments(agentRows)

  const repoRows = await db.select({ id: repos.id, name: repos.name, kind: repos.kind }).from(repos)
  const repoNameMap = new Map(repoRows.filter((r) => r.kind === "repo").map((r) => [r.id, r.name]))

  const liveStatusMap = new Map<string, string>()
  await Promise.all(
    repoRows.map(async (r) => {
      for (const client of runtimeManager.listClients(r.id)) {
        try {
          const statuses = await client.getSessionStatus()
          for (const [sid, st] of Object.entries(statuses)) {
            if (st?.type) liveStatusMap.set(sid, st.type)
          }
        } catch {
          // ignore per-runtime failure
        }
      }
    }),
  )

  const sessionRows = await db
    .select({
      id: sessionsTable.id,
      customAgentId: sessionsTable.customAgentId,
      repoId: sessionsTable.repoId,
      cost: sessionsTable.cost,
      timeUpdated: sessionsTable.timeUpdated,
      triageStatus: inboxStates.triageStatus,
      eventType: inboxStates.eventType,
      readAt: inboxStates.readAt,
    })
    .from(sessionsTable)
    .leftJoin(inboxStates, eq(inboxStates.sessionId, sessionsTable.id))
    .where(and(isNull(sessionsTable.parentId), sql`${sessionsTable.customAgentId} IS NOT NULL`))
    .orderBy(desc(sessionsTable.timeUpdated))

  const memCounts = await db
    .select({
      customAgentId: agentMemories.customAgentId,
      count: sql<number>`count(*)::int`,
    })
    .from(agentMemories)
    .where(isNull(agentMemories.supersededBy))
    .groupBy(agentMemories.customAgentId)
  const memMap = new Map(memCounts.map((m) => [m.customAgentId, m.count]))

  type AgentStatsAcc = {
    runningCount: number
    needsInputCount: number
    unreadCount: number
    totalSessions: number
    totalCost: number
    lastActiveAt: number | null
    repoIds: string[]
  }
  const statsMap = new Map<string, AgentStatsAcc>()

  for (const s of sessionRows) {
    if (!s.customAgentId) continue
    let acc = statsMap.get(s.customAgentId)
    if (!acc) {
      acc = {
        runningCount: 0,
        needsInputCount: 0,
        unreadCount: 0,
        totalSessions: 0,
        totalCost: 0,
        lastActiveAt: null,
        repoIds: [],
      }
      statsMap.set(s.customAgentId, acc)
    }
    acc.totalSessions += 1
    acc.totalCost += s.cost ?? 0
    if (acc.lastActiveAt === null || s.timeUpdated > acc.lastActiveAt) {
      acc.lastActiveAt = s.timeUpdated
    }
    const live = liveStatusMap.get(s.id)
    if (live === "busy" || live === "retry") acc.runningCount += 1
    if (s.triageStatus === "inbox") {
      if (s.eventType === "needs_input") acc.needsInputCount += 1
      if (s.readAt === null) acc.unreadCount += 1
    }
    if (s.repoId && !acc.repoIds.includes(s.repoId) && acc.repoIds.length < 4) {
      acc.repoIds.push(s.repoId)
    }
  }

  const overview = withFragments.map((agent) => {
    const st = statsMap.get(agent.id)
    return {
      ...agent,
      stats: {
        runningCount: st?.runningCount ?? 0,
        needsInputCount: st?.needsInputCount ?? 0,
        unreadCount: st?.unreadCount ?? 0,
        totalSessions: st?.totalSessions ?? 0,
        totalCost: st?.totalCost ?? 0,
        memoryCount: memMap.get(agent.id) ?? 0,
        lastActiveAt: st?.lastActiveAt ?? null,
        activeRepos: (st?.repoIds ?? [])
          .map((id) => ({ id, name: repoNameMap.get(id) ?? "" }))
          .filter((r) => Boolean(r.name)),
      },
    }
  })

  if (!isPeerForwardedRequest(c.req.raw)) {
    const remoteBatches = await peerManager.fanOutToPeers(extractPeerScopeParam(c.req.raw), async (peer) => {
      const res = await peerManager.fetchPeerJson<typeof overview>(peer, "/api/custom-agents/overview")
      return res.ok && Array.isArray(res.data) ? res.data : null
    })
    const byId = new Map(overview.map((a) => [a.id, a]))
    for (const { peer, result } of remoteBatches) {
      for (const remoteAgent of result) {
        const local = byId.get(remoteAgent.id)
        if (!local) continue
        local.stats.runningCount += remoteAgent.stats.runningCount ?? 0
        local.stats.needsInputCount += remoteAgent.stats.needsInputCount ?? 0
        local.stats.unreadCount += remoteAgent.stats.unreadCount ?? 0
        local.stats.totalSessions += remoteAgent.stats.totalSessions ?? 0
        local.stats.totalCost += remoteAgent.stats.totalCost ?? 0
        if (
          remoteAgent.stats.lastActiveAt !== null &&
          (local.stats.lastActiveAt === null || remoteAgent.stats.lastActiveAt > local.stats.lastActiveAt)
        ) {
          local.stats.lastActiveAt = remoteAgent.stats.lastActiveAt
        }
        for (const r of remoteAgent.stats.activeRepos ?? []) {
          const qId = qualifyId(peer.id, r.id)
          if (local.stats.activeRepos.length < 6 && !local.stats.activeRepos.some((x) => x.id === qId)) {
            local.stats.activeRepos.push({ id: qId, name: `${r.name} (${peer.name})` })
          }
        }
      }
    }
  }

  return c.json(overview)
})

globalCustomAgents.patch("/reorder", async (c) => {
  const [body, err] = await parseBody(c, ReorderBody)
  if (err) return err

  const now = Date.now()
  for (const item of body.items) {
    await db.update(customAgents).set({ sortOrder: item.sortOrder, updatedAt: now }).where(eq(customAgents.id, item.id))
  }
  notifyAssetChanged("custom_agent")
  return c.json({ ok: true })
})

globalCustomAgents.post("/", async (c) => {
  const [body, err] = await parseBody(c, CreateCustomAgentBody)
  if (err) return err

  const runtimeType = body.runtimeType ?? null
  const baseAgent = body.baseAgent?.trim() ?? ""
  if (!isSessionConfigRuntime(runtimeType)) {
    if (!baseAgent) return c.json({ error: "baseAgent is required" }, 400)
    const baseAgentError = await validateBaseAgent(baseAgent)
    if (baseAgentError) return c.json({ error: baseAgentError }, 400)
  }

  const now = Date.now()
  const runtimeConfigs = mergeAgentRuntimeConfigs(undefined, {
    runtimeConfigs: body.runtimeConfigs,
    runtimeType,
    baseAgent,
    model: body.model?.trim() || null,
    variant: body.variant?.trim() || null,
    mode: body.mode?.trim() || null,
  })
  const row = {
    id: crypto.randomUUID(),
    name: body.name.trim(),
    description: body.description?.trim() ?? "",
    role: body.role ?? "worker",
    runtimeType,
    baseAgent,
    model: body.model?.trim() || null,
    variant: body.variant?.trim() || null,
    mode: body.mode?.trim() || null,
    runtimeConfigs,
    systemPrompt: body.systemPrompt ?? "",
    systemPromptPosition: body.systemPromptPosition ?? -1,
    repoId: null,
    sortOrder: 0,
    createdAt: now,
    updatedAt: now,
  }
  await db.insert(customAgents).values(row)
  if (body.fragmentIds?.length) await syncFragmentIds(row.id, body.fragmentIds)
  notifyAssetChanged("custom_agent")
  const [result] = await attachFragments([row])
  return c.json(result, 201)
})

globalCustomAgents.put("/:id", async (c) => {
  const id = c.req.param("id")

  const [existing] = await db
    .select({
      isSystem: customAgents.isSystem,
      runtimeType: customAgents.runtimeType,
      runtimeConfigs: customAgents.runtimeConfigs,
    })
    .from(customAgents)
    .where(eq(customAgents.id, id))
  const isSystem = existing?.isSystem === 1

  const [body, err] = await parseBody(c, UpdateCustomAgentBody)
  if (err) return err

  const nextRuntimeType = body.runtimeType !== undefined ? body.runtimeType : (existing?.runtimeType ?? null)
  if (body.baseAgent?.trim() && !isSessionConfigRuntime(nextRuntimeType)) {
    const baseAgentError = await validateBaseAgent(body.baseAgent.trim())
    if (baseAgentError) return c.json({ error: baseAgentError }, 400)
  }

  const nextRuntimeConfigs =
    body.runtimeConfigs !== undefined ||
    body.runtimeType !== undefined ||
    body.baseAgent !== undefined ||
    body.model !== undefined ||
    body.variant !== undefined ||
    body.mode !== undefined
      ? mergeAgentRuntimeConfigs(existing?.runtimeConfigs, {
          runtimeConfigs: body.runtimeConfigs,
          runtimeType: nextRuntimeType,
          baseAgent: body.baseAgent,
          model: body.model,
          variant: body.variant,
          mode: body.mode,
        })
      : undefined

  const updates: Record<string, unknown> = { updatedAt: Date.now() }
  if (isSystem) {
    if (body.runtimeType !== undefined) updates.runtimeType = body.runtimeType
    if (body.model !== undefined) updates.model = body.model?.trim() || null
    if (body.variant !== undefined) updates.variant = body.variant?.trim() || null
    if (body.mode !== undefined) updates.mode = body.mode?.trim() || null
    if (body.memoryModel !== undefined) updates.memoryModel = body.memoryModel?.trim() || null
    if (nextRuntimeConfigs !== undefined) updates.runtimeConfigs = nextRuntimeConfigs
    if (Object.keys(updates).length <= 1) return c.json({ error: "empty body" }, 400)
  } else {
    if (body.name !== undefined) updates.name = body.name.trim()
    if (body.description !== undefined) updates.description = body.description.trim()
    if (body.role !== undefined) updates.role = body.role
    if (body.runtimeType !== undefined) updates.runtimeType = body.runtimeType
    if (body.baseAgent !== undefined) updates.baseAgent = body.baseAgent.trim()
    if (body.model !== undefined) updates.model = body.model?.trim() || null
    if (body.variant !== undefined) updates.variant = body.variant?.trim() || null
    if (body.mode !== undefined) updates.mode = body.mode?.trim() || null
    if (nextRuntimeConfigs !== undefined) updates.runtimeConfigs = nextRuntimeConfigs
    if (body.memoryModel !== undefined) updates.memoryModel = body.memoryModel?.trim() || null
    if (body.systemPrompt !== undefined) updates.systemPrompt = body.systemPrompt
    if (body.systemPromptPosition !== undefined) updates.systemPromptPosition = body.systemPromptPosition
    if (body.sortOrder !== undefined) updates.sortOrder = body.sortOrder
  }

  await db.update(customAgents).set(updates).where(eq(customAgents.id, id))
  if (!isSystem && body.fragmentIds !== undefined) await syncFragmentIds(id, body.fragmentIds)
  const [row] = await db.select().from(customAgents).where(eq(customAgents.id, id))
  if (!row) return c.json({ error: "not found" }, 404)
  if (row.repoId === null) notifyAssetChanged("custom_agent")
  const [result] = await attachFragments([row])
  return c.json(result)
})

globalCustomAgents.delete("/:id", async (c) => {
  const id = c.req.param("id")
  const [existing] = await db
    .select({ isSystem: customAgents.isSystem, repoId: customAgents.repoId })
    .from(customAgents)
    .where(eq(customAgents.id, id))
  if (existing?.isSystem === 1) {
    return c.json({ error: "系统内置 Agent 不可删除" }, 403)
  }
  await db.delete(customAgents).where(eq(customAgents.id, id))
  if (existing && existing.repoId === null) {
    await recordSyncTombstone("custom_agent", id)
    notifyAssetChanged("custom_agent")
  }
  return c.json({ ok: true })
})

// ---------------------------------------------------------------------------
// Reorder — PATCH /api/custom-agents/reorder
// ---------------------------------------------------------------------------

globalCustomAgents.patch("/reorder", async (c) => {
  const [body, err] = await parseBody(c, ReorderBody)
  if (err) return err

  const now = Date.now()
  for (const item of body.items) {
    await db
      .update(customAgents)
      .set({ sortOrder: item.sortOrder, updatedAt: now })
      .where(and(eq(customAgents.id, item.id), isNull(customAgents.repoId)))
  }
  return c.json({ ok: true })
})

// ---------------------------------------------------------------------------
// Export — GET /api/custom-agents/:id/export
// ---------------------------------------------------------------------------

globalCustomAgents.get("/:id/export", async (c) => {
  const [agent] = await db
    .select()
    .from(customAgents)
    .where(eq(customAgents.id, c.req.param("id")))
  if (!agent) return c.json({ error: "not found" }, 404)

  const [withFragments] = await attachFragments([agent])
  return c.json({
    version: 1,
    type: "fourth-spark-custom-agent",
    exportedAt: Date.now(),
    agent: {
      name: withFragments.name,
      role: withFragments.role ?? "worker",
      runtimeType: withFragments.runtimeType ?? null,
      baseAgent: withFragments.baseAgent,
      model: withFragments.model,
      variant: withFragments.variant,
      mode: withFragments.mode ?? null,
      runtimeConfigs: normalizeRuntimeConfigs(withFragments.runtimeConfigs),
      systemPrompt: withFragments.systemPrompt,
    },
    fragments: withFragments.fragments.map((f) => ({ name: f.name, content: f.content })),
  })
})

// ---------------------------------------------------------------------------
// Import — POST /api/custom-agents/import
// ---------------------------------------------------------------------------

globalCustomAgents.post("/import", async (c) => {
  const [body, err] = await parseBody(c, ImportCustomAgentBody)
  if (err) return err

  const { agent: agentData, fragments: fragData = [] } = body
  const importRuntimeType = agentData.runtimeType ?? null
  const importBaseAgent = agentData.baseAgent?.trim() ?? ""
  if (!isSessionConfigRuntime(importRuntimeType)) {
    if (!importBaseAgent) return c.json({ error: "baseAgent is required" }, 400)
    const baseAgentError = await validateBaseAgent(importBaseAgent)
    if (baseAgentError) return c.json({ error: baseAgentError }, 400)
  }

  const now = Date.now()

  // Upsert fragments — reuse existing by name+content match, create new ones otherwise
  const fragmentIds: string[] = []
  for (const frag of fragData) {
    if (!frag.name) continue
    const content = frag.content ?? ""
    const [existing] = await db
      .select({ id: promptFragments.id })
      .from(promptFragments)
      .where(
        and(eq(promptFragments.name, frag.name), eq(promptFragments.content, content), isNull(promptFragments.repoId)),
      )
      .limit(1)

    if (existing) {
      fragmentIds.push(existing.id)
    } else {
      const fragId = crypto.randomUUID()
      await db.insert(promptFragments).values({
        id: fragId,
        name: frag.name,
        content,
        repoId: null,
        sortOrder: 0,
        createdAt: now,
        updatedAt: now,
      })
      fragmentIds.push(fragId)
    }
  }

  const row = {
    id: crypto.randomUUID(),
    name: agentData.name.trim(),
    role: agentData.role ?? "worker",
    runtimeType: importRuntimeType,
    baseAgent: importBaseAgent,
    model: agentData.model?.trim() || null,
    variant: agentData.variant?.trim() || null,
    mode: agentData.mode?.trim() || null,
    runtimeConfigs: mergeAgentRuntimeConfigs(undefined, {
      runtimeConfigs: agentData.runtimeConfigs,
      runtimeType: importRuntimeType,
      baseAgent: importBaseAgent,
      model: agentData.model?.trim() || null,
      variant: agentData.variant?.trim() || null,
      mode: agentData.mode?.trim() || null,
    }),
    systemPrompt: agentData.systemPrompt ?? "",
    repoId: null,
    sortOrder: 0,
    createdAt: now,
    updatedAt: now,
  }
  await db.insert(customAgents).values(row)
  if (fragmentIds.length > 0) await syncFragmentIds(row.id, fragmentIds)
  notifyAssetChanged("custom_agent")

  const [result] = await attachFragments([row])
  return c.json(result, 201)
})

export const repoCustomAgents = new Hono()

repoCustomAgents.get("/", async (c) => {
  const rows = await db.select().from(customAgents).orderBy(asc(customAgents.sortOrder), asc(customAgents.createdAt))
  return c.json(await attachFragments(rows))
})

repoCustomAgents.patch("/reorder", async (c) => {
  const [body, err] = await parseBody(c, ReorderBody)
  if (err) return err

  const now = Date.now()
  for (const item of body.items) {
    await db.update(customAgents).set({ sortOrder: item.sortOrder, updatedAt: now }).where(eq(customAgents.id, item.id))
  }
  return c.json({ ok: true })
})

repoCustomAgents.post("/", async (c) => {
  const [body, err] = await parseBody(c, CreateCustomAgentBody)
  if (err) return err

  const runtimeType = body.runtimeType ?? null
  const baseAgent = body.baseAgent?.trim() ?? ""
  if (!isSessionConfigRuntime(runtimeType)) {
    if (!baseAgent) return c.json({ error: "baseAgent is required" }, 400)
    const baseAgentError = await validateBaseAgent(baseAgent)
    if (baseAgentError) return c.json({ error: baseAgentError }, 400)
  }

  const now = Date.now()
  const runtimeConfigs = mergeAgentRuntimeConfigs(undefined, {
    runtimeConfigs: body.runtimeConfigs,
    runtimeType,
    baseAgent,
    model: body.model?.trim() || null,
    variant: body.variant?.trim() || null,
    mode: body.mode?.trim() || null,
  })
  const row = {
    id: crypto.randomUUID(),
    name: body.name.trim(),
    description: body.description?.trim() ?? "",
    role: body.role ?? "worker",
    runtimeType,
    baseAgent,
    model: body.model?.trim() || null,
    variant: body.variant?.trim() || null,
    mode: body.mode?.trim() || null,
    runtimeConfigs,
    systemPrompt: body.systemPrompt ?? "",
    systemPromptPosition: body.systemPromptPosition ?? -1,
    repoId: null,
    sortOrder: 0,
    createdAt: now,
    updatedAt: now,
  }
  await db.insert(customAgents).values(row)
  if (body.fragmentIds?.length) await syncFragmentIds(row.id, body.fragmentIds)
  notifyAssetChanged("custom_agent")
  const [result] = await attachFragments([row])
  return c.json(result, 201)
})
