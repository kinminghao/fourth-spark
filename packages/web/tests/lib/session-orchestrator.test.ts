import { beforeEach, describe, expect, mock, test } from "bun:test"
import type { GlobalEventDispatcher } from "../../src/lib/global-event-dispatcher"
import { SessionOrchestrator } from "../../src/lib/session-orchestrator"
import type { SessionSupervisor } from "../../src/lib/session-supervisor"
import type { SessionWorker } from "../../src/lib/session-worker"

const mockWorkerStop = mock()
const mockWorkerActivate = mock()
const mockWorkerDeactivate = mock()
const mockWorkerDispatch = mock()

class FakeSessionWorker {
  sessionId: string
  constructor(sessionId: string) {
    this.sessionId = sessionId
  }
  dispatch = mockWorkerDispatch
  stop = mockWorkerStop
  activate = mockWorkerActivate
  deactivate = mockWorkerDeactivate
  refreshOnIdle = mock()
}

const mockDispatcherStart = mock()
const mockDispatcherStop = mock()

class FakeGlobalEventDispatcher {
  start = mockDispatcherStart
  stop = mockDispatcherStop
}

const mockSupervisorStart = mock()
const mockSupervisorStop = mock()

class FakeSessionSupervisor {
  start = mockSupervisorStart
  stop = mockSupervisorStop
  pause = mock()
  resume = mock()
}

const orchestrator = new SessionOrchestrator({
  SessionWorker: FakeSessionWorker as unknown as typeof SessionWorker,
  GlobalEventDispatcher: FakeGlobalEventDispatcher as unknown as typeof GlobalEventDispatcher,
  SessionSupervisor: FakeSessionSupervisor as unknown as typeof SessionSupervisor,
})

describe("SessionOrchestrator", () => {
  beforeEach(() => {
    orchestrator.stop()
    mockDispatcherStart.mockClear()
    mockDispatcherStop.mockClear()
    mockSupervisorStart.mockClear()
    mockSupervisorStop.mockClear()
  })

  test("start initializes dispatcher and supervisor", () => {
    orchestrator.start("repo-1")

    expect(mockDispatcherStart).toHaveBeenCalledTimes(1)
    expect(mockSupervisorStart).toHaveBeenCalledTimes(1)
  })

  test("stop cleans up dispatcher and supervisor", () => {
    orchestrator.start("repo-1")
    orchestrator.stop()

    expect(mockDispatcherStop).toHaveBeenCalledTimes(1)
    expect(mockSupervisorStop).toHaveBeenCalledTimes(1)
  })

  test("start calls stop first (cleans previous state)", () => {
    orchestrator.start("repo-1")
    orchestrator.start("repo-2")

    expect(mockDispatcherStop).toHaveBeenCalledTimes(1)
    expect(mockSupervisorStop).toHaveBeenCalledTimes(1)
    expect(mockDispatcherStart).toHaveBeenCalledTimes(2)
  })

  test("stop is safe to call without start", () => {
    expect(() => orchestrator.stop()).not.toThrow()
  })

  test("activateSession is no-op without start", () => {
    expect(() => orchestrator.activateSession("ses-1")).not.toThrow()
  })

  test("deactivateSession is no-op for unknown session", () => {
    orchestrator.start("repo-1")
    expect(() => orchestrator.deactivateSession("unknown")).not.toThrow()
  })
})
