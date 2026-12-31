import { eq } from "drizzle-orm"
import { Hono } from "hono"
import { type SSEStreamingApi, streamSSE } from "hono/streaming"
import type { RuntimeClient } from "../core/runtime-client"
import { db } from "../db/index"
import { sessions as sessionsTable, workspaces } from "../db/schema"
import { syncSseEvent } from "../db/sync"
import { runtimeManager } from "../lib/process-manager"
import { getSessionRuntimeClientNoLoad } from "../lib/session-runtime"
import { logger } from "../middleware/logger"

export const events = new Hono()
export const globalEvents = new Hono()

export type RawEvent = {
  type?: string
  properties?: {
    sessionID?: string
    id?: string
    parent_id?: string
    parentID?: string
    info?: { sessionID?: string }
    part?: { sessionID?: string }
  }
}

// Events with no `sessionID` in their payload but still worth forwarding to
// every session stream (OpenCode's `/event` is a single global stream).
const GLOBAL_EVENT_TYPES = new Set(["file.edited"])
const HEARTBEAT_MS = 30_000
export const SSE_DELIMITER = "\n\n"

export function extractEventSessionId(event: RawEvent): string | undefined {
  const props = event.properties
  if (!props) return undefined
  if (typeof props.sessionID === "string") return props.sessionID
  if (typeof props.info?.sessionID === "string") return props.info.sessionID
  if (typeof props.part?.sessionID === "string") return props.part.sessionID
  if (event.type === "session.updated" && typeof props.id === "string") return props.id
  return undefined
}

export function shouldForward(event: RawEvent, sessionId: string, childIds: ReadonlySet<string>): boolean {
  const sid = extractEventSessionId(event)
  if (sid !== undefined) return sid === sessionId || childIds.has(sid)
  return event.type !== undefined && GLOBAL_EVENT_TYPES.has(event.type)
}

export function parseBlock(block: string): { dataStr: string; parsed: RawEvent; eventName?: string } | null {
  const dataLines: string[] = []
  let eventName: string | undefined
  for (const line of block.split("\n")) {
    if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart())
    else if (line.startsWith("event:")) eventName = line.slice(6).trimStart()
  }
  if (dataLines.length === 0) return null
  const dataStr = dataLines.join("\n")
  try {
    return { dataStr, parsed: JSON.parse(dataStr), eventName }
  } catch {
    return null
  }
}

export function learnChildSession(
  resolvedType: string | undefined,
  event: RawEvent,
  parentId: string,
  childIds: Set<string>,
): void {
  if (resolvedType !== "session.updated") return
  const props = event.properties
  if (!props?.id) return
  const declaredParent = props.parent_id ?? props.parentID
  if (declaredParent === parentId && !childIds.has(props.id)) {
    childIds.add(props.id)
  }
}

async function forwardBlock(
  block: string,
  sessionId: string,
  childIds: Set<string>,
  stream: SSEStreamingApi,
  shouldSync: boolean,
): Promise<void> {
  const result = parseBlock(block)
  if (!result) return
  const { dataStr, parsed, eventName } = result
  // Prefer type from JSON payload; fall back to SSE `event:` header so named
  // events whose JSON omits `type` are still forwarded with the correct name.
  const resolvedType = parsed.type ?? eventName
  const resolvedEvent: RawEvent = { ...parsed, type: resolvedType }
  learnChildSession(resolvedType, parsed, sessionId, childIds)
  if (shouldForward(resolvedEvent, sessionId, childIds)) {
    if (shouldSync) {
      const syncId = extractEventSessionId(resolvedEvent) ?? sessionId
      syncSseEvent(syncId, resolvedType ?? "", dataStr).catch(() => {})
    }
    await stream.writeSSE({ data: dataStr, event: resolvedType })
  }
}

async function forwardBlockGlobal(block: string, stream: SSEStreamingApi, shouldSync: boolean): Promise<void> {
  const result = parseBlock(block)
  if (!result) return
  const { dataStr, parsed, eventName } = result
  const resolvedType = parsed.type ?? eventName
  if (shouldSync) {
    const sessionId = extractEventSessionId({ ...parsed, type: resolvedType }) ?? parsed.properties?.id
    if (sessionId) syncSseEvent(sessionId, resolvedType ?? "", dataStr).catch(() => {})
  }
  await stream.writeSSE({ data: dataStr, event: resolvedType })
}

// GET /api/repos/:repoId/sessions/:id/events — session-scoped SSE proxy.
events.get("/:id/events", async (c) => {
  const repoId = c.req.param("repoId")
  const sessionId = c.req.param("id")
  // Never spawn an unloaded per-session process just to subscribe to events.
  const sessionClient = await getSessionRuntimeClientNoLoad(repoId, sessionId)
  if (!sessionClient) {
    return c.json({ error: "Session runtime is not running" }, 503)
  }

  return streamSSE(c, async (stream) => {
    let client = sessionClient
    try {
      const [row] = await db
        .select({ workspaceId: sessionsTable.workspaceId, directory: sessionsTable.directory })
        .from(sessionsTable)
        .where(eq(sessionsTable.id, sessionId))
      let targetDir = row?.directory ?? null
      if (row?.workspaceId) {
        const [ws] = await db
          .select({ localPath: workspaces.localPath })
          .from(workspaces)
          .where(eq(workspaces.id, row.workspaceId))
        if (ws?.localPath) targetDir = ws.localPath
      }
      if (targetDir) client = sessionClient.withDirectory(targetDir)
    } catch {
      // fallback to repo client
    }
    const controller = new AbortController()
    let closed = false
    stream.onAbort(() => {
      closed = true
      controller.abort()
    })

    let upstream: Response
    try {
      upstream = await client.eventStream(controller.signal)
    } catch (err) {
      logger.error({ err, sessionId, repoId }, "SSE proxy failed to connect to OpenCode")
      await stream.writeSSE({ event: "error", data: JSON.stringify({ error: "OpenCode event stream unavailable" }) })
      return
    }

    const responseBody = upstream.body
    if (!responseBody) {
      await stream.writeSSE({ event: "error", data: JSON.stringify({ error: "OpenCode event stream had no body" }) })
      return
    }

    const heartbeat = setInterval(() => {
      stream.writeSSE({ event: "ping", data: "" }).catch(() => {
        closed = true
        controller.abort()
      })
    }, HEARTBEAT_MS)

    // Flush SSE response headers immediately so EventSource.onopen fires on connect/reconnect
    // even when the runtime has no buffered events to replay.
    await stream.writeSSE({ event: "ping", data: "" }).catch(() => {
      closed = true
      controller.abort()
    })

    const shouldSync = !client.selfPersistsEvents
    const childIds = new Set<string>()
    const reader = responseBody.getReader()
    const decoder = new TextDecoder()
    let buffer = ""
    try {
      while (!closed) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let boundary = buffer.indexOf(SSE_DELIMITER)
        while (boundary !== -1) {
          const block = buffer.slice(0, boundary)
          buffer = buffer.slice(boundary + SSE_DELIMITER.length)
          await forwardBlock(block, sessionId, childIds, stream, shouldSync)
          boundary = buffer.indexOf(SSE_DELIMITER)
        }
      }
      buffer += decoder.decode()
      if (buffer.trim()) {
        await forwardBlock(buffer, sessionId, childIds, stream, shouldSync)
      }
    } catch (err) {
      if (!closed) logger.error({ err, sessionId, repoId }, "SSE proxy stream error")
    } finally {
      clearInterval(heartbeat)
      controller.abort()
      await reader.cancel().catch((err) => logger.debug({ err, sessionId }, "SSE reader cancel failed"))
    }
  })
})

// GET /api/repos/:repoId/events — global SSE proxy fanning in all active
// runtimes for this repo without starting unrelated runtimes.
globalEvents.get("/", (c) => {
  const repoId = c.req.param("repoId")
  if (!repoId) return c.json({ error: "Missing repoId" }, 400)
  const initialClients = runtimeManager.listClients(repoId)
  if (initialClients.length === 0) {
    return c.json({ error: `No runtime running for repo ${repoId}` }, 503)
  }

  return streamSSE(c, async (stream) => {
    const controller = new AbortController()
    let closed = false
    let writeChain: Promise<void> = Promise.resolve()
    const attached = new Set<RuntimeClient>()
    const activePumps = new Set<Promise<void>>()

    const enqueueWrite = (fn: () => Promise<void>): Promise<void> => {
      writeChain = writeChain.then(async () => {
        if (closed) return
        await fn()
      })
      return writeChain
    }

    const safeForwardGlobal = (block: string, shouldSync: boolean) =>
      enqueueWrite(async () => {
        await forwardBlockGlobal(block, stream, shouldSync)
      })

    const pumpClient = (client: RuntimeClient) => {
      if (closed || attached.has(client)) return
      attached.add(client)
      const task = (async () => {
        let upstream: Response
        try {
          upstream = await client.eventStream(controller.signal)
        } catch (err) {
          if (!closed) logger.error({ err, repoId }, "Global SSE proxy failed to connect to runtime")
          return
        }

        const responseBody = upstream.body
        if (!responseBody) return

        const shouldSync = !client.selfPersistsEvents
        const reader = responseBody.getReader()
        const decoder = new TextDecoder()
        let buffer = ""
        try {
          while (!closed) {
            const { done, value } = await reader.read()
            if (done) break
            buffer += decoder.decode(value, { stream: true })
            let boundary = buffer.indexOf(SSE_DELIMITER)
            while (boundary !== -1) {
              const block = buffer.slice(0, boundary)
              buffer = buffer.slice(boundary + SSE_DELIMITER.length)
              await safeForwardGlobal(block, shouldSync)
              boundary = buffer.indexOf(SSE_DELIMITER)
            }
          }
          buffer += decoder.decode()
          if (buffer.trim()) {
            await safeForwardGlobal(buffer, shouldSync)
          }
        } catch (err) {
          if (!closed) logger.error({ err, repoId }, "Global SSE proxy stream error")
        } finally {
          await reader.cancel().catch((err) => logger.debug({ err, repoId }, "Global SSE reader cancel failed"))
        }
      })()
      activePumps.add(task)
      void task.finally(() => activePumps.delete(task))
    }

    let resolveClosed: (() => void) | undefined
    const closedPromise = new Promise<void>((resolve) => {
      resolveClosed = resolve
    })

    stream.onAbort(() => {
      if (closed) return
      closed = true
      controller.abort()
      resolveClosed?.()
    })

    const heartbeat = setInterval(() => {
      void enqueueWrite(() => stream.writeSSE({ event: "ping", data: "" })).catch(() => {
        if (!closed) {
          closed = true
          controller.abort()
          resolveClosed?.()
        }
      })
    }, HEARTBEAT_MS)

    const unsubscribe = runtimeManager.onClientStarted?.((startedRepoId, _providerId, startedClient) => {
      if (startedRepoId === repoId) pumpClient(startedClient)
    })

    for (const client of initialClients) {
      pumpClient(client)
    }

    // Flush SSE response headers immediately so EventSource.onopen fires on connect/reconnect
    // even when active runtimes (e.g. Antigravity) are currently idle.
    await enqueueWrite(() => stream.writeSSE({ event: "ping", data: "" })).catch(() => {
      closed = true
      controller.abort()
      resolveClosed?.()
    })

    try {
      await closedPromise
      await Promise.allSettled(Array.from(activePumps))
    } finally {
      unsubscribe?.()
      clearInterval(heartbeat)
      closed = true
      controller.abort()
    }
  })
})
