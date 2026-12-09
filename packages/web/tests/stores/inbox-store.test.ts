import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import type { InboxItem, InboxListResponse } from "../../src/lib/api-client"
import { useInboxStore } from "../../src/stores/inbox-store"

const originalFetch = globalThis.fetch

function makeItem(overrides: Partial<InboxItem>): InboxItem {
  const sid = overrides.sessionId ?? "ses-1"
  return {
    itemKey: `session:${sid}`,
    sessionId: sid,
    repoId: "repo-1",
    repoName: "org/repo-1",
    repoLocalPath: "/tmp/repo-1",
    sessionTitle: `Task ${sid}`,
    agent: "Coder",
    customAgentId: null,
    customAgentName: "Coder",
    runtimeType: "opencode",
    issueId: null,
    triageStatus: "inbox",
    eventType: "completed",
    liveStatus: "idle",
    previewText: "All tests pass",
    readAt: null,
    archivedAt: null,
    snoozedUntil: null,
    lastEventAt: 1_700_000_000,
    linkCount: 0,
    sessionCompletedAt: null,
    ...overrides,
  }
}

describe("useInboxStore", () => {
  beforeEach(() => {
    useInboxStore.setState({
      items: [],
      counts: { inbox: 0, unread: 0, running: 0, snoozed: 0, archived: 0 },
      bucket: "inbox",
      repoFilter: null,
      agentFilter: null,
      selectedSessionId: null,
      loading: false,
      loaded: false,
      detail: null,
    })
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  test("loadInbox fetches items, selectItem marks unread as read via PATCH, and archive focuses next item", async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = []
    let items: InboxItem[] = [
      makeItem({ sessionId: "s1", repoId: "r1", repoName: "org/repo-a", readAt: null }),
      makeItem({ sessionId: "s2", repoId: "r2", repoName: "org/repo-b", readAt: 100 }),
    ]

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString()
      const method = init?.method ?? "GET"
      const body = typeof init?.body === "string" ? init.body : undefined
      calls.push({ url, method, body })

      if (url.startsWith("/api/inbox") && method === "GET") {
        const res: InboxListResponse = {
          items,
          counts: {
            inbox: items.length,
            unread: items.filter((i) => i.readAt === null).length,
            running: 0,
            snoozed: 0,
            archived: 0,
          },
        }
        return new Response(JSON.stringify(res), { status: 200, headers: { "Content-Type": "application/json" } })
      }

      if (url.startsWith("/api/inbox/") && method === "PATCH") {
        const parsed = body ? (JSON.parse(body) as { action?: string }) : {}
        const sid = decodeURIComponent(url.split("/api/inbox/")[1])
        if (parsed.action === "read") {
          items = items.map((i) => (i.sessionId === sid ? { ...i, readAt: Date.now() } : i))
        } else if (parsed.action === "archive") {
          items = items.filter((i) => i.sessionId !== sid)
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }

      if (url.includes("/sessions/snapshot/")) {
        return new Response(
          JSON.stringify({
            session: null,
            todos: [],
            status: { type: "idle" },
            links: { issues: [], pullRequests: [] },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }

      if (url.includes("/messages")) {
        return new Response(JSON.stringify({ messages: [], total: 0, hasMore: false }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }

      return new Response("{}", { status: 200 })
    }) as typeof fetch

    await useInboxStore.getState().loadInbox()
    expect(useInboxStore.getState().items).toHaveLength(2)
    expect(useInboxStore.getState().counts.unread).toBe(1)

    // Selecting unread item s1 persists read via PATCH and decrements unread count
    await useInboxStore.getState().selectItem("s1")
    expect(useInboxStore.getState().selectedSessionId).toBe("s1")
    expect(useInboxStore.getState().counts.unread).toBe(0)
    expect(calls.some((c) => c.url === "/api/inbox/s1" && c.method === "PATCH" && c.body?.includes('"read"'))).toBe(
      true,
    )

    // Archiving s1 automatically advances selection to s2
    await useInboxStore.getState().performAction("s1", "archive")
    expect(useInboxStore.getState().items.map((i) => i.sessionId)).toEqual(["s2"])
    expect(useInboxStore.getState().selectedSessionId).toBe("s2")
    expect(calls.some((c) => c.url === "/api/inbox/s1" && c.method === "PATCH" && c.body?.includes('"archive"'))).toBe(
      true,
    )
  })

  test("keeps running status consistent across list and detail on selectItem, loadInbox, and sendReply", async () => {
    let liveStatus = "busy"
    let snapshotStatus = "idle"

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString()
      const method = init?.method ?? "GET"

      if (url.startsWith("/api/inbox") && method === "GET") {
        const res: InboxListResponse = {
          items: [
            makeItem({
              sessionId: "s-run",
              repoId: "r1",
              repoName: "org/repo-a",
              readAt: 100,
              liveStatus,
              eventType: liveStatus === "busy" ? "running" : "completed",
            }),
          ],
          counts: { inbox: 1, unread: 0, running: liveStatus === "busy" ? 1 : 0, snoozed: 0, archived: 0 },
        }
        return new Response(JSON.stringify(res), { status: 200, headers: { "Content-Type": "application/json" } })
      }

      if (url.includes("/sessions/snapshot/")) {
        return new Response(
          JSON.stringify({
            session: { id: "s-run", title: "Running Task" },
            todos: [],
            status: { type: snapshotStatus },
            links: { issues: [], pullRequests: [] },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }

      if (url.includes("/messages") && method === "GET") {
        return new Response(JSON.stringify({ messages: [], total: 0, hasMore: false }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }

      if (url.includes("/messages") && method === "POST") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }

      return new Response("{}", { status: 200 })
    }) as typeof fetch

    // 1. Selecting a running item keeps detail.status as busy even if snapshot lags with idle
    await useInboxStore.getState().loadInbox()
    await useInboxStore.getState().selectItem("s-run")
    expect(useInboxStore.getState().detail?.status?.type).toBe("busy")

    // 2. When session starts idle and later flips to busy in inbox list, loadInbox syncs detail.status
    liveStatus = "idle"
    snapshotStatus = "idle"
    await useInboxStore.getState().loadInbox({ silent: true })
    expect(useInboxStore.getState().detail?.status?.type).toBe("idle")

    liveStatus = "busy"
    await useInboxStore.getState().loadInbox({ silent: true })
    expect(useInboxStore.getState().detail?.status?.type).toBe("busy")

    // 3. sendReply optimistically marks both detail and list item as busy and resists immediate idle snapshot race
    liveStatus = "idle"
    snapshotStatus = "idle"
    await useInboxStore.getState().loadInbox({ silent: true })
    expect(useInboxStore.getState().detail?.status?.type).toBe("idle")

    const ok = await useInboxStore.getState().sendReply("continue working")
    expect(ok).toBe(true)
    expect(useInboxStore.getState().detail?.status?.type).toBe("busy")
    expect(useInboxStore.getState().items[0]?.liveStatus).toBe("busy")
  })

  test("keeps active detail open when replying moves a session from inbox to running bucket", async () => {
    let inInbox = true

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString()
      const method = init?.method ?? "GET"

      if (url.startsWith("/api/inbox") && method === "GET") {
        const items = inInbox ? [makeItem({ sessionId: "s-reply", liveStatus: "idle", readAt: 100 })] : []
        return new Response(
          JSON.stringify({
            items,
            counts: { inbox: items.length, unread: 0, running: inInbox ? 0 : 1, snoozed: 0, archived: 0 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }

      if (url.includes("/sessions/snapshot/")) {
        return new Response(
          JSON.stringify({
            session: { id: "s-reply", title: "Task s-reply" },
            todos: [],
            status: { type: inInbox ? "idle" : "busy" },
            links: { issues: [], pullRequests: [] },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }

      if (url.includes("/messages") && method === "GET") {
        return new Response(JSON.stringify({ messages: [], total: 0, hasMore: false }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }

      if (url.includes("/actions/prompt") && method === "POST") {
        inInbox = false
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }

      return new Response("{}", { status: 200 })
    }) as typeof fetch

    await useInboxStore.getState().loadInbox()
    await useInboxStore.getState().selectItem("s-reply")
    expect(useInboxStore.getState().selectedSessionId).toBe("s-reply")

    const ok = await useInboxStore.getState().sendReply("follow up")
    expect(ok).toBe(true)
    expect(useInboxStore.getState().items).toHaveLength(0)
    expect(useInboxStore.getState().selectedSessionId).toBe("s-reply")
    expect(useInboxStore.getState().detail?.item.sessionId).toBe("s-reply")
    expect(useInboxStore.getState().detail?.status?.type).toBe("busy")
  })
})
