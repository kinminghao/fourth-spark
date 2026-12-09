import { beforeEach, describe, expect, test } from "bun:test"
import { SessionWorker } from "../../src/lib/session-worker"
import { useSessionStore } from "../../src/stores/session-store"

const SESSION_ID = "ses-worker-test"
const REPO_ID = "repo-worker-test"

function resetStore() {
  useSessionStore.setState({
    sessions: [{ id: SESSION_ID, title: "Worker Test" }],
    activeSessionId: SESSION_ID,
    messages: {
      [SESSION_ID]: [
        {
          id: "msg-1",
          role: "assistant",
          parts: [{ id: "part-1", type: "text", content: "" }],
        },
      ],
    },
    sessionStatuses: { [SESSION_ID]: "busy" },
    sessionOutcomes: {},
    stoppingSessions: {},
    errorReasons: {},
  })
}

function makeWorker(onSessionIdle = () => {}) {
  return new SessionWorker(SESSION_ID, REPO_ID, {
    onWorkerIdle: () => {},
    onSessionIdle,
  })
}

describe("FIX-09 & FIX-10: SessionWorker ordering, delta/snapshot merge & outcomes", () => {
  beforeEach(resetStore)

  test("snapshot supersedes earlier deltas only and preserves post-snapshot deltas in the same batch", () => {
    const worker = makeWorker()
    worker.dispatch("message.part.delta", {
      properties: { sessionID: SESSION_ID, messageID: "msg-1", partID: "part-1", field: "text", delta: "Hello " },
    })
    worker.dispatch("message.part.updated", {
      properties: {
        sessionID: SESSION_ID,
        messageID: "msg-1",
        part: { id: "part-1", type: "text", content: "Hello world" },
      },
    })
    worker.dispatch("message.part.delta", {
      properties: { sessionID: SESSION_ID, messageID: "msg-1", partID: "part-1", field: "text", delta: "!" },
    })
    worker.stop()

    const part = useSessionStore.getState().messages[SESSION_ID]?.[0]?.parts?.[0]
    expect(part?.content).toBe("Hello world!")
  })

  test("final flushParts snapshot before session.idle does not duplicate trailing deltas", () => {
    let idleCalled = 0
    const worker = makeWorker(() => {
      idleCalled += 1
    })
    worker.dispatch("message.part.delta", {
      properties: { sessionID: SESSION_ID, messageID: "msg-1", partID: "part-1", field: "text", delta: "foo" },
    })
    worker.dispatch("message.part.delta", {
      properties: { sessionID: SESSION_ID, messageID: "msg-1", partID: "part-1", field: "text", delta: "bar" },
    })
    worker.dispatch("message.part.updated", {
      properties: {
        sessionID: SESSION_ID,
        messageID: "msg-1",
        part: { id: "part-1", type: "text", content: "foobar" },
      },
    })
    worker.dispatch("session.idle", {
      properties: { sessionID: SESSION_ID, outcome: "completed", stopReason: "end_turn" },
    })
    worker.stop()

    const part = useSessionStore.getState().messages[SESSION_ID]?.[0]?.parts?.[0]
    expect(part?.content).toBe("foobar")
    expect(idleCalled).toBe(1)
    expect(useSessionStore.getState().sessionOutcomes[SESSION_ID]).toBe("completed")
  })

  test("snapshot on part-1 does not drop buffered deltas on part-2", () => {
    useSessionStore.setState({
      messages: {
        [SESSION_ID]: [
          {
            id: "msg-1",
            role: "assistant",
            parts: [
              { id: "part-1", type: "thinking", content: "" },
              { id: "part-2", type: "text", content: "" },
            ],
          },
        ],
      },
    })
    const worker = makeWorker()
    worker.dispatch("message.part.delta", {
      properties: { sessionID: SESSION_ID, messageID: "msg-1", partID: "part-1", field: "text", delta: "t1" },
    })
    worker.dispatch("message.part.delta", {
      properties: { sessionID: SESSION_ID, messageID: "msg-1", partID: "part-2", field: "text", delta: "ans" },
    })
    worker.dispatch("message.part.updated", {
      properties: {
        sessionID: SESSION_ID,
        messageID: "msg-1",
        part: { id: "part-1", type: "thinking", content: "t1-full" },
      },
    })
    worker.stop()

    const parts = useSessionStore.getState().messages[SESSION_ID]?.[0]?.parts ?? []
    expect(parts[0]?.content).toBe("t1-full")
    expect(parts[1]?.content).toBe("ans")
  })

  test("records non-completed turn outcomes (cancelled/interrupted/truncated/permission_denied) and mode updates", () => {
    const worker = makeWorker()
    worker.dispatch("session.updated", {
      properties: { id: SESSION_ID, sessionID: SESSION_ID, mode: "plan" },
    })
    worker.dispatch("session.idle", {
      properties: { sessionID: SESSION_ID, outcome: "cancelled", stopReason: "cancelled" },
    })
    worker.stop()

    const state = useSessionStore.getState()
    expect(state.sessionStatuses[SESSION_ID]).toBe("idle")
    expect(state.sessionOutcomes[SESSION_ID]).toBe("cancelled")
    expect(state.sessions[0]?.mode).toBe("plan")
  })
})
