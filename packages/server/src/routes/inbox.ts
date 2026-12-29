import { Hono } from "hono"
import { streamSSE } from "hono/streaming"
import {
  applyInboxAction,
  batchApplyInboxAction,
  type InboxAction,
  type InboxBucket,
  listInboxItems,
  parseInboxSources,
  subscribeInboxEvents,
} from "../lib/inbox-service"

const VALID_BUCKETS = new Set<InboxBucket>(["inbox", "running", "snoozed", "archived"])
const VALID_ACTIONS = new Set<string>(["read", "unread", "archive", "unarchive", "complete", "reopen", "snooze"])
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

export const inboxRoutes = new Hono()

inboxRoutes.get("/", async (c) => {
  const rawBucket = c.req.query("bucket") as InboxBucket | undefined
  const bucket: InboxBucket = rawBucket && VALID_BUCKETS.has(rawBucket) ? rawBucket : "inbox"
  const repoId = c.req.query("repoId") || undefined
  const agent = c.req.query("agent") || undefined
  const sources = parseInboxSources(c.req.query("sources"))
  const result = await listInboxItems({ bucket, repoId, agent, sources })
  return c.json(result)
})

inboxRoutes.patch("/:sessionId", async (c) => {
  const idOrKey = decodeURIComponent(c.req.param("sessionId"))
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

  const affected = await batchApplyInboxAction({
    action: resolvedAction,
    sessionIds: Array.isArray(body.sessionIds) ? body.sessionIds : undefined,
    itemKeys: Array.isArray(body.itemKeys) ? body.itemKeys : undefined,
    repoId: typeof body.repoId === "string" && body.repoId ? body.repoId : undefined,
    sources: Array.isArray(body.sources) ? parseInboxSources(body.sources) : undefined,
  })
  return c.json({ ok: true, affected })
})

inboxRoutes.get("/events", (c) => {
  return streamSSE(c, async (stream) => {
    let closed = false
    const unsubscribe = subscribeInboxEvents((evt) => {
      if (closed) return
      void stream.writeSSE({ event: evt.type, data: JSON.stringify(evt) }).catch(() => {})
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
          resolve()
        },
        { once: true },
      )
    })
  })
})
