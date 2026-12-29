import { normalizeGitUrl } from "../git-url"
import { parseQualifiedId, qualifyId } from "./types"

export interface PeerTargetRef {
  peerId: string
  peerName: string
  repoId: string
  isLocal: boolean
}

/**
 * Rewrite embedded `/api/repos/<innerRepoId>/` URLs (e.g. issue/PR attachments or file links)
 * to point at the qualified remote repo path `/api/repos/<qualifiedRepoId>/`.
 */
export function rewriteRemoteRepoUrls(text: string, innerRepoId: string, qualifiedRepoId: string): string {
  if (!text || !innerRepoId || innerRepoId === qualifiedRepoId) return text
  const encodedInner = encodeURIComponent(innerRepoId)
  const encodedQualified = encodeURIComponent(qualifiedRepoId)
  let out = text
  if (out.includes(`/api/repos/${innerRepoId}/`)) {
    out = out.replaceAll(`/api/repos/${innerRepoId}/`, `/api/repos/${qualifiedRepoId}/`)
  }
  if (encodedInner !== innerRepoId && out.includes(`/api/repos/${encodedInner}/`)) {
    out = out.replaceAll(`/api/repos/${encodedInner}/`, `/api/repos/${encodedQualified}/`)
  }
  return out
}

/**
 * Recursively qualify `repoId` fields and embedded `/api/repos/<innerId>/` attachment URLs
 * in any JSON payload returned by a remote peer's `/api/repos/:repoId/*` route.
 */
export function qualifyRemoteRepoPayload(
  data: unknown,
  peerId: string,
  peerName: string,
  qualifiedRepoId: string,
  innerRepoId: string,
): unknown {
  if (typeof data === "string") {
    return rewriteRemoteRepoUrls(data, innerRepoId, qualifiedRepoId)
  }
  if (!data || typeof data !== "object") return data
  if (Array.isArray(data)) {
    return data.map((item) => qualifyRemoteRepoPayload(item, peerId, peerName, qualifiedRepoId, innerRepoId))
  }
  const obj = data as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) {
    if (k === "repoId" && v === innerRepoId) {
      out[k] = qualifiedRepoId
    } else {
      out[k] = qualifyRemoteRepoPayload(v, peerId, peerName, qualifiedRepoId, innerRepoId)
    }
  }
  if (obj.id === innerRepoId && typeof obj.localPath === "string") {
    out.id = qualifiedRepoId
    out.remoteRepoId = innerRepoId
    out.peerId = peerId
    out.peerName = peerName
    out.isLocal = false
  }
  if (out.repoId === qualifiedRepoId) {
    out.peerId = peerId
    out.peerName = peerName
    out.isLocal = false
  }
  return out
}

export interface DeduplicatableDevItem {
  id: string
  repoId: string
  repoName?: string
  number: number
  updatedAt: number
  sessionCount?: number
  activeAgent?: { id?: string; name: string; running: boolean } | null
  peerId?: string
  peerName?: string
  isLocal?: boolean
  availablePeers?: PeerTargetRef[]
}

/**
 * Deduplicate Issue or PR rows across multiple peers that have cloned the same `gitUrl`.
 *
 * When two peers share the same normalized `gitUrl` and issue/PR `number`:
 * - Prefer the local peer's record as the primary item (so clicking opens seamlessly),
 *   or the most recently updated record if both are remote.
 * - Merge `sessionCount` across peers and prefer a running `activeAgent`.
 * - Attach `availablePeers` listing every machine where this repo can be dispatched!
 */
export function dedupeDevItemsByGitUrl<T extends DeduplicatableDevItem>(
  items: T[],
  repoGitUrlMap: Map<string, string>,
): T[] {
  const byKey = new Map<string, T>()
  const order: string[] = []

  for (const item of items) {
    const rawUrl = repoGitUrlMap.get(item.repoId)
    const normUrl = rawUrl ? normalizeGitUrl(rawUrl).toLowerCase() : ""
    const dedupKey = normUrl ? `${normUrl}#${item.number}` : `${item.repoId}#${item.number}`

    const peerRef: PeerTargetRef = {
      peerId: item.peerId ?? "local",
      peerName: item.peerName ?? "本机",
      repoId: item.repoId,
      isLocal: item.isLocal !== false,
    }

    const existing = byKey.get(dedupKey)
    if (!existing) {
      byKey.set(dedupKey, {
        ...item,
        availablePeers: [peerRef],
      })
      order.push(dedupKey)
      continue
    }

    const peersList = existing.availablePeers ? [...existing.availablePeers] : []
    if (!peersList.some((p) => p.repoId === peerRef.repoId)) {
      peersList.push(peerRef)
    }

    const preferIncoming =
      (!existing.isLocal && item.isLocal === true) ||
      (existing.isLocal === item.isLocal && item.updatedAt > existing.updatedAt)

    const mergedSessionCount = (existing.sessionCount ?? 0) + (item.sessionCount ?? 0)
    const mergedActiveAgent = existing.activeAgent?.running
      ? existing.activeAgent
      : item.activeAgent?.running
        ? item.activeAgent
        : (existing.activeAgent ?? item.activeAgent ?? null)

    const base = preferIncoming ? item : existing
    byKey.set(dedupKey, {
      ...base,
      sessionCount: mergedSessionCount,
      activeAgent: mergedActiveAgent,
      availablePeers: peersList,
    })
  }

  return order.map((k) => byKey.get(k)!).sort((a, b) => b.updatedAt - a.updatedAt)
}

/**
 * Qualify a repoId unless it already belongs to a peer.
 */
export function qualifyPeerRepoId(peerId: string, repoId: string): string {
  return parseQualifiedId(repoId) ? repoId : qualifyId(peerId, repoId)
}
