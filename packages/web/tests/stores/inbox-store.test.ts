import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import type { InboxItem, InboxListResponse } from "../../src/lib/api-client"
import { eventTransport } from "../../src/lib/event-transport"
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
    localStorage.clear()
    useInboxStore.setState({
      items: [],
      bookmarkedItems: [],
      counts: { inbox: 0, unread: 0, running: 0, bookmarked: 0, snoozed: 0, archived: 0 },
      bucket: "inbox",
      repoFilter: null,
      agentFilter: null,
      sourceFilter: null,
      filterHydrated: false,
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
            bookmarked: 0,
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
          counts: {
            inbox: 1,
            unread: 0,
            running: liveStatus === "busy" ? 1 : 0,
            bookmarked: 0,
            snoozed: 0,
            archived: 0,
          },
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
            counts: {
              inbox: items.length,
              unread: 0,
              running: inInbox ? 0 : 1,
              bookmarked: 0,
              snoozed: 0,
              archived: 0,
            },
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

  test("multiplexes inbox global stream and selected session stream over one WebSocket and resyncs on reconnect", async () => {
    const origWs = globalThis.WebSocket
    const sockets: Array<{
      readyState: number
      sent: Array<Record<string, unknown>>
      closed: boolean
      onopen: (() => void) | null
      onmessage: ((e: { data: string }) => void) | null
      onerror: (() => void) | null
      onclose: (() => void) | null
      close: () => void
    }> = []

    class MockWs {
      readyState = 0
      sent: Array<Record<string, unknown>> = []
      closed = false
      onopen: (() => void) | null = null
      onmessage: ((e: { data: string }) => void) | null = null
      onerror: (() => void) | null = null
      onclose: (() => void) | null = null
      constructor(_url: string) {
        sockets.push(this)
      }
      send(raw: string) {
        this.sent.push(JSON.parse(raw) as Record<string, unknown>)
      }
      close() {
        this.closed = true
        this.readyState = 3
      }
    }

    ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = MockWs
    eventTransport.dispose()

    let inboxFetchCount = 0
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString()
      if (url.startsWith("/api/inbox")) {
        inboxFetchCount += 1
        return new Response(
          JSON.stringify({
            items: [makeItem({ sessionId: "s-live", repoId: "r1", liveStatus: "busy", readAt: 100 })],
            counts: { inbox: 1, unread: 0, running: 1, bookmarked: 0, snoozed: 0, archived: 0 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }
      if (url.includes("/sessions/snapshot/")) {
        return new Response(
          JSON.stringify({
            session: { id: "s-live", title: "Live Task" },
            todos: [],
            status: { type: "busy" },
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

    try {
      await useInboxStore.getState().loadInbox()
      await useInboxStore.getState().selectItem("s-live")
      inboxFetchCount = 0

      const unsubGlobal = useInboxStore.getState().startGlobalStream()
      const unsubSession = useInboxStore.getState().subscribeSelectedSessionStream("r1", "s-live")

      // Both inbox and session streams share ONE WebSocket
      expect(sockets).toHaveLength(1)
      const ws = sockets[0]
      ws.readyState = 1
      ws.onopen?.()
      ws.onmessage?.({ data: JSON.stringify({ type: "subscribed", key: "inbox" }) })
      ws.onmessage?.({ data: JSON.stringify({ type: "subscribed", key: "session:r1:s-live" }) })

      expect(useInboxStore.getState().detail?.streamingConnected).toBe(true)

      // Live delta arrives over the multiplexed WS
      ws.onmessage?.({
        data: JSON.stringify({
          type: "event",
          key: "session:r1:s-live",
          event: "message.part.delta",
          data: { properties: { messageID: "m1", partID: "p1", field: "text", delta: "Hello live" } },
        }),
      })
      expect(useInboxStore.getState().detail?.messages[0]?.parts?.[0]?.text).toBe("Hello live")

      // Inbox change triggers debounced refresh
      ws.onmessage?.({
        data: JSON.stringify({
          type: "event",
          key: "inbox",
          event: "inbox.changed",
          data: { sessionId: "s-live" },
        }),
      })
      await new Promise((r) => setTimeout(r, 300))
      expect(inboxFetchCount).toBe(1)

      unsubSession()
      expect(useInboxStore.getState().detail?.streamingConnected).toBe(false)
      expect(ws.closed).toBe(false)

      unsubGlobal()
      expect(ws.closed).toBe(true)
    } finally {
      eventTransport.dispose()
      ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = origWs
    }
  })

  test("persists sourceFilter across localStorage and settings API, sends sources query, and guards last source", async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString()
      const method = init?.method ?? "GET"
      const body = typeof init?.body === "string" ? init.body : undefined
      calls.push({ url, method, body })

      if (url === "/api/settings" && method === "GET") {
        return new Response(JSON.stringify({ inbox_source_filter: JSON.stringify(["scheduled"]) }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      if (url.startsWith("/api/inbox") && method === "GET") {
        return new Response(
          JSON.stringify({
            items: [],
            counts: { inbox: 0, unread: 0, running: 0, bookmarked: 0, snoozed: 0, archived: 0 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }
      if (url === "/api/inbox/batch" && method === "POST") {
        return new Response(JSON.stringify({ ok: true, affected: 1 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    }) as typeof fetch

    // 1. Hydrate from server settings
    await useInboxStore.getState().hydrateFilterSettings()
    expect(useInboxStore.getState().sourceFilter).toEqual(["scheduled"])
    expect(JSON.parse(localStorage.getItem("fourth-spark:inbox-source-filter") ?? "null")).toEqual(["scheduled"])
    expect(calls.some((c) => c.url === "/api/inbox?bucket=inbox&sources=scheduled")).toBe(true)

    // 2. Guard against unchecking the last remaining source
    useInboxStore.getState().toggleSourceFilter("scheduled")
    expect(useInboxStore.getState().sourceFilter).toEqual(["scheduled"])

    // 3. Set filter to hide scheduled and verify persistence + query + batch payload
    useInboxStore.getState().setSourceFilter(["session", "issue", "pr"])
    await new Promise((r) => setTimeout(r, 10))
    expect(useInboxStore.getState().sourceFilter).toEqual(["session", "issue", "pr"])
    expect(
      calls.some(
        (c) =>
          c.url === "/api/settings/inbox_source_filter" &&
          c.method === "PUT" &&
          c.body?.includes("session") &&
          !c.body?.includes("scheduled"),
      ),
    ).toBe(true)
    expect(calls.some((c) => c.url === "/api/inbox?bucket=inbox&sources=session%2Cissue%2Cpr")).toBe(true)

    await useInboxStore.getState().batchAction("mark_all_read")
    const batchCall = calls.find((c) => c.url === "/api/inbox/batch" && c.method === "POST")
    expect(batchCall?.body).toBe(JSON.stringify({ action: "mark_all_read", sources: ["session", "issue", "pr"] }))

    // 4. Resetting to all sources clears localStorage key and omits sources query param
    useInboxStore.getState().setSourceFilter(null)
    await new Promise((r) => setTimeout(r, 10))
    expect(useInboxStore.getState().sourceFilter).toBeNull()
    expect(localStorage.getItem("fourth-spark:inbox-source-filter")).toBeNull()
  })

  test("bookmark moves item from inbox into bookmarkedItems while keeping active session open", async () => {
    let bookmarked = false
    const sessionItem = () =>
      makeItem({
        sessionId: "s-fav",
        repoId: "r1",
        repoName: "org/repo-a",
        triageStatus: bookmarked ? "bookmarked" : "inbox",
        bookmarkedAt: bookmarked ? 5000 : null,
        readAt: 100,
      })

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString()
      const method = init?.method ?? "GET"
      const body = typeof init?.body === "string" ? init.body : undefined

      if (url.startsWith("/api/inbox") && method === "GET") {
        const isBookmarkedReq = url.includes("bucket=bookmarked")
        const list = isBookmarkedReq ? (bookmarked ? [sessionItem()] : []) : bookmarked ? [] : [sessionItem()]
        return new Response(
          JSON.stringify({
            items: list,
            counts: {
              inbox: bookmarked ? 0 : 1,
              unread: 0,
              running: 0,
              bookmarked: bookmarked ? 1 : 0,
              snoozed: 0,
              archived: 0,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }

      if (url.startsWith("/api/inbox/") && method === "PATCH") {
        const parsed = body ? (JSON.parse(body) as { action?: string }) : {}
        if (parsed.action === "bookmark") bookmarked = true
        if (parsed.action === "unbookmark") bookmarked = false
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }

      if (url.includes("/sessions/snapshot/")) {
        return new Response(
          JSON.stringify({
            session: { id: "s-fav", title: "Task s-fav" },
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
    await useInboxStore.getState().selectItem("s-fav")
    expect(useInboxStore.getState().items).toHaveLength(1)
    expect(useInboxStore.getState().bookmarkedItems).toHaveLength(0)

    await useInboxStore.getState().performAction("s-fav", "bookmark")
    expect(useInboxStore.getState().items).toHaveLength(0)
    expect(useInboxStore.getState().bookmarkedItems.map((i) => i.sessionId)).toEqual(["s-fav"])
    expect(useInboxStore.getState().selectedSessionId).toBe("s-fav")
    expect(useInboxStore.getState().detail?.item.triageStatus).toBe("bookmarked")

    await useInboxStore.getState().performAction("s-fav", "unbookmark")
    expect(useInboxStore.getState().items.map((i) => i.sessionId)).toEqual(["s-fav"])
    expect(useInboxStore.getState().bookmarkedItems).toHaveLength(0)
  })

  test("ignores non-bookmarked items leaked into bookmarked bucket response", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString()
      if (url.includes("bucket=bookmarked")) {
        return new Response(
          JSON.stringify({
            items: [
              makeItem({ sessionId: "s-fav", triageStatus: "bookmarked", bookmarkedAt: 5000 }),
              makeItem({
                itemKey: "peer~p2~pr:r1_pr_669",
                itemType: "pr",
                source: "pr",
                sessionId: "",
                triageStatus: "inbox",
                bookmarkedAt: null,
              }),
              makeItem({
                itemKey: "peer~p2~issue:r1_655",
                itemType: "issue",
                source: "issue",
                sessionId: "",
                triageStatus: "inbox",
                bookmarkedAt: null,
              }),
            ],
            counts: { inbox: 2, unread: 2, running: 0, bookmarked: 1, snoozed: 0, archived: 0 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }
      return new Response(
        JSON.stringify({
          items: [],
          counts: { inbox: 0, unread: 0, running: 0, bookmarked: 1, snoozed: 0, archived: 0 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    }) as typeof fetch

    await useInboxStore.getState().loadInbox()
    expect(useInboxStore.getState().bookmarkedItems.map((i) => i.itemKey)).toEqual(["session:s-fav"])
  })

  test("refreshSelectedDetail triggers loadInbox when a running session transitions to idle", async () => {
    let inboxFetchCount = 0
    const completedItem = makeItem({
      sessionId: "s-poll-done",
      liveStatus: "idle",
      eventType: "completed",
      readAt: null,
      lastEventAt: 2_000_000_000,
    })

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString()
      if (url.startsWith("/api/inbox")) {
        inboxFetchCount += 1
        return new Response(
          JSON.stringify({
            items: [completedItem],
            counts: { inbox: 1, unread: 1, running: 0, bookmarked: 0, snoozed: 0, archived: 0 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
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

    const runningItem = makeItem({ sessionId: "s-poll-done", liveStatus: "busy", eventType: "running" })
    useInboxStore.setState({
      items: [],
      counts: { inbox: 0, unread: 0, running: 1, bookmarked: 0, snoozed: 0, archived: 0 },
      selectedSessionId: "s-poll-done",
      detail: {
        repoId: "repo-1",
        sessionId: "s-poll-done",
        item: runningItem,
        external: true,
        session: null,
        messages: [],
        hasMore: false,
        loadingMore: false,
        todos: [],
        links: undefined,
        status: { type: "busy" },
        loading: false,
        stopping: false,
        sendError: null,
        streamingConnected: false,
      },
    })

    await useInboxStore.getState().refreshSelectedDetail()
    // Allow triggered loadInbox microtask/fetch to settle
    await new Promise((r) => setTimeout(r, 20))

    expect(inboxFetchCount).toBe(1)
    expect(useInboxStore.getState().items.map((i) => i.sessionId)).toEqual(["s-poll-done"])
    expect(useInboxStore.getState().counts.inbox).toBe(1)
    expect(useInboxStore.getState().counts.running).toBe(0)
  })
})
