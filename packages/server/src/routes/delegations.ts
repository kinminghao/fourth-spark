import { Hono } from "hono"
import type { ContentfulStatusCode } from "hono/utils/http-status"
import { z } from "zod"
import {
  cancelDelegatedTask,
  type DelegationApiItem,
  DelegationError,
  type DelegationStatus,
  dispatchDelegatedTask,
  followupDelegatedTask,
  getDelegation,
  getDelegationOutput,
  listClusterNodes,
  listDelegations,
} from "../lib/delegation-service"
import { getLocalPeerIdentity } from "../lib/peers/identity"
import { isPeerForwardedRequest, peerManager } from "../lib/peers/peer-manager"
import { parseQualifiedId, qualifyId } from "../lib/peers/types"
import { parseBody } from "../lib/validation"

const DispatchDelegationBody = z.object({
  parentSessionId: z.string().min(1),
  parentRepoId: z.string().min(1),
  title: z.string().max(160).optional(),
  prompt: z.string().min(1),
  repo: z.string().optional(),
  peer: z.string().optional(),
  requiredTags: z.array(z.string().max(40)).max(10).optional(),
  preferRemote: z.boolean().optional(),
  agent: z.string().optional(),
  runtimeType: z.enum(["opencode", "claude-code", "antigravity", "codex"]).optional(),
  autoWakeParent: z.boolean().optional(),
  wakeMode: z.enum(["auto", "batch", "immediate"]).optional(),
  riskLevel: z.enum(["L0", "L1", "L2", "L3"]).optional(),
  acceptanceCriteria: z.array(z.string().min(1).max(600)).max(20).optional(),
  maxRounds: z.number().int().min(1).max(10).optional(),
  contextFrom: z.array(z.string().min(1)).max(10).optional(),
  useWorktree: z.boolean().optional(),
})

const FollowupDelegationBody = z.object({
  message: z.string().min(1),
  force: z.boolean().optional(),
  newPhase: z.boolean().optional(),
  title: z.string().min(1).max(160).optional(),
  riskLevel: z.enum(["L0", "L1", "L2", "L3"]).optional(),
  acceptanceCriteria: z.array(z.string().min(1).max(600)).max(20).optional(),
  maxRounds: z.number().int().min(1).max(10).optional(),
  wakeMode: z.enum(["auto", "batch", "immediate"]).optional(),
  contextFrom: z.array(z.string().min(1)).max(10).optional(),
})

const VALID_STATUSES = new Set<DelegationStatus>(["running", "needs_input", "completed", "failed", "cancelled"])

interface ReboundDelegationApiItem extends DelegationApiItem {
  qualifiedParentRepoId?: string
  ownerPeerId?: string | null
  ownerPeerName?: string
}

/**
 * Re-qualify delegation items returned by a remote owner peer so the current viewer
 * can click through to both parent and child sessions regardless of which peer ran them.
 */
function rebindDelegationForViewer(
  item: DelegationApiItem,
  ownerPeerId: string,
  ownerPeerName: string,
  selfPeerId: string,
): ReboundDelegationApiItem {
  const qualifiedParentRepoId = qualifyId(ownerPeerId, item.parentRepoId)
  // Child ran locally on ownerPeer -> from viewer's perspective it lives on ownerPeer
  if (!item.targetPeerId) {
    return {
      ...item,
      ownerPeerId,
      ownerPeerName,
      qualifiedParentRepoId,
      targetPeerId: ownerPeerId,
      qualifiedRepoId: qualifyId(ownerPeerId, item.targetRepoId),
      isRemote: true,
    }
  }
  // Child ran on the viewer's own machine -> from viewer's perspective it's local
  if (item.targetPeerId === selfPeerId) {
    return {
      ...item,
      ownerPeerId,
      ownerPeerName,
      qualifiedParentRepoId,
      targetPeerId: null,
      qualifiedRepoId: item.targetRepoId,
      isRemote: false,
    }
  }
  // Child ran on a third peer -> keep qualified with that peer
  return {
    ...item,
    ownerPeerId,
    ownerPeerName,
    qualifiedParentRepoId,
    qualifiedRepoId: qualifyId(item.targetPeerId, item.targetRepoId),
    isRemote: true,
  }
}

export const delegationRoutes = new Hono()

delegationRoutes.get("/nodes", async (c) => {
  const nodes = await listClusterNodes()
  return c.json({ nodes })
})

delegationRoutes.get("/", async (c) => {
  const parentSessionId = c.req.query("parentSessionId")?.trim() || undefined
  const parentRepoId = c.req.query("parentRepoId")?.trim() || undefined
  const scope = c.req.query("scope")?.trim() || undefined
  const rawStatus = c.req.query("status")?.trim()
  const status =
    rawStatus && VALID_STATUSES.has(rawStatus as DelegationStatus) ? (rawStatus as DelegationStatus) : undefined
  const refresh = c.req.query("refresh") !== "false"

  // If viewing a session hosted on a remote peer, forward query to that peer
  const qualifiedParent = parentRepoId ? parseQualifiedId(parentRepoId) : null
  if (qualifiedParent) {
    if (isPeerForwardedRequest(c.req.raw)) {
      return c.json({ error: "Multi-hop peer forwarding is not allowed" }, 403)
    }
    const peer = await peerManager.getPeerRow(qualifiedParent.peerId)
    if (peer?.enabled !== 1) {
      return c.json({ items: [] })
    }
    const qs = new URLSearchParams()
    if (parentSessionId) qs.set("parentSessionId", parentSessionId)
    qs.set("parentRepoId", qualifiedParent.innerId)
    if (status) qs.set("status", status)
    if (!refresh) qs.set("refresh", "false")
    const res = await peerManager.fetchPeerJson<{ items?: DelegationApiItem[] }>(
      peer,
      `/api/delegations?${qs.toString()}`,
      { timeoutMs: 8_000 },
    )
    if (!res.ok) {
      return c.json({ items: [] })
    }
    const self = await getLocalPeerIdentity()
    const items = (res.data?.items ?? []).map((item) =>
      rebindDelegationForViewer(item, peer.id, peer.name, self.peerId),
    )
    return c.json({ items })
  }

  const [self, localItems] = await Promise.all([
    getLocalPeerIdentity(),
    listDelegations({ parentSessionId, status, refresh }),
  ])
  const enrichedLocal: ReboundDelegationApiItem[] = localItems.map((item) => ({
    ...item,
    ownerPeerId: null,
    ownerPeerName: self.peerName,
    qualifiedParentRepoId: item.parentRepoId,
  }))

  // Aggregate delegations from online peers when requested by the global /delegations page
  if (scope === "all" && !parentSessionId && !isPeerForwardedRequest(c.req.raw)) {
    const qs = new URLSearchParams()
    if (status) qs.set("status", status)
    if (!refresh) qs.set("refresh", "false")
    const suffix = qs.toString() ? `?${qs.toString()}` : ""
    const remoteBatches = await peerManager.fanOutToPeers("all", async (peer) => {
      const res = await peerManager.fetchPeerJson<{ items?: DelegationApiItem[] }>(peer, `/api/delegations${suffix}`, {
        timeoutMs: 6_000,
      })
      if (!res.ok || !Array.isArray(res.data?.items)) return [] as ReboundDelegationApiItem[]
      return res.data.items.map((item) => rebindDelegationForViewer(item, peer.id, peer.name, self.peerId))
    })
    const merged: ReboundDelegationApiItem[] = [...enrichedLocal]
    for (const batch of remoteBatches) {
      merged.push(...batch.result)
    }
    merged.sort((a, b) => b.createdAt - a.createdAt)
    return c.json({ items: merged })
  }

  return c.json({ items: enrichedLocal })
})

delegationRoutes.get("/:id", async (c) => {
  const id = c.req.param("id")
  const parentRepoId = c.req.query("parentRepoId")?.trim() || undefined
  const refresh = c.req.query("refresh") !== "false"
  const full = c.req.query("full") === "1" || c.req.query("full") === "true"
  const section = c.req.query("section")?.trim() || undefined
  const rawOffset = c.req.query("offset")
  const rawLimit = c.req.query("limit")
  const offset = rawOffset !== undefined ? Number.parseInt(rawOffset, 10) : undefined
  const limit = rawLimit !== undefined ? Number.parseInt(rawLimit, 10) : undefined

  const qualifiedParent = parentRepoId ? parseQualifiedId(parentRepoId) : null
  if (qualifiedParent) {
    if (isPeerForwardedRequest(c.req.raw)) {
      return c.json({ error: "Multi-hop peer forwarding is not allowed" }, 403)
    }
    const peer = await peerManager.getPeerRow(qualifiedParent.peerId)
    if (peer?.enabled !== 1) {
      return c.json({ error: "Target peer is unavailable" }, 503)
    }
    const qs = new URLSearchParams({ refresh: refresh ? "true" : "false" })
    if (full) qs.set("full", "1")
    if (section) qs.set("section", section)
    if (Number.isFinite(offset)) qs.set("offset", String(offset))
    if (Number.isFinite(limit)) qs.set("limit", String(limit))
    const res = await peerManager.fetchPeerJson<DelegationApiItem>(
      peer,
      `/api/delegations/${encodeURIComponent(id)}?${qs.toString()}`,
      { timeoutMs: 8_000 },
    )
    if (!res.ok) {
      return c.json({ error: res.error }, (res.status ?? 502) as ContentfulStatusCode)
    }
    const self = await getLocalPeerIdentity()
    return c.json(rebindDelegationForViewer(res.data, peer.id, peer.name, self.peerId))
  }

  const item = await getDelegation(id, { refresh })
  if (!item) return c.json({ error: "Delegation not found" }, 404)
  if (full || section) {
    const fullOutput = await getDelegationOutput(id, {
      offset: Number.isFinite(offset) ? offset : undefined,
      limit: Number.isFinite(limit) ? limit : undefined,
      section,
    })
    return c.json({ ...item, fullOutput })
  }
  return c.json(item)
})

delegationRoutes.post("/", async (c) => {
  const [body, err] = await parseBody(c, DispatchDelegationBody)
  if (err) return err

  const qualifiedParent = parseQualifiedId(body.parentRepoId)
  if (qualifiedParent) {
    if (isPeerForwardedRequest(c.req.raw)) {
      return c.json({ error: "Multi-hop peer forwarding is not allowed" }, 403)
    }
    const peer = await peerManager.getPeerRow(qualifiedParent.peerId)
    if (peer?.enabled !== 1) {
      return c.json({ error: "Target peer is unavailable" }, 503)
    }
    const res = await peerManager.fetchPeerJson<DelegationApiItem>(peer, "/api/delegations", {
      method: "POST",
      body: JSON.stringify({ ...body, parentRepoId: qualifiedParent.innerId }),
      timeoutMs: 25_000,
    })
    if (!res.ok) {
      return c.json({ error: res.error }, (res.status ?? 502) as ContentfulStatusCode)
    }
    const self = await getLocalPeerIdentity()
    return c.json(rebindDelegationForViewer(res.data, peer.id, peer.name, self.peerId), 201)
  }

  try {
    const created = await dispatchDelegatedTask(body)
    return c.json(created, 201)
  } catch (e) {
    if (e instanceof DelegationError) {
      return c.json({ error: e.message }, e.status as ContentfulStatusCode)
    }
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 500)
  }
})

delegationRoutes.post("/:id/followup", async (c) => {
  const id = c.req.param("id")
  const parentRepoId = c.req.query("parentRepoId")?.trim() || undefined
  const [body, err] = await parseBody(c, FollowupDelegationBody)
  if (err) return err

  const qualifiedParent = parentRepoId ? parseQualifiedId(parentRepoId) : null
  if (qualifiedParent) {
    if (isPeerForwardedRequest(c.req.raw)) {
      return c.json({ error: "Multi-hop peer forwarding is not allowed" }, 403)
    }
    const peer = await peerManager.getPeerRow(qualifiedParent.peerId)
    if (peer?.enabled !== 1) {
      return c.json({ error: "Target peer is unavailable" }, 503)
    }
    const res = await peerManager.fetchPeerJson<DelegationApiItem>(
      peer,
      `/api/delegations/${encodeURIComponent(id)}/followup`,
      {
        method: "POST",
        body: JSON.stringify(body),
        timeoutMs: 20_000,
      },
    )
    if (!res.ok) {
      return c.json({ error: res.error }, (res.status ?? 502) as ContentfulStatusCode)
    }
    const self = await getLocalPeerIdentity()
    return c.json(rebindDelegationForViewer(res.data, peer.id, peer.name, self.peerId))
  }

  try {
    const updated = await followupDelegatedTask(id, body.message, {
      force: body.force ?? true,
      newPhase: body.newPhase,
      title: body.title,
      riskLevel: body.riskLevel,
      acceptanceCriteria: body.acceptanceCriteria,
      maxRounds: body.maxRounds,
      wakeMode: body.wakeMode,
      contextFrom: body.contextFrom,
    })
    return c.json(updated)
  } catch (e) {
    if (e instanceof DelegationError) {
      return c.json({ error: e.message }, e.status as ContentfulStatusCode)
    }
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 500)
  }
})

delegationRoutes.post("/:id/cancel", async (c) => {
  const id = c.req.param("id")
  const parentRepoId = c.req.query("parentRepoId")?.trim() || undefined

  const qualifiedParent = parentRepoId ? parseQualifiedId(parentRepoId) : null
  if (qualifiedParent) {
    if (isPeerForwardedRequest(c.req.raw)) {
      return c.json({ error: "Multi-hop peer forwarding is not allowed" }, 403)
    }
    const peer = await peerManager.getPeerRow(qualifiedParent.peerId)
    if (peer?.enabled !== 1) {
      return c.json({ error: "Target peer is unavailable" }, 503)
    }
    const res = await peerManager.fetchPeerJson<DelegationApiItem>(
      peer,
      `/api/delegations/${encodeURIComponent(id)}/cancel`,
      { method: "POST", timeoutMs: 10_000 },
    )
    if (!res.ok) {
      return c.json({ error: res.error }, (res.status ?? 502) as ContentfulStatusCode)
    }
    const self = await getLocalPeerIdentity()
    return c.json(rebindDelegationForViewer(res.data, peer.id, peer.name, self.peerId))
  }

  try {
    const cancelled = await cancelDelegatedTask(id)
    return c.json(cancelled)
  } catch (e) {
    if (e instanceof DelegationError) {
      return c.json({ error: e.message }, e.status as ContentfulStatusCode)
    }
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 500)
  }
})
