import type { ServerWebSocket, WebSocketHandler } from "bun"
import { eq } from "drizzle-orm"
import type { RuntimeClient } from "../core/runtime-client"
import { db } from "../db/index"
import { sessions as sessionsTable, workspaces } from "../db/schema"
import { syncSseEvent } from "../db/sync"
import { type InboxChangeBroadcast, subscribeInboxEvents } from "../lib/inbox-service"
import { type PeerChangeBroadcast, type PeerInboxForward, peerManager } from "../lib/peers/peer-manager"
import { parseQualifiedId } from "../lib/peers/types"
import { runtimeManager } from "../lib/process-manager"
import { getSessionRuntimeClientNoLoad } from "../lib/session-runtime"
import { logger } from "../middleware/logger"
import {
  extractEventSessionId,
  learnChildSession,
  parseBlock,
  type RawEvent,
  SSE_DELIMITER,
  shouldForward,
} from "./events"

export const EVENTS_WS_PATH = "/api/ws"

const DEFAULT_HEARTBEAT_MS = 30_000
const REPO_PUMP_REATTACH_MS = 1_000

export interface WsClientData {
  subscriptions: Map<string, () => void>
  heartbeat: ReturnType<typeof setInterval> | null
  closed: boolean
}

type ClientMessage =
  | { type: "ping" }
  | { type: "unsubscribe"; key: string }
  | { type: "subscribe"; key: string; kind: "inbox" }
  | { type: "subscribe"; key: string; kind: "peers" }
  | { type: "subscribe"; key: string; kind: "repo"; repoId: string }
  | { type: "subscribe"; key: string; kind: "session"; repoId: string; sessionId: string }

type ServerMessage =
  | { type: "ready" }
  | { type: "ping" }
  | { type: "pong" }
  | { type: "subscribed"; key: string }
  | { type: "event"; key: string; event: string; data: unknown }
  | { type: "channel_error"; key: string; error: string; retryable?: boolean }
  | { type: "channel_closed"; key: string }

export interface EventWsHubDeps {
  subscribeInbox: (listener: (evt: InboxChangeBroadcast) => void) => () => void
  subscribeRemoteInbox?: (listener: (evt: PeerInboxForward) => void) => () => void
  subscribePeers?: (listener: (evt: PeerChangeBroadcast) => void) => () => void
  subscribeRemoteStream?: typeof peerManager.subscribeRemoteStream
  listRepoClients: (repoId: string) => RuntimeClient[]
  onClientStarted?: (listener: (repoId: string, providerId: string, client: RuntimeClient) => void) => () => void
  getSessionClient: (repoId: string, sessionId: string) => Promise<RuntimeClient | null>
  resolveSessionDirectory: (sessionId: string) => Promise<string | null>
  syncEvent: (sessionId: string, eventType: string, dataStr: string) => Promise<void>
  heartbeatMs?: number
  repoReattachMs?: number
}

interface UpgradeableServer {
  upgrade(req: Request, options?: { data?: WsClientData }): boolean
}

async function defaultResolveSessionDirectory(sessionId: string): Promise<string | null> {
  try {
    const [row] = await db
      .select({ workspaceId: sessionsTable.workspaceId, directory: sessionsTable.directory })
      .from(sessionsTable)
      .where(eq(sessionsTable.id, sessionId))
    if (row?.workspaceId) {
      const [ws] = await db
        .select({ localPath: workspaces.localPath })
        .from(workspaces)
        .where(eq(workspaces.id, row.workspaceId))
      if (ws?.localPath) return ws.localPath
    }
    return row?.directory ?? null
  } catch {
    return null
  }
}

function sendJson(ws: ServerWebSocket<WsClientData>, message: ServerMessage): boolean {
  if (ws.data.closed || ws.readyState !== 1) return false
  try {
    ws.send(JSON.stringify(message))
    return true
  } catch {
    return false
  }
}

function decodeRawMessage(raw: string | Buffer | Uint8Array): ClientMessage | null {
  let text: string
  if (typeof raw === "string") {
    text = raw
  } else {
    text = new TextDecoder().decode(raw)
  }
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>
    if (!parsed || typeof parsed !== "object" || typeof parsed.type !== "string") return null
    if (parsed.type === "ping") return { type: "ping" }
    if (parsed.type === "unsubscribe" && typeof parsed.key === "string" && parsed.key.length > 0) {
      return { type: "unsubscribe", key: parsed.key }
    }
    if (parsed.type === "subscribe" && typeof parsed.key === "string" && parsed.key.length > 0) {
      if (parsed.kind === "inbox") {
        return { type: "subscribe", key: parsed.key, kind: "inbox" }
      }
      if (parsed.kind === "peers") {
        return { type: "subscribe", key: parsed.key, kind: "peers" }
      }
      if (parsed.kind === "repo" && typeof parsed.repoId === "string" && parsed.repoId.length > 0) {
        return { type: "subscribe", key: parsed.key, kind: "repo", repoId: parsed.repoId }
      }
      if (
        parsed.kind === "session" &&
        typeof parsed.repoId === "string" &&
        parsed.repoId.length > 0 &&
        typeof parsed.sessionId === "string" &&
        parsed.sessionId.length > 0
      ) {
        return {
          type: "subscribe",
          key: parsed.key,
          kind: "session",
          repoId: parsed.repoId,
          sessionId: parsed.sessionId,
        }
      }
    }
    return null
  } catch {
    return null
  }
}

export function createEventWebSocketHub(deps: EventWsHubDeps) {
  const activeSockets = new Set<ServerWebSocket<WsClientData>>()
  const heartbeatMs = deps.heartbeatMs ?? DEFAULT_HEARTBEAT_MS
  const repoReattachMs = deps.repoReattachMs ?? REPO_PUMP_REATTACH_MS

  function cleanupSocket(ws: ServerWebSocket<WsClientData>): void {
    if (ws.data.closed) return
    ws.data.closed = true
    activeSockets.delete(ws)
    if (ws.data.heartbeat) {
      clearInterval(ws.data.heartbeat)
      ws.data.heartbeat = null
    }
    for (const cleanup of ws.data.subscriptions.values()) {
      try {
        cleanup()
      } catch {
        // ignore cleanup error on close
      }
    }
    ws.data.subscriptions.clear()
  }

  function unsubscribeChannel(ws: ServerWebSocket<WsClientData>, key: string): void {
    const cleanup = ws.data.subscriptions.get(key)
    if (!cleanup) return
    ws.data.subscriptions.delete(key)
    try {
      cleanup()
    } catch {
      // ignore
    }
  }

  function subscribeInboxChannel(ws: ServerWebSocket<WsClientData>, key: string): void {
    const unsubLocal = deps.subscribeInbox((evt) => {
      if (ws.data.closed) return
      sendJson(ws, { type: "event", key, event: evt.type, data: evt })
    })
    const unsubRemote = deps.subscribeRemoteInbox?.((evt) => {
      if (ws.data.closed) return
      sendJson(ws, { type: "event", key, event: evt.event, data: evt.data })
    })
    ws.data.subscriptions.set(key, () => {
      unsubLocal()
      unsubRemote?.()
    })
    sendJson(ws, { type: "subscribed", key })
  }

  function subscribePeersChannel(ws: ServerWebSocket<WsClientData>, key: string): void {
    const unsub = deps.subscribePeers?.((evt) => {
      if (ws.data.closed) return
      sendJson(ws, { type: "event", key, event: evt.type, data: evt })
    })
    ws.data.subscriptions.set(key, () => {
      unsub?.()
    })
    sendJson(ws, { type: "subscribed", key })
  }

  function subscribeRepoChannel(ws: ServerWebSocket<WsClientData>, key: string, repoId: string): void {
    const remote = parseQualifiedId(repoId)
    if (remote && deps.subscribeRemoteStream) {
      let sentSubscribed = false
      const unsub = deps.subscribeRemoteStream(
        remote.peerId,
        { kind: "repo", repoId: remote.innerId },
        {
          onOpen: () => {
            if (ws.data.closed) return
            if (!sentSubscribed) {
              sentSubscribed = true
              sendJson(ws, { type: "subscribed", key })
            }
          },
          onEvent: (event, data) => {
            if (ws.data.closed) return
            sendJson(ws, { type: "event", key, event, data })
          },
          onError: (error, retryable) => {
            if (ws.data.closed) return
            sendJson(ws, { type: "channel_error", key, error, retryable })
          },
          onClose: () => {
            if (ws.data.closed) return
            sendJson(ws, { type: "channel_closed", key })
          },
        },
      )
      ws.data.subscriptions.set(key, unsub)
      if (!sentSubscribed) {
        sentSubscribed = true
        sendJson(ws, { type: "subscribed", key })
      }
      return
    }
    const controller = new AbortController()
    let closed = false
    const attached = new Set<RuntimeClient>()
    const reattachTimers = new Set<ReturnType<typeof setTimeout>>()

    const forwardBlock = (block: string, shouldSync: boolean) => {
      if (closed || ws.data.closed) return
      const result = parseBlock(block)
      if (!result) return
      const { dataStr, parsed, eventName } = result
      const resolvedType = parsed.type ?? eventName
      if (shouldSync) {
        const sessionId = extractEventSessionId({ ...parsed, type: resolvedType }) ?? parsed.properties?.id
        if (sessionId) deps.syncEvent(sessionId, resolvedType ?? "", dataStr).catch(() => {})
      }
      sendJson(ws, { type: "event", key, event: resolvedType ?? "message", data: parsed })
    }

    const pumpClient = (client: RuntimeClient) => {
      if (closed || ws.data.closed || attached.has(client)) return
      attached.add(client)

      void (async () => {
        let upstream: Response
        try {
          upstream = await client.eventStream(controller.signal)
        } catch (err) {
          if (!closed && !ws.data.closed) {
            logger.debug({ err, repoId }, "WS repo stream failed to connect to runtime")
          }
          return
        }

        const responseBody = upstream.body
        if (!responseBody || closed || ws.data.closed) return

        const shouldSync = !client.selfPersistsEvents
        const reader = responseBody.getReader()
        const decoder = new TextDecoder()
        let buffer = ""
        try {
          while (!closed && !ws.data.closed) {
            const { done, value } = await reader.read()
            if (done) break
            buffer += decoder.decode(value, { stream: true })
            let boundary = buffer.indexOf(SSE_DELIMITER)
            while (boundary !== -1) {
              const block = buffer.slice(0, boundary)
              buffer = buffer.slice(boundary + SSE_DELIMITER.length)
              forwardBlock(block, shouldSync)
              boundary = buffer.indexOf(SSE_DELIMITER)
            }
          }
          buffer += decoder.decode()
          if (buffer.trim()) {
            forwardBlock(buffer, shouldSync)
          }
        } catch (err) {
          if (!closed && !ws.data.closed) {
            logger.debug({ err, repoId }, "WS repo stream pump error")
          }
        } finally {
          attached.delete(client)
          await reader.cancel().catch(() => {})
          // If the channel is still active and this client is still registered,
          // re-attach after a short pause so transient upstream drops recover.
          if (!closed && !ws.data.closed) {
            const timer = setTimeout(() => {
              reattachTimers.delete(timer)
              if (closed || ws.data.closed) return
              if (deps.listRepoClients(repoId).includes(client)) {
                pumpClient(client)
              }
            }, repoReattachMs)
            reattachTimers.add(timer)
          }
        }
      })()
    }

    const unsubscribeStarted = deps.onClientStarted?.((startedRepoId, _providerId, startedClient) => {
      if (startedRepoId === repoId) pumpClient(startedClient)
    })

    const cleanup = () => {
      if (closed) return
      closed = true
      unsubscribeStarted?.()
      for (const timer of reattachTimers) clearTimeout(timer)
      reattachTimers.clear()
      controller.abort()
      attached.clear()
    }

    ws.data.subscriptions.set(key, cleanup)

    for (const client of deps.listRepoClients(repoId)) {
      pumpClient(client)
    }

    sendJson(ws, { type: "subscribed", key })
  }

  function subscribeSessionChannel(
    ws: ServerWebSocket<WsClientData>,
    key: string,
    repoId: string,
    sessionId: string,
  ): void {
    const remote = parseQualifiedId(repoId)
    if (remote && deps.subscribeRemoteStream) {
      let unsub: (() => void) | null = null
      let ended = false
      const release = () => {
        ended = true
        if (unsub && ws.data.subscriptions.get(key) === unsub) {
          ws.data.subscriptions.delete(key)
        }
      }
      unsub = deps.subscribeRemoteStream(
        remote.peerId,
        { kind: "session", repoId: remote.innerId, sessionId },
        {
          onOpen: () => {
            if (ws.data.closed) return
            sendJson(ws, { type: "subscribed", key })
          },
          onEvent: (event, data) => {
            if (ws.data.closed) return
            sendJson(ws, { type: "event", key, event, data })
          },
          onError: (error, retryable) => {
            if (ws.data.closed) return
            release()
            sendJson(ws, { type: "channel_error", key, error, retryable })
          },
          onClose: () => {
            if (ws.data.closed) return
            release()
            sendJson(ws, { type: "channel_closed", key })
          },
        },
      )
      if (!ended) {
        ws.data.subscriptions.set(key, unsub)
      }
      return
    }
    const controller = new AbortController()
    let closed = false

    const cleanup = () => {
      if (closed) return
      closed = true
      controller.abort()
    }

    ws.data.subscriptions.set(key, cleanup)

    const releaseIfCurrent = () => {
      if (ws.data.subscriptions.get(key) === cleanup) {
        ws.data.subscriptions.delete(key)
      }
    }

    void (async () => {
      let sessionClient: RuntimeClient | null
      try {
        sessionClient = await deps.getSessionClient(repoId, sessionId)
      } catch (err) {
        logger.debug({ err, repoId, sessionId }, "WS session client lookup failed")
        sessionClient = null
      }

      if (closed || ws.data.closed) return

      if (!sessionClient) {
        releaseIfCurrent()
        sendJson(ws, {
          type: "channel_error",
          key,
          error: "Session runtime is not running",
          retryable: true,
        })
        return
      }

      let client = sessionClient
      const localPath = await deps.resolveSessionDirectory(sessionId)
      if (closed || ws.data.closed) return
      if (localPath) {
        client = sessionClient.withDirectory(localPath)
      }

      let upstream: Response
      try {
        upstream = await client.eventStream(controller.signal)
      } catch (err) {
        if (closed || ws.data.closed) return
        logger.error({ err, sessionId, repoId }, "WS session proxy failed to connect to runtime")
        releaseIfCurrent()
        sendJson(ws, {
          type: "channel_error",
          key,
          error: "Runtime event stream unavailable",
          retryable: true,
        })
        return
      }

      if (closed || ws.data.closed) {
        controller.abort()
        await upstream.body?.cancel().catch(() => {})
        return
      }

      const responseBody = upstream.body
      if (!responseBody) {
        releaseIfCurrent()
        sendJson(ws, {
          type: "channel_error",
          key,
          error: "Runtime event stream had no body",
          retryable: true,
        })
        return
      }

      sendJson(ws, { type: "subscribed", key })

      const shouldSync = !client.selfPersistsEvents
      const childIds = new Set<string>()
      const reader = responseBody.getReader()
      const decoder = new TextDecoder()
      let buffer = ""

      const forwardBlock = (block: string) => {
        if (closed || ws.data.closed) return
        const result = parseBlock(block)
        if (!result) return
        const { dataStr, parsed, eventName } = result
        const resolvedType = parsed.type ?? eventName
        const resolvedEvent: RawEvent = { ...parsed, type: resolvedType }
        learnChildSession(resolvedType, parsed, sessionId, childIds)
        if (shouldForward(resolvedEvent, sessionId, childIds)) {
          if (shouldSync) {
            const syncId = extractEventSessionId(resolvedEvent) ?? sessionId
            deps.syncEvent(syncId, resolvedType ?? "", dataStr).catch(() => {})
          }
          sendJson(ws, { type: "event", key, event: resolvedType ?? "message", data: parsed })
        }
      }

      let errored = false
      try {
        while (!closed && !ws.data.closed) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          let boundary = buffer.indexOf(SSE_DELIMITER)
          while (boundary !== -1) {
            const block = buffer.slice(0, boundary)
            buffer = buffer.slice(boundary + SSE_DELIMITER.length)
            forwardBlock(block)
            boundary = buffer.indexOf(SSE_DELIMITER)
          }
        }
        buffer += decoder.decode()
        if (buffer.trim()) {
          forwardBlock(buffer)
        }
      } catch (err) {
        if (!closed && !ws.data.closed) {
          errored = true
          logger.error({ err, sessionId, repoId }, "WS session proxy stream error")
        }
      } finally {
        controller.abort()
        await reader.cancel().catch(() => {})
        if (!closed && !ws.data.closed) {
          releaseIfCurrent()
          if (errored) {
            sendJson(ws, {
              type: "channel_error",
              key,
              error: "Session event stream interrupted",
              retryable: true,
            })
          } else {
            sendJson(ws, { type: "channel_closed", key })
          }
        }
      }
    })()
  }

  const websocketHandler: WebSocketHandler<WsClientData> = {
    open(ws) {
      activeSockets.add(ws)
      ws.data.heartbeat = setInterval(() => {
        if (!sendJson(ws, { type: "ping" })) {
          try {
            ws.close()
          } catch {
            // ignore
          }
          cleanupSocket(ws)
        }
      }, heartbeatMs)
      sendJson(ws, { type: "ready" })
    },

    message(ws, raw) {
      if (ws.data.closed) return
      const msg = decodeRawMessage(raw)
      if (!msg) return

      switch (msg.type) {
        case "ping":
          sendJson(ws, { type: "pong" })
          break
        case "unsubscribe":
          unsubscribeChannel(ws, msg.key)
          break
        case "subscribe":
          if (ws.data.subscriptions.has(msg.key)) {
            sendJson(ws, { type: "subscribed", key: msg.key })
            return
          }
          if (msg.kind === "inbox") {
            subscribeInboxChannel(ws, msg.key)
          } else if (msg.kind === "peers") {
            subscribePeersChannel(ws, msg.key)
          } else if (msg.kind === "repo") {
            subscribeRepoChannel(ws, msg.key, msg.repoId)
          } else if (msg.kind === "session") {
            subscribeSessionChannel(ws, msg.key, msg.repoId, msg.sessionId)
          }
          break
      }
    },

    close(ws) {
      cleanupSocket(ws)
    },
  }

  /**
   * Attempt to upgrade requests to `/api/ws`.
   * Returns:
   * - `null` when the path does not match `/api/ws` (caller should continue to Hono)
   * - `undefined` when WebSocket upgrade succeeded (Bun takes over the socket)
   * - `Response` when `/api/ws` was requested without valid WebSocket upgrade headers
   */
  function handleUpgrade(req: Request, server: UpgradeableServer): Response | undefined | null {
    const pathname = new URL(req.url).pathname
    if (pathname !== EVENTS_WS_PATH) return null
    const upgraded = server.upgrade(req, {
      data: {
        subscriptions: new Map(),
        heartbeat: null,
        closed: false,
      },
    })
    if (upgraded) return undefined
    return new Response("Expected WebSocket upgrade", { status: 400 })
  }

  function closeAll(): void {
    for (const ws of Array.from(activeSockets)) {
      cleanupSocket(ws)
      try {
        ws.close(1001, "Server shutting down")
      } catch {
        // ignore
      }
    }
  }

  return {
    websocketHandler,
    handleUpgrade,
    closeAll,
    get activeCount() {
      return activeSockets.size
    },
  }
}

export const eventWsHub = createEventWebSocketHub({
  subscribeInbox: subscribeInboxEvents,
  subscribeRemoteInbox: (listener) => peerManager.subscribeRemoteInbox(listener),
  subscribePeers: (listener) => peerManager.subscribeChanges(listener),
  subscribeRemoteStream: (peerId, spec, handlers) => peerManager.subscribeRemoteStream(peerId, spec, handlers),
  listRepoClients: (repoId) => runtimeManager.listClients(repoId),
  onClientStarted: (listener) => runtimeManager.onClientStarted?.(listener) ?? (() => {}),
  getSessionClient: getSessionRuntimeClientNoLoad,
  resolveSessionDirectory: defaultResolveSessionDirectory,
  syncEvent: syncSseEvent,
})
