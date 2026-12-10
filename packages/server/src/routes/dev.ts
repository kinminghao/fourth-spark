import { and, desc, eq, inArray, isNotNull } from "drizzle-orm"
import { Hono } from "hono"
import { z } from "zod"
import { db } from "../db/index"
import { customAgents, issues, milestones, pullRequests, repos, sessionLinks, sessions, tags } from "../db/schema"
import { runtimeManager } from "../lib/process-manager"
import { syncRepo } from "../lib/sync-scheduler"
import { parseOptionalBody } from "../lib/validation"
import { logger } from "../middleware/logger"
import { rewriteAttachmentUrls as rewriteIssueAttachments } from "./issues/helpers"
import { rewriteAttachmentUrls as rewritePrAttachments } from "./pulls/helpers"

export interface DevActiveAgent {
  id?: string
  name: string
  running: boolean
}

const DevSyncBody = z.object({
  repoId: z.string().min(1).optional(),
})

async function collectLiveStatusBySession(repoIds: string[]): Promise<Map<string, string>> {
  const statusMap = new Map<string, string>()
  const unique = Array.from(new Set(repoIds))
  await Promise.all(
    unique.map(async (repoId) => {
      const clients = runtimeManager.listClients(repoId)
      for (const client of clients) {
        try {
          const all = await client.getSessionStatus()
          for (const [sid, st] of Object.entries(all)) {
            if (st?.type) statusMap.set(sid, st.type)
          }
        } catch {
          // ignore individual runtime error
        }
      }
    }),
  )
  return statusMap
}

async function buildIssueSessionMeta(
  repoIds: string[],
  liveStatusMap: Map<string, string>,
): Promise<{ sessionCountMap: Map<string, number>; activeAgentMap: Map<string, DevActiveAgent> }> {
  const sessionCountMap = new Map<string, number>()
  const activeAgentMap = new Map<string, DevActiveAgent>()
  if (repoIds.length === 0) return { sessionCountMap, activeAgentMap }

  const rows = await db
    .select({
      id: sessions.id,
      issueId: sessions.issueId,
      agent: sessions.agent,
      customAgentId: sessions.customAgentId,
      customAgentName: customAgents.name,
      timeUpdated: sessions.timeUpdated,
    })
    .from(sessions)
    .leftJoin(customAgents, eq(sessions.customAgentId, customAgents.id))
    .where(and(inArray(sessions.repoId, repoIds), isNotNull(sessions.issueId)))
    .orderBy(desc(sessions.timeUpdated))

  for (const row of rows) {
    if (!row.issueId) continue
    sessionCountMap.set(row.issueId, (sessionCountMap.get(row.issueId) ?? 0) + 1)

    const live = liveStatusMap.get(row.id)
    const isRunning = live === "busy" || live === "retry"
    const label = row.customAgentName ?? (row.agent?.trim() || "")
    if (!label) continue

    const existing = activeAgentMap.get(row.issueId)
    if (!existing || (isRunning && !existing.running)) {
      activeAgentMap.set(row.issueId, {
        id: row.customAgentId ?? undefined,
        name: label,
        running: isRunning,
      })
    }
  }

  return { sessionCountMap, activeAgentMap }
}

async function buildPrActiveAgentMap(
  repoIds: string[],
  liveStatusMap: Map<string, string>,
): Promise<Map<string, DevActiveAgent>> {
  const activeAgentMap = new Map<string, DevActiveAgent>()
  if (repoIds.length === 0) return activeAgentMap

  const rows = await db
    .select({
      prId: sessionLinks.targetId,
      sessionId: sessions.id,
      agent: sessions.agent,
      customAgentId: sessions.customAgentId,
      customAgentName: customAgents.name,
      timeUpdated: sessions.timeUpdated,
    })
    .from(sessionLinks)
    .innerJoin(sessions, eq(sessionLinks.sessionId, sessions.id))
    .leftJoin(customAgents, eq(sessions.customAgentId, customAgents.id))
    .where(and(eq(sessionLinks.type, "pr"), inArray(sessions.repoId, repoIds)))
    .orderBy(desc(sessions.timeUpdated))

  for (const row of rows) {
    const live = liveStatusMap.get(row.sessionId)
    const isRunning = live === "busy" || live === "retry"
    const label = row.customAgentName ?? (row.agent?.trim() || "")
    if (!label) continue

    const existing = activeAgentMap.get(row.prId)
    if (!existing || (isRunning && !existing.running)) {
      activeAgentMap.set(row.prId, {
        id: row.customAgentId ?? undefined,
        name: label,
        running: isRunning,
      })
    }
  }

  return activeAgentMap
}

export const devRoutes = new Hono()

// GET /api/dev/issues?repoId=<optional>&state=<open|closed|all>
devRoutes.get("/issues", async (c) => {
  const repoIdFilter = c.req.query("repoId")?.trim() || undefined
  const state = c.req.query("state") ?? "all"

  const repoRows = repoIdFilter
    ? await db.select({ id: repos.id, name: repos.name }).from(repos).where(eq(repos.id, repoIdFilter))
    : await db.select({ id: repos.id, name: repos.name }).from(repos)

  if (repoRows.length === 0) {
    return c.json({ items: [], total: 0, tags: [], milestones: [] })
  }

  const repoIds = repoRows.map((r) => r.id)
  const repoNameMap = new Map(repoRows.map((r) => [r.id, r.name]))

  const conds = [inArray(issues.repoId, repoIds)]
  if (state !== "all") conds.push(eq(issues.state, state))

  const [issueRows, tagRows, milestoneRows, liveStatusMap] = await Promise.all([
    db
      .select()
      .from(issues)
      .where(and(...conds))
      .orderBy(desc(issues.updatedAt))
      .limit(500),
    db.select().from(tags).where(inArray(tags.repoId, repoIds)),
    db.select().from(milestones).where(inArray(milestones.repoId, repoIds)).orderBy(desc(milestones.updatedAt)),
    collectLiveStatusBySession(repoIds),
  ])

  const { sessionCountMap, activeAgentMap } = await buildIssueSessionMeta(repoIds, liveStatusMap)

  const items = issueRows.map((row) => ({
    ...row,
    body: rewriteIssueAttachments(row.body, row.repoId),
    repoName: repoNameMap.get(row.repoId) ?? row.repoId,
    sessionCount: sessionCountMap.get(row.id) ?? 0,
    activeAgent: activeAgentMap.get(row.id) ?? null,
  }))

  const enrichedMilestones = milestoneRows.map((m) => ({
    ...m,
    repoName: repoNameMap.get(m.repoId) ?? m.repoId,
  }))

  const enrichedTags = tagRows.map((t) => ({
    ...t,
    repoName: repoNameMap.get(t.repoId) ?? t.repoId,
  }))

  return c.json({
    items,
    total: items.length,
    tags: enrichedTags,
    milestones: enrichedMilestones,
  })
})

// GET /api/dev/pulls?repoId=<optional>&state=<open|closed|merged|all>
devRoutes.get("/pulls", async (c) => {
  const repoIdFilter = c.req.query("repoId")?.trim() || undefined
  const state = c.req.query("state") ?? "all"

  const repoRows = repoIdFilter
    ? await db.select({ id: repos.id, name: repos.name }).from(repos).where(eq(repos.id, repoIdFilter))
    : await db.select({ id: repos.id, name: repos.name }).from(repos)

  if (repoRows.length === 0) {
    return c.json({ items: [], total: 0 })
  }

  const repoIds = repoRows.map((r) => r.id)
  const repoNameMap = new Map(repoRows.map((r) => [r.id, r.name]))

  const conds = [inArray(pullRequests.repoId, repoIds)]
  if (state !== "all") conds.push(eq(pullRequests.state, state))

  const [prRows, liveStatusMap] = await Promise.all([
    db
      .select()
      .from(pullRequests)
      .where(and(...conds))
      .orderBy(desc(pullRequests.updatedAt))
      .limit(500),
    collectLiveStatusBySession(repoIds),
  ])

  const activeAgentMap = await buildPrActiveAgentMap(repoIds, liveStatusMap)

  const items = prRows.map((row) => ({
    ...row,
    body: rewritePrAttachments(row.body, row.repoId),
    repoName: repoNameMap.get(row.repoId) ?? row.repoId,
    activeAgent: activeAgentMap.get(row.id) ?? null,
  }))

  return c.json({ items, total: items.length })
})

// POST /api/dev/sync — sync one repo or all repos concurrently
devRoutes.post("/sync", async (c) => {
  const [body, err] = await parseOptionalBody(c, DevSyncBody)
  if (err) return err

  const targetRepos = body.repoId
    ? await db
        .select({ id: repos.id, name: repos.name, gitUrl: repos.gitUrl })
        .from(repos)
        .where(eq(repos.id, body.repoId))
    : await db.select({ id: repos.id, name: repos.name, gitUrl: repos.gitUrl }).from(repos)

  if (targetRepos.length === 0) {
    return c.json({ synced: 0, total: 0, failed: [] })
  }

  const CONCURRENCY = 3
  const queue = [...targetRepos]
  let active = 0
  let synced = 0
  const failed: Array<{ repoId: string; repoName: string; error: string }> = []

  await new Promise<void>((resolve) => {
    let finished = 0
    const total = queue.length
    function next() {
      while (active < CONCURRENCY && queue.length > 0) {
        const repo = queue.shift()!
        active++
        syncRepo(repo.id, repo.gitUrl)
          .then(() => {
            synced++
          })
          .catch((e) => {
            logger.warn({ err: e, repoId: repo.id }, "[dev/sync] repo sync failed")
            failed.push({
              repoId: repo.id,
              repoName: repo.name,
              error: e instanceof Error ? e.message : String(e),
            })
          })
          .finally(() => {
            active--
            finished++
            if (finished === total) resolve()
            else next()
          })
      }
    }
    next()
  })

  return c.json({ synced, total: targetRepos.length, failed })
})
