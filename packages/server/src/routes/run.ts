import { desc, eq, inArray } from "drizzle-orm"
import { Hono } from "hono"
import type { Session } from "../core/runtime-types"
import { db } from "../db/index"
import { fillDerivedSessionTitles, sessionRowToApi } from "../db/query"
import { issues, pullRequests, repos, sessionLinks, sessions as sessionsTable } from "../db/schema"
import { syncSessionsList } from "../db/sync"
import { getLocalPeerIdentity } from "../lib/peers/identity"
import { extractPeerScopeParam, isPeerForwardedRequest, peerManager } from "../lib/peers/peer-manager"
import { parseQualifiedId, qualifyId } from "../lib/peers/types"
import { runtimeManager } from "../lib/process-manager"
import { logger } from "../middleware/logger"

const DEFAULT_LIMIT = 200
const MAX_LIMIT = 500

export interface CrossRepoRunSession extends Record<string, unknown> {
  id: string
  repoId: string
  repoName: string
  title?: string
  pinnedAt?: number
  time?: { created?: number; updated?: number }
}

function sessionUpdatedTime(s: { time?: { created?: number; updated?: number } }): number {
  if (typeof s.time?.updated === "number") return s.time.updated
  if (typeof s.time?.created === "number") return s.time.created
  return 0
}

export function sortCrossRepoSessions<T extends { pinnedAt?: number; time?: { created?: number; updated?: number } }>(
  items: T[],
): T[] {
  return [...items].sort((a, b) => {
    const pa = typeof a.pinnedAt === "number" ? a.pinnedAt : undefined
    const pb = typeof b.pinnedAt === "number" ? b.pinnedAt : undefined
    if (pa && !pb) return -1
    if (!pa && pb) return 1
    if (pa && pb) return pb - pa
    return sessionUpdatedTime(b) - sessionUpdatedTime(a)
  })
}

async function collectLiveSessionsAndStatuses(repoRows: Array<{ id: string; name: string }>): Promise<{
  liveByRepo: Map<string, Session[]>
  statuses: Record<string, string>
}> {
  const liveByRepo = new Map<string, Session[]>()
  const statuses: Record<string, string> = {}

  await Promise.all(
    repoRows.map(async (repo) => {
      const clients = runtimeManager.listClients(repo.id)
      if (clients.length === 0) return

      const combined: Session[] = []
      const seen = new Set<string>()
      for (const client of clients) {
        try {
          const [list, statusMap] = await Promise.all([
            client.listSessions().catch(() => [] as Session[]),
            client.getSessionStatus().catch(() => ({}) as Record<string, { type?: string }>),
          ])

          if (list.length > 0 && !client.selfPersistsEvents) {
            syncSessionsList(list).catch((err) => {
              logger.warn({ err, repoId: repo.id }, "cross-repo session list sync failed")
            })
          }

          for (const item of list) {
            if (seen.has(item.id)) continue
            seen.add(item.id)
            combined.push(item)
          }

          for (const [sid, st] of Object.entries(statusMap)) {
            if (st?.type) {
              const prev = statuses[sid]
              if (st.type === "busy" || st.type === "retry" || !prev || (prev === "idle" && st.type === "error")) {
                statuses[sid] = st.type
              }
            }
          }
        } catch {
          // Ignore individual runtime errors
        }
      }
      if (combined.length > 0) {
        liveByRepo.set(repo.id, combined)
      }
    }),
  )

  return { liveByRepo, statuses }
}

async function loadLinksForSessions(sessionIds: string[]) {
  if (sessionIds.length === 0) return {}

  const linkRows = await db.select().from(sessionLinks).where(inArray(sessionLinks.sessionId, sessionIds))
  if (linkRows.length === 0) return {}

  const issueIds = [...new Set(linkRows.filter((l) => l.type === "issue").map((l) => l.targetId))]
  const prIds = [...new Set(linkRows.filter((l) => l.type === "pr").map((l) => l.targetId))]

  type LinkedIssueSummary = { id: string; number: number; title: string; state: string }
  type LinkedPrSummary = { id: string; number: number; title: string; state: string; mergedAt: number | null }

  const [issueRows, prRows]: [LinkedIssueSummary[], LinkedPrSummary[]] = await Promise.all([
    issueIds.length > 0
      ? db
          .select({ id: issues.id, number: issues.number, title: issues.title, state: issues.state })
          .from(issues)
          .where(inArray(issues.id, issueIds))
      : Promise.resolve<LinkedIssueSummary[]>([]),
    prIds.length > 0
      ? db
          .select({
            id: pullRequests.id,
            number: pullRequests.number,
            title: pullRequests.title,
            state: pullRequests.state,
            mergedAt: pullRequests.mergedAt,
          })
          .from(pullRequests)
          .where(inArray(pullRequests.id, prIds))
      : Promise.resolve<LinkedPrSummary[]>([]),
  ])

  const issueMap = new Map(issueRows.map((r) => [r.id, r]))
  const prMap = new Map(prRows.map((r) => [r.id, r]))

  const result: Record<string, { issues: typeof issueRows; pullRequests: typeof prRows }> = {}
  for (const link of linkRows) {
    if (!result[link.sessionId]) result[link.sessionId] = { issues: [], pullRequests: [] }
    if (link.type === "issue") {
      const row = issueMap.get(link.targetId)
      if (row) result[link.sessionId].issues.push(row)
    } else {
      const row = prMap.get(link.targetId)
      if (row) result[link.sessionId].pullRequests.push(row)
    }
  }
  return result
}

export const runRoutes = new Hono()

// GET /api/run/sessions?repoId=<optional>&limit=<optional>&peerId=<optional>
runRoutes.get("/sessions", async (c) => {
  const repoIdFilter = c.req.query("repoId")?.trim() || undefined
  const rawLimit = Number(c.req.query("limit") ?? DEFAULT_LIMIT)
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), MAX_LIMIT) : DEFAULT_LIMIT

  // If filtering by a remote qualified repoId, fetch directly from that peer.
  const remoteRepo = parseQualifiedId(repoIdFilter)
  if (remoteRepo) {
    const peer = await peerManager.getPeerRow(remoteRepo.peerId)
    if (!peer || peer.enabled !== 1) {
      return c.json({ items: [], total: 0, statuses: {}, allLinks: {} })
    }
    const res = await peerManager.fetchPeerJson<{
      items: CrossRepoRunSession[]
      total: number
      statuses: Record<string, string>
      allLinks: Record<string, unknown>
    }>(peer, `/api/run/sessions?repoId=${encodeURIComponent(remoteRepo.innerId)}&limit=${limit}`)
    if (!res.ok) {
      return c.json({ items: [], total: 0, statuses: {}, allLinks: {} })
    }
    const qualifiedItems = (res.data.items ?? []).map((item) => ({
      ...item,
      repoId: qualifyId(peer.id, item.repoId),
      peerId: peer.id,
      peerName: peer.name,
      isLocal: false,
    }))
    return c.json({
      items: qualifiedItems,
      total: qualifiedItems.length,
      statuses: res.data.statuses ?? {},
      allLinks: res.data.allLinks ?? {},
    })
  }

  const self = await getLocalPeerIdentity()
  const forwarded = isPeerForwardedRequest(c.req.raw)
  const peerScope = forwarded ? "local" : extractPeerScopeParam(c.req.raw)
  const includeLocal = !peerScope || peerScope === "all" || peerScope === "local" || peerScope === self.peerId

  let merged: CrossRepoRunSession[] = []
  const statuses: Record<string, string> = {}
  const allLinks: Record<string, { issues: unknown[]; pullRequests: unknown[] }> = {}

  if (includeLocal) {
    const repoRows = repoIdFilter
      ? await db.select({ id: repos.id, name: repos.name }).from(repos).where(eq(repos.id, repoIdFilter))
      : await db.select({ id: repos.id, name: repos.name }).from(repos)

    if (repoRows.length > 0) {
      const repoIds = repoRows.map((r) => r.id)
      const repoNameMap = new Map(repoRows.map((r) => [r.id, r.name]))

      const [dbRows, { liveByRepo, statuses: localStatuses }] = await Promise.all([
        db
          .select()
          .from(sessionsTable)
          .where(inArray(sessionsTable.repoId, repoIds))
          .orderBy(desc(sessionsTable.timeUpdated))
          .limit(limit),
        collectLiveSessionsAndStatuses(repoRows),
      ])

      Object.assign(statuses, localStatuses)

      const dbRowMap = new Map(dbRows.map((r) => [r.id, r]))
      const mergedMap = new Map<string, CrossRepoRunSession>()

      for (const [repoId, liveList] of liveByRepo.entries()) {
        const repoName = repoNameMap.get(repoId) ?? repoId
        for (const s of liveList) {
          const row = dbRowMap.get(s.id)
          if (row?.title?.startsWith("[internal]") || s.title?.startsWith("[internal]")) continue
          mergedMap.set(s.id, {
            ...s,
            repoId,
            repoName,
            peerId: self.peerId,
            peerName: self.peerName,
            isLocal: true,
            issueId: row?.issueId ?? undefined,
            ...(row?.title ? { title: row.title } : {}),
            ...(row?.parentId && !s.parentID ? { parentID: row.parentId } : {}),
            ...(row?.completedAt ? { completedAt: row.completedAt } : {}),
            ...(row?.pinnedAt ? { pinnedAt: row.pinnedAt } : {}),
            runtimeType: row?.runtimeType ?? "opencode",
            runtimeSessionId: row?.runtimeSessionId ?? s.id,
          })
        }
      }

      for (const row of dbRows) {
        if (mergedMap.has(row.id)) continue
        if (row.title?.startsWith("[internal]")) continue
        if (!row.repoId) continue
        const apiItem = sessionRowToApi(row)
        mergedMap.set(row.id, {
          ...apiItem,
          repoId: row.repoId,
          repoName: repoNameMap.get(row.repoId) ?? row.repoId,
          peerId: self.peerId,
          peerName: self.peerName,
          isLocal: true,
        })
      }

      merged = sortCrossRepoSessions(Array.from(mergedMap.values())).slice(0, limit)
      await fillDerivedSessionTitles(merged)
      const localLinks = await loadLinksForSessions(merged.map((s) => s.id))
      Object.assign(allLinks, localLinks)
    }
  }

  // Fan out to online peers when listing across all repos (unfiltered by local repoId)
  if (!forwarded && !repoIdFilter && peerScope !== "local" && peerScope !== self.peerId) {
    const remoteBatches = await peerManager.fanOutToPeers(peerScope, async (peer) => {
      const res = await peerManager.fetchPeerJson<{
        items: CrossRepoRunSession[]
        statuses: Record<string, string>
        allLinks: Record<string, { issues: unknown[]; pullRequests: unknown[] }>
      }>(peer, `/api/run/sessions?limit=${limit}`)
      return res.ok ? res.data : null
    })

    for (const { peer, result } of remoteBatches) {
      for (const item of result.items ?? []) {
        merged.push({
          ...item,
          repoId: qualifyId(peer.id, item.repoId),
          peerId: peer.id,
          peerName: peer.name,
          isLocal: false,
        })
      }
      if (result.statuses) Object.assign(statuses, result.statuses)
      if (result.allLinks) Object.assign(allLinks, result.allLinks)
    }
    merged = sortCrossRepoSessions(merged).slice(0, limit)
  }

  return c.json({
    items: merged,
    total: merged.length,
    statuses,
    allLinks,
  })
})
