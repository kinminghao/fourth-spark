import { useSessionStore } from "../stores/session-store"
import { freezeMonitor } from "./freeze-monitor"
import { dispatchSseEvent, extractPart, extractPartDelta } from "./sse-events"

const IDLE_TIMEOUT_MS = 10 * 60 * 1000
const FLUSH_INTERVAL_MS = 200

export type WorkerPoolCallbacks = {
  onWorkerIdle: (sessionId: string) => void
  onSessionIdle: (sessionId: string) => void
}

type PendingOp =
  | { kind: "event"; name: string; data: unknown; partId?: string }
  | { kind: "delta"; messageId: string; partId: string; text: string }

export class SessionWorker {
  readonly sessionId: string
  readonly repoId: string
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private flushTimer: ReturnType<typeof setInterval> | null = null
  private active = false
  private alive = true
  private callbacks: WorkerPoolCallbacks
  private queue: PendingOp[] = []

  constructor(sessionId: string, repoId: string, callbacks: WorkerPoolCallbacks) {
    this.sessionId = sessionId
    this.repoId = repoId
    this.callbacks = callbacks
    this.resetIdleTimer()
  }

  dispatch(eventName: string, data: unknown): void {
    if (!this.alive) return
    this.resetIdleTimer()
    freezeMonitor.tick("sse")

    if (eventName === "message.part.delta") {
      this.enqueueDelta(data)
      this.scheduleFlush()
      return
    }

    if (eventName === "session.idle" || eventName === "session.status" || eventName === "session.error") {
      this.flush()
      const store = useSessionStore.getState()
      const prev = store.sessionStatuses[this.sessionId]
      dispatchSseEvent(eventName, data, this.sessionId, store)
      const curr = useSessionStore.getState().sessionStatuses[this.sessionId]
      if (prev && prev !== "idle" && curr === "idle") {
        this.callbacks.onSessionIdle(this.sessionId)
      }
      return
    }

    if (eventName === "message.part.updated") {
      const { part } = extractPart(data)
      const partId = part?.id
      if (partId) {
        // A full snapshot supersedes ONLY earlier queued deltas for this same
        // partId; deltas for other parts and any deltas arriving AFTER this
        // snapshot are preserved in exact chronological order.
        this.queue = this.queue.filter((op) => !(op.kind === "delta" && op.partId === partId))
      }
      this.queue.push({ kind: "event", name: eventName, data, partId })
      this.scheduleFlush()
      return
    }

    this.queue.push({ kind: "event", name: eventName, data })
    this.scheduleFlush()
  }

  activate(): void {
    this.active = true
    this.clearIdleTimer()
  }

  deactivate(): void {
    this.active = false
    this.resetIdleTimer()
  }

  refreshOnIdle(): void {
    void useSessionStore.getState().refreshSessionData(this.repoId, this.sessionId)
  }

  flushNow(): void {
    this.flush()
  }

  stop(): void {
    this.alive = false
    this.flush()
    this.clearIdleTimer()
    this.cancelFlush()
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      this.flush()
    }, FLUSH_INTERVAL_MS)
  }

  private cancelFlush(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
  }

  private enqueueDelta(data: unknown): void {
    const props = extractPartDelta(data)
    if (!props) return
    // Coalesce with the most recent queued delta for this partId as long as no
    // snapshot for this partId intervened between them.
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const op = this.queue[i]
      if (op.kind === "delta" && op.partId === props.partId) {
        op.text += props.delta
        return
      }
      if (op.kind === "event" && op.name === "message.part.updated" && op.partId === props.partId) {
        break
      }
    }
    this.queue.push({ kind: "delta", messageId: props.messageId, partId: props.partId, text: props.delta })
  }

  private flush(): void {
    if (this.queue.length === 0) return

    const store = useSessionStore.getState()
    const ops = this.queue
    this.queue = []
    for (const op of ops) {
      if (op.kind === "event") {
        dispatchSseEvent(op.name, op.data, this.sessionId, store)
      } else {
        freezeMonitor.tick("delta")
        freezeMonitor.tick("store")
        store.appendMessagePartDelta(this.sessionId, op.messageId, op.partId, op.text)
      }
    }
  }

  private resetIdleTimer(): void {
    this.clearIdleTimer()
    if (this.active) return
    this.idleTimer = setTimeout(() => {
      this.callbacks.onWorkerIdle(this.sessionId)
    }, IDLE_TIMEOUT_MS)
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }
}
