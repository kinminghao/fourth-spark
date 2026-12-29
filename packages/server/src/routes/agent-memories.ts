import { unlink } from "node:fs/promises"
import { and, desc, eq, inArray, isNull } from "drizzle-orm"
import { Hono } from "hono"
import { z } from "zod"
import { capabilitiesFor } from "../core/runtime-capabilities"
import type { RuntimeClient } from "../core/runtime-client"
import { db } from "../db/index"
import type { MemoryVersion } from "../db/schema"
import { agentMemories, customAgents, inboxStates, repos, sessions as sessionsTable } from "../db/schema"
import { syncMessagesList } from "../db/sync"
import { resolveAgent } from "../lib/agent-validator"
import { DEFAULT_VARIANT } from "../lib/config"
import { getConsolidationStats, triggerManualConsolidation } from "../lib/memory-consolidation"
import {
  buildExtractionData,
  buildFullExtractionPrompt,
  claimExtractionAttempt,
  type ExtractionClaim,
  processExtractionOutput,
  settleExtractionFailure,
  settleExtractionSuccess,
} from "../lib/memory-extractor"
import { getLocalPeerIdentity } from "../lib/peers/identity"
import { extractPeerScopeParam, isPeerForwardedRequest, peerManager } from "../lib/peers/peer-manager"
import { notifyAssetChanged } from "../lib/peers/sync-engine"
import { qualifyId } from "../lib/peers/types"
import { runtimeManager } from "../lib/process-manager"
import { getSessionClient } from "../lib/session-runtime"
import { MEMORY_EXTRACTOR_ID, MEMORY_EXTRACTOR_PROMPT } from "../lib/system-agents"
import { parseBody } from "../lib/validation"
import { logger } from "../middleware/logger"

async function requireMemoryEnabled(agentId: string): Promise<{ error?: string; status?: number }> {
  const [agent] = await db
    .select({ id: customAgents.id, memoryEnabled: customAgents.memoryEnabled })
    .from(customAgents)
    .where(eq(customAgents.id, agentId))
  if (!agent) return { error: "Custom agent not found", status: 404 }
  if (agent.memoryEnabled !== 1) return { error: "Memory is not enabled for this agent", status: 403 }
  return {}
}

const CreateMemoryBody = z.object({
  content: z.string().min(1),
  category: z.string().optional(),
  importance: z.number().min(0).max(1).optional(),
})

const UpdateMemoryBody = z.object({
  content: z.string().optional(),
  category: z.string().optional(),
  importance: z.number().min(0).max(1).optional(),
})

const ExtractMemoriesBody = z.object({
  sessionIds: z.array(z.string()).min(1),
})

export const agentMemoryRoutes = new Hono()

agentMemoryRoutes.get("/", async (c) => {
  const agentId = c.req.param("agentId")
  if (!agentId) return c.json({ error: "Missing agentId" }, 400)

  const check = await requireMemoryEnabled(agentId)
  if (check.error) return c.json({ error: check.error }, check.status as 403 | 404)

  const category = c.req.query("category")
  const includeSuperseded = c.req.query("includeSuperseded") === "true"

  const conditions = [eq(agentMemories.customAgentId, agentId)]
  if (!includeSuperseded) {
    conditions.push(isNull(agentMemories.supersededBy))
  }
  if (category) {
    conditions.push(eq(agentMemories.category, category))
  }

  const rows = await db
    .select()
    .from(agentMemories)
    .where(and(...conditions))
    .orderBy(desc(agentMemories.importance), desc(agentMemories.updatedAt))

  return c.json(rows)
})

agentMemoryRoutes.get("/stats", async (c) => {
  const agentId = c.req.param("agentId")
  if (!agentId) return c.json({ error: "Missing agentId" }, 400)

  const check = await requireMemoryEnabled(agentId)
  if (check.error) return c.json({ error: check.error }, check.status as 403 | 404)

  const stats = await getConsolidationStats(agentId)
  return c.json(stats)
})

agentMemoryRoutes.post("/consolidate", async (c) => {
  const agentId = c.req.param("agentId")
  if (!agentId) return c.json({ error: "Missing agentId" }, 400)

  const check = await requireMemoryEnabled(agentId)
  if (check.error) return c.json({ error: check.error }, check.status as 403 | 404)

  const [agentRow] = await db
    .select({ repoId: customAgents.repoId })
    .from(customAgents)
    .where(eq(customAgents.id, agentId))
  if (agentRow?.repoId) {
    const [repo] = await db.select({ runtimeType: repos.runtimeType }).from(repos).where(eq(repos.id, agentRow.repoId))
    if (repo?.runtimeType && !capabilitiesFor(repo.runtimeType).automation) {
      return c.json({ error: `Automation is disabled for the ${repo.runtimeType} runtime` }, 403)
    }
  }

  const allRepoRows = await db.select({ id: repos.id }).from(repos)
  const entries: Array<{ repoId: string; client: RuntimeClient }> = []
  for (const repo of allRepoRows) {
    const client = runtimeManager.getClient(repo.id)
    if (client && client.automationAllowed !== false) entries.push({ repoId: repo.id, client })
  }

  if (entries.length === 0) return c.json({ error: "No runtime clients available" }, 503)

  try {
    triggerManualConsolidation(agentId, entries).catch((err) =>
      logger.warn({ err, agentId }, "manual consolidation failed in background"),
    )
    return c.json({ status: "started" })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return c.json({ error: msg }, 409)
  }
})

agentMemoryRoutes.post("/", async (c) => {
  const agentId = c.req.param("agentId")
  if (!agentId) return c.json({ error: "Missing agentId" }, 400)

  const check = await requireMemoryEnabled(agentId)
  if (check.error) return c.json({ error: check.error }, check.status as 403 | 404)

  const [body, err] = await parseBody(c, CreateMemoryBody)
  if (err) return err

  const now = Date.now()
  const id = `mem_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`

  const [row] = await db
    .insert(agentMemories)
    .values({
      id,
      customAgentId: agentId,
      sessionId: null,
      content: body.content,
      category: body.category ?? "general",
      importance: body.importance ?? 0.5,
      createdAt: now,
      updatedAt: now,
    })
    .returning()

  notifyAssetChanged("agent_memory")
  return c.json(row, 201)
})

agentMemoryRoutes.put("/:memId", async (c) => {
  const agentId = c.req.param("agentId")
  const memId = c.req.param("memId")
  if (!agentId || !memId) return c.json({ error: "Missing agentId or memId" }, 400)

  const check = await requireMemoryEnabled(agentId)
  if (check.error) return c.json({ error: check.error }, check.status as 403 | 404)

  const [body, err] = await parseBody(c, UpdateMemoryBody)
  if (err) return err

  const [existing] = await db
    .select()
    .from(agentMemories)
    .where(and(eq(agentMemories.id, memId), eq(agentMemories.customAgentId, agentId)))
  if (!existing) return c.json({ error: "Memory not found" }, 404)

  const updates: Record<string, unknown> = { updatedAt: Date.now() }
  if (body.content !== undefined) updates.content = body.content
  if (body.category !== undefined) updates.category = body.category
  if (body.importance !== undefined) updates.importance = body.importance

  const prev: MemoryVersion = {
    content: existing.content,
    importance: existing.importance,
    category: existing.category,
    action: "manual",
    ts: Date.now(),
    source: "user",
  }
  const history = [...(existing.history ?? []), prev]
  updates.history = history

  const [row] = await db.update(agentMemories).set(updates).where(eq(agentMemories.id, memId)).returning()
  notifyAssetChanged("agent_memory")
  return c.json(row)
})

agentMemoryRoutes.delete("/:memId", async (c) => {
  const agentId = c.req.param("agentId")
  const memId = c.req.param("memId")
  if (!agentId || !memId) return c.json({ error: "Missing agentId or memId" }, 400)

  const check = await requireMemoryEnabled(agentId)
  if (check.error) return c.json({ error: check.error }, check.status as 403 | 404)

  const [existing] = await db
    .select()
    .from(agentMemories)
    .where(and(eq(agentMemories.id, memId), eq(agentMemories.customAgentId, agentId)))
  if (!existing) return c.json({ error: "Memory not found" }, 404)

  await db
    .update(agentMemories)
    .set({ supersededBy: "user-deleted", updatedAt: Date.now() })
    .where(eq(agentMemories.id, memId))
  notifyAssetChanged("agent_memory")
  return c.json({ ok: true })
})

async function findClientForSession(sessionId: string): Promise<{ repoId: string; client: RuntimeClient } | null> {
  const [session] = await db
    .select({ repoId: sessionsTable.repoId })
    .from(sessionsTable)
    .where(eq(sessionsTable.id, sessionId))
  if (!session?.repoId) return null
  const client = await getSessionClient(session.repoId, sessionId)
  return client ? { repoId: session.repoId, client } : null
}

agentMemoryRoutes.post("/extract", async (c) => {
  const agentId = c.req.param("agentId")
  if (!agentId) return c.json({ error: "Missing agentId" }, 400)

  const check = await requireMemoryEnabled(agentId)
  if (check.error) return c.json({ error: check.error }, check.status as 403 | 404)

  const [body, err] = await parseBody(c, ExtractMemoriesBody)
  if (err) return err

  const validSessions = await db
    .select({ id: sessionsTable.id })
    .from(sessionsTable)
    .where(and(inArray(sessionsTable.id, body.sessionIds), eq(sessionsTable.customAgentId, agentId)))

  if (validSessions.length === 0) return c.json({ error: "No matching sessions found" }, 404)

  const results: Array<{ sessionId: string; status: string; actions?: number; error?: string }> = []

  for (const session of validSessions) {
    const uuid = crypto.randomUUID()
    const inputPath = `/tmp/memory-extract-${uuid}-input.json`
    const outputPath = `/tmp/memory-extract-${uuid}-output.json`
    let extractionSessionId: string | undefined
    let client: RuntimeClient | null = null
    let claim: ExtractionClaim | null = null
    let settled = false
    try {
      const found = await findClientForSession(session.id)
      if (!found) {
        results.push({ sessionId: session.id, status: "error", error: "no running client found" })
        continue
      }
      if (found.client.automationAllowed === false) {
        return c.json({ error: "Automation is disabled for the Antigravity runtime" }, 403)
      }
      client = found.client

      claim = await claimExtractionAttempt(session.id, "manual")
      if (!claim) {
        results.push({ sessionId: session.id, status: "error", error: "extraction already in progress" })
        continue
      }
      const attempts = claim.attempts

      const msgs = await client.getMessages(session.id)
      await syncMessagesList(session.id, msgs)

      const data = await buildExtractionData(session.id, agentId)
      if (!data) {
        await settleExtractionSuccess(session.id, claim.leaseUntil)
        settled = true
        results.push({ sessionId: session.id, status: "skipped", error: "no content to extract" })
        continue
      }

      await Bun.write(inputPath, JSON.stringify(data))

      const agent = await resolveAgent(client, "Sisyphus - ultraworker")
      const extractionSession = await client.createSession({ agent, title: `[internal] memory extraction` })
      extractionSessionId = extractionSession.id

      await db
        .insert(sessionsTable)
        .values({
          id: extractionSession.id,
          title: `[internal] memory extraction`,
          customAgentId: MEMORY_EXTRACTOR_ID,
          agent: agent ?? null,
          timeCreated: Date.now(),
          timeUpdated: Date.now(),
        })
        .onConflictDoUpdate({
          target: sessionsTable.id,
          set: { customAgentId: MEMORY_EXTRACTOR_ID, timeUpdated: Date.now() },
        })

      const fullPrompt = buildFullExtractionPrompt(MEMORY_EXTRACTOR_PROMPT, inputPath, outputPath)
      await client.prompt(extractionSession.id, fullPrompt, { agent, variant: DEFAULT_VARIANT })

      const startedAt = Date.now()
      const TIMEOUT = 120_000
      let timedOut = false
      while (Date.now() - startedAt < TIMEOUT) {
        await new Promise((r) => setTimeout(r, 2_000))
        try {
          const statuses = await client.getSessionStatus()
          const s = statuses[extractionSession.id]
          if (s && (s.type === "busy" || s.type === "retry")) continue
        } catch {
          continue
        }
        break
      }
      if (Date.now() - startedAt >= TIMEOUT) timedOut = true

      const file = Bun.file(outputPath)
      const resultText = (await file.exists()) ? (await file.text()).trim() : null

      const outcome = await processExtractionOutput(agentId, session.id, resultText)
      const owned =
        outcome.kind === "completed"
          ? await settleExtractionSuccess(session.id, claim.leaseUntil)
          : await settleExtractionFailure(session.id, attempts, claim.leaseUntil)
      settled = true
      if (!owned)
        logger.warn({ sessionId: session.id, outcome: outcome.kind }, "manual settle skipped: claim superseded")
      logger.info(
        { sessionId: session.id, outcome: outcome.kind, timedOut, attempts },
        "manual memory extraction finished",
      )

      if (outcome.kind === "completed" && outcome.actionCount > 0) {
        results.push({ sessionId: session.id, status: "ok", actions: outcome.actionCount })
      } else if (outcome.kind === "completed") {
        results.push({ sessionId: session.id, status: "empty", error: "no memories extracted" })
      } else {
        results.push({ sessionId: session.id, status: "error", error: outcome.error })
      }
    } catch (err) {
      if (!settled && claim) {
        await settleExtractionFailure(session.id, claim.attempts, claim.leaseUntil).catch(() => {})
      }
      results.push({ sessionId: session.id, status: "error", error: String(err) })
    } finally {
      if (extractionSessionId && client) client.deleteSession(extractionSessionId).catch(() => {})
      try {
        await unlink(inputPath)
      } catch {}
      try {
        await unlink(outputPath)
      } catch {}
    }
  }

  return c.json({ results })
})

export const agentSessionRoutes = new Hono()

agentSessionRoutes.get("/", async (c) => {
  const agentId = c.req.param("agentId")
  if (!agentId) return c.json({ error: "Missing agentId" }, 400)

  const rows = await db
    .select({
      id: sessionsTable.id,
      title: sessionsTable.title,
      agent: sessionsTable.agent,
      customAgentId: sessionsTable.customAgentId,
      repoId: sessionsTable.repoId,
      repoName: repos.name,
      runtimeType: sessionsTable.runtimeType,
      issueId: sessionsTable.issueId,
      cost: sessionsTable.cost,
      tokensInput: sessionsTable.tokensInput,
      tokensOutput: sessionsTable.tokensOutput,
      timeCreated: sessionsTable.timeCreated,
      timeUpdated: sessionsTable.timeUpdated,
      completedAt: sessionsTable.completedAt,
      triageStatus: inboxStates.triageStatus,
      eventType: inboxStates.eventType,
      previewText: inboxStates.previewText,
      readAt: inboxStates.readAt,
    })
    .from(sessionsTable)
    .leftJoin(repos, eq(sessionsTable.repoId, repos.id))
    .leftJoin(inboxStates, eq(inboxStates.sessionId, sessionsTable.id))
    .where(and(eq(sessionsTable.customAgentId, agentId), isNull(sessionsTable.parentId)))
    .orderBy(desc(sessionsTable.timeUpdated))

  const repoIds = [...new Set(rows.map((r) => r.repoId).filter((id): id is string => Boolean(id)))]
  const liveStatusMap = new Map<string, string>()
  await Promise.all(
    repoIds.map(async (repoId) => {
      for (const client of runtimeManager.listClients(repoId)) {
        try {
          const statuses = await client.getSessionStatus()
          for (const [sid, st] of Object.entries(statuses)) {
            if (st?.type) liveStatusMap.set(sid, st.type)
          }
        } catch {
          // ignore
        }
      }
    }),
  )

  const self = await getLocalPeerIdentity()
  const items: Array<Record<string, unknown>> = rows.map((r) => ({
    ...r,
    liveStatus: liveStatusMap.get(r.id) ?? "idle",
    peerId: self.peerId,
    peerName: self.peerName,
    isLocal: true,
  }))

  if (!isPeerForwardedRequest(c.req.raw)) {
    const remoteBatches = await peerManager.fanOutToPeers(extractPeerScopeParam(c.req.raw), async (peer) => {
      const res = await peerManager.fetchPeerJson<Array<Record<string, unknown>>>(
        peer,
        `/api/custom-agents/${encodeURIComponent(agentId)}/sessions`,
      )
      return res.ok && Array.isArray(res.data) ? res.data : null
    })
    for (const { peer, result } of remoteBatches) {
      for (const s of result) {
        items.push({
          ...s,
          ...(typeof s.repoId === "string" && s.repoId ? { repoId: qualifyId(peer.id, s.repoId) } : {}),
          peerId: peer.id,
          peerName: peer.name,
          isLocal: false,
        })
      }
    }
    items.sort((a, b) => Number(b.timeUpdated ?? 0) - Number(a.timeUpdated ?? 0))
  }

  return c.json(items)
})
