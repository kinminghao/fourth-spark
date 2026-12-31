import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test"
import * as api from "../../src/lib/api-client"
import { EventTransport } from "../../src/lib/event-transport"
import { GlobalEventDispatcher } from "../../src/lib/global-event-dispatcher"
import { setNotificationHandler } from "../../src/stores/notifications"
import { mergeSnapshotMessages, useSessionStore } from "../../src/stores/session-store"

const mockListSessions = mock(() => Promise.resolve({ items: [], total: 0 }))
const mockListRunSessions = mock(() => Promise.resolve({ items: [], total: 0, statuses: {}, allLinks: {} }))
const mockCreateSession = mock(() => Promise.resolve({ id: "ses-1", title: "New" }))
const mockGetSessionSnapshot = mock(() => Promise.resolve({}))
const mockGetMessages = mock(() => Promise.resolve({ messages: [], total: 0, hasMore: false }))
const mockGetSessionLinks = mock(() => Promise.resolve({}))
const mockGetAllSessionLinks = mock(() => Promise.resolve({}))
const mockGetAllSessionStatuses = mock(() => Promise.resolve({}))
const mockSendMessage = mock(() => Promise.resolve())
const mockReplyQuestion = mock(() => Promise.resolve())
const mockRejectQuestion = mock(() => Promise.resolve())
const mockAbortSession = mock(() => Promise.resolve())
const mockGetSessionStatus = mock(() => Promise.resolve({ type: "busy" }))
const mockRenameSession = mock(() => Promise.resolve())
const mockUpdateSessionPinned = mock(() => Promise.resolve())
const mockUpdateSessionCompleted = mock(() => Promise.resolve())
const mockAddSessionLink = mock(() => Promise.resolve())
const mockRemoveSessionLink = mock(() => Promise.resolve())
const mockRevertSession = mock(() => Promise.resolve())
const mockNotify = mock()
const mockRemoveNotification = mock()

let apiSpies: Array<{ mockRestore: () => void }> = []

function installMocks() {
  mockListSessions.mockReset().mockImplementation(() => Promise.resolve({ items: [], total: 0 }))
  mockListRunSessions
    .mockReset()
    .mockImplementation(() => Promise.resolve({ items: [], total: 0, statuses: {}, allLinks: {} }))
  mockCreateSession.mockReset().mockImplementation(() => Promise.resolve({ id: "ses-1", title: "New" }))
  mockGetSessionSnapshot.mockReset().mockImplementation(() => Promise.resolve({}))
  mockGetMessages.mockReset().mockImplementation(() => Promise.resolve({ messages: [], total: 0, hasMore: false }))
  mockGetSessionLinks.mockReset().mockImplementation(() => Promise.resolve({}))
  mockGetAllSessionLinks.mockReset().mockImplementation(() => Promise.resolve({}))
  mockGetAllSessionStatuses.mockReset().mockImplementation(() => Promise.resolve({}))
  mockSendMessage.mockReset().mockImplementation(() => Promise.resolve())
  mockReplyQuestion.mockReset().mockImplementation(() => Promise.resolve())
  mockRejectQuestion.mockReset().mockImplementation(() => Promise.resolve())
  mockAbortSession.mockReset().mockImplementation(() => Promise.resolve())
  mockGetSessionStatus.mockReset().mockImplementation(() => Promise.resolve({ type: "busy" }))
  mockRenameSession.mockReset().mockImplementation(() => Promise.resolve())
  mockUpdateSessionPinned.mockReset().mockImplementation(() => Promise.resolve())
  mockUpdateSessionCompleted.mockReset().mockImplementation(() => Promise.resolve())
  mockAddSessionLink.mockReset().mockImplementation(() => Promise.resolve())
  mockRemoveSessionLink.mockReset().mockImplementation(() => Promise.resolve())
  mockRevertSession.mockReset().mockImplementation(() => Promise.resolve())
  mockNotify.mockReset()
  mockRemoveNotification.mockReset()

  apiSpies = [
    spyOn(api, "listSessions").mockImplementation(mockListSessions as unknown as typeof api.listSessions),
    spyOn(api, "listRunSessions").mockImplementation(mockListRunSessions as unknown as typeof api.listRunSessions),
    spyOn(api, "createSession").mockImplementation(mockCreateSession as unknown as typeof api.createSession),
    spyOn(api, "getSessionSnapshot").mockImplementation(
      mockGetSessionSnapshot as unknown as typeof api.getSessionSnapshot,
    ),
    spyOn(api, "getMessages").mockImplementation(mockGetMessages as unknown as typeof api.getMessages),
    spyOn(api, "getSessionLinks").mockImplementation(mockGetSessionLinks as unknown as typeof api.getSessionLinks),
    spyOn(api, "getAllSessionLinks").mockImplementation(
      mockGetAllSessionLinks as unknown as typeof api.getAllSessionLinks,
    ),
    spyOn(api, "getAllSessionStatuses").mockImplementation(
      mockGetAllSessionStatuses as unknown as typeof api.getAllSessionStatuses,
    ),
    spyOn(api, "sendMessage").mockImplementation(mockSendMessage as unknown as typeof api.sendMessage),
    spyOn(api, "replyQuestion").mockImplementation(mockReplyQuestion as unknown as typeof api.replyQuestion),
    spyOn(api, "rejectQuestion").mockImplementation(mockRejectQuestion as unknown as typeof api.rejectQuestion),
    spyOn(api, "abortSession").mockImplementation(mockAbortSession as unknown as typeof api.abortSession),
    spyOn(api, "getSessionStatus").mockImplementation(mockGetSessionStatus as unknown as typeof api.getSessionStatus),
    spyOn(api, "renameSession").mockImplementation(mockRenameSession as unknown as typeof api.renameSession),
    spyOn(api, "updateSessionPinned").mockImplementation(
      mockUpdateSessionPinned as unknown as typeof api.updateSessionPinned,
    ),
    spyOn(api, "updateSessionCompleted").mockImplementation(
      mockUpdateSessionCompleted as unknown as typeof api.updateSessionCompleted,
    ),
    spyOn(api, "addSessionLink").mockImplementation(mockAddSessionLink as unknown as typeof api.addSessionLink),
    spyOn(api, "removeSessionLink").mockImplementation(
      mockRemoveSessionLink as unknown as typeof api.removeSessionLink,
    ),
    spyOn(api, "revertSession").mockImplementation(mockRevertSession as unknown as typeof api.revertSession),
  ]
  setNotificationHandler((message, variant, sessionId, opts) => {
    if (opts !== undefined) {
      mockNotify(message, variant, sessionId, opts)
    } else {
      mockNotify(message, variant, sessionId)
    }
  }, mockRemoveNotification)
}

function restoreMocks() {
  for (const spy of apiSpies.splice(0)) {
    spy.mockRestore()
  }
  setNotificationHandler(
    () => {},
    () => {},
  )
}

beforeEach(installMocks)
afterEach(restoreMocks)

function resetStore() {
  useSessionStore.setState({
    sessions: [],
    sessionScope: null,
    sessionsByRepo: {},
    lastActiveSessionByRepo: {},
    activeSessionId: null,
    messages: {},
    messagesMeta: {},
    todos: {},
    sessionStatuses: {},
    sessionOutcomes: {},
    stoppingSessions: {},
    errorReasons: {},
    queuedMessageIds: {},
    sessionLinks: {},
    allSessionLinks: {},
    sessionModels: {},
    sessionVariants: {},
    sessionFilter: "active",
    sessionSearch: "",
    loadingSessions: false,
    loadError: null,
    sendError: null,
  })
}

describe("session-store — synchronous actions", () => {
  beforeEach(resetStore)

  test("initial state", () => {
    const s = useSessionStore.getState()
    expect(s.sessions).toEqual([])
    expect(s.activeSessionId).toBeNull()
    expect(s.sessionFilter).toBe("active")
    expect(s.sessionSearch).toBe("")
  })

  test("setSessionFilter", () => {
    useSessionStore.getState().setSessionFilter("all")
    expect(useSessionStore.getState().sessionFilter).toBe("all")
  })

  test("setSessionSearch", () => {
    useSessionStore.getState().setSessionSearch("hello")
    expect(useSessionStore.getState().sessionSearch).toBe("hello")
  })

  test("setSessionModel", () => {
    useSessionStore.getState().setSessionModel("ses-1", "claude-4")
    expect(useSessionStore.getState().sessionModels["ses-1"]).toBe("claude-4")
  })

  test("setSessionVariant", () => {
    useSessionStore.getState().setSessionVariant("ses-1", "max")
    expect(useSessionStore.getState().sessionVariants["ses-1"]).toBe("max")
  })

  test("clearSessions resets all state", () => {
    useSessionStore.setState({
      sessions: [{ id: "ses-1" } as any],
      activeSessionId: "ses-1",
      messages: { "ses-1": [{ id: "msg-1", role: "user" }] as any },
      todos: { "ses-1": [{ id: "todo-1" }] as any },
      sessionStatuses: { "ses-1": "busy" },
      sessionSearch: "search",
    })

    useSessionStore.getState().clearSessions()

    const s = useSessionStore.getState()
    expect(s.sessions).toEqual([])
    expect(s.activeSessionId).toBeNull()
    expect(s.messages).toEqual({})
    expect(s.todos).toEqual({})
    expect(s.sessionStatuses).toEqual({})
    expect(s.sessionSearch).toBe("")
  })

  test("updateTodos stores todos for session", () => {
    const todos = [{ id: "t1", content: "Fix bug", status: "pending" }] as any
    useSessionStore.getState().updateTodos("ses-1", todos)
    expect(useSessionStore.getState().todos["ses-1"]).toEqual(todos)
  })

  test("updateSessionInfo updates existing session", () => {
    useSessionStore.setState({
      sessions: [{ id: "ses-1", title: "Old" } as any],
    })

    useSessionStore.getState().updateSessionInfo({ id: "ses-1", title: "New" })
    expect(useSessionStore.getState().sessions[0].title).toBe("New")
  })

  test("updateSessionInfo adds new session if not found", () => {
    useSessionStore.setState({ sessions: [] })

    useSessionStore.getState().updateSessionInfo({ id: "ses-new", title: "Child" } as any)
    expect(useSessionStore.getState().sessions).toHaveLength(1)
    expect(useSessionStore.getState().sessions[0].id).toBe("ses-new")
  })

  test("setSessionStatus tracks status", () => {
    useSessionStore.getState().setSessionStatus("ses-1", "busy")
    expect(useSessionStore.getState().sessionStatuses["ses-1"]).toBe("busy")

    useSessionStore.getState().setSessionStatus("ses-1", "idle")
    expect(useSessionStore.getState().sessionStatuses["ses-1"]).toBe("idle")
  })

  test("setSessionStatus with error reason", () => {
    useSessionStore.getState().setSessionStatus("ses-1", "error", "rate limited")
    expect(useSessionStore.getState().errorReasons["ses-1"]).toBe("rate limited")
  })

  test("setSessionStatus clears error reason on non-error status", () => {
    useSessionStore.getState().setSessionStatus("ses-1", "error", "something broke")
    useSessionStore.getState().setSessionStatus("ses-1", "idle")
    expect(useSessionStore.getState().errorReasons["ses-1"]).toBeUndefined()
  })

  test("bulkSetStatuses merges multiple statuses", () => {
    useSessionStore.getState().bulkSetStatuses({
      "ses-1": "busy",
      "ses-2": "idle",
    })
    const statuses = useSessionStore.getState().sessionStatuses
    expect(statuses["ses-1"]).toBe("busy")
    expect(statuses["ses-2"]).toBe("idle")
  })
})

describe("session-store — updateMessage", () => {
  beforeEach(resetStore)

  test("appends new message", () => {
    const msg = { id: "msg-1", role: "user", parts: [] } as any
    useSessionStore.getState().updateMessage("ses-1", msg)

    const msgs = useSessionStore.getState().messages["ses-1"]
    expect(msgs).toHaveLength(1)
    expect(msgs[0].id).toBe("msg-1")
  })

  test("merges existing message", () => {
    useSessionStore.setState({
      messages: {
        "ses-1": [{ id: "msg-1", role: "assistant", parts: [{ id: "p1", type: "text", content: "hello" }] }] as any,
      },
    })

    useSessionStore.getState().updateMessage("ses-1", { id: "msg-1", role: "assistant" } as any)

    const msgs = useSessionStore.getState().messages["ses-1"]
    expect(msgs).toHaveLength(1)
    // Existing parts preserved when update has no parts
    expect(msgs[0].parts).toHaveLength(1)
  })
})

describe("session-store — appendMessagePartDelta", () => {
  beforeEach(resetStore)

  test("appends delta to existing part", () => {
    useSessionStore.setState({
      messages: {
        "ses-1": [
          {
            id: "msg-1",
            role: "assistant",
            parts: [{ id: "p1", type: "text", text: "hel" }],
          },
        ] as any,
      },
    })

    useSessionStore.getState().appendMessagePartDelta("ses-1", "msg-1", "p1", "lo")

    const parts = useSessionStore.getState().messages["ses-1"][0].parts!
    expect(parts[0].text).toBe("hello")
  })

  test("creates new part if partId not found", () => {
    useSessionStore.setState({
      messages: { "ses-1": [{ id: "msg-1", role: "assistant", parts: [] }] as any },
    })

    useSessionStore.getState().appendMessagePartDelta("ses-1", "msg-1", "p-new", "start")

    const parts = useSessionStore.getState().messages["ses-1"][0].parts!
    expect(parts).toHaveLength(1)
    expect(parts[0].id).toBe("p-new")
    expect(parts[0].text).toBe("start")
  })
})

describe("FIX-10: turn outcome, stopping state, and error status preservation", () => {
  beforeEach(() => {
    resetStore()
    mockNotify.mockClear()
    mockAbortSession.mockClear()
    mockGetSessionStatus.mockClear()
    mockGetSessionStatus.mockImplementation(() => Promise.resolve({ type: "busy" }))
  })

  test("abortSession marks stopping without immediately forcing idle while backend is still busy", async () => {
    useSessionStore.setState({
      activeSessionId: "ses-1",
      sessionStatuses: { "ses-1": "busy" },
    })
    await useSessionStore.getState().abortSession("repo-1")
    const s = useSessionStore.getState()
    expect(s.sessionStatuses["ses-1"]).toBe("busy")
    expect(s.stoppingSessions["ses-1"]).toBe(true)
  })

  test("cancelled and interrupted outcomes do not display normal completion toast", () => {
    useSessionStore.setState({
      sessions: [{ id: "ses-1", title: "Task" }] as any,
      sessionStatuses: { "ses-1": "busy" },
    })
    useSessionStore.getState().setSessionStatus("ses-1", "idle", undefined, "cancelled")
    expect(useSessionStore.getState().sessionOutcomes["ses-1"]).toBe("cancelled")
    expect(mockNotify).toHaveBeenCalledWith("Task — 已取消", "info", "ses-1")

    mockNotify.mockClear()
    useSessionStore.getState().setSessionStatus("ses-1", "busy")
    mockNotify.mockClear()
    useSessionStore.getState().setSessionStatus("ses-1", "idle", "force killed", "interrupted")
    expect(useSessionStore.getState().sessionOutcomes["ses-1"]).toBe("interrupted")
    expect(mockNotify).toHaveBeenCalledWith("Task — 已强制中断", "warning", "ses-1")
  })

  test("bulkSetStatuses preserves error status, outcome, and reason", () => {
    useSessionStore.getState().bulkSetStatuses({
      "ses-1": { type: "error", outcome: "failed", reason: "ACP process exited (code 1)" },
    })
    const s = useSessionStore.getState()
    expect(s.sessionStatuses["ses-1"]).toBe("error")
    expect(s.sessionOutcomes["ses-1"]).toBe("failed")
    expect(s.errorReasons["ses-1"]).toBe("ACP process exited (code 1)")
  })
})

describe("CHECK-02: SSE reconnect and snapshot merge consistency", () => {
  beforeEach(() => {
    resetStore()
    mockNotify.mockClear()
    mockGetSessionSnapshot.mockClear()
    mockGetMessages.mockClear()
  })

  test("preserves live SSE text/tool parts and new turns that arrived while snapshot was in-flight", () => {
    const current = [
      { id: "m-u1", role: "user", parts: [{ id: "p-u1", type: "text", content: "hi" }] },
      {
        id: "m-a1",
        role: "assistant",
        parts: [
          { id: "p-t1", type: "text", content: "Hello world!" },
          { id: "p-tool1", type: "tool-invocation", toolName: "read", state: { status: "completed", output: "ok" } },
        ],
      },
      { id: "m-u2", role: "user", parts: [{ id: "p-u2", type: "text", content: "follow-up" }] },
    ]
    const staleSnapshot = [
      { id: "m-u1", role: "user", parts: [{ id: "p-u1", type: "text", content: "hi" }] },
      {
        id: "m-a1",
        role: "assistant",
        parts: [{ id: "p-t1", type: "text", content: "Hello" }],
      },
    ]

    const merged = mergeSnapshotMessages(current, staleSnapshot, { isBusy: true })
    expect(merged.map((m) => m.id)).toEqual(["m-u1", "m-a1", "m-u2"])
    expect(merged[1].parts).toHaveLength(2)
    expect(merged[1].parts?.[0]?.content).toBe("Hello world!")
    expect(merged[1].parts?.[1]?.id).toBe("p-tool1")
  })

  test("fills missed messages and completed tool calls after SSE disconnect without doubling deltas", () => {
    const beforeDisconnect = [
      { id: "m-u1", role: "user", parts: [{ id: "p-u1", type: "text", content: "hi" }] },
      {
        id: "m-a1",
        role: "assistant",
        parts: [
          { id: "p-t1", type: "text", content: "Hello" },
          { id: "p-tool1", type: "tool-invocation", toolName: "bash", state: { status: "running" } },
        ],
      },
    ]
    const afterReconnectSnapshot = [
      { id: "m-u1", role: "user", parts: [{ id: "p-u1", type: "text", content: "hi" }] },
      {
        id: "m-a1",
        role: "assistant",
        parts: [
          { id: "p-t1", type: "text", content: "Hello world, done." },
          {
            id: "p-tool1",
            type: "tool-invocation",
            toolName: "bash",
            output: "exit 0",
            state: { status: "completed" },
          },
          { id: "p-t2", type: "text", content: "Summary." },
        ],
      },
    ]

    const mergedBusy = mergeSnapshotMessages(beforeDisconnect, afterReconnectSnapshot, { isBusy: true })
    expect(mergedBusy[1].parts?.map((p) => p.id)).toEqual(["p-t1", "p-tool1", "p-t2"])
    expect(mergedBusy[1].parts?.[0]?.content).toBe("Hello world, done.")
    expect(mergedBusy[1].parts?.[1]?.state?.status).toBe("completed")

    const mergedIdle = mergeSnapshotMessages(beforeDisconnect, afterReconnectSnapshot, { isBusy: false })
    expect(mergedIdle).toEqual(afterReconnectSnapshot)
  })

  test("refreshSessionData propagates status outcome/reason without firing historical completion toasts", async () => {
    mockGetSessionSnapshot.mockImplementation(() =>
      Promise.resolve({
        status: { type: "idle", outcome: "cancelled", reason: "user cancelled" },
      }),
    )
    mockGetMessages.mockImplementation(() =>
      Promise.resolve({
        messages: [{ id: "m-1", role: "user", parts: [{ id: "p-1", type: "text", content: "hi" }] }],
        total: 1,
        hasMore: false,
      }),
    )

    await useSessionStore.getState().refreshSessionData("repo-1", "ses-1")
    const s = useSessionStore.getState()
    expect(s.sessionStatuses["ses-1"]).toBe("idle")
    expect(s.sessionOutcomes["ses-1"]).toBe("cancelled")
    expect(s.errorReasons["ses-1"]).toBe("user cancelled")
    expect(mockNotify).not.toHaveBeenCalled()
  })

  test("GlobalEventDispatcher triggers onReconnect after disconnect/error but not on initial open", () => {
    const instances: Array<{
      onopen: (() => void) | null
      onerror: (() => void) | null
      readyState: number
      addEventListener: () => void
      close: () => void
    }> = []
    const origEventSource = globalThis.EventSource
    const origWebSocket = globalThis.WebSocket
    class FakeEventSource {
      static readonly CLOSED = 2
      onopen: (() => void) | null = null
      onmessage: ((e: MessageEvent) => void) | null = null
      onerror: (() => void) | null = null
      readyState = 1
      constructor(_url: string) {
        instances.push(this)
      }
      addEventListener() {}
      close() {
        this.readyState = 2
      }
    }
    ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = undefined
    ;(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource

    try {
      let reconnectCount = 0
      const dispatcher = new GlobalEventDispatcher(
        "repo-1",
        () => {},
        () => {
          reconnectCount += 1
        },
        new EventTransport(),
      )
      dispatcher.start()
      expect(instances).toHaveLength(1)

      // Initial open should NOT trigger reconnect resync
      instances[0].onopen?.()
      expect(reconnectCount).toBe(0)

      // Native EventSource reconnect (error -> open on same instance) MUST trigger resync
      instances[0].onerror?.()
      instances[0].onopen?.()
      expect(reconnectCount).toBe(1)

      dispatcher.stop()
    } finally {
      ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = origWebSocket
      ;(globalThis as unknown as { EventSource: unknown }).EventSource = origEventSource
    }
  })

  test("FIX-12: notifyConfigWarning surfaces explicit warning toast without silent success", () => {
    useSessionStore.setState({
      sessions: [{ id: "ses-1", title: "Restored Task" }] as any,
    })
    useSessionStore
      .getState()
      .notifyConfigWarning("ses-1", [{ configId: "thought_level", desired: "low", actual: "high", reason: "rejected" }])
    expect(mockNotify).toHaveBeenCalledWith(
      "Restored Task — 部分配置未恢复：thought_level(期望 low，当前 high)",
      "warning",
      "ses-1",
    )
  })

  test("marks queued user messages even when SSE arrives before HTTP resolves and clears badges on idle/error", async () => {
    let resolveSend!: () => void
    mockSendMessage.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveSend = resolve
        }),
    )

    useSessionStore.setState({
      activeSessionId: "ses-q",
      sessions: [{ id: "ses-q", title: "Queue Test" }] as any,
      sessionStatuses: { "ses-q": "busy" },
      messages: { "ses-q": [] },
      queuedMessageIds: {},
    })

    const sendPromise = useSessionStore.getState().sendMessage("repo-1", "queued prompt")
    // Simulate SSE message.updated arriving BEFORE HTTP response finishes
    useSessionStore.getState().updateMessage("ses-q", {
      id: "antigravity-user-ses-2",
      role: "user",
      parts: [{ id: "p1", type: "text", content: "queued prompt" }],
    })
    expect(useSessionStore.getState().queuedMessageIds["ses-q"]).toEqual(["antigravity-user-ses-2"])

    resolveSend()
    expect(await sendPromise).toBe(true)

    // When status moves to idle (e.g. abort/completion), remaining queued badges clear
    useSessionStore.getState().setSessionStatus("ses-q", "idle", undefined, "cancelled")
    expect(useSessionStore.getState().queuedMessageIds["ses-q"]).toBeUndefined()
  })

  test("switchScope preserves per-repo lastActiveSession, keeps messages warm, and hydrates cached lists", async () => {
    resetStore()
    mockListSessions.mockResolvedValueOnce({
      items: [{ id: "ses-a1", title: "Repo A task" }],
      total: 1,
    })
    useSessionStore.getState().switchScope("repo-a")
    await useSessionStore.getState().loadSessions("repo-a")
    useSessionStore.setState({
      activeSessionId: "ses-a1",
      messages: { "ses-a1": [{ id: "m1", role: "user" }] as any },
    })

    // Switch to repo-b
    useSessionStore.getState().switchScope("repo-b")
    expect(useSessionStore.getState().sessionScope).toBe("repo-b")
    expect(useSessionStore.getState().activeSessionId).toBeNull()
    expect(useSessionStore.getState().lastActiveSessionByRepo["repo-a"]).toBe("ses-a1")
    // Messages for ses-a1 remain warm in memory
    expect(useSessionStore.getState().messages["ses-a1"]?.length).toBe(1)

    // Switch back to repo-a -> restores ses-a1 & cached list instantly
    useSessionStore.getState().switchScope("repo-a")
    expect(useSessionStore.getState().activeSessionId).toBe("ses-a1")
    expect(useSessionStore.getState().sessions.map((s) => s.id)).toEqual(["ses-a1"])
  })

  test("loadAllSessions & reloadCurrentScope respect 'all' cross-repo scope", async () => {
    resetStore()
    mockListRunSessions.mockClear()
    mockListSessions.mockClear()
    mockListRunSessions.mockResolvedValueOnce({
      items: [
        { id: "ses-a1", repoId: "repo-a", repoName: "org/a", title: "A" },
        { id: "ses-b1", repoId: "repo-b", repoName: "org/b", title: "B" },
      ],
      total: 2,
      statuses: { "ses-b1": "busy" },
      allLinks: {},
    })

    useSessionStore.getState().switchScope("all")
    await useSessionStore.getState().reloadCurrentScope("repo-a")

    expect(mockListRunSessions).toHaveBeenCalledTimes(1)
    expect(mockListSessions).toHaveBeenCalledTimes(0)
    expect(useSessionStore.getState().sessions.map((s) => s.id)).toEqual(["ses-a1", "ses-b1"])
    expect(useSessionStore.getState().sessionStatuses["ses-b1"]).toBe("busy")
  })

  test("loadSessions hydrates live statuses and refreshSessionData discards stale out-of-order snapshots", async () => {
    resetStore()
    mockListSessions.mockResolvedValueOnce({
      items: [{ id: "ses-child", title: "Delegated child" }],
      total: 1,
    })
    mockGetAllSessionStatuses.mockResolvedValueOnce({
      "ses-child": { type: "busy" },
    })

    useSessionStore.getState().switchScope("repo-dophine")
    await useSessionStore.getState().loadSessions("repo-dophine")
    expect(useSessionStore.getState().sessionStatuses["ses-child"]).toBe("busy")

    // Simulate stale slower snapshot (idle) resolving AFTER a newer snapshot (busy)
    let resolveStale!: (v: unknown) => void
    let resolveFresh!: (v: unknown) => void
    mockGetSessionSnapshot
      .mockImplementationOnce(
        () =>
          new Promise((r) => {
            resolveStale = r
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((r) => {
            resolveFresh = r
          }),
      )

    const pStale = useSessionStore.getState().refreshSessionData("repo-old", "ses-child")
    const pFresh = useSessionStore.getState().refreshSessionData("repo-dophine", "ses-child")

    resolveFresh({ status: { type: "busy" } })
    await pFresh
    expect(useSessionStore.getState().sessionStatuses["ses-child"]).toBe("busy")

    resolveStale({ status: { type: "idle" } })
    await pStale
    // Stale idle response MUST be discarded and never overwrite busy with ready
    expect(useSessionStore.getState().sessionStatuses["ses-child"]).toBe("busy")
  })
})
