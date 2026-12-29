import { Hono } from "hono"
import { z } from "zod"
import { getLocalPeerIdentity } from "../lib/peers/identity"
import { extractPeerScopeParam, isPeerForwardedRequest, peerManager } from "../lib/peers/peer-manager"
import { parseQualifiedId, qualifyId } from "../lib/peers/types"
import { parseBody } from "../lib/validation"
import {
  getWorkOverview,
  getWorkProjectItems,
  isValidWorkViewId,
  listWorkViewItems,
  saveWorkProjectOrder,
  type WorkListItem,
  type WorkOverviewResponse,
  type WorkProjectItemsResponse,
  type WorkViewResponse,
} from "../lib/work-service"

const ProjectOrderBody = z.object({
  repoIds: z.array(z.string().min(1)).max(500),
})

export const workRoutes = new Hono()

workRoutes.get("/overview", async (c) => {
  const self = await getLocalPeerIdentity()
  const forwarded = isPeerForwardedRequest(c.req.raw)
  const peerScope = forwarded ? "local" : extractPeerScopeParam(c.req.raw)
  const includeLocal = !peerScope || peerScope === "all" || peerScope === "local" || peerScope === self.peerId

  const localOverview: WorkOverviewResponse = includeLocal
    ? await getWorkOverview()
    : {
        viewCounts: { running: 0, attention: 0, issues: 0, pulls: 0, recent: 0 },
        projects: [],
      }

  const viewCounts = { ...localOverview.viewCounts }
  const projects: Array<Record<string, unknown>> = localOverview.projects.map((p) => ({
    ...p,
    peerId: self.peerId,
    peerName: self.peerName,
    isLocal: true,
  }))

  if (!forwarded && peerScope !== "local" && peerScope !== self.peerId) {
    const remoteBatches = await peerManager.fanOutToPeers(peerScope, async (peer) => {
      const res = await peerManager.fetchPeerJson<WorkOverviewResponse>(peer, "/api/work/overview")
      return res.ok ? res.data : null
    })

    for (const { peer, result } of remoteBatches) {
      viewCounts.running += result.viewCounts?.running ?? 0
      viewCounts.attention += result.viewCounts?.attention ?? 0
      viewCounts.issues += result.viewCounts?.issues ?? 0
      viewCounts.pulls += result.viewCounts?.pulls ?? 0
      viewCounts.recent += result.viewCounts?.recent ?? 0
      for (const proj of result.projects ?? []) {
        projects.push({
          ...proj,
          repoId: qualifyId(peer.id, proj.repoId),
          peerId: peer.id,
          peerName: peer.name,
          isLocal: false,
        })
      }
    }
  }

  return c.json({ viewCounts, projects })
})

workRoutes.put("/projects/order", async (c) => {
  const [body, err] = await parseBody(c, ProjectOrderBody)
  if (err) return err
  const repoIds = await saveWorkProjectOrder(body.repoIds)
  return c.json({ ok: true, repoIds })
})

workRoutes.get("/projects/:repoId/items", async (c) => {
  const repoId = c.req.param("repoId")
  const rawLimit = Number(c.req.query("limit") ?? 6)
  const limit = Number.isFinite(rawLimit) ? rawLimit : 6

  const remoteRepo = parseQualifiedId(repoId)
  if (remoteRepo) {
    const peer = await peerManager.getPeerRow(remoteRepo.peerId)
    if (!peer || peer.enabled !== 1) return c.json({ error: "Peer offline" }, 502)
    const res = await peerManager.fetchPeerJson<WorkProjectItemsResponse>(
      peer,
      `/api/work/projects/${encodeURIComponent(remoteRepo.innerId)}/items?limit=${limit}`,
    )
    if (!res.ok) return c.json({ error: res.error }, (res.status as 404 | 500 | 502) ?? 502)
    const qualifyItem = <T extends WorkListItem>(item: T) => ({
      ...item,
      repoId,
      peerId: peer.id,
      peerName: peer.name,
      isLocal: false,
    })
    return c.json({
      ...res.data,
      repoId,
      peerId: peer.id,
      peerName: peer.name,
      isLocal: false,
      sessions: (res.data.sessions ?? []).map(qualifyItem),
      issues: (res.data.issues ?? []).map(qualifyItem),
      pulls: (res.data.pulls ?? []).map(qualifyItem),
    })
  }

  const data = await getWorkProjectItems(repoId, limit)
  if (!data) return c.json({ error: "Repository not found" }, 404)
  return c.json(data)
})

workRoutes.get("/views/:viewId", async (c) => {
  const viewId = c.req.param("viewId")
  if (!isValidWorkViewId(viewId)) {
    return c.json({ error: "Invalid work view" }, 400)
  }
  const repoId = c.req.query("repoId") || undefined
  const agentId = c.req.query("agentId") || undefined
  const q = c.req.query("q") || undefined
  const state = c.req.query("state") || undefined
  const rawLimit = c.req.query("limit")
  const rawOffset = c.req.query("offset")
  const limit = rawLimit ? Number(rawLimit) : undefined
  const offset = rawOffset ? Number(rawOffset) : undefined

  const remoteRepo = parseQualifiedId(repoId)
  if (remoteRepo) {
    const peer = await peerManager.getPeerRow(remoteRepo.peerId)
    if (!peer || peer.enabled !== 1) return c.json({ viewId, items: [], total: 0 })
    const qs = new URLSearchParams({ repoId: remoteRepo.innerId })
    if (agentId) qs.set("agentId", agentId)
    if (q) qs.set("q", q)
    if (state) qs.set("state", state)
    if (limit !== undefined && Number.isFinite(limit)) qs.set("limit", String(limit))
    if (offset !== undefined && Number.isFinite(offset)) qs.set("offset", String(offset))
    const res = await peerManager.fetchPeerJson<WorkViewResponse>(peer, `/api/work/views/${viewId}?${qs.toString()}`)
    if (!res.ok) return c.json({ viewId, items: [], total: 0 })
    return c.json({
      viewId,
      total: res.data.total ?? 0,
      items: (res.data.items ?? []).map((item) => ({
        ...item,
        repoId: qualifyId(peer.id, item.repoId),
        peerId: peer.id,
        peerName: peer.name,
        isLocal: false,
      })),
    })
  }

  const self = await getLocalPeerIdentity()
  const forwarded = isPeerForwardedRequest(c.req.raw)
  const peerScope = forwarded ? "local" : extractPeerScopeParam(c.req.raw)
  const includeLocal = !peerScope || peerScope === "all" || peerScope === "local" || peerScope === self.peerId

  const localRes = includeLocal
    ? await listWorkViewItems(viewId, {
        repoId,
        agentId,
        q,
        state,
        limit: limit !== undefined && Number.isFinite(limit) ? limit : undefined,
        offset: offset !== undefined && Number.isFinite(offset) ? offset : undefined,
      })
    : { viewId, items: [], total: 0 }

  const items: Array<Record<string, unknown>> = localRes.items.map((item) => ({
    ...item,
    peerId: self.peerId,
    peerName: self.peerName,
    isLocal: true,
  }))
  let total = localRes.total

  if (!forwarded && !repoId && peerScope !== "local" && peerScope !== self.peerId) {
    const qs = new URLSearchParams()
    if (agentId) qs.set("agentId", agentId)
    if (q) qs.set("q", q)
    if (state) qs.set("state", state)
    if (limit !== undefined && Number.isFinite(limit)) qs.set("limit", String(limit))
    const remoteBatches = await peerManager.fanOutToPeers(peerScope, async (peer) => {
      const res = await peerManager.fetchPeerJson<WorkViewResponse>(peer, `/api/work/views/${viewId}?${qs.toString()}`)
      return res.ok ? res.data : null
    })

    for (const { peer, result } of remoteBatches) {
      total += result.total ?? 0
      for (const item of result.items ?? []) {
        items.push({
          ...item,
          repoId: qualifyId(peer.id, item.repoId),
          peerId: peer.id,
          peerName: peer.name,
          isLocal: false,
        })
      }
    }
    items.sort((a, b) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0))
  }

  return c.json({
    viewId,
    items: limit !== undefined && Number.isFinite(limit) ? items.slice(0, limit) : items,
    total,
  })
})
