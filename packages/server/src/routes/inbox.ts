import { Hono } from "hono"
import { streamSSE } from "hono/streaming"
import {
  applyInboxAction,
  batchApplyInboxAction,
  type InboxAction,
  type InboxBucket,
  listInboxItems,
  subscribeInboxEvents,
} from "../lib/inbox-service"

const VALID_BUCKETS = new Set<InboxBucket>(["inbox", "running", "snoozed", "archived"])
const VALID_ACTIONS = new Set<InboxAction>(["read", "unread", "archive", "unarchive", "snooze"])
const HEARTBEAT_MS = 30_000

export const inboxRoutes = new Hono()

inboxRoutes.get("/", async (c) => {
  const rawBucket = c.req.query("bucket") as InboxBucket | undefined
  const bucket: InboxBucket = rawBucket && VALID_BUCKETS.has(rawBucket) ? rawBucket : "inbox"
  const repoId = c.req.query("repoId") || undefined
  const agent = c.req.query("agent") || undefined
  const result = await listInboxItems({ bucket, repoId, agent })
  return c.json(result)
})

inboxRoutes.patch("/:sessionId", async (c) => {
  const sessionId = c.req.param("sessionId")
  const body = (await c.req.json().catch(() => null)) as {
    action?: string
    snoozedUntil?: number
  } | null

  const action = body?.action as InboxAction | undefined
  if (!action || !VALID_ACTIONS.has(action)) {
    return c.json({ error: "Invalid inbox action" }, 400)
  }

  const updated = await applyInboxAction(sessionId, action, {
    snoozedUntil: typeof body?.snoozedUntil === "number" ? body.snoozedUntil : undefined,
  })
  if (!updated) {
    return c.json({ error: "Session not found" }, 404)
  }
  return c.json(updated)
})

inboxRoutes.post("/batch", async (c) => {
  const body = (await c.req.json().catch(() => null)) as {
    action?: "mark_all_read" | "archive_read" | "archive"
    sessionIds?: string[]
    repoId?: string
  } | null

  if (!body?.action || !["mark_all_read", "archive_read", "archive"].includes(body.action)) {
    return c.json({ error: "Invalid batch action" }, 400)
  }

  const affected = await batchApplyInboxAction({
    action: body.action,
    sessionIds: Array.isArray(body.sessionIds) ? body.sessionIds : undefined,
    repoId: typeof body.repoId === "string" && body.repoId ? body.repoId : undefined,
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
