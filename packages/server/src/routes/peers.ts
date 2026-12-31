import { Hono } from "hono"
import type { ContentfulStatusCode } from "hono/utils/http-status"
import { z } from "zod"
import { getLocalPeerIdentity, updateLocalPeerIdentity } from "../lib/peers/identity"
import {
  isPeerForwardedRequest,
  PeerAuthError,
  PeerBadRequestError,
  PeerUnreachableError,
  peerManager,
} from "../lib/peers/peer-manager"
import {
  applySyncDelta,
  exportSyncDelta,
  type SyncDeltaPayload,
  syncAllOnlinePeers,
  syncWithPeer,
} from "../lib/peers/sync-engine"
import { parseBody } from "../lib/validation"

const SyncScopePatchSchema = z.object({
  customAgents: z.boolean().optional(),
  promptFragments: z.boolean().optional(),
  agentMemories: z.boolean().optional(),
  agentsMd: z.boolean().optional(),
  settings: z.boolean().optional(),
  gitHosts: z.boolean().optional(),
  commanderConfig: z.boolean().optional(),
  commanderProfiles: z.boolean().optional(),
  commanderAssets: z.boolean().optional(),
})

const UpdateSelfBody = z.object({
  peerName: z.string().min(1).max(100).optional(),
  advertisedUrl: z.string().max(300).nullable().optional(),
  regenerateToken: z.boolean().optional(),
  syncScope: SyncScopePatchSchema.optional(),
  tags: z.array(z.string().max(40)).max(20).optional(),
  description: z.string().max(300).optional(),
})

const AddPeerBody = z.object({
  url: z.string().min(1).max(300),
  pairToken: z.string().min(1).max(256),
  name: z.string().max(100).optional(),
})

const UpdatePeerBody = z.object({
  name: z.string().min(1).max(100).optional(),
  url: z.string().min(1).max(300).optional(),
  authToken: z.string().min(1).max(256).optional(),
  enabled: z.boolean().optional(),
})

const RuntimeHealthEntrySchema = z.object({
  installed: z.boolean(),
  enabled: z.boolean(),
  version: z.string().optional(),
  health: z.enum(["healthy", "degraded", "unavailable"]),
  reason: z.string().optional(),
  checkedAt: z.number(),
  cooldownUntil: z.number().optional(),
  authStatus: z.enum(["authenticated", "unauthenticated", "expired", "unknown"]).optional(),
  authMethod: z.string().optional(),
  quotaStatus: z.enum(["ok", "low", "exhausted", "unknown"]).optional(),
  quotaMinRemainingPercent: z.number().min(0).max(100).optional(),
  quotaResetAt: z.number().optional(),
  quotaSummary: z.string().optional(),
})

const HandshakeBody = z.object({
  peerId: z.string().min(1),
  peerName: z.string().min(1),
  url: z.string().nullable().optional(),
  token: z.string().min(1),
  callerToken: z.string().min(1),
  capabilities: z
    .object({
      runtimes: z.array(z.string()),
      runtimeHealth: z.record(z.string(), RuntimeHealthEntrySchema).optional(),
      version: z.string().optional(),
      hostname: z.string().optional(),
      platform: z.string().optional(),
      tags: z.array(z.string().max(40)).max(20).optional(),
      description: z.string().max(300).optional(),
    })
    .optional(),
})

export const peerRoutes = new Hono()

// ---------------------------------------------------------------------------
// Local Peer Identity
// ---------------------------------------------------------------------------

peerRoutes.get("/self", async (c) => {
  const self = await getLocalPeerIdentity()
  return c.json(self)
})

peerRoutes.put("/self", async (c) => {
  const [body, err] = await parseBody(c, UpdateSelfBody)
  if (err) return err
  try {
    const updated = await updateLocalPeerIdentity(body)
    peerManager.broadcastChange({ type: "peers.changed", reason: "self_updated", ts: Date.now() })
    return c.json(updated)
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 400)
  }
})

// ---------------------------------------------------------------------------
// Peer-to-Peer Internal Endpoints (Authenticated via Peer Token)
// ---------------------------------------------------------------------------

peerRoutes.post("/handshake", async (c) => {
  const [body, err] = await parseBody(c, HandshakeBody)
  if (err) return err
  try {
    const result = await peerManager.handleIncomingHandshake(body)
    return c.json(result)
  } catch (e) {
    if (e instanceof PeerAuthError) return c.json({ error: e.message }, 401)
    if (e instanceof PeerBadRequestError) return c.json({ error: e.message }, 400)
    throw e
  }
})

peerRoutes.get("/internal/ping", async (c) => {
  const auth = await peerManager.verifyIncomingPeerAuth(c.req.raw)
  if (!auth.ok) return c.json({ error: "Unauthorized peer" }, 401)
  const refreshParam = c.req.query("refresh")
  const refresh = refreshParam === "1" || refreshParam === "true"
  const runtimeType = c.req.query("runtimeType")?.trim() || undefined
  const hb = await peerManager.buildLocalHeartbeat({ refresh, runtimeType })
  return c.json(hb)
})

peerRoutes.get("/internal/sync/export", async (c) => {
  const auth = await peerManager.verifyIncomingPeerAuth(c.req.raw)
  if (!auth.ok) return c.json({ error: "Unauthorized peer" }, 401)
  const rawSince = Number(c.req.query("since") ?? 0)
  const since = Number.isFinite(rawSince) && rawSince > 0 ? Math.floor(rawSince) : 0
  const delta = await exportSyncDelta(since)
  return c.json(delta)
})

peerRoutes.post("/internal/sync/apply", async (c) => {
  const auth = await peerManager.verifyIncomingPeerAuth(c.req.raw)
  if (!auth.ok) return c.json({ error: "Unauthorized peer" }, 401)
  const payload = (await c.req.json().catch(() => null)) as SyncDeltaPayload | null
  if (!payload || typeof payload !== "object") {
    return c.json({ error: "Invalid sync payload" }, 400)
  }
  const result = await applySyncDelta(payload)
  return c.json(result)
})

// ---------------------------------------------------------------------------
// Peer Management & Sync Triggers (Local Web UI)
// ---------------------------------------------------------------------------

peerRoutes.get("/", async (c) => {
  const [self, peers] = await Promise.all([getLocalPeerIdentity(), peerManager.listPeers()])
  return c.json({ self, peers })
})

peerRoutes.post("/", async (c) => {
  const [body, err] = await parseBody(c, AddPeerBody)
  if (err) return err
  try {
    const peer = await peerManager.addPeer(body)
    return c.json(peer, 201)
  } catch (e) {
    if (e instanceof PeerAuthError || e instanceof PeerBadRequestError || e instanceof PeerUnreachableError) {
      return c.json({ error: e.message }, e.status as ContentfulStatusCode)
    }
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 400)
  }
})

peerRoutes.post("/sync-all", async (c) => {
  const full = c.req.query("full") === "true"
  const results = await syncAllOnlinePeers({ full })
  return c.json({ ok: true, results })
})

peerRoutes.patch("/:peerId", async (c) => {
  const peerId = c.req.param("peerId")
  const [body, err] = await parseBody(c, UpdatePeerBody)
  if (err) return err
  try {
    const updated = await peerManager.updatePeer(peerId, body)
    if (!updated) return c.json({ error: "Peer not found" }, 404)
    return c.json(updated)
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 400)
  }
})

peerRoutes.delete("/:peerId", async (c) => {
  const peerId = c.req.param("peerId")
  const removed = await peerManager.removePeer(peerId)
  if (!removed) return c.json({ error: "Peer not found" }, 404)
  return c.json({ ok: true })
})

peerRoutes.post("/:peerId/ping", async (c) => {
  const peerId = c.req.param("peerId")
  const peer = await peerManager.getPeerRow(peerId)
  if (!peer) return c.json({ error: "Peer not found" }, 404)
  const online = await peerManager.pingPeer(peer)
  const refreshed = await peerManager.getPeerRow(peerId)
  return c.json({ online, peer: refreshed ? peerManager.toPeerInfo(refreshed) : null })
})

peerRoutes.post("/:peerId/sync", async (c) => {
  const peerId = c.req.param("peerId")
  const peer = await peerManager.getPeerRow(peerId)
  if (!peer) return c.json({ error: "Peer not found" }, 404)
  const full = c.req.query("full") === "true"
  try {
    const summary = await syncWithPeer(peer, { full })
    return c.json({ ok: true, summary })
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 502)
  }
})

// Generic authenticated proxy to a peer's API (e.g. /api/peers/:peerId/proxy/api/fs/browse)
peerRoutes.all("/:peerId/proxy/*", async (c) => {
  if (isPeerForwardedRequest(c.req.raw)) {
    return c.json({ error: "Multi-hop peer proxying is not allowed" }, 403)
  }
  const peerId = c.req.param("peerId")
  const reqUrl = new URL(c.req.url)
  const prefix = `/api/peers/${encodeURIComponent(peerId)}/proxy`
  const rawPrefix = `/api/peers/${peerId}/proxy`
  let subPath = reqUrl.pathname
  if (subPath.startsWith(prefix)) subPath = subPath.slice(prefix.length)
  else if (subPath.startsWith(rawPrefix)) subPath = subPath.slice(rawPrefix.length)
  if (!subPath.startsWith("/")) subPath = `/${subPath}`
  const targetPathWithQuery = `${subPath}${reqUrl.search}`
  return peerManager.proxyRequestToPeer(peerId, targetPathWithQuery, c.req.raw)
})
