import { timingSafeEqual } from "node:crypto"
import { eq } from "drizzle-orm"
import { runtimeDiscovery } from "../../core/runtime-discovery"
import { db } from "../../db/index"
import { type PeerCapabilities, peers as peersTable, repos as reposTable } from "../../db/schema"
import { logger } from "../../middleware/logger"
import { runtimeManager } from "../process-manager"
import { runtimeDeepProbe } from "../runtime-deep-probe"
import { LOCAL_NODE_KEY, runtimeHealthTracker } from "../runtime-health"
import { getLocalCapabilities, getLocalPeerIdentity } from "./identity"
import {
  normalizePeerUrl,
  PEER_HEADER_FORWARDED,
  PEER_HEADER_ID,
  PEER_HEADER_TOKEN,
  type PeerHandshakeRequest,
  type PeerHandshakeResponse,
  type PeerHeartbeatInfo,
  type PeerInfo,
  type PeerStatus,
  type PeerSyncSummary,
  peerHttpToWsUrl,
  qualifyId,
} from "./types"

export interface PeerLiveState {
  status: PeerStatus
  latencyMs: number | null
  repoCount: number
  runningCount: number
  consecutiveFailures: number
  lastError: string | null
  lastSyncError: string | null
  lastSyncSummary: PeerSyncSummary | null
}

export interface PeerRow {
  id: string
  name: string
  url: string
  authToken: string
  enabled: number
  capabilities: PeerCapabilities | null
  lastSeenAt: number | null
  lastSyncAt: number | null
  createdAt: number
  updatedAt: number
}

export interface PeerWsBridgeHandlers {
  onOpen?: () => void
  onEvent: (event: string, data: unknown) => void
  onError?: (error: string, retryable?: boolean) => void
  onClose?: () => void
}

export type PeerChangeBroadcast =
  | { type: "peers.changed"; reason: string; peerId?: string; ts: number }
  | { type: "sync.updated"; sourcePeerId: string; entities: string[]; ts: number }

export type PeerInboxForward = {
  peerId: string
  peerName: string
  event: string
  data: Record<string, unknown>
}

interface PooledBridgeSub {
  key: string
  spec: { kind: "repo"; repoId: string } | { kind: "session"; repoId: string; sessionId: string }
  listeners: Set<PeerWsBridgeHandlers>
  subscribed: boolean
}

interface PeerWsPool {
  ws: WebSocket | null
  reconnectTimer: ReturnType<typeof setTimeout> | null
  attempts: number
  subs: Map<string, PooledBridgeSub>
  disposed: boolean
}

const HEARTBEAT_INTERVAL_MS = 15_000
const PING_TIMEOUT_MS = 5_000
const DEEP_PING_TIMEOUT_MS = 25_000
const PEER_OFFLINE_FAILURE_THRESHOLD = 2
const FANOUT_TIMEOUT_MS = 3_500
const WS_RECONNECT_BASE_MS = 2_000
const WS_RECONNECT_MAX_MS = 30_000
const AUTO_SYNC_INTERVAL_MS = 5 * 60_000

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
  "content-encoding",
])

export function constantTimeTokenMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf-8")
  const b = Buffer.from(expected, "utf-8")
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

export function isPeerForwardedRequest(req: Request): boolean {
  return req.headers.get(PEER_HEADER_FORWARDED) === "1"
}

/**
 * Fetch wrapper for peer-to-peer calls on Tailscale/LAN.
 * Allows connecting to peers over HTTPS (including private/LAN reverse proxies)
 * in addition to plain HTTP, while relying on pairToken authentication.
 */
function peerFetch(url: string, init?: RequestInit): Promise<Response> {
  if (url.startsWith("https://")) {
    return fetch(url, { ...init, tls: { rejectUnauthorized: false } } as RequestInit)
  }
  return fetch(url, init)
}

function createPeerWebSocket(wsUrl: string): WebSocket {
  if (wsUrl.startsWith("wss://")) {
    return new (WebSocket as unknown as new (url: string, opts?: Record<string, unknown>) => WebSocket)(wsUrl, {
      tls: { rejectUnauthorized: false },
    })
  }
  return new WebSocket(wsUrl)
}

export function extractPeerScopeParam(urlOrReq: Request | string): string | null {
  try {
    const url = typeof urlOrReq === "string" ? new URL(urlOrReq) : new URL(urlOrReq.url)
    const raw = url.searchParams.get("peerId")?.trim()
    return raw || null
  } catch {
    return null
  }
}

class PeerManagerImpl {
  private liveStates = new Map<string, PeerLiveState>()
  private wsPools = new Map<string, PeerWsPool>()
  private changeListeners = new Set<(evt: PeerChangeBroadcast) => void>()
  private inboxForwardListeners = new Set<(evt: PeerInboxForward) => void>()
  private onPeerOnlineHooks = new Set<(peer: PeerRow) => void>()
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private syncTimer: ReturnType<typeof setInterval> | null = null
  private started = false

  private ensureLiveState(peerId: string): PeerLiveState {
    let st = this.liveStates.get(peerId)
    if (!st) {
      st = {
        status: "offline",
        latencyMs: null,
        repoCount: 0,
        runningCount: 0,
        consecutiveFailures: 0,
        lastError: null,
        lastSyncError: null,
        lastSyncSummary: null,
      }
      this.liveStates.set(peerId, st)
    }
    return st
  }

  subscribeChanges(listener: (evt: PeerChangeBroadcast) => void): () => void {
    this.changeListeners.add(listener)
    return () => {
      this.changeListeners.delete(listener)
    }
  }

  broadcastChange(evt: PeerChangeBroadcast): void {
    for (const listener of Array.from(this.changeListeners)) {
      try {
        listener(evt)
      } catch {
        // ignore listener failure
      }
    }
  }

  subscribeRemoteInbox(listener: (evt: PeerInboxForward) => void): () => void {
    this.inboxForwardListeners.add(listener)
    return () => {
      this.inboxForwardListeners.delete(listener)
    }
  }

  onPeerOnline(hook: (peer: PeerRow) => void): () => void {
    this.onPeerOnlineHooks.add(hook)
    return () => {
      this.onPeerOnlineHooks.delete(hook)
    }
  }

  async start(): Promise<void> {
    if (this.started) return
    this.started = true
    try {
      await getLocalPeerIdentity()
      const allPeers = await this.listPeerRows()
      for (const peer of allPeers) {
        if (peer.enabled === 1) {
          this.ensureLiveState(peer.id).status = "connecting"
          void this.pingPeer(peer)
          this.ensurePeerWs(peer)
        }
      }
    } catch (err) {
      logger.warn({ err }, "PeerManager startup failed (continuing without peers)")
    }

    this.heartbeatTimer = setInterval(() => {
      void this.heartbeatAll()
    }, HEARTBEAT_INTERVAL_MS)

    this.syncTimer = setInterval(() => {
      void this.triggerOnlineHooks()
    }, AUTO_SYNC_INTERVAL_MS)
  }

  stop(): void {
    this.started = false
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    if (this.syncTimer) {
      clearInterval(this.syncTimer)
      this.syncTimer = null
    }
    for (const peerId of Array.from(this.wsPools.keys())) {
      this.disposePeerWs(peerId)
    }
  }

  private async triggerOnlineHooks(): Promise<void> {
    const rows = await this.listPeerRows()
    for (const peer of rows) {
      if (peer.enabled !== 1) continue
      const live = this.liveStates.get(peer.id)
      if (live?.status !== "online") continue
      for (const hook of this.onPeerOnlineHooks) {
        try {
          hook(peer)
        } catch {
          // ignore
        }
      }
    }
  }

  async listPeerRows(): Promise<PeerRow[]> {
    return db.select().from(peersTable)
  }

  async getPeerRow(peerId: string): Promise<PeerRow | null> {
    const [row] = await db.select().from(peersTable).where(eq(peersTable.id, peerId))
    return row ?? null
  }

  async listPeers(): Promise<PeerInfo[]> {
    const rows = await this.listPeerRows()
    return rows.map((row) => this.toPeerInfo(row))
  }

  toPeerInfo(row: PeerRow): PeerInfo {
    const live = this.ensureLiveState(row.id)
    return {
      id: row.id,
      name: row.name,
      url: row.url,
      enabled: row.enabled === 1,
      status: row.enabled === 1 ? live.status : "offline",
      latencyMs: row.enabled === 1 ? live.latencyMs : null,
      repoCount: live.repoCount,
      runningCount: live.runningCount,
      capabilities: row.capabilities ?? null,
      lastSeenAt: row.lastSeenAt ?? null,
      lastSyncAt: row.lastSyncAt ?? null,
      lastError: live.lastError,
      lastSyncError: live.lastSyncError,
      lastSyncSummary: live.lastSyncSummary,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }
  }

  recordSyncResult(peerId: string, summary: PeerSyncSummary | null, error?: string | null): void {
    const live = this.ensureLiveState(peerId)
    if (summary) {
      live.lastSyncSummary = summary
      live.lastSyncError = null
    }
    if (error !== undefined) {
      live.lastSyncError = error
    }
    this.broadcastChange({ type: "peers.changed", reason: "sync_result", peerId, ts: Date.now() })
  }

  async getOnlinePeers(peerScope?: string | null): Promise<PeerRow[]> {
    if (peerScope === "local") return []
    const rows = await this.listPeerRows()
    return rows.filter((row) => {
      if (row.enabled !== 1) return false
      if (peerScope && peerScope !== "all" && row.id !== peerScope) return false
      const live = this.liveStates.get(row.id)
      // Allow both online and connecting (freshly added) peers if recently seen, otherwise require online
      return live?.status === "online"
    })
  }

  async verifyIncomingPeerAuth(req: Request): Promise<{ ok: boolean; peerId?: string }> {
    const token = req.headers.get(PEER_HEADER_TOKEN)?.trim() || new URL(req.url).searchParams.get("token")?.trim()
    const peerId = req.headers.get(PEER_HEADER_ID)?.trim() || new URL(req.url).searchParams.get("peerId")?.trim()
    if (!token) return { ok: false }

    const self = await getLocalPeerIdentity()
    if (!constantTimeTokenMatch(token, self.pairToken)) {
      return { ok: false }
    }

    // Reject explicitly disabled peers even if they still hold our pairToken
    if (peerId) {
      const peer = await this.getPeerRow(peerId)
      if (peer && peer.enabled === 0) {
        return { ok: false }
      }
    }

    return { ok: true, peerId }
  }

  async buildLocalHeartbeat(options?: { refresh?: boolean; runtimeType?: string }): Promise<PeerHeartbeatInfo> {
    const refresh = options?.refresh === true
    const runtimeType = options?.runtimeType?.trim() || undefined
    const [self, allRepos] = await Promise.all([
      getLocalPeerIdentity(),
      db.select({ id: reposTable.id }).from(reposTable).where(eq(reposTable.kind, "repo")),
    ])
    if (refresh) {
      runtimeHealthTracker.resetNodeHealth(LOCAL_NODE_KEY, runtimeType)
      runtimeHealthTracker.resetNodeHealth(self.peerId, runtimeType)
    }
    const catalog = await runtimeDiscovery.getCatalog({ refresh }).catch(() => runtimeDiscovery.getCachedCatalog())
    if (refresh) {
      await runtimeDeepProbe.refresh({ catalog, runtimeType, forceRefresh: true }).catch(() => undefined)
    }
    let runningCount = 0
    for (const r of allRepos) {
      if (runtimeManager.isRunning(r.id)) runningCount += 1
    }
    return {
      peerId: self.peerId,
      peerName: self.peerName,
      capabilities: getLocalCapabilities(catalog),
      repoCount: allRepos.length,
      runningCount,
      ts: Date.now(),
    }
  }

  /**
   * Handle an incoming handshake from another peer requesting to pair.
   */
  async handleIncomingHandshake(payload: PeerHandshakeRequest): Promise<PeerHandshakeResponse> {
    const self = await getLocalPeerIdentity()
    if (!constantTimeTokenMatch(payload.token, self.pairToken)) {
      throw new PeerAuthError("配对密钥不匹配")
    }
    if (payload.peerId === self.peerId) {
      throw new PeerBadRequestError("不能将本机添加为对端设备")
    }

    const now = Date.now()
    if (payload.url) {
      try {
        const normalizedUrl = normalizePeerUrl(payload.url)
        const existing = await this.getPeerRow(payload.peerId)
        if (existing) {
          await db
            .update(peersTable)
            .set({
              name: payload.peerName.trim() || existing.name,
              url: normalizedUrl,
              authToken: payload.callerToken || existing.authToken,
              capabilities: payload.capabilities ?? existing.capabilities,
              enabled: 1,
              lastSeenAt: now,
              updatedAt: now,
            })
            .where(eq(peersTable.id, payload.peerId))
        } else {
          // Remove any stale row with the same URL before inserting
          await db.delete(peersTable).where(eq(peersTable.url, normalizedUrl))
          await db.insert(peersTable).values({
            id: payload.peerId,
            name: payload.peerName.trim() || normalizedUrl,
            url: normalizedUrl,
            authToken: payload.callerToken,
            enabled: 1,
            capabilities: payload.capabilities ?? null,
            lastSeenAt: now,
            lastSyncAt: null,
            createdAt: now,
            updatedAt: now,
          })
        }

        const saved = await this.getPeerRow(payload.peerId)
        if (saved) {
          this.ensureLiveState(saved.id).status = "online"
          this.ensureLiveState(saved.id).lastError = null
          this.ensurePeerWs(saved)
          this.broadcastChange({ type: "peers.changed", reason: "handshake_received", peerId: saved.id, ts: now })
          for (const hook of this.onPeerOnlineHooks) {
            try {
              hook(saved)
            } catch {
              // ignore
            }
          }
        }
      } catch (err) {
        logger.warn({ err, peerId: payload.peerId }, "failed to auto-register incoming handshake peer")
      }
    }

    const allPeers = await this.listPeerRows()
    const knownPeers = allPeers
      .filter((p) => p.enabled === 1 && p.id !== payload.peerId)
      .map((p) => ({ id: p.id, name: p.name, url: p.url }))

    return {
      peerId: self.peerId,
      peerName: self.peerName,
      capabilities: getLocalCapabilities(),
      knownPeers,
    }
  }

  /**
   * Pair with a remote peer by URL + remote's pairToken.
   */
  async addPeer(input: { url: string; pairToken: string; name?: string }): Promise<PeerInfo> {
    const normalizedUrl = normalizePeerUrl(input.url)
    const token = input.pairToken.trim()
    if (!token) throw new PeerBadRequestError("配对密钥不能为空")

    const self = await getLocalPeerIdentity()
    const reqBody: PeerHandshakeRequest = {
      peerId: self.peerId,
      peerName: self.peerName,
      url: self.advertisedUrl,
      token,
      callerToken: self.pairToken,
      capabilities: getLocalCapabilities(),
    }

    const startTs = Date.now()
    let resp: Response
    try {
      resp = await peerFetch(`${normalizedUrl}/api/peers/handshake`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [PEER_HEADER_FORWARDED]: "1",
        },
        body: JSON.stringify(reqBody),
        signal: AbortSignal.timeout(8_000),
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new PeerUnreachableError(`无法连接到对端 ${normalizedUrl}：${msg}`)
    }

    if (resp.status === 401 || resp.status === 403) {
      throw new PeerAuthError("配对失败：配对密钥不正确")
    }
    if (!resp.ok) {
      const errBody = (await resp.json().catch(() => null)) as { error?: string } | null
      throw new PeerBadRequestError(errBody?.error ?? `对端返回错误 (${resp.status})`)
    }

    const data = (await resp.json()) as PeerHandshakeResponse
    if (!data?.peerId) {
      throw new PeerBadRequestError("对端返回的握手响应无效")
    }
    if (data.peerId === self.peerId) {
      throw new PeerBadRequestError("不能将本机添加为对端设备")
    }

    const latencyMs = Math.max(1, Date.now() - startTs)
    const now = Date.now()
    const peerName = input.name?.trim() || data.peerName || normalizedUrl

    const existing = await this.getPeerRow(data.peerId)
    if (existing) {
      await db
        .update(peersTable)
        .set({
          name: peerName,
          url: normalizedUrl,
          authToken: token,
          enabled: 1,
          capabilities: data.capabilities ?? existing.capabilities,
          lastSeenAt: now,
          updatedAt: now,
        })
        .where(eq(peersTable.id, data.peerId))
    } else {
      await db.delete(peersTable).where(eq(peersTable.url, normalizedUrl))
      await db.insert(peersTable).values({
        id: data.peerId,
        name: peerName,
        url: normalizedUrl,
        authToken: token,
        enabled: 1,
        capabilities: data.capabilities ?? null,
        lastSeenAt: now,
        lastSyncAt: null,
        createdAt: now,
        updatedAt: now,
      })
    }

    const saved = (await this.getPeerRow(data.peerId))!
    const live = this.ensureLiveState(saved.id)
    live.status = "online"
    live.latencyMs = latencyMs
    live.lastError = null

    this.ensurePeerWs(saved)
    void this.pingPeer(saved)
    this.broadcastChange({ type: "peers.changed", reason: "peer_added", peerId: saved.id, ts: now })

    for (const hook of this.onPeerOnlineHooks) {
      try {
        hook(saved)
      } catch {
        // ignore
      }
    }

    return this.toPeerInfo(saved)
  }

  async updatePeer(
    peerId: string,
    patch: { name?: string; url?: string; authToken?: string; enabled?: boolean },
  ): Promise<PeerInfo | null> {
    const existing = await this.getPeerRow(peerId)
    if (!existing) return null

    const now = Date.now()
    const updates: Record<string, unknown> = { updatedAt: now }
    if (patch.name !== undefined && patch.name.trim()) updates.name = patch.name.trim()
    if (patch.url !== undefined && patch.url.trim()) updates.url = normalizePeerUrl(patch.url)
    if (patch.authToken !== undefined && patch.authToken.trim()) updates.authToken = patch.authToken.trim()
    if (patch.enabled !== undefined) updates.enabled = patch.enabled ? 1 : 0

    await db.update(peersTable).set(updates).where(eq(peersTable.id, peerId))
    const updated = (await this.getPeerRow(peerId))!

    if (updated.enabled === 0) {
      this.disposePeerWs(peerId)
      const live = this.ensureLiveState(peerId)
      live.status = "offline"
      live.latencyMs = null
    } else {
      this.disposePeerWs(peerId)
      this.ensurePeerWs(updated)
      void this.pingPeer(updated)
    }

    this.broadcastChange({ type: "peers.changed", reason: "peer_updated", peerId, ts: now })
    return this.toPeerInfo(updated)
  }

  async removePeer(peerId: string): Promise<boolean> {
    const existing = await this.getPeerRow(peerId)
    if (!existing) return false
    this.disposePeerWs(peerId)
    this.liveStates.delete(peerId)
    await db.delete(peersTable).where(eq(peersTable.id, peerId))
    this.broadcastChange({ type: "peers.changed", reason: "peer_removed", peerId, ts: Date.now() })
    return true
  }

  async pingPeer(peer: PeerRow, options?: { refresh?: boolean; runtimeType?: string }): Promise<boolean> {
    if (peer.enabled !== 1) return false
    const live = this.ensureLiveState(peer.id)
    const prevStatus = live.status
    const startTs = Date.now()
    const refresh = options?.refresh === true

    try {
      const self = await getLocalPeerIdentity()
      const query = new URLSearchParams()
      if (refresh) query.set("refresh", "1")
      if (options?.runtimeType?.trim()) query.set("runtimeType", options.runtimeType.trim())
      const qs = query.toString()
      const resp = await peerFetch(`${peer.url}/api/peers/internal/ping${qs ? `?${qs}` : ""}`, {
        method: "GET",
        headers: {
          [PEER_HEADER_ID]: self.peerId,
          [PEER_HEADER_TOKEN]: peer.authToken,
          [PEER_HEADER_FORWARDED]: "1",
        },
        signal: AbortSignal.timeout(refresh ? DEEP_PING_TIMEOUT_MS : PING_TIMEOUT_MS),
      })

      if (resp.status === 401 || resp.status === 403) {
        live.status = "auth_error"
        live.latencyMs = null
        live.lastError = "认证失败，请重新核对配对密钥"
        if (prevStatus !== "auth_error") {
          this.broadcastChange({ type: "peers.changed", reason: "status_changed", peerId: peer.id, ts: Date.now() })
        }
        return false
      }

      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`)
      }

      const hb = (await resp.json()) as PeerHeartbeatInfo
      const now = Date.now()
      live.status = "online"
      live.latencyMs = Math.max(1, now - startTs)
      live.repoCount = hb.repoCount ?? 0
      live.runningCount = hb.runningCount ?? 0
      live.consecutiveFailures = 0
      live.lastError = null

      await db
        .update(peersTable)
        .set({
          name: hb.peerName || peer.name,
          capabilities: hb.capabilities ?? peer.capabilities,
          lastSeenAt: now,
          updatedAt: now,
        })
        .where(eq(peersTable.id, peer.id))

      const refreshedPeer: PeerRow = {
        ...peer,
        name: hb.peerName || peer.name,
        capabilities: hb.capabilities ?? peer.capabilities,
        lastSeenAt: now,
        updatedAt: now,
      }

      this.ensurePeerWs(refreshedPeer)

      if (prevStatus !== "online") {
        this.broadcastChange({ type: "peers.changed", reason: "peer_online", peerId: peer.id, ts: now })
        for (const hook of this.onPeerOnlineHooks) {
          try {
            hook(refreshedPeer)
          } catch {
            // ignore
          }
        }
      }
      return true
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      live.consecutiveFailures += 1
      live.lastError = msg
      // Require consecutive failures before flipping an online peer to offline so single Tailscale
      // latency spikes never flap the peer offline/online and trigger unnecessary reloads.
      if (prevStatus === "online" && live.consecutiveFailures < PEER_OFFLINE_FAILURE_THRESHOLD) {
        return false
      }
      live.status = "offline"
      live.latencyMs = null
      if (prevStatus !== "offline") {
        this.broadcastChange({ type: "peers.changed", reason: "peer_offline", peerId: peer.id, ts: Date.now() })
      }
      return false
    }
  }

  private async heartbeatAll(): Promise<void> {
    const rows = await this.listPeerRows()
    await Promise.allSettled(rows.filter((r) => r.enabled === 1).map((r) => this.pingPeer(r)))
  }

  // -------------------------------------------------------------------------
  // HTTP JSON Fetch, Fan-out & Transparent Proxy
  // -------------------------------------------------------------------------

  async fetchPeerJson<T>(
    peer: PeerRow,
    path: string,
    init?: RequestInit & { timeoutMs?: number },
  ): Promise<{ ok: true; data: T; status: number } | { ok: false; error: string; status?: number }> {
    try {
      const self = await getLocalPeerIdentity()
      const headers = new Headers(init?.headers)
      headers.set(PEER_HEADER_ID, self.peerId)
      headers.set(PEER_HEADER_TOKEN, peer.authToken)
      headers.set(PEER_HEADER_FORWARDED, "1")
      if (!headers.has("Content-Type") && init?.body && typeof init.body === "string") {
        headers.set("Content-Type", "application/json")
      }

      const targetUrl = `${peer.url}${path.startsWith("/") ? path : `/${path}`}`
      const resp = await peerFetch(targetUrl, {
        ...init,
        headers,
        signal: init?.signal ?? AbortSignal.timeout(init?.timeoutMs ?? FANOUT_TIMEOUT_MS),
      })

      if (!resp.ok) {
        const errText = await resp.text().catch(() => "")
        return { ok: false, error: errText || `HTTP ${resp.status}`, status: resp.status }
      }
      const data = (await resp.json()) as T
      return { ok: true, data, status: resp.status }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return { ok: false, error: msg }
    }
  }

  async fanOutToPeers<T>(
    peerScope: string | null | undefined,
    fetcher: (peer: PeerRow) => Promise<T | null>,
  ): Promise<Array<{ peer: PeerRow; result: T }>> {
    const online = await this.getOnlinePeers(peerScope)
    if (online.length === 0) return []

    const settled = await Promise.allSettled(
      online.map(async (peer) => {
        const result = await fetcher(peer)
        return result !== null ? { peer, result } : null
      }),
    )

    const results: Array<{ peer: PeerRow; result: T }> = []
    for (const item of settled) {
      if (item.status === "fulfilled" && item.value !== null) {
        results.push(item.value)
      }
    }
    return results
  }

  async proxyRequestToPeer(
    peerId: string,
    targetPathWithQuery: string,
    req: Request,
    transformJson?: (data: unknown, peer: PeerRow) => unknown,
  ): Promise<Response> {
    const peer = await this.getPeerRow(peerId)
    if (!peer) {
      return Response.json({ error: `未找到目标设备 (${peerId})` }, { status: 404 })
    }
    if (peer.enabled !== 1) {
      return Response.json({ error: `目标设备 ${peer.name} 已被禁用` }, { status: 503 })
    }

    const self = await getLocalPeerIdentity()
    const outHeaders = new Headers()
    req.headers.forEach((value, key) => {
      if (!HOP_BY_HOP_HEADERS.has(key.toLowerCase())) {
        outHeaders.set(key, value)
      }
    })
    outHeaders.set(PEER_HEADER_ID, self.peerId)
    outHeaders.set(PEER_HEADER_TOKEN, peer.authToken)
    outHeaders.set(PEER_HEADER_FORWARDED, "1")

    const targetUrl = `${peer.url}${targetPathWithQuery.startsWith("/") ? targetPathWithQuery : `/${targetPathWithQuery}`}`
    const method = req.method.toUpperCase()
    const hasBody = method !== "GET" && method !== "HEAD"
    let forwardedBody: BodyInit | undefined
    if (hasBody) {
      try {
        const buf = await req.arrayBuffer()
        if (buf.byteLength > 0) forwardedBody = buf
      } catch {
        forwardedBody = undefined
      }
    }

    let upstream: Response
    try {
      upstream = await peerFetch(targetUrl, {
        method,
        headers: outHeaders,
        body: forwardedBody,
        signal: req.signal,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      logger.warn({ err, peerId, targetUrl }, "peer proxy request failed")
      return Response.json({ error: `目标设备 ${peer.name} 当前离线或不可达：${msg}` }, { status: 502 })
    }

    const respHeaders = new Headers()
    upstream.headers.forEach((value, key) => {
      if (!HOP_BY_HOP_HEADERS.has(key.toLowerCase())) {
        respHeaders.set(key, value)
      }
    })

    const contentType = upstream.headers.get("content-type") ?? ""
    if (transformJson && contentType.includes("application/json")) {
      try {
        const json = await upstream.json()
        const transformed = transformJson(json, peer)
        return Response.json(transformed, { status: upstream.status, headers: respHeaders })
      } catch {
        // Fallback if body was empty or invalid JSON
        return new Response(null, { status: upstream.status, headers: respHeaders })
      }
    }

    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: respHeaders,
    })
  }

  // -------------------------------------------------------------------------
  // Pooled Upstream WebSocket Bridge (one WS per enabled peer to <peer>/api/ws)
  // -------------------------------------------------------------------------

  private ensurePeerWs(peer: PeerRow): void {
    if (!this.started || peer.enabled !== 1) return
    let pool = this.wsPools.get(peer.id)
    if (!pool) {
      pool = {
        ws: null,
        reconnectTimer: null,
        attempts: 0,
        subs: new Map(),
        disposed: false,
      }
      this.wsPools.set(peer.id, pool)
    }
    if (pool.disposed || pool.ws) return
    void this.connectPeerWs(peer, pool)
  }

  private async connectPeerWs(peer: PeerRow, pool: PeerWsPool): Promise<void> {
    if (pool.disposed || pool.ws) return
    const self = await getLocalPeerIdentity()
    const wsUrl = peerHttpToWsUrl(
      peer.url,
      `/api/ws?peerId=${encodeURIComponent(self.peerId)}&token=${encodeURIComponent(peer.authToken)}`,
    )

    let socket: WebSocket
    try {
      socket = createPeerWebSocket(wsUrl)
    } catch {
      this.schedulePeerWsReconnect(peer, pool)
      return
    }
    pool.ws = socket

    socket.onopen = () => {
      if (pool.ws !== socket || pool.disposed) return
      pool.attempts = 0
      // Always subscribe to remote inbox so cross-machine notifications arrive in real time
      this.sendPoolJson(socket, { type: "subscribe", key: "__peer_inbox__", kind: "inbox" })
      // Resubscribe any active repo/session channels
      for (const sub of pool.subs.values()) {
        this.sendSubToSocket(socket, sub)
      }
    }

    socket.onmessage = (event) => {
      if (pool.ws !== socket || pool.disposed) return
      if (typeof event.data !== "string") return
      let frame: Record<string, unknown>
      try {
        frame = JSON.parse(event.data) as Record<string, unknown>
      } catch {
        return
      }
      if (frame.type === "ping") {
        this.sendPoolJson(socket, { type: "pong" })
        return
      }

      const key = typeof frame.key === "string" ? frame.key : ""
      if (!key) return

      if (key === "__peer_inbox__" && frame.type === "event" && typeof frame.event === "string") {
        const rawData = (frame.data && typeof frame.data === "object" ? frame.data : {}) as Record<string, unknown>
        const qualifiedData: Record<string, unknown> = {
          ...rawData,
          peerId: peer.id,
          peerName: peer.name,
        }
        if (typeof rawData.repoId === "string" && rawData.repoId) {
          qualifiedData.repoId = qualifyId(peer.id, rawData.repoId)
        }
        if (typeof rawData.itemKey === "string" && rawData.itemKey) {
          qualifiedData.itemKey = qualifyId(peer.id, rawData.itemKey)
        }
        for (const listener of Array.from(this.inboxForwardListeners)) {
          try {
            listener({ peerId: peer.id, peerName: peer.name, event: frame.event, data: qualifiedData })
          } catch {
            // ignore
          }
        }
        return
      }

      const sub = pool.subs.get(key)
      if (!sub) return

      if (frame.type === "subscribed") {
        sub.subscribed = true
        for (const l of Array.from(sub.listeners)) l.onOpen?.()
      } else if (frame.type === "event" && typeof frame.event === "string") {
        for (const l of Array.from(sub.listeners)) l.onEvent(frame.event, frame.data)
      } else if (frame.type === "channel_error") {
        sub.subscribed = false
        const errMsg = typeof frame.error === "string" ? frame.error : "Remote channel error"
        const retryable = typeof frame.retryable === "boolean" ? frame.retryable : true
        for (const l of Array.from(sub.listeners)) l.onError?.(errMsg, retryable)
      } else if (frame.type === "channel_closed") {
        sub.subscribed = false
        for (const l of Array.from(sub.listeners)) l.onClose?.()
      }
    }

    socket.onclose = () => {
      if (pool.ws !== socket) return
      pool.ws = null
      for (const sub of pool.subs.values()) {
        sub.subscribed = false
        for (const l of Array.from(sub.listeners)) l.onClose?.()
      }
      if (!pool.disposed && this.started) {
        this.schedulePeerWsReconnect(peer, pool)
      }
    }

    socket.onerror = () => {
      // handled in onclose
    }
  }

  private schedulePeerWsReconnect(peer: PeerRow, pool: PeerWsPool): void {
    if (pool.disposed || pool.reconnectTimer || !this.started) return
    const delay = Math.min(WS_RECONNECT_BASE_MS * 2 ** pool.attempts, WS_RECONNECT_MAX_MS)
    pool.attempts += 1
    pool.reconnectTimer = setTimeout(() => {
      pool.reconnectTimer = null
      void this.getPeerRow(peer.id).then((fresh) => {
        if (fresh && fresh.enabled === 1 && !pool.disposed) {
          void this.connectPeerWs(fresh, pool)
        }
      })
    }, delay)
  }

  private disposePeerWs(peerId: string): void {
    const pool = this.wsPools.get(peerId)
    if (!pool) return
    pool.disposed = true
    this.wsPools.delete(peerId)
    if (pool.reconnectTimer) {
      clearTimeout(pool.reconnectTimer)
      pool.reconnectTimer = null
    }
    if (pool.ws) {
      const ws = pool.ws
      pool.ws = null
      try {
        ws.close()
      } catch {
        // ignore
      }
    }
    for (const sub of pool.subs.values()) {
      for (const l of Array.from(sub.listeners)) l.onClose?.()
    }
    pool.subs.clear()
  }

  private sendPoolJson(ws: WebSocket | null, payload: Record<string, unknown>): void {
    if (!ws || ws.readyState !== 1) return
    try {
      ws.send(JSON.stringify(payload))
    } catch {
      // ignore
    }
  }

  private sendSubToSocket(ws: WebSocket | null, sub: PooledBridgeSub): void {
    if (sub.spec.kind === "repo") {
      this.sendPoolJson(ws, { type: "subscribe", key: sub.key, kind: "repo", repoId: sub.spec.repoId })
    } else {
      this.sendPoolJson(ws, {
        type: "subscribe",
        key: sub.key,
        kind: "session",
        repoId: sub.spec.repoId,
        sessionId: sub.spec.sessionId,
      })
    }
  }

  /**
   * Bridge a remote repo or session WS stream through the peer's pooled WebSocket.
   */
  subscribeRemoteStream(
    peerId: string,
    spec: { kind: "repo"; repoId: string } | { kind: "session"; repoId: string; sessionId: string },
    handlers: PeerWsBridgeHandlers,
  ): () => void {
    const bridgeKey =
      spec.kind === "repo"
        ? `repo:${encodeURIComponent(spec.repoId)}`
        : `session:${encodeURIComponent(spec.repoId)}:${encodeURIComponent(spec.sessionId)}`

    let pool = this.wsPools.get(peerId)
    if (!pool) {
      pool = {
        ws: null,
        reconnectTimer: null,
        attempts: 0,
        subs: new Map(),
        disposed: false,
      }
      this.wsPools.set(peerId, pool)
      void this.getPeerRow(peerId).then((peer) => {
        if (peer && peer.enabled === 1 && !pool!.disposed) {
          void this.connectPeerWs(peer, pool!)
        } else {
          handlers.onError?.("目标设备未连接或已离线", true)
        }
      })
    }

    let sub = pool.subs.get(bridgeKey)
    if (!sub) {
      sub = { key: bridgeKey, spec, listeners: new Set(), subscribed: false }
      pool.subs.set(bridgeKey, sub)
    }
    sub.listeners.add(handlers)

    if (pool.ws?.readyState === 1) {
      if (sub.subscribed) {
        handlers.onOpen?.()
      } else {
        this.sendSubToSocket(pool.ws, sub)
      }
    } else if (spec.kind === "session") {
      const live = this.liveStates.get(peerId)
      if (live && (live.status === "offline" || live.status === "auth_error")) {
        queueMicrotask(() => {
          if (sub.listeners.has(handlers)) {
            handlers.onError?.(live.status === "auth_error" ? "目标设备密钥认证失败" : "目标设备当前离线", true)
          }
        })
      }
    }

    let cleaned = false
    return () => {
      if (cleaned) return
      cleaned = true
      const currentPool = this.wsPools.get(peerId)
      if (!currentPool) return
      const currentSub = currentPool.subs.get(bridgeKey)
      if (!currentSub) return
      currentSub.listeners.delete(handlers)
      if (currentSub.listeners.size === 0) {
        currentPool.subs.delete(bridgeKey)
        this.sendPoolJson(currentPool.ws, { type: "unsubscribe", key: bridgeKey })
      }
    }
  }
}

export class PeerAuthError extends Error {
  readonly status = 401
}

export class PeerBadRequestError extends Error {
  readonly status = 400
}

export class PeerUnreachableError extends Error {
  readonly status = 502
}

export const peerManager = new PeerManagerImpl()
