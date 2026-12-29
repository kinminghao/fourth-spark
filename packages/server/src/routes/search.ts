import { Hono } from "hono"
import { extractPeerScopeParam, isPeerForwardedRequest, peerManager } from "../lib/peers/peer-manager"
import { parseQualifiedId, qualifyId } from "../lib/peers/types"
import { type GlobalSearchResponse, runGlobalSearch } from "../lib/search-service"

export const searchRoutes = new Hono()

// GET /api/search?q=<query>&scope=<all|sessions,issues,pulls,schedules,memories,fragments>&repoId=<optional>&limit=<optional>
searchRoutes.get("/", async (c) => {
  const q = c.req.query("q") ?? ""
  const scope = c.req.query("scope") || undefined
  const repoId = c.req.query("repoId") || undefined
  const rawLimit = c.req.query("limit")
  const limit = rawLimit !== undefined && rawLimit !== "" ? Number(rawLimit) : undefined
  const validLimit = limit !== undefined && Number.isFinite(limit) ? limit : undefined

  const remoteRepo = parseQualifiedId(repoId)
  if (remoteRepo) {
    const peer = await peerManager.getPeerRow(remoteRepo.peerId)
    if (!peer || peer.enabled !== 1) {
      return c.json({ query: q, tookMs: 0, groups: {} })
    }
    const qs = new URLSearchParams({ q, repoId: remoteRepo.innerId })
    if (scope) qs.set("scope", scope)
    if (validLimit !== undefined) qs.set("limit", String(validLimit))
    const res = await peerManager.fetchPeerJson<GlobalSearchResponse>(peer, `/api/search?${qs.toString()}`)
    return c.json(res.ok ? qualifySearchResponse(res.data, peer.id, peer.name) : { query: q, tookMs: 0, groups: {} })
  }

  const result = await runGlobalSearch({
    q,
    scope,
    repoId,
    limit: validLimit,
  })

  if (!isPeerForwardedRequest(c.req.raw) && !repoId && q.trim()) {
    const qs = new URLSearchParams({ q })
    if (scope) qs.set("scope", scope)
    if (validLimit !== undefined) qs.set("limit", String(validLimit))
    const remoteBatches = await peerManager.fanOutToPeers(extractPeerScopeParam(c.req.raw), async (peer) => {
      const res = await peerManager.fetchPeerJson<GlobalSearchResponse>(peer, `/api/search?${qs.toString()}`)
      return res.ok ? qualifySearchResponse(res.data, peer.id, peer.name) : null
    })

    for (const { result: remoteRes } of remoteBatches) {
      for (const [groupKey, groupVal] of Object.entries(remoteRes.groups ?? {})) {
        // Avoid duplicating synced global entities (memories, fragments) across peers
        if (groupKey === "memories" || groupKey === "fragments") continue
        const target = (result.groups as Record<string, { items: unknown[]; total: number }>)[groupKey]
        if (!target) {
          ;(result.groups as Record<string, unknown>)[groupKey] = groupVal
        } else if (groupVal && Array.isArray(groupVal.items)) {
          target.items.push(...groupVal.items)
          target.total += groupVal.total ?? groupVal.items.length
        }
      }
    }
  }

  return c.json(result)
})

function qualifySearchResponse(res: GlobalSearchResponse, peerId: string, peerName: string): GlobalSearchResponse {
  const groups: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(res.groups ?? {})) {
    if (!val || !Array.isArray(val.items)) {
      groups[key] = val
      continue
    }
    groups[key] = {
      ...val,
      items: val.items.map((item) => {
        const obj = item as unknown as Record<string, unknown>
        return {
          ...obj,
          ...(typeof obj.repoId === "string" && obj.repoId ? { repoId: qualifyId(peerId, obj.repoId) } : {}),
          ...(key === "schedules" && typeof obj.id === "string" ? { id: qualifyId(peerId, obj.id) } : {}),
          peerId,
          peerName,
          isLocal: false,
        }
      }),
    }
  }
  return { ...res, groups: groups as GlobalSearchResponse["groups"] }
}
