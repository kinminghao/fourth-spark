import { afterEach, describe, expect, test } from "bun:test"
import type { RuntimeClient } from "../../../src/core/runtime-client"
import type { InboxChangeBroadcast } from "../../../src/lib/inbox-service"
import { createEventWebSocketHub, type WsClientData } from "../../../src/routes/events-ws"

function makeFakeRuntimeClient(id: string) {
  const listeners = new Set<(chunk: string) => void>()
  let activeStreams = 0
  let totalStreams = 0

  const client = {
    selfPersistsEvents: true,
    withDirectory() {
      return client
    },
    async eventStream(signal?: AbortSignal): Promise<Response> {
      totalStreams += 1
      activeStreams += 1
      const encoder = new TextEncoder()
      let listener: ((chunk: string) => void) | null = null
      let closed = false

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const cleanup = () => {
            if (closed) return
            closed = true
            activeStreams -= 1
            if (listener) {
              listeners.delete(listener)
              listener = null
            }
            try {
              controller.close()
            } catch {
              // ignore
            }
          }
          listener = (chunk: string) => {
            if (closed) return
            try {
              controller.enqueue(encoder.encode(chunk))
            } catch {
              cleanup()
            }
          }
          listeners.add(listener)
          signal?.addEventListener("abort", cleanup, { once: true })
          if (signal?.aborted) cleanup()
        },
        cancel() {
          if (!closed) {
            closed = true
            activeStreams -= 1
            if (listener) {
              listeners.delete(listener)
              listener = null
            }
          }
        },
      })

      return new Response(stream, {
        headers: { "Content-Type": "text/event-stream" },
      })
    },
  } as unknown as RuntimeClient

  return {
    id,
    client,
    pushSse(eventName: string, data: Record<string, unknown>) {
      const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`
      for (const fn of Array.from(listeners)) fn(payload)
    },
    get activeStreams() {
      return activeStreams
    },
    get totalStreams() {
      return totalStreams
    },
  }
}

function createWsClient(url: string) {
  const ws = new WebSocket(url)
  const queue: Array<Record<string, unknown>> = []
  const waiters: Array<(msg: Record<string, unknown>) => void> = []

  const openPromise = new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve()
    ws.onerror = () => reject(new Error("WebSocket failed to open"))
  })

  ws.onmessage = (evt) => {
    const parsed = JSON.parse(String(evt.data)) as Record<string, unknown>
    const waiter = waiters.shift()
    if (waiter) waiter(parsed)
    else queue.push(parsed)
  }

  async function nextMessage(timeoutMs = 2_000): Promise<Record<string, unknown>> {
    const buffered = queue.shift()
    if (buffered) return buffered
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for WS message")), timeoutMs)
      waiters.push((msg) => {
        clearTimeout(timer)
        resolve(msg)
      })
    })
  }

  async function nextMessageWhere(
    predicate: (msg: Record<string, unknown>) => boolean,
    timeoutMs = 2_000,
  ): Promise<Record<string, unknown>> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const msg = await nextMessage(Math.max(10, deadline - Date.now()))
      if (predicate(msg)) return msg
    }
    throw new Error("Timed out waiting for matching WS message")
  }

  return {
    ws,
    openPromise,
    send(payload: Record<string, unknown>) {
      ws.send(JSON.stringify(payload))
    },
    nextMessage,
    nextMessageWhere,
    close() {
      ws.close()
    },
  }
}

describe("events-ws multiplexed WebSocket hub", () => {
  let server: ReturnType<typeof Bun.serve<WsClientData>> | null = null
  const socketsToClose: Array<{ close(): void }> = []

  afterEach(() => {
    for (const s of socketsToClose.splice(0)) {
      try {
        s.close()
      } catch {
        // ignore
      }
    }
    server?.stop(true)
    server = null
  })

  test("multiplexes inbox, repo (with late client start), and session streams over a single WS and cleans up on unsubscribe/close", async () => {
    const inboxListeners = new Set<(evt: InboxChangeBroadcast) => void>()
    const startedListeners = new Set<(repoId: string, providerId: string, client: RuntimeClient) => void>()
    const repoClients = new Map<string, RuntimeClient[]>()
    const sessionClients = new Map<string, RuntimeClient>()

    const hub = createEventWebSocketHub({
      subscribeInbox: (listener) => {
        inboxListeners.add(listener)
        return () => inboxListeners.delete(listener)
      },
      listRepoClients: (repoId) => repoClients.get(repoId) ?? [],
      onClientStarted: (listener) => {
        startedListeners.add(listener)
        return () => startedListeners.delete(listener)
      },
      getSessionClient: async (repoId, sessionId) => sessionClients.get(`${repoId}:${sessionId}`) ?? null,
      resolveSessionDirectory: async () => null,
      syncEvent: async () => {},
      heartbeatMs: 60_000,
    })

    server = Bun.serve<WsClientData>({
      port: 0,
      fetch(req, srv) {
        const upgraded = hub.handleUpgrade(req, srv)
        if (upgraded !== null) return upgraded
        return new Response(JSON.stringify({ ok: true }), {
          headers: { "Content-Type": "application/json" },
        })
      },
      websocket: hub.websocketHandler,
    })

    const wsUrl = `ws://127.0.0.1:${server.port}/api/ws`
    const c = createWsClient(wsUrl)
    socketsToClose.push(c)
    await c.openPromise

    expect(await c.nextMessage()).toEqual({ type: "ready" })

    // 1. Subscribe inbox
    c.send({ type: "subscribe", key: "inbox", kind: "inbox" })
    expect(await c.nextMessage()).toEqual({ type: "subscribed", key: "inbox" })
    expect(inboxListeners.size).toBe(1)

    for (const fn of inboxListeners) {
      fn({ type: "inbox.changed", sessionId: "ses-1", repoId: "repo-1", at: 123 })
    }
    const inboxMsg = await c.nextMessage()
    expect(inboxMsg.type).toBe("event")
    expect(inboxMsg.key).toBe("inbox")
    expect(inboxMsg.event).toBe("inbox.changed")
    expect((inboxMsg.data as { sessionId: string }).sessionId).toBe("ses-1")

    // 2. Subscribe repo BEFORE any runtime client starts
    c.send({ type: "subscribe", key: "repo:repo-1", kind: "repo", repoId: "repo-1" })
    expect(await c.nextMessage()).toEqual({ type: "subscribed", key: "repo:repo-1" })

    // Now start runtime client dynamically -> hub automatically attaches!
    const fakeRepoRuntime = makeFakeRuntimeClient("opencode-1")
    repoClients.set("repo-1", [fakeRepoRuntime.client])
    for (const fn of startedListeners) {
      fn("repo-1", "opencode", fakeRepoRuntime.client)
    }

    // Wait briefly for pump to attach
    await new Promise((r) => setTimeout(r, 20))
    expect(fakeRepoRuntime.activeStreams).toBe(1)

    fakeRepoRuntime.pushSse("session.status", {
      type: "session.status",
      properties: { sessionID: "ses-1", status: "busy" },
    })
    const repoMsg = await c.nextMessage()
    expect(repoMsg.type).toBe("event")
    expect(repoMsg.key).toBe("repo:repo-1")
    expect(repoMsg.event).toBe("session.status")

    // 3. Subscribe session when runtime is NOT running -> receives channel_error
    c.send({
      type: "subscribe",
      key: "session:repo-1:ses-missing",
      kind: "session",
      repoId: "repo-1",
      sessionId: "ses-missing",
    })
    const errMsg = await c.nextMessage()
    expect(errMsg).toEqual({
      type: "channel_error",
      key: "session:repo-1:ses-missing",
      error: "Session runtime is not running",
      retryable: true,
    })

    // 4. Subscribe session when runtime IS running -> filters by sessionId & child sessions
    const fakeSessionRuntime = makeFakeRuntimeClient("claude-1")
    sessionClients.set("repo-1:ses-1", fakeSessionRuntime.client)
    c.send({ type: "subscribe", key: "session:repo-1:ses-1", kind: "session", repoId: "repo-1", sessionId: "ses-1" })
    expect(await c.nextMessage()).toEqual({ type: "subscribed", key: "session:repo-1:ses-1" })
    expect(fakeSessionRuntime.activeStreams).toBe(1)

    // Unrelated session event should be filtered out
    fakeSessionRuntime.pushSse("message.part.delta", {
      type: "message.part.delta",
      properties: { sessionID: "ses-other", delta: "ignore" },
    })
    // Target session event should pass through
    fakeSessionRuntime.pushSse("message.part.delta", {
      type: "message.part.delta",
      properties: { sessionID: "ses-1", delta: "hello" },
    })
    const sesMsg = await c.nextMessage()
    expect(sesMsg.type).toBe("event")
    expect(sesMsg.key).toBe("session:repo-1:ses-1")
    expect((sesMsg.data as { properties: { delta: string } }).properties.delta).toBe("hello")

    // 5. Unsubscribe session channel -> aborts session upstream stream without affecting repo/inbox
    c.send({ type: "unsubscribe", key: "session:repo-1:ses-1" })
    await new Promise((r) => setTimeout(r, 30))
    expect(fakeSessionRuntime.activeStreams).toBe(0)
    expect(fakeRepoRuntime.activeStreams).toBe(1)
    expect(inboxListeners.size).toBe(1)

    // 6. Close WebSocket -> all remaining subscriptions & upstream streams cleaned up with zero leak
    c.close()
    await new Promise((r) => setTimeout(r, 40))
    expect(hub.activeCount).toBe(0)
    expect(inboxListeners.size).toBe(0)
    expect(fakeRepoRuntime.activeStreams).toBe(0)
  })

  test("handles 8 simultaneous tab WebSockets alongside concurrent HTTP API requests without stalling", async () => {
    const inboxListeners = new Set<(evt: InboxChangeBroadcast) => void>()
    const fakeRuntime = makeFakeRuntimeClient("shared-runtime")

    const hub = createEventWebSocketHub({
      subscribeInbox: (listener) => {
        inboxListeners.add(listener)
        return () => inboxListeners.delete(listener)
      },
      listRepoClients: () => [fakeRuntime.client],
      onClientStarted: () => () => {},
      getSessionClient: async () => fakeRuntime.client,
      resolveSessionDirectory: async () => null,
      syncEvent: async () => {},
      heartbeatMs: 60_000,
    })

    server = Bun.serve<WsClientData>({
      port: 0,
      fetch(req, srv) {
        const upgraded = hub.handleUpgrade(req, srv)
        if (upgraded !== null) return upgraded
        return new Response(JSON.stringify({ status: "ok" }), {
          headers: { "Content-Type": "application/json" },
        })
      },
      websocket: hub.websocketHandler,
    })

    const wsUrl = `ws://127.0.0.1:${server.port}/api/ws`
    const httpUrl = `http://127.0.0.1:${server.port}/api/health`

    // Open 8 simultaneous tab WebSockets, each subscribing to inbox + repo + session (24 streams total)
    const tabs = Array.from({ length: 8 }, () => createWsClient(wsUrl))
    socketsToClose.push(...tabs)

    await Promise.all(
      tabs.map(async (tab, idx) => {
        await tab.openPromise
        await tab.nextMessageWhere((m) => m.type === "ready")
        tab.send({ type: "subscribe", key: "inbox", kind: "inbox" })
        tab.send({ type: "subscribe", key: `repo:repo-${idx}`, kind: "repo", repoId: `repo-${idx}` })
        tab.send({
          type: "subscribe",
          key: `session:repo-${idx}:ses-${idx}`,
          kind: "session",
          repoId: `repo-${idx}`,
          sessionId: `ses-${idx}`,
        })
        await tab.nextMessageWhere((m) => m.type === "subscribed" && m.key === `session:repo-${idx}:ses-${idx}`)
      }),
    )

    expect(hub.activeCount).toBe(8)
    expect(inboxListeners.size).toBe(8)

    // Broadcast an inbox event -> all 8 tabs receive it immediately
    for (const fn of inboxListeners) {
      fn({ type: "inbox.changed", sessionId: "ses-broadcast", repoId: "repo-0", at: Date.now() })
    }
    await Promise.all(tabs.map((tab) => tab.nextMessageWhere((m) => m.type === "event" && m.event === "inbox.changed")))

    // Concurrent HTTP API requests succeed immediately without stalling
    const responses = await Promise.all(Array.from({ length: 12 }, () => fetch(httpUrl)))
    expect(responses.every((r) => r.status === 200)).toBe(true)

    // Close all tabs -> zero leaked streams or sockets
    for (const tab of tabs) tab.close()
    await new Promise((r) => setTimeout(r, 50))
    expect(hub.activeCount).toBe(0)
    expect(inboxListeners.size).toBe(0)
    expect(fakeRuntime.activeStreams).toBe(0)
  })
})
