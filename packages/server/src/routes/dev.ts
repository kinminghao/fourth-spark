import { and, desc, eq, inArray, isNotNull } from "drizzle-orm"
import { Hono } from "hono"
import { z } from "zod"
import { db } from "../db/index"
import { customAgents, issues, milestones, pullRequests, repos, sessionLinks, sessions, tags } from "../db/schema"
import { type DeduplicatableDevItem, dedupeDevItemsByGitUrl, rewriteRemoteRepoUrls } from "../lib/peers/federation"
import { getLocalPeerIdentity } from "../lib/peers/identity"
import { extractPeerScopeParam, isPeerForwardedRequest, peerManager } from "../lib/peers/peer-manager"
import { parseQualifiedId, qualifyId } from "../lib/peers/types"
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

// GET /api/dev/issues?repoId=<optional>&state=<open|closed|all>&peerId=<optional>
devRoutes.get("/issues", async (c) => {
  const repoIdFilter = c.req.query("repoId")?.trim() || undefined
  const state = c.req.query("state") ?? "all"

  const remoteRepo = parseQualifiedId(repoIdFilter)
  if (remoteRepo) {
    const peer = await peerManager.getPeerRow(remoteRepo.peerId)
    if (!peer || peer.enabled !== 1) return c.json({ items: [], total: 0, tags: [], milestones: [] })
    const res = await peerManager.fetchPeerJson<{
      items: Array<Record<string, unknown>>
      tags: Array<Record<string, unknown>>
      milestones: Array<Record<string, unknown>>
    }>(peer, `/api/dev/issues?repoId=${encodeURIComponent(remoteRepo.innerId)}&state=${encodeURIComponent(state)}`)
    if (!res.ok) return c.json({ items: [], total: 0, tags: [], milestones: [] })
    const qRepo = qualifyId(peer.id, remoteRepo.innerId)
    const items = (res.data.items ?? []).map((item) => ({
      ...item,
      ...(typeof item.body === "string" ? { body: rewriteRemoteRepoUrls(item.body, remoteRepo.innerId, qRepo) } : {}),
      repoId: qRepo,
      peerId: peer.id,
      peerName: peer.name,
      isLocal: false,
    }))
    return c.json({
      items,
      total: items.length,
      tags: (res.data.tags ?? []).map((t) => ({ ...t, repoId: qRepo })),
      milestones: (res.data.milestones ?? []).map((m) => ({ ...m, repoId: qRepo })),
    })
  }

  const self = await getLocalPeerIdentity()
  const forwarded = isPeerForwardedRequest(c.req.raw)
  const peerScope = forwarded ? "local" : extractPeerScopeParam(c.req.raw)
  const includeLocal = !peerScope || peerScope === "all" || peerScope === "local" || peerScope === self.peerId

  const repoGitUrlMap = new Map<string, string>()
  const allItems: Array<DeduplicatableDevItem & Record<string, unknown>> = []
  const allTags: Array<Record<string, unknown>> = []
  const allMilestones: Array<Record<string, unknown>> = []

  if (includeLocal) {
    const repoRows = repoIdFilter
      ? await db
          .select({ id: repos.id, name: repos.name, gitUrl: repos.gitUrl })
          .from(repos)
          .where(eq(repos.id, repoIdFilter))
      : await db.select({ id: repos.id, name: repos.name, gitUrl: repos.gitUrl }).from(repos)

    for (const r of repoRows) repoGitUrlMap.set(r.id, r.gitUrl)

    if (repoRows.length > 0) {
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

      for (const row of issueRows) {
        allItems.push({
          ...row,
          body: rewriteIssueAttachments(row.body, row.repoId),
          repoName: repoNameMap.get(row.repoId) ?? row.repoId,
          gitUrl: repoGitUrlMap.get(row.repoId) ?? "",
          peerId: self.peerId,
          peerName: self.peerName,
          isLocal: true,
          sessionCount: sessionCountMap.get(row.id) ?? 0,
          activeAgent: activeAgentMap.get(row.id) ?? null,
        })
      }
      for (const m of milestoneRows) {
        allMilestones.push({ ...m, repoName: repoNameMap.get(m.repoId) ?? m.repoId })
      }
      for (const t of tagRows) {
        allTags.push({ ...t, repoName: repoNameMap.get(t.repoId) ?? t.repoId })
      }
    }
  }

  if (!forwarded && !repoIdFilter && peerScope !== "local" && peerScope !== self.peerId) {
    const remoteBatches = await peerManager.fanOutToPeers(peerScope, async (peer) => {
      const res = await peerManager.fetchPeerJson<{
        items: Array<DeduplicatableDevItem & Record<string, unknown>>
        tags: Array<Record<string, unknown>>
        milestones: Array<Record<string, unknown>>
      }>(peer, `/api/dev/issues?state=${encodeURIComponent(state)}`)
      return res.ok ? res.data : null
    })

    for (const { peer, result } of remoteBatches) {
      for (const item of result.items ?? []) {
        const innerRepoId = item.repoId
        const qRepoId = qualifyId(peer.id, innerRepoId)
        if (typeof item.gitUrl === "string" && item.gitUrl) {
          repoGitUrlMap.set(qRepoId, item.gitUrl)
        }
        allItems.push({
          ...item,
          ...(typeof item.body === "string" ? { body: rewriteRemoteRepoUrls(item.body, innerRepoId, qRepoId) } : {}),
          repoId: qRepoId,
          peerId: peer.id,
          peerName: peer.name,
          isLocal: false,
        })
      }
      for (const t of result.tags ?? []) {
        allTags.push({ ...t, repoId: qualifyId(peer.id, String(t.repoId ?? "")) })
      }
      for (const m of result.milestones ?? []) {
        allMilestones.push({ ...m, repoId: qualifyId(peer.id, String(m.repoId ?? "")) })
      }
    }
  }

  const deduped = !forwarded && !repoIdFilter ? dedupeDevItemsByGitUrl(allItems, repoGitUrlMap) : allItems

  return c.json({
    items: deduped,
    total: deduped.length,
    tags: allTags,
    milestones: allMilestones,
  })
})

// GET /api/dev/pulls?repoId=<optional>&state=<open|closed|merged|all>&peerId=<optional>
devRoutes.get("/pulls", async (c) => {
  const repoIdFilter = c.req.query("repoId")?.trim() || undefined
  const state = c.req.query("state") ?? "all"

  const remoteRepo = parseQualifiedId(repoIdFilter)
  if (remoteRepo) {
    const peer = await peerManager.getPeerRow(remoteRepo.peerId)
    if (!peer || peer.enabled !== 1) return c.json({ items: [], total: 0 })
    const res = await peerManager.fetchPeerJson<{ items: Array<Record<string, unknown>> }>(
      peer,
      `/api/dev/pulls?repoId=${encodeURIComponent(remoteRepo.innerId)}&state=${encodeURIComponent(state)}`,
    )
    if (!res.ok) return c.json({ items: [], total: 0 })
    const qRepo = qualifyId(peer.id, remoteRepo.innerId)
    const items = (res.data.items ?? []).map((item) => ({
      ...item,
      ...(typeof item.body === "string" ? { body: rewriteRemoteRepoUrls(item.body, remoteRepo.innerId, qRepo) } : {}),
      repoId: qRepo,
      peerId: peer.id,
      peerName: peer.name,
      isLocal: false,
    }))
    return c.json({ items, total: items.length })
  }

  const self = await getLocalPeerIdentity()
  const forwarded = isPeerForwardedRequest(c.req.raw)
  const peerScope = forwarded ? "local" : extractPeerScopeParam(c.req.raw)
  const includeLocal = !peerScope || peerScope === "all" || peerScope === "local" || peerScope === self.peerId

  const repoGitUrlMap = new Map<string, string>()
  const allItems: Array<DeduplicatableDevItem & Record<string, unknown>> = []

  if (includeLocal) {
    const repoRows = repoIdFilter
      ? await db
          .select({ id: repos.id, name: repos.name, gitUrl: repos.gitUrl })
          .from(repos)
          .where(eq(repos.id, repoIdFilter))
      : await db.select({ id: repos.id, name: repos.name, gitUrl: repos.gitUrl }).from(repos)

    for (const r of repoRows) repoGitUrlMap.set(r.id, r.gitUrl)

    if (repoRows.length > 0) {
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

      for (const row of prRows) {
        allItems.push({
          ...row,
          body: rewritePrAttachments(row.body, row.repoId),
          repoName: repoNameMap.get(row.repoId) ?? row.repoId,
          gitUrl: repoGitUrlMap.get(row.repoId) ?? "",
          peerId: self.peerId,
          peerName: self.peerName,
          isLocal: true,
          activeAgent: activeAgentMap.get(row.id) ?? null,
        })
      }
    }
  }

  if (!forwarded && !repoIdFilter && peerScope !== "local" && peerScope !== self.peerId) {
    const remoteBatches = await peerManager.fanOutToPeers(peerScope, async (peer) => {
      const res = await peerManager.fetchPeerJson<{
        items: Array<DeduplicatableDevItem & Record<string, unknown>>
      }>(peer, `/api/dev/pulls?state=${encodeURIComponent(state)}`)
      return res.ok ? res.data : null
    })
    for (const { peer, result } of remoteBatches) {
      for (const item of result.items ?? []) {
        const innerRepoId = item.repoId
        const qRepoId = qualifyId(peer.id, innerRepoId)
        if (typeof item.gitUrl === "string" && item.gitUrl) {
          repoGitUrlMap.set(qRepoId, item.gitUrl)
        }
        allItems.push({
          ...item,
          ...(typeof item.body === "string" ? { body: rewriteRemoteRepoUrls(item.body, innerRepoId, qRepoId) } : {}),
          repoId: qRepoId,
          peerId: peer.id,
          peerName: peer.name,
          isLocal: false,
        })
      }
    }
  }

  const deduped = !forwarded && !repoIdFilter ? dedupeDevItemsByGitUrl(allItems, repoGitUrlMap) : allItems
  return c.json({ items: deduped, total: deduped.length })
})

// POST /api/dev/sync — sync one repo (local or remote) or all repos across online peers
devRoutes.post("/sync", async (c) => {
  const [body, err] = await parseOptionalBody(c, DevSyncBody)
  if (err) return err

  const remoteRepo = parseQualifiedId(body.repoId)
  if (remoteRepo) {
    const peer = await peerManager.getPeerRow(remoteRepo.peerId)
    if (!peer || peer.enabled !== 1)
      return c.json({
        synced: 0,
        total: 1,
        failed: [{ repoId: body.repoId, repoName: body.repoId, error: "目标设备离线" }],
      })
    const res = await peerManager.fetchPeerJson<{
      synced: number
      total: number
      failed: Array<{ repoId: string; repoName: string; error: string }>
    }>(peer, "/api/dev/sync", {
      method: "POST",
      body: JSON.stringify({ repoId: remoteRepo.innerId }),
      timeoutMs: 30_000,
    })
    return c.json(
      res.ok
        ? res.data
        : { synced: 0, total: 1, failed: [{ repoId: body.repoId, repoName: body.repoId, error: res.error }] },
    )
  }

  const targetRepos = body.repoId
    ? await db
        .select({ id: repos.id, name: repos.name, gitUrl: repos.gitUrl })
        .from(repos)
        .where(eq(repos.id, body.repoId))
    : await db.select({ id: repos.id, name: repos.name, gitUrl: repos.gitUrl }).from(repos)

  let synced = 0
  let total = targetRepos.length
  const failed: Array<{ repoId: string; repoName: string; error: string }> = []

  if (targetRepos.length > 0) {
    const CONCURRENCY = 3
    const queue = [...targetRepos]
    let active = 0

    await new Promise<void>((resolve) => {
      let finished = 0
      const localTotal = queue.length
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
              if (finished === localTotal) resolve()
              else next()
            })
        }
      }
      next()
    })
  }

  if (!isPeerForwardedRequest(c.req.raw) && !body.repoId) {
    const remoteBatches = await peerManager.fanOutToPeers(extractPeerScopeParam(c.req.raw), async (peer) => {
      const res = await peerManager.fetchPeerJson<{
        synced: number
        total: number
        failed: Array<{ repoId: string; repoName: string; error: string }>
      }>(peer, "/api/dev/sync", { method: "POST", body: "{}", timeoutMs: 30_000 })
      return res.ok ? res.data : null
    })
    for (const { peer, result } of remoteBatches) {
      synced += result.synced ?? 0
      total += result.total ?? 0
      for (const f of result.failed ?? []) {
        failed.push({ ...f, repoId: qualifyId(peer.id, f.repoId) })
      }
    }
  }

  return c.json({ synced, total, failed })
})
