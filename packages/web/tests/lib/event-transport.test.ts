import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { EventTransport } from "../../src/lib/event-transport"

class FakeWebSocket {
  static instances: FakeWebSocket[] = []
  readonly url: string
  readyState = 0
  sent: Array<Record<string, unknown>> = []
  closed = false
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  onclose: (() => void) | null = null

  constructor(url: string) {
    this.url = url
    FakeWebSocket.instances.push(this)
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>)
  }

  close(): void {
    this.closed = true
    this.readyState = 3
  }

  // Test helpers
  simulateOpen(): void {
    this.readyState = 1
    this.onopen?.()
  }

  simulateMessage(payload: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(payload) })
  }

  simulateDrop(): void {
    this.readyState = 3
    this.onerror?.()
    this.onclose?.()
  }
}

class FakeEventSource {
  static readonly CLOSED = 2
  static instances: FakeEventSource[] = []
  readonly url: string
  readyState = 1
  closed = false
  onopen: (() => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onerror: (() => void) | null = null
  private listeners = new Map<string, Array<(event: Event) => void>>()

  constructor(url: string) {
    this.url = url
    FakeEventSource.instances.push(this)
  }

  addEventListener(name: string, fn: (event: Event) => void): void {
    const arr = this.listeners.get(name) ?? []
    arr.push(fn)
    this.listeners.set(name, arr)
  }

  close(): void {
    this.closed = true
    this.readyState = 2
  }

  emit(name: string, data: unknown): void {
    const evt = new MessageEvent(name, { data: typeof data === "string" ? data : JSON.stringify(data) })
    if (name === "message") {
      this.onmessage?.(evt)
      return
    }
    for (const fn of this.listeners.get(name) ?? []) {
      fn(evt)
    }
  }
}

function setDocumentHidden(hidden: boolean): void {
  Object.defineProperty(document, "hidden", {
    configurable: true,
    value: hidden,
  })
}

const origWebSocket = globalThis.WebSocket
const origEventSource = globalThis.EventSource

describe("EventTransport", () => {
  let transport: EventTransport

  beforeEach(() => {
    FakeWebSocket.instances = []
    FakeEventSource.instances = []
    setDocumentHidden(false)
    ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWebSocket
    ;(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource
    transport = new EventTransport({
      baseReconnectMs: 15,
      maxReconnectMs: 60,
      hiddenPauseDelayMs: 25,
      wsFallbackThreshold: 2,
      resolveWsUrl: () => "ws://localhost:3000/api/ws",
    })
  })

  afterEach(() => {
    transport.dispose()
    setDocumentHidden(false)
    ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = origWebSocket
    ;(globalThis as unknown as { EventSource: unknown }).EventSource = origEventSource
  })

  test("multiplexes inbox, repo, and session channels over a single WebSocket and closes when empty", () => {
    const received: Array<{ source: string; event: string; data: unknown }> = []

    const unsubInbox = transport.subscribe(
      { kind: "inbox" },
      { onEvent: (event, data) => received.push({ source: "inbox", event, data }) },
    )
    const unsubRepo = transport.subscribe(
      { kind: "repo", repoId: "repo-1" },
      { onEvent: (event, data) => received.push({ source: "repo", event, data }) },
    )
    const unsubSession = transport.subscribe(
      { kind: "session", repoId: "repo-1", sessionId: "ses-1" },
      { onEvent: (event, data) => received.push({ source: "session", event, data }) },
    )

    // Only ONE WebSocket opened for all 3 streams
    expect(FakeWebSocket.instances).toHaveLength(1)
    expect(FakeEventSource.instances).toHaveLength(0)

    const ws = FakeWebSocket.instances[0]
    ws.simulateOpen()

    expect(ws.sent).toEqual([
      { type: "subscribe", key: "inbox", kind: "inbox" },
      { type: "subscribe", key: "repo:repo-1", kind: "repo", repoId: "repo-1" },
      { type: "subscribe", key: "session:repo-1:ses-1", kind: "session", repoId: "repo-1", sessionId: "ses-1" },
    ])

    ws.simulateMessage({ type: "subscribed", key: "inbox" })
    ws.simulateMessage({ type: "subscribed", key: "repo:repo-1" })
    ws.simulateMessage({ type: "subscribed", key: "session:repo-1:ses-1" })

    ws.simulateMessage({ type: "event", key: "inbox", event: "inbox.changed", data: { sessionId: "ses-1" } })
    ws.simulateMessage({
      type: "event",
      key: "repo:repo-1",
      event: "session.status",
      data: { properties: { sessionID: "ses-1", status: "busy" } },
    })
    ws.simulateMessage({
      type: "event",
      key: "session:repo-1:ses-1",
      event: "message.part.delta",
      data: { properties: { delta: "hi" } },
    })

    expect(received).toHaveLength(3)
    expect(received.map((r) => `${r.source}:${r.event}`)).toEqual([
      "inbox:inbox.changed",
      "repo:session.status",
      "session:message.part.delta",
    ])

    // Unsubscribing individual channels sends unsubscribe without closing the WS
    unsubSession()
    expect(ws.sent.at(-1)).toEqual({ type: "unsubscribe", key: "session:repo-1:ses-1" })
    expect(ws.closed).toBe(false)

    unsubRepo()
    expect(ws.closed).toBe(false)

    // Unsubscribing the last channel closes the WebSocket cleanly
    unsubInbox()
    expect(ws.closed).toBe(true)
    expect(transport.activeChannelCount).toBe(0)
  })

  test("triggers onReconnect after WebSocket drop and reopen, but never on initial open", async () => {
    let opens = 0
    let reconnects = 0
    const closeReasons: string[] = []

    const unsub = transport.subscribe(
      { kind: "repo", repoId: "repo-1" },
      {
        onEvent: () => {},
        onOpen: () => {
          opens += 1
        },
        onReconnect: () => {
          reconnects += 1
        },
        onClose: (reason) => {
          closeReasons.push(reason)
        },
      },
    )

    const ws1 = FakeWebSocket.instances[0]
    ws1.simulateOpen()
    ws1.simulateMessage({ type: "subscribed", key: "repo:repo-1" })
    expect(opens).toBe(1)
    expect(reconnects).toBe(0)

    // Simulate network drop -> reconnect
    ws1.simulateDrop()
    expect(closeReasons).toEqual(["transport"])

    await new Promise((r) => setTimeout(r, 30))
    expect(FakeWebSocket.instances).toHaveLength(2)

    const ws2 = FakeWebSocket.instances[1]
    ws2.simulateOpen()
    ws2.simulateMessage({ type: "subscribed", key: "repo:repo-1" })

    expect(opens).toBe(2)
    expect(reconnects).toBe(1)

    unsub()
  })

  test("pauses connection after hidden grace period and reconnects + resyncs on foreground return", async () => {
    let reconnects = 0
    const closeReasons: string[] = []

    const unsub = transport.subscribe(
      { kind: "inbox" },
      {
        onEvent: () => {},
        onReconnect: () => {
          reconnects += 1
        },
        onClose: (reason) => {
          closeReasons.push(reason)
        },
      },
    )

    const ws1 = FakeWebSocket.instances[0]
    ws1.simulateOpen()
    ws1.simulateMessage({ type: "subscribed", key: "inbox" })
    expect(reconnects).toBe(0)

    // Hide tab -> wait past grace delay (25ms)
    setDocumentHidden(true)
    document.dispatchEvent(new Event("visibilitychange"))
    expect(ws1.closed).toBe(false)

    await new Promise((r) => setTimeout(r, 45))
    expect(ws1.closed).toBe(true)
    expect(closeReasons).toEqual(["transport"])

    // Return to foreground -> reconnects and triggers resync
    setDocumentHidden(false)
    document.dispatchEvent(new Event("visibilitychange"))
    expect(FakeWebSocket.instances).toHaveLength(2)

    const ws2 = FakeWebSocket.instances[1]
    ws2.simulateOpen()
    ws2.simulateMessage({ type: "subscribed", key: "inbox" })
    expect(reconnects).toBe(1)

    unsub()
  })

  test("defers connection when tab opens in background and connects + resyncs when first viewed", () => {
    setDocumentHidden(true)
    let opens = 0
    let reconnects = 0

    const unsub = transport.subscribe(
      { kind: "inbox" },
      {
        onEvent: () => {},
        onOpen: () => {
          opens += 1
        },
        onReconnect: () => {
          reconnects += 1
        },
      },
    )

    // No connection created while backgrounded
    expect(FakeWebSocket.instances).toHaveLength(0)

    // User switches to tab -> connects and triggers resync
    setDocumentHidden(false)
    document.dispatchEvent(new Event("visibilitychange"))
    expect(FakeWebSocket.instances).toHaveLength(1)

    const ws = FakeWebSocket.instances[0]
    ws.simulateOpen()
    ws.simulateMessage({ type: "subscribed", key: "inbox" })
    expect(opens).toBe(1)
    expect(reconnects).toBe(1)

    unsub()
  })

  test("tears down socket immediately on pagehide and restores on persisted pageshow", () => {
    let reconnects = 0
    const unsub = transport.subscribe(
      { kind: "inbox" },
      {
        onEvent: () => {},
        onReconnect: () => {
          reconnects += 1
        },
      },
    )

    const ws1 = FakeWebSocket.instances[0]
    ws1.simulateOpen()
    ws1.simulateMessage({ type: "subscribed", key: "inbox" })

    window.dispatchEvent(new Event("pagehide"))
    expect(ws1.closed).toBe(true)

    const pageshow = new Event("pageshow") as PageTransitionEvent
    Object.defineProperty(pageshow, "persisted", { value: true })
    window.dispatchEvent(pageshow)

    expect(FakeWebSocket.instances).toHaveLength(2)
    const ws2 = FakeWebSocket.instances[1]
    ws2.simulateOpen()
    ws2.simulateMessage({ type: "subscribed", key: "inbox" })
    expect(reconnects).toBe(1)

    unsub()
  })

  test("automatically falls back to SSE EventSource if WebSocket fails before ever opening", async () => {
    const events: Array<{ event: string; data: unknown }> = []

    const unsub = transport.subscribe(
      { kind: "inbox" },
      {
        onEvent: (event, data) => events.push({ event, data }),
      },
    )

    expect(FakeWebSocket.instances).toHaveLength(1)
    // First pre-open failure -> retries WS
    FakeWebSocket.instances[0].simulateDrop()

    await new Promise((r) => setTimeout(r, 30))
    expect(FakeWebSocket.instances).toHaveLength(2)

    // Second consecutive pre-open failure -> switches to SSE fallback
    FakeWebSocket.instances[1].simulateDrop()
    expect(transport.transportMode).toBe("sse")
    expect(FakeEventSource.instances).toHaveLength(1)
    expect(FakeEventSource.instances[0].url).toBe("/api/inbox/events")

    FakeEventSource.instances[0].onopen?.()
    FakeEventSource.instances[0].emit("inbox.changed", { sessionId: "ses-42" })
    expect(events).toEqual([{ event: "inbox.changed", data: '{"sessionId":"ses-42"}' }])

    unsub()
    expect(FakeEventSource.instances[0].closed).toBe(true)
  })

  test("reports channel_error with channel close reason without tearing down other channels", () => {
    const errors: string[] = []
    const sessionCloses: string[] = []
    const inboxCloses: string[] = []

    const unsubInbox = transport.subscribe(
      { kind: "inbox" },
      { onEvent: () => {}, onClose: (r) => inboxCloses.push(r) },
    )
    const unsubSession = transport.subscribe(
      { kind: "session", repoId: "repo-1", sessionId: "ses-1" },
      {
        onEvent: () => {},
        onClose: (r) => sessionCloses.push(r),
        onError: (err) => errors.push(err),
      },
    )

    const ws = FakeWebSocket.instances[0]
    ws.simulateOpen()
    ws.simulateMessage({ type: "subscribed", key: "inbox" })
    ws.simulateMessage({
      type: "channel_error",
      key: "session:repo-1:ses-1",
      error: "Session runtime is not running",
      retryable: true,
    })

    expect(errors).toEqual(["Session runtime is not running"])
    expect(sessionCloses).toEqual(["channel"])
    expect(inboxCloses).toEqual([])
    expect(ws.closed).toBe(false)

    unsubSession()
    unsubInbox()
  })
})
