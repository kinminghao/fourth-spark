import { useSessionStore } from "../stores/session-store"
import { freezeMonitor } from "./freeze-monitor"
import { GlobalEventDispatcher } from "./global-event-dispatcher"
import { SessionSupervisor } from "./session-supervisor"
import { SessionWorker, type WorkerPoolCallbacks } from "./session-worker"

export interface SessionOrchestratorDeps {
  SessionWorker?: typeof SessionWorker
  GlobalEventDispatcher?: typeof GlobalEventDispatcher
  SessionSupervisor?: typeof SessionSupervisor
}

export class SessionOrchestrator {
  private workers = new Map<string, SessionWorker>()
  private dispatcher: GlobalEventDispatcher | null = null
  private supervisor: SessionSupervisor | null = null
  private visibilityHandler: (() => void) | null = null
  private repoId: string | null = null
  private desiredActiveSession: { sessionId: string; repoId?: string | null } | null = null
  private readonly WorkerCtor: typeof SessionWorker
  private readonly DispatcherCtor: typeof GlobalEventDispatcher
  private readonly SupervisorCtor: typeof SessionSupervisor

  constructor(deps: SessionOrchestratorDeps = {}) {
    this.WorkerCtor = deps.SessionWorker ?? SessionWorker
    this.DispatcherCtor = deps.GlobalEventDispatcher ?? GlobalEventDispatcher
    this.SupervisorCtor = deps.SessionSupervisor ?? SessionSupervisor
  }

  start(repoId: string): void {
    this.stop()
    this.repoId = repoId

    const poolCallbacks: WorkerPoolCallbacks = {
      onWorkerIdle: (sessionId) => this.removeWorker(sessionId),
      onSessionIdle: (sessionId) => {
        this.workers.get(sessionId)?.refreshOnIdle()
      },
    }

    this.dispatcher = new this.DispatcherCtor(
      repoId,
      (sessionId, eventName, data) => {
        const worker = this.ensureWorker(sessionId, repoId, poolCallbacks)
        worker.dispatch(eventName, data)
      },
      () => {
        // Reconcile state after SSE reconnect so events missed during disconnect
        // (new messages, tool calls, or turn completion) are recovered without
        // replaying historical event buffers or duplicate toasts.
        this.supervisor?.syncNow()
        const activeId = useSessionStore.getState().activeSessionId
        if (activeId) {
          this.workers.get(activeId)?.flushNow()
          void useSessionStore.getState().refreshSessionData(repoId, activeId)
        }
      },
    )
    this.dispatcher.start()

    this.supervisor = new this.SupervisorCtor(repoId, {
      ensureWorker: (sessionId) => this.ensureWorker(sessionId, repoId, poolCallbacks),
      onMissedCompletion: (sessionId) => {
        if (useSessionStore.getState().activeSessionId === sessionId) {
          this.workers.get(sessionId)?.flushNow()
          void useSessionStore.getState().refreshSessionData(repoId, sessionId)
        }
      },
    })
    this.supervisor.start()

    this.visibilityHandler = () => {
      if (document.hidden) {
        this.supervisor?.pause()
      } else {
        this.supervisor?.resume()
      }
    }
    document.addEventListener("visibilitychange", this.visibilityHandler)

    // Re-activate any pending cross-repo session that requested activation before
    // App.tsx's activeRepoId effect finished switching the orchestrator to this repo.
    const desired = this.desiredActiveSession
    if (desired && (!desired.repoId || desired.repoId === repoId)) {
      this.activateSession(desired.sessionId, repoId)
    }
  }

  stop(): void {
    this.dispatcher?.stop()
    this.dispatcher = null
    this.supervisor?.stop()
    this.supervisor = null
    this.repoId = null
    for (const worker of this.workers.values()) worker.stop()
    this.workers.clear()
    if (this.visibilityHandler) {
      document.removeEventListener("visibilitychange", this.visibilityHandler)
      this.visibilityHandler = null
    }
  }

  activateSession(sessionId: string, expectedRepoId?: string | null): void {
    if (!sessionId) return
    this.desiredActiveSession = { sessionId, repoId: expectedRepoId ?? null }
    if (!this.repoId) return
    // Guard against React child-before-parent effect ordering when switching repos:
    // never fire a snapshot/worker against the old repo while activeRepoId is switching.
    if (expectedRepoId && this.repoId !== expectedRepoId) return
    const repoId = this.repoId
    for (const w of this.workers.values()) {
      if (w.sessionId !== sessionId) w.deactivate()
    }
    const poolCallbacks: WorkerPoolCallbacks = {
      onWorkerIdle: (sid) => this.removeWorker(sid),
      onSessionIdle: (sid) => this.workers.get(sid)?.refreshOnIdle(),
    }
    const worker = this.ensureWorker(sessionId, repoId, poolCallbacks)
    worker.activate()
    void useSessionStore.getState().refreshSessionData(repoId, sessionId)
  }

  deactivateSession(sessionId: string): void {
    if (this.desiredActiveSession?.sessionId === sessionId) {
      this.desiredActiveSession = null
    }
    this.workers.get(sessionId)?.deactivate()
  }

  private ensureWorker(sessionId: string, repoId: string, callbacks: WorkerPoolCallbacks): SessionWorker {
    let worker = this.workers.get(sessionId)
    if (!worker) {
      worker = new this.WorkerCtor(sessionId, repoId, callbacks)
      this.workers.set(sessionId, worker)
      freezeMonitor.setGauge("workers", this.workers.size)
    }
    return worker
  }

  private removeWorker(sessionId: string): void {
    const active = useSessionStore.getState().activeSessionId
    if (sessionId === active) return
    const worker = this.workers.get(sessionId)
    if (worker) {
      worker.stop()
      this.workers.delete(sessionId)
      freezeMonitor.setGauge("workers", this.workers.size)
    }
  }
}

export const orchestrator = new SessionOrchestrator()
