import { Hono } from "hono"
import { streamSSE } from "hono/streaming"
import {
  applyInboxAction,
  batchApplyInboxAction,
  computeInboxPriority,
  type InboxAction,
  type InboxBucket,
  type InboxEventType,
  listInboxItems,
  parseInboxSources,
  subscribeInboxEvents,
} from "../lib/inbox-service"
import { getLocalPeerIdentity } from "../lib/peers/identity"
import { extractPeerScopeParam, isPeerForwardedRequest, peerManager } from "../lib/peers/peer-manager"
import { parseQualifiedId, qualifyId } from "../lib/peers/types"

const VALID_BUCKETS = new Set<InboxBucket>(["inbox", "running", "bookmarked", "snoozed", "archived"])
const VALID_ACTIONS = new Set<string>([
  "read",
  "unread",
  "archive",
  "unarchive",
  "complete",
  "reopen",
  "snooze",
  "bookmark",
  "unbookmark",
])
const ACTION_ALIASES: Record<string, InboxAction> = {
  complete: "archive",
  reopen: "unarchive",
}
const BATCH_ACTION_ALIASES: Record<string, "mark_all_read" | "archive_read" | "archive"> = {
  mark_all_read: "mark_all_read",
  archive_read: "archive_read",
  complete_read: "archive_read",
  archive: "archive",
  complete: "archive",
}
const HEARTBEAT_MS = 30_000

/**
 * Defensive filter when merging inbox items returned by a remote peer.
 * Older peers that don't recognize newer buckets (e.g. `bookmarked`) silently
 * fall back to `bucket=inbox` and return unbookmarked inbox items (including PRs/Issues).
 */
export function filterRemoteInboxItemsForBucket(
  items: Array<Record<string, unknown>>,
  bucket: InboxBucket,
): Array<Record<string, unknown>> {
  if (bucket === "bookmarked") {
    return items.filter((item) => item.triageStatus === "bookmarked")
  }
  return items
}

/**
 * Sorts merged local + remote peer inbox items using the same bucket & priority
 * semantics as `sortInboxItems`, so multi-peer merging never buries unread /
 * needs_input / error items beneath older read entries.
 */
export function sortMergedInboxItems(items: Array<Record<string, unknown>>, bucket: InboxBucket): void {
  if (bucket === "bookmarked") {
    items.sort((a, b) => Number(b.bookmarkedAt ?? b.lastEventAt ?? 0) - Number(a.bookmarkedAt ?? a.lastEventAt ?? 0))
    return
  }
  if (bucket === "snoozed") {
    items.sort((a, b) => Number(a.snoozedUntil ?? 0) - Number(b.snoozedUntil ?? 0))
    return
  }
  if (bucket === "archived") {
    items.sort((a, b) => Number(b.archivedAt ?? b.lastEventAt ?? 0) - Number(a.archivedAt ?? a.lastEventAt ?? 0))
    return
  }
  if (bucket === "running") {
    items.sort((a, b) => Number(b.lastEventAt ?? 0) - Number(a.lastEventAt ?? 0))
    return
  }
  items.sort((a, b) => {
    const pa = computeInboxPriority({
      eventType: (typeof a.eventType === "string" ? a.eventType : "completed") as InboxEventType,
      readAt: typeof a.readAt === "number" ? a.readAt : null,
    })
    const pb = computeInboxPriority({
      eventType: (typeof b.eventType === "string" ? b.eventType : "completed") as InboxEventType,
      readAt: typeof b.readAt === "number" ? b.readAt : null,
    })
    if (pa !== pb) return pa - pb
    return Number(b.lastEventAt ?? 0) - Number(a.lastEventAt ?? 0)
  })
}

export const inboxRoutes = new Hono()

inboxRoutes.get("/", async (c) => {
  const rawBucket = c.req.query("bucket") as InboxBucket | undefined
  const bucket: InboxBucket = rawBucket && VALID_BUCKETS.has(rawBucket) ? rawBucket : "inbox"
  const repoId = c.req.query("repoId") || undefined
  const agent = c.req.query("agent") || undefined
  const rawSources = c.req.query("sources") || undefined
  const sources = parseInboxSources(rawSources)

  const remoteRepo = parseQualifiedId(repoId)
  if (remoteRepo) {
    const peer = await peerManager.getPeerRow(remoteRepo.peerId)
    if (!peer || peer.enabled !== 1) {
      return c.json({ items: [], counts: { inbox: 0, unread: 0, running: 0, bookmarked: 0, snoozed: 0, archived: 0 } })
    }
    const qs = new URLSearchParams({ bucket, repoId: remoteRepo.innerId })
    if (agent) qs.set("agent", agent)
    if (rawSources) qs.set("sources", rawSources)
    const res = await peerManager.fetchPeerJson<{
      items: Array<Record<string, unknown>>
      counts: { inbox: number; unread: number; running: number; bookmarked?: number; snoozed: number; archived: number }
    }>(peer, `/api/inbox?${qs.toString()}`)
    if (!res.ok) {
      return c.json({ items: [], counts: { inbox: 0, unread: 0, running: 0, bookmarked: 0, snoozed: 0, archived: 0 } })
    }
    const items = filterRemoteInboxItemsForBucket(res.data.items ?? [], bucket).map((item) => ({
      ...item,
      itemKey: qualifyId(peer.id, String(item.itemKey ?? "")),
      repoId: qualifyId(peer.id, String(item.repoId ?? "")),
      peerId: peer.id,
      peerName: peer.name,
      isLocal: false,
    }))
    const counts = {
      ...res.data.counts,
      bookmarked: res.data.counts?.bookmarked ?? 0,
    }
    return c.json({ items, counts })
  }

  const self = await getLocalPeerIdentity()
  const forwarded = isPeerForwardedRequest(c.req.raw)
  const peerScope = forwarded ? "local" : extractPeerScopeParam(c.req.raw)
  const includeLocal = !peerScope || peerScope === "all" || peerScope === "local" || peerScope === self.peerId

  const localRes = includeLocal
    ? await listInboxItems({ bucket, repoId, agent, sources })
    : { items: [], counts: { inbox: 0, unread: 0, running: 0, bookmarked: 0, snoozed: 0, archived: 0 } }

  const items: Array<Record<string, unknown>> = localRes.items.map((item) => ({
    ...item,
    peerId: self.peerId,
    peerName: self.peerName,
    isLocal: true,
  }))
  const counts = { ...localRes.counts }

  if (!forwarded && !repoId && peerScope !== "local" && peerScope !== self.peerId) {
    const qs = new URLSearchParams({ bucket })
    if (agent) qs.set("agent", agent)
    if (rawSources) qs.set("sources", rawSources)
    const remoteBatches = await peerManager.fanOutToPeers(peerScope, async (peer) => {
      const res = await peerManager.fetchPeerJson<{
        items: Array<Record<string, unknown>>
        counts: {
          inbox: number
          unread: number
          running: number
          bookmarked?: number
          snoozed: number
          archived: number
        }
      }>(peer, `/api/inbox?${qs.toString()}`)
      return res.ok ? res.data : null
    })

    for (const { peer, result } of remoteBatches) {
      for (const item of filterRemoteInboxItemsForBucket(result.items ?? [], bucket)) {
        items.push({
          ...item,
          itemKey: qualifyId(peer.id, String(item.itemKey ?? "")),
          repoId: qualifyId(peer.id, String(item.repoId ?? "")),
          peerId: peer.id,
          peerName: peer.name,
          isLocal: false,
        })
      }
      if (result.counts) {
        counts.inbox += result.counts.inbox ?? 0
        counts.unread += result.counts.unread ?? 0
        counts.running += result.counts.running ?? 0
        counts.bookmarked += result.counts.bookmarked ?? 0
        counts.snoozed += result.counts.snoozed ?? 0
        counts.archived += result.counts.archived ?? 0
      }
    }

    sortMergedInboxItems(items, bucket)
  }

  return c.json({ items, counts })
})

inboxRoutes.patch("/:sessionId", async (c) => {
  const idOrKey = decodeURIComponent(c.req.param("sessionId"))
  const remote = parseQualifiedId(idOrKey)
  if (remote) {
    return peerManager.proxyRequestToPeer(
      remote.peerId,
      `/api/inbox/${encodeURIComponent(remote.innerId)}`,
      c.req.raw,
      (json, peer) => {
        if (json && typeof json === "object") {
          const obj = json as Record<string, unknown>
          return {
            ...obj,
            ...(typeof obj.itemKey === "string" ? { itemKey: qualifyId(peer.id, obj.itemKey) } : {}),
            ...(typeof obj.repoId === "string" ? { repoId: qualifyId(peer.id, obj.repoId) } : {}),
            peerId: peer.id,
            peerName: peer.name,
            isLocal: false,
          }
        }
        return json
      },
    )
  }

  const body = (await c.req.json().catch(() => null)) as {
    action?: string
    snoozedUntil?: number
  } | null

  const rawAction = body?.action
  if (!rawAction || !VALID_ACTIONS.has(rawAction)) {
    return c.json({ error: "Invalid inbox action" }, 400)
  }
  const action = (ACTION_ALIASES[rawAction] ?? rawAction) as InboxAction

  const updated = await applyInboxAction(idOrKey, action, {
    snoozedUntil: typeof body?.snoozedUntil === "number" ? body.snoozedUntil : undefined,
  })
  if (!updated) {
    return c.json({ error: "Inbox item not found" }, 404)
  }
  return c.json(updated)
})

inboxRoutes.post("/batch", async (c) => {
  const body = (await c.req.json().catch(() => null)) as {
    action?: "mark_all_read" | "archive_read" | "archive"
    sessionIds?: string[]
    itemKeys?: string[]
    repoId?: string
    sources?: string[]
  } | null

  const resolvedAction = body?.action ? BATCH_ACTION_ALIASES[body.action] : undefined
  if (!body || !resolvedAction) {
    return c.json({ error: "Invalid batch action" }, 400)
  }

  const remoteRepo = parseQualifiedId(body.repoId)
  if (remoteRepo) {
    const peer = await peerManager.getPeerRow(remoteRepo.peerId)
    if (!peer || peer.enabled !== 1) return c.json({ ok: true, affected: 0 })
    const res = await peerManager.fetchPeerJson<{ ok: boolean; affected: number }>(peer, "/api/inbox/batch", {
      method: "POST",
      body: JSON.stringify({ ...body, repoId: remoteRepo.innerId }),
    })
    return c.json(res.ok ? res.data : { ok: true, affected: 0 })
  }

  // Partition itemKeys by peer when explicit keys are provided
  if (Array.isArray(body.itemKeys) && body.itemKeys.length > 0) {
    const localKeys: string[] = []
    const byPeer = new Map<string, string[]>()
    for (const k of body.itemKeys) {
      const parsed = parseQualifiedId(k)
      if (parsed) {
        const list = byPeer.get(parsed.peerId) ?? []
        list.push(parsed.innerId)
        byPeer.set(parsed.peerId, list)
      } else {
        localKeys.push(k)
      }
    }

    let totalAffected = 0
    if (localKeys.length > 0) {
      totalAffected += await batchApplyInboxAction({ action: resolvedAction, itemKeys: localKeys })
    }
    for (const [peerId, innerKeys] of byPeer.entries()) {
      const peer = await peerManager.getPeerRow(peerId)
      if (!peer || peer.enabled !== 1) continue
      const res = await peerManager.fetchPeerJson<{ ok: boolean; affected: number }>(peer, "/api/inbox/batch", {
        method: "POST",
        body: JSON.stringify({ action: resolvedAction, itemKeys: innerKeys }),
      })
      if (res.ok) totalAffected += res.data.affected ?? 0
    }
    return c.json({ ok: true, affected: totalAffected })
  }

  let affected = await batchApplyInboxAction({
    action: resolvedAction,
    sessionIds: Array.isArray(body.sessionIds) ? body.sessionIds : undefined,
    repoId: typeof body.repoId === "string" && body.repoId ? body.repoId : undefined,
    sources: Array.isArray(body.sources) ? parseInboxSources(body.sources) : undefined,
  })

  if (!isPeerForwardedRequest(c.req.raw) && !body.repoId && !body.sessionIds?.length) {
    const remoteBatches = await peerManager.fanOutToPeers(extractPeerScopeParam(c.req.raw), async (peer) => {
      const res = await peerManager.fetchPeerJson<{ ok: boolean; affected: number }>(peer, "/api/inbox/batch", {
        method: "POST",
        body: JSON.stringify({ action: resolvedAction }),
      })
      return res.ok ? (res.data.affected ?? 0) : 0
    })
    for (const b of remoteBatches) affected += b.result
  }

  return c.json({ ok: true, affected })
})

inboxRoutes.get("/events", (c) => {
  return streamSSE(c, async (stream) => {
    let closed = false
    const unsubscribe = subscribeInboxEvents((evt) => {
      if (closed) return
      void stream.writeSSE({ event: evt.type, data: JSON.stringify(evt) }).catch(() => {})
    })
    const unsubscribeRemote = peerManager.subscribeRemoteInbox((evt) => {
      if (closed) return
      void stream.writeSSE({ event: evt.event, data: JSON.stringify(evt.data) }).catch(() => {})
    })

    const heartbeat = setInterval(() => {
      if (closed) return
      void stream.writeSSE({ event: "heartbeat", data: "{}" }).catch(() => {})
    }, HEARTBEAT_MS)

    await stream.writeSSE({ event: "connected", data: JSON.stringify({ ok: true }) })

    await new Promise<void>((resolve) => {
      c.req.raw.signal.addEventListener(
        "abort",
        () => {
          closed = true
          clearInterval(heartbeat)
          unsubscribe()
          unsubscribeRemote()
          resolve()
        },
        { once: true },
      )
    })
  })
})
