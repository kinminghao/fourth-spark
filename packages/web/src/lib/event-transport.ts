import { eventsWsUrl, inboxEventsUrl, repoEventsUrl, sessionEventsUrl } from "./api-client"

export type EventChannelSpec =
  | { kind: "inbox" }
  | { kind: "peers" }
  | { kind: "repo"; repoId: string }
  | { kind: "session"; repoId: string; sessionId: string }

export interface ChannelSubscriptionHandlers {
  onEvent: (eventName: string, data: unknown) => void
  onOpen?: () => void
  onReconnect?: () => void
  onClose?: (reason: "transport" | "channel") => void
  onError?: (error: string, retryable?: boolean) => void
}

interface ListenerEntry {
  handlers: ChannelSubscriptionHandlers
  hasOpened: boolean
  needsResync: boolean
}

interface ChannelEntry {
  key: string
  spec: EventChannelSpec
  listeners: Set<ListenerEntry>
  subscribedOnServer: boolean
  sseSource: EventSource | null
  sseReconnectTimer: ReturnType<typeof setTimeout> | null
  sseAttempts: number
}

interface ServerWsFrame {
  type?: string
  key?: string
  event?: string
  data?: unknown
  error?: string
  retryable?: boolean
}

export interface EventTransportOptions {
  baseReconnectMs?: number
  maxReconnectMs?: number
  hiddenPauseDelayMs?: number
  wsFallbackThreshold?: number
  resolveWsUrl?: () => string
  resolveSseUrl?: (spec: EventChannelSpec) => string
}

const DEFAULT_BASE_RECONNECT_MS = 1_000
const DEFAULT_MAX_RECONNECT_MS = 30_000
const DEFAULT_HIDDEN_PAUSE_DELAY_MS = 15_000
const DEFAULT_WS_FALLBACK_THRESHOLD = 2

const SSE_KNOWN_EVENTS: Record<EventChannelSpec["kind"], readonly string[]> = {
  inbox: ["inbox.changed"],
  peers: ["peers.changed", "sync.updated"],
  repo: [
    "message.updated",
    "message.part.updated",
    "message.part.delta",
    "message.removed",
    "todo.updated",
    "session.status",
    "session.idle",
    "session.error",
    "session.updated",
    "session.config.warning",
  ],
  session: [
    "message.updated",
    "message.part.updated",
    "message.part.delta",
    "todo.updated",
    "session.status",
    "session.idle",
    "session.error",
    "session.updated",
  ],
}

export function channelKey(spec: EventChannelSpec): string {
  if (spec.kind === "inbox") return "inbox"
  if (spec.kind === "peers") return "peers"
  if (spec.kind === "repo") return `repo:${encodeURIComponent(spec.repoId)}`
  return `session:${encodeURIComponent(spec.repoId)}:${encodeURIComponent(spec.sessionId)}`
}

function defaultResolveSseUrl(spec: EventChannelSpec): string {
  if (spec.kind === "inbox") return inboxEventsUrl()
  if (spec.kind === "peers") return inboxEventsUrl()
  if (spec.kind === "repo") return repoEventsUrl(spec.repoId)
  return sessionEventsUrl(spec.repoId, spec.sessionId)
}

function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && document.hidden === true
}

/**
 * Per-tab unified realtime event transport.
 *
 * Multiplexes inbox, repo, and session streams over a single WebSocket (`/api/ws`)
 * so opening many tabs never consumes browser HTTP/1.1 connection pool slots.
 * Automatically falls back to SSE (`EventSource`) if WebSocket is unavailable or
 * blocked by an HTTP-only proxy, and suspends connections for hidden background
 * tabs after a short grace period (with automatic resync on foreground return).
 */
export class EventTransport {
  private channels = new Map<string, ChannelEntry>()
  private ws: WebSocket | null = null
  private wsReconnectTimer: ReturnType<typeof setTimeout> | null = null
  private wsAttempts = 0
  private wsHasEverOpened = false
  private wsPreOpenFailures = 0
  private mode: "ws" | "sse" = "ws"
  private pausedForBackground = false
  private hiddenTimer: ReturnType<typeof setTimeout> | null = null
  private lifecycleAttached = false

  private readonly baseReconnectMs: number
  private readonly maxReconnectMs: number
  private readonly hiddenPauseDelayMs: number
  private readonly wsFallbackThreshold: number
  private readonly resolveWsUrl: () => string
  private readonly resolveSseUrl: (spec: EventChannelSpec) => string

  private readonly onVisibilityChange = () => {
    if (isDocumentHidden()) {
      this.scheduleBackgroundPause()
    } else {
      this.resumeFromBackground()
    }
  }

  private readonly onPageHide = () => {
    this.clearHiddenTimer()
    this.pausedForBackground = true
    this.markAllNeedsResync()
    this.teardownConnections(false)
  }

  private readonly onPageShow = (event: PageTransitionEvent) => {
    if (event.persisted || this.pausedForBackground) {
      this.resumeFromBackground()
    }
  }

  constructor(options: EventTransportOptions = {}) {
    this.baseReconnectMs = options.baseReconnectMs ?? DEFAULT_BASE_RECONNECT_MS
    this.maxReconnectMs = options.maxReconnectMs ?? DEFAULT_MAX_RECONNECT_MS
    this.hiddenPauseDelayMs = options.hiddenPauseDelayMs ?? DEFAULT_HIDDEN_PAUSE_DELAY_MS
    this.wsFallbackThreshold = options.wsFallbackThreshold ?? DEFAULT_WS_FALLBACK_THRESHOLD
    this.resolveWsUrl = options.resolveWsUrl ?? eventsWsUrl
    this.resolveSseUrl = options.resolveSseUrl ?? defaultResolveSseUrl
  }

  get transportMode(): "ws" | "sse" {
    return this.mode
  }

  get activeChannelCount(): number {
    return this.channels.size
  }

  subscribe(spec: EventChannelSpec, handlers: ChannelSubscriptionHandlers): () => void {
    this.ensureLifecycleListeners()
    const key = channelKey(spec)
    let entry = this.channels.get(key)
    const isNewChannel = !entry
    if (!entry) {
      entry = {
        key,
        spec,
        listeners: new Set(),
        subscribedOnServer: false,
        sseSource: null,
        sseReconnectTimer: null,
        sseAttempts: 0,
      }
      this.channels.set(key, entry)
    }

    const hidden = isDocumentHidden()
    const listener: ListenerEntry = {
      handlers,
      hasOpened: false,
      needsResync: hidden,
    }
    entry.listeners.add(listener)

    if (hidden) {
      if (!this.ws && !this.hasAnySseSource()) {
        this.pausedForBackground = true
      } else {
        if (!this.hiddenTimer && !this.pausedForBackground) {
          this.scheduleBackgroundPause()
        }
        // Socket is still open during the hidden grace window — keep channel state consistent
        if (!this.pausedForBackground && this.mode === "ws" && this.ws?.readyState === 1) {
          if (isNewChannel || !entry.subscribedOnServer) {
            this.sendSubscribe(entry)
          } else {
            this.notifyListenerOpened(listener)
          }
        }
      }
    } else {
      this.pausedForBackground = false
      if (this.mode === "ws" && typeof WebSocket === "undefined") {
        this.mode = "sse"
      }

      if (this.mode === "ws") {
        if (!this.ws) {
          this.connectWs()
        } else if (this.ws.readyState === 1) {
          if (isNewChannel || !entry.subscribedOnServer) {
            this.sendSubscribe(entry)
          } else {
            this.notifyListenerOpened(listener)
          }
        }
      } else {
        if (!entry.sseSource) {
          this.connectSseChannel(entry)
        } else if (entry.subscribedOnServer) {
          this.notifyListenerOpened(listener)
        }
      }
    }

    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      const current = this.channels.get(key)
      if (!current) return
      current.listeners.delete(listener)
      if (current.listeners.size > 0) return

      this.channels.delete(key)
      this.closeSseChannel(current)
      if (this.ws && this.ws.readyState === 1) {
        this.sendWs({ type: "unsubscribe", key })
      }
      if (this.channels.size === 0) {
        this.clearHiddenTimer()
        this.pausedForBackground = false
        this.teardownConnections(false)
      }
    }
  }

  /** Tear down all sockets, timers, and DOM listeners (primarily for tests). */
  dispose(): void {
    this.clearHiddenTimer()
    this.teardownConnections(false)
    this.channels.clear()
    this.pausedForBackground = false
    this.wsHasEverOpened = false
    this.wsPreOpenFailures = 0
    this.wsAttempts = 0
    this.mode = "ws"
    this.detachLifecycleListeners()
  }

  private ensureLifecycleListeners(): void {
    if (this.lifecycleAttached) return
    this.lifecycleAttached = true
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.onVisibilityChange)
    }
    if (typeof window !== "undefined") {
      window.addEventListener("pagehide", this.onPageHide)
      window.addEventListener("pageshow", this.onPageShow)
    }
  }

  private detachLifecycleListeners(): void {
    if (!this.lifecycleAttached) return
    this.lifecycleAttached = false
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.onVisibilityChange)
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("pagehide", this.onPageHide)
      window.removeEventListener("pageshow", this.onPageShow)
    }
  }

  private clearHiddenTimer(): void {
    if (this.hiddenTimer) {
      clearTimeout(this.hiddenTimer)
      this.hiddenTimer = null
    }
  }

  private scheduleBackgroundPause(): void {
    if (this.pausedForBackground || this.hiddenTimer || this.channels.size === 0) return
    this.hiddenTimer = setTimeout(() => {
      this.hiddenTimer = null
      if (!isDocumentHidden() || this.channels.size === 0) return
      this.pausedForBackground = true
      this.markAllNeedsResync()
      this.teardownConnections(true)
    }, this.hiddenPauseDelayMs)
  }

  private resumeFromBackground(): void {
    this.clearHiddenTimer()
    if (!this.pausedForBackground) {
      // Ensure any channels added while hidden during the grace window are subscribed
      if (this.mode === "ws" && this.ws?.readyState === 1) {
        for (const entry of this.channels.values()) {
          if (!entry.subscribedOnServer) this.sendSubscribe(entry)
        }
      } else if (this.mode === "sse") {
        this.connectAllSseChannels()
      }
      return
    }
    this.pausedForBackground = false
    if (this.channels.size === 0) return

    this.wsAttempts = 0
    if (this.mode === "ws") {
      if (typeof WebSocket === "undefined") {
        this.mode = "sse"
        this.connectAllSseChannels()
      } else {
        this.connectWs()
      }
    } else {
      this.connectAllSseChannels()
    }
  }

  private markAllNeedsResync(): void {
    for (const entry of this.channels.values()) {
      entry.subscribedOnServer = false
      for (const listener of entry.listeners) {
        listener.needsResync = true
      }
    }
  }

  private notifyListenerOpened(listener: ListenerEntry): void {
    const shouldResync = listener.hasOpened || listener.needsResync
    listener.hasOpened = true
    listener.needsResync = false
    listener.handlers.onOpen?.()
    if (shouldResync) {
      listener.handlers.onReconnect?.()
    }
  }

  private notifyChannelOpened(entry: ChannelEntry): void {
    entry.subscribedOnServer = true
    for (const listener of Array.from(entry.listeners)) {
      this.notifyListenerOpened(listener)
    }
  }

  private notifyChannelClosed(entry: ChannelEntry, reason: "transport" | "channel"): void {
    entry.subscribedOnServer = false
    for (const listener of Array.from(entry.listeners)) {
      listener.handlers.onClose?.(reason)
    }
  }

  private teardownConnections(notifyClose: boolean): void {
    if (this.wsReconnectTimer) {
      clearTimeout(this.wsReconnectTimer)
      this.wsReconnectTimer = null
    }
    if (this.ws) {
      const socket = this.ws
      this.ws = null
      socket.onopen = null
      socket.onmessage = null
      socket.onerror = null
      socket.onclose = null
      try {
        socket.close()
      } catch {
        // ignore
      }
    }
    for (const entry of this.channels.values()) {
      this.closeSseChannel(entry)
      if (notifyClose) {
        this.notifyChannelClosed(entry, "transport")
      } else {
        entry.subscribedOnServer = false
      }
    }
  }

  private hasAnySseSource(): boolean {
    for (const entry of this.channels.values()) {
      if (entry.sseSource) return true
    }
    return false
  }

  private sendWs(payload: Record<string, unknown>): void {
    if (this.ws?.readyState !== 1) return
    try {
      this.ws.send(JSON.stringify(payload))
    } catch {
      // ignore send failures; onclose handles reconnect
    }
  }

  private sendSubscribe(entry: ChannelEntry): void {
    const { spec, key } = entry
    if (spec.kind === "inbox") {
      this.sendWs({ type: "subscribe", key, kind: "inbox" })
    } else if (spec.kind === "peers") {
      this.sendWs({ type: "subscribe", key, kind: "peers" })
    } else if (spec.kind === "repo") {
      this.sendWs({ type: "subscribe", key, kind: "repo", repoId: spec.repoId })
    } else {
      this.sendWs({
        type: "subscribe",
        key,
        kind: "session",
        repoId: spec.repoId,
        sessionId: spec.sessionId,
      })
    }
  }

  private connectWs(): void {
    if (this.pausedForBackground || this.channels.size === 0 || this.ws) return
    if (typeof WebSocket === "undefined") {
      this.mode = "sse"
      this.connectAllSseChannels()
      return
    }
    if (this.wsReconnectTimer) {
      clearTimeout(this.wsReconnectTimer)
      this.wsReconnectTimer = null
    }

    let socket: WebSocket
    try {
      socket = new WebSocket(this.resolveWsUrl())
    } catch {
      this.handleWsClosed(false)
      return
    }
    this.ws = socket
    let openedThisSocket = false

    socket.onopen = () => {
      if (this.ws !== socket) return
      openedThisSocket = true
      this.wsHasEverOpened = true
      this.wsPreOpenFailures = 0
      this.wsAttempts = 0
      for (const entry of this.channels.values()) {
        this.sendSubscribe(entry)
      }
    }

    socket.onmessage = (event) => {
      if (this.ws !== socket) return
      this.handleWsMessage(event.data)
    }

    socket.onerror = () => {
      if (this.ws !== socket) return
      for (const entry of this.channels.values()) {
        for (const listener of entry.listeners) {
          listener.needsResync = true
        }
      }
    }

    socket.onclose = () => {
      if (this.ws !== socket) return
      this.ws = null
      this.handleWsClosed(openedThisSocket)
    }
  }

  private handleWsClosed(openedThisSocket: boolean): void {
    for (const entry of this.channels.values()) {
      for (const listener of entry.listeners) {
        listener.needsResync = true
      }
      this.notifyChannelClosed(entry, "transport")
    }

    if (this.pausedForBackground || this.channels.size === 0) return

    if (!this.wsHasEverOpened && !openedThisSocket) {
      this.wsPreOpenFailures += 1
      if (this.wsPreOpenFailures >= this.wsFallbackThreshold && typeof EventSource !== "undefined") {
        this.mode = "sse"
        this.connectAllSseChannels()
        return
      }
    }

    const delay = Math.min(this.baseReconnectMs * 2 ** this.wsAttempts, this.maxReconnectMs)
    this.wsAttempts += 1
    this.wsReconnectTimer = setTimeout(() => {
      this.wsReconnectTimer = null
      this.connectWs()
    }, delay)
  }

  private handleWsMessage(raw: unknown): void {
    if (typeof raw !== "string") return
    let msg: ServerWsFrame
    try {
      msg = JSON.parse(raw) as ServerWsFrame
    } catch {
      return
    }
    if (!msg || typeof msg.type !== "string") return

    if (msg.type === "ping") {
      this.sendWs({ type: "pong" })
      return
    }
    if (msg.type === "ready" || msg.type === "pong") return

    if (!msg.key) return
    const entry = this.channels.get(msg.key)
    if (!entry) return

    switch (msg.type) {
      case "subscribed":
        this.notifyChannelOpened(entry)
        break
      case "event":
        if (typeof msg.event === "string") {
          for (const listener of Array.from(entry.listeners)) {
            listener.handlers.onEvent(msg.event, msg.data)
          }
        }
        break
      case "channel_error":
        entry.subscribedOnServer = false
        for (const listener of Array.from(entry.listeners)) {
          listener.needsResync = true
          listener.handlers.onClose?.("channel")
          listener.handlers.onError?.(msg.error ?? "Channel error", msg.retryable)
        }
        break
      case "channel_closed":
        entry.subscribedOnServer = false
        for (const listener of Array.from(entry.listeners)) {
          listener.needsResync = true
          listener.handlers.onClose?.("channel")
        }
        break
    }
  }

  // -------------------------------------------------------------------------
  // SSE fallback transport (used only when WebSocket is unavailable/blocked)
  // -------------------------------------------------------------------------

  private connectAllSseChannels(): void {
    if (this.pausedForBackground) return
    for (const entry of this.channels.values()) {
      if (!entry.sseSource) {
        this.connectSseChannel(entry)
      }
    }
  }

  private closeSseChannel(entry: ChannelEntry): void {
    if (entry.sseReconnectTimer) {
      clearTimeout(entry.sseReconnectTimer)
      entry.sseReconnectTimer = null
    }
    if (entry.sseSource) {
      const source = entry.sseSource
      entry.sseSource = null
      source.onopen = null
      source.onmessage = null
      source.onerror = null
      source.close()
    }
  }

  private connectSseChannel(entry: ChannelEntry): void {
    if (this.pausedForBackground || entry.listeners.size === 0 || entry.sseSource) return
    if (typeof EventSource === "undefined") return

    const url = this.resolveSseUrl(entry.spec)
    const source = new EventSource(url)
    entry.sseSource = source

    source.onopen = () => {
      if (entry.sseSource !== source) return
      entry.sseAttempts = 0
      this.notifyChannelOpened(entry)
    }

    const forwardSse = (eventName: string, event: Event) => {
      if (entry.sseSource !== source) return
      if (!(event instanceof MessageEvent)) return
      for (const listener of Array.from(entry.listeners)) {
        listener.handlers.onEvent(eventName, event.data)
      }
    }

    source.onmessage = (event) => forwardSse("message", event)
    for (const name of SSE_KNOWN_EVENTS[entry.spec.kind]) {
      source.addEventListener(name, (event) => forwardSse(name, event))
    }

    source.onerror = () => {
      if (entry.sseSource !== source) return
      for (const listener of entry.listeners) {
        listener.needsResync = true
      }

      if (entry.spec.kind === "session") {
        this.closeSseChannel(entry)
        this.notifyChannelClosed(entry, "channel")
        for (const listener of Array.from(entry.listeners)) {
          listener.handlers.onError?.("Session event stream disconnected", true)
        }
        return
      }

      if (source.readyState === EventSource.CLOSED) {
        this.closeSseChannel(entry)
        this.notifyChannelClosed(entry, "transport")
        if (!this.pausedForBackground && entry.listeners.size > 0) {
          const delay = Math.min(this.baseReconnectMs * 2 ** entry.sseAttempts, this.maxReconnectMs)
          entry.sseAttempts += 1
          entry.sseReconnectTimer = setTimeout(() => {
            entry.sseReconnectTimer = null
            this.connectSseChannel(entry)
          }, delay)
        }
      }
    }
  }
}

export const eventTransport = new EventTransport()
