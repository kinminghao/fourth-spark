import { type EventTransport, eventTransport } from "./event-transport"
import { freezeMonitor } from "./freeze-monitor"
import { parseEventData } from "./sse-events"

type EventHandler = (sessionId: string, eventName: string, data: unknown) => void

export class GlobalEventDispatcher {
  private unsubscribe: (() => void) | null = null
  private disposed = false
  private repoId: string
  private onEvent: EventHandler
  private onReconnect?: () => void
  private transport: EventTransport

  constructor(
    repoId: string,
    onEvent: EventHandler,
    onReconnect?: () => void,
    transport: EventTransport = eventTransport,
  ) {
    this.repoId = repoId
    this.onEvent = onEvent
    this.onReconnect = onReconnect
    this.transport = transport
  }

  start(): void {
    if (this.disposed || this.unsubscribe) return
    this.unsubscribe = this.transport.subscribe(
      { kind: "repo", repoId: this.repoId },
      {
        onEvent: (eventName, rawData) => {
          this.handleEvent(eventName, rawData)
        },
        onReconnect: () => {
          if (this.disposed) return
          this.onReconnect?.()
        },
      },
    )
  }

  stop(): void {
    this.disposed = true
    this.unsubscribe?.()
    this.unsubscribe = null
  }

  private handleEvent(eventName: string, rawData: unknown): void {
    if (this.disposed) return
    freezeMonitor.tick("sse")
    const data = parseEventData(rawData)
    if (data === undefined) return

    const sessionId = this.extractSessionId(data)
    if (!sessionId) return

    let resolvedName = eventName
    if (eventName === "message" || eventName === "") {
      const record = data && typeof data === "object" ? (data as Record<string, unknown>) : null
      if (typeof record?.type === "string") resolvedName = record.type
    }

    this.onEvent(sessionId, resolvedName, data)
  }

  private extractSessionId(data: unknown): string | null {
    if (!data || typeof data !== "object") return null
    const record = data as Record<string, unknown>
    if (record.properties && typeof record.properties === "object") {
      const props = record.properties as Record<string, unknown>
      if (typeof props.sessionID === "string") return props.sessionID
      // Fallback: session.updated events may carry only `id`, not `sessionID`
      if (typeof props.id === "string") return props.id
    }
    if (typeof record.sessionID === "string") return record.sessionID
    if (typeof record.sessionId === "string") return record.sessionId
    return null
  }
}
