import { useSessionStore } from "../stores/session-store"
import * as api from "./api-client"

const POLL_MS = 60_000

type SupervisorCallbacks = {
  ensureWorker: (sessionId: string) => void
  onMissedCompletion?: (sessionId: string) => void
}

export class SessionSupervisor {
  private timer: ReturnType<typeof setInterval> | null = null
  private paused = false
  private repoId: string
  private callbacks: SupervisorCallbacks

  constructor(repoId: string, callbacks: SupervisorCallbacks) {
    this.repoId = repoId
    this.callbacks = callbacks
  }

  start(): void {
    this.tick()
    this.timer = setInterval(() => {
      if (!this.paused) this.tick()
    }, POLL_MS)
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  pause(): void {
    this.paused = true
  }

  resume(): void {
    this.paused = false
    this.tick()
  }

  syncNow(): void {
    this.tick()
  }

  private tick(): void {
    const repoId = this.repoId

    void useSessionStore.getState().loadSessions(repoId)

    void api
      .getAllSessionStatuses(repoId)
      .then((statuses) => {
        const prevStatuses = useSessionStore.getState().sessionStatuses
        const mapped: Record<string, { type: string; outcome?: string; reason?: string }> = {}
        for (const [id, s] of Object.entries(statuses)) {
          const entry = s as { type?: string; outcome?: string; reason?: string }
          mapped[id] = {
            type: entry.type ?? "idle",
            ...(entry.outcome ? { outcome: entry.outcome } : {}),
            ...(entry.reason ? { reason: entry.reason } : {}),
          }
        }
        useSessionStore.getState().bulkSetStatuses(mapped)

        for (const [id, status] of Object.entries(mapped)) {
          if (status.type === "busy" || status.type === "retry") {
            this.callbacks.ensureWorker(id)
          } else if (
            (prevStatuses[id] === "busy" || prevStatuses[id] === "retry") &&
            (status.type === "idle" || status.type === "error")
          ) {
            this.callbacks.onMissedCompletion?.(id)
          }
        }
      })
      .catch(() => {})
  }
}
