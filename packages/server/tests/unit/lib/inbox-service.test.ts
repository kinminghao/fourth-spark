import { describe, expect, test } from "bun:test"
import {
  computeNextInboxRow,
  emitInboxChange,
  extractInboxEventFromSse,
  type InboxItemDto,
  type InboxStateRecord,
  isSnoozeExpired,
  sortInboxItems,
  subscribeInboxEvents,
  truncatePreview,
} from "../../../src/lib/inbox-service"

describe("inbox-service pure state machine", () => {
  test("extractInboxEventFromSse detects pending questions, errors, idle completions, and running status", () => {
    const pendingQ = extractInboxEventFromSse("message.part.updated", {
      part: {
        tool: "question",
        state: {
          status: "pending",
          input: {
            questions: [{ header: "Permission", question: "Allow git push?", options: [{ label: "Allow" }] }],
          },
        },
      },
    })
    expect(pendingQ).toEqual({ eventType: "needs_input", previewText: "Permission: Allow git push?" })

    const resolvedQ = extractInboxEventFromSse("message.part.updated", {
      part: {
        tool: "question",
        state: {
          status: "completed",
          resolution: { status: "allowed" },
          input: { questions: [{ question: "Allow?" }] },
        },
      },
    })
    expect(resolvedQ).toBeNull()

    expect(extractInboxEventFromSse("session.error", { error: { message: "rate limit exceeded" } })).toEqual({
      eventType: "error",
      previewText: "rate limit exceeded",
    })

    expect(extractInboxEventFromSse("session.idle", {})).toEqual({
      eventType: "completed",
      previewText: "",
    })

    expect(extractInboxEventFromSse("session.status", { status: { type: "busy" } })).toEqual({
      eventType: "running",
      previewText: "",
    })

    expect(
      extractInboxEventFromSse("session.status", {
        status: { type: "idle", outcome: "truncated", reason: "max tokens" },
      }),
    ).toEqual({
      eventType: "error",
      previewText: "输出被截断: max tokens",
    })

    expect(
      extractInboxEventFromSse("session.status", {
        status: { type: "idle", outcome: "cancelled" },
      }),
    ).toBeNull()
  })

  test("computeNextInboxRow floats archived items back to inbox on new meaningful event", () => {
    const archived: InboxStateRecord = {
      itemKey: "session:s1",
      itemType: "session",
      repoId: "repo-1",
      sessionId: "s1",
      triageStatus: "archived",
      eventType: "completed",
      previewText: "old reply",
      snoozedUntil: null,
      readAt: 1000,
      archivedAt: 1500,
      lastEventAt: 1000,
      createdAt: 500,
      updatedAt: 1500,
    }

    // Running signal should NOT prematurely resurface archived item
    const whileRunning = computeNextInboxRow(
      archived,
      { sessionId: "s1", repoId: "repo-1", eventType: "running" },
      20_000,
    )
    expect(whileRunning.triageStatus).toBe("archived")
    expect(whileRunning.eventType).toBe("running")

    // New completion after dedup window resurfaces to inbox as unread
    const resurfaced = computeNextInboxRow(
      archived,
      { sessionId: "s1", repoId: "repo-1", eventType: "completed", previewText: "new delivery", eventAt: 25_000 },
      25_000,
    )
    expect(resurfaced.triageStatus).toBe("inbox")
    expect(resurfaced.readAt).toBeNull()
    expect(resurfaced.archivedAt).toBeNull()
    expect(resurfaced.previewText).toBe("new delivery")
    expect(resurfaced.lastEventAt).toBe(25_000)
  })

  test("computeNextInboxRow suppresses duplicate burst within 3s without clearing readAt", () => {
    const readRow: InboxStateRecord = {
      itemKey: "session:s2",
      itemType: "session",
      repoId: "repo-1",
      sessionId: "s2",
      triageStatus: "inbox",
      eventType: "completed",
      previewText: "done",
      snoozedUntil: null,
      readAt: 10_500,
      archivedAt: null,
      lastEventAt: 10_000,
      createdAt: 9_000,
      updatedAt: 10_500,
    }

    const deduped = computeNextInboxRow(
      readRow,
      { sessionId: "s2", repoId: "repo-1", eventType: "completed", previewText: "done", eventAt: 11_000 },
      11_000,
    )
    expect(deduped.readAt).toBe(10_500)
    expect(deduped.triageStatus).toBe("inbox")
  })

  test("sortInboxItems prioritizes needs_input > error > unread > read and sorts snoozed/archived", () => {
    const base = (overrides: Partial<InboxItemDto>): InboxItemDto => ({
      itemKey: `session:${overrides.sessionId ?? "x"}`,
      sessionId: overrides.sessionId ?? "x",
      repoId: "r1",
      repoName: "repo-1",
      repoLocalPath: "/repo-1",
      sessionTitle: "Task",
      agent: "Coder",
      customAgentId: null,
      customAgentName: null,
      runtimeType: "opencode",
      issueId: null,
      triageStatus: "inbox",
      eventType: "completed",
      liveStatus: "idle",
      previewText: "",
      readAt: null,
      archivedAt: null,
      snoozedUntil: null,
      lastEventAt: 1000,
      linkCount: 0,
      sessionCompletedAt: null,
      ...overrides,
    })

    const sorted = sortInboxItems(
      [
        base({ sessionId: "read-new", eventType: "completed", readAt: 2000, lastEventAt: 9000 }),
        base({ sessionId: "unread-old", eventType: "completed", readAt: null, lastEventAt: 3000 }),
        base({ sessionId: "err", eventType: "error", readAt: 1000, lastEventAt: 2000 }),
        base({ sessionId: "q", eventType: "needs_input", readAt: 1000, lastEventAt: 1000 }),
      ],
      "inbox",
    )
    expect(sorted.map((i) => i.sessionId)).toEqual(["q", "err", "unread-old", "read-new"])

    const snoozed = sortInboxItems(
      [
        base({ sessionId: "late", triageStatus: "snoozed", snoozedUntil: 5000 }),
        base({ sessionId: "soon", triageStatus: "snoozed", snoozedUntil: 2000 }),
      ],
      "snoozed",
    )
    expect(snoozed.map((i) => i.sessionId)).toEqual(["soon", "late"])
  })

  test("isSnoozeExpired and truncatePreview work as expected", () => {
    expect(isSnoozeExpired({ triageStatus: "snoozed", snoozedUntil: 1000 }, 2000)).toBe(true)
    expect(isSnoozeExpired({ triageStatus: "snoozed", snoozedUntil: 3000 }, 2000)).toBe(false)
    expect(isSnoozeExpired({ triageStatus: "inbox", snoozedUntil: 1000 }, 2000)).toBe(false)
    expect(truncatePreview("  hello\n\nworld  ", 20)).toBe("hello world")
    expect(truncatePreview("abcdefghij", 5)).toBe("abcd…")
  })

  test("subscribeInboxEvents receives broadcast and stops after unsubscribe", () => {
    const received: string[] = []
    const unsub = subscribeInboxEvents((evt) => received.push(evt.sessionId))
    emitInboxChange({ type: "inbox.changed", sessionId: "s1", repoId: "r1", at: 1 })
    unsub()
    emitInboxChange({ type: "inbox.changed", sessionId: "s2", repoId: "r1", at: 2 })
    expect(received).toEqual(["s1"])
  })
})
