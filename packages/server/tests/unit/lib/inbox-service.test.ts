import { describe, expect, test } from "bun:test"
import {
  buildInboxListResponse,
  computeInboxPriority,
  computeNextEntityInboxRow,
  computeNextInboxRow,
  emitInboxChange,
  extractInboxEventFromSse,
  type InboxItemDto,
  type InboxStateRecord,
  isInboxItemActivelyRunning,
  isSnoozeExpired,
  parseExplicitInboxNotifyPolicy,
  parseInboxSources,
  resolveInboxItemKey,
  resolveInboxItemSource,
  shouldSuppressSessionInboxEvent,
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

    expect(extractInboxEventFromSse("session.idle", { outcome: "interrupted", reason: "timeout" })).toEqual({
      eventType: "error",
      previewText: "执行已中断: timeout",
    })

    expect(extractInboxEventFromSse("session.idle", { outcome: "cancelled" })).toBeNull()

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

  test("computeNextInboxRow marks freshly created running sessions as read so they do not flash unread", () => {
    const running = computeNextInboxRow(
      null,
      { sessionId: "s-new", repoId: "repo-1", eventType: "running", previewText: "prompt" },
      5_000,
    )
    expect(running.eventType).toBe("running")
    expect(running.readAt).toBe(5_000)

    const completed = computeNextInboxRow(
      running,
      { sessionId: "s-new", repoId: "repo-1", eventType: "completed", previewText: "answer", eventAt: 10_000 },
      10_000,
    )
    expect(completed.eventType).toBe("completed")
    expect(completed.readAt).toBeNull()
    expect(completed.previewText).toBe("answer")
  })

  test("buildInboxListResponse keeps actively running sessions in running bucket and needs_input in inbox", () => {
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
      runtimeType: "antigravity",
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

    const all = [
      base({ sessionId: "s-run", eventType: "running", liveStatus: "busy", readAt: 1000 }),
      base({ sessionId: "s-q", eventType: "needs_input", liveStatus: "busy", readAt: null }),
      base({ sessionId: "s-done", eventType: "completed", liveStatus: "idle", readAt: null }),
      base({ sessionId: "s-arch", triageStatus: "archived", eventType: "completed", liveStatus: "idle", readAt: 1000 }),
    ]

    expect(isInboxItemActivelyRunning(all[0])).toBe(true)
    expect(isInboxItemActivelyRunning(all[1])).toBe(false)

    const inboxRes = buildInboxListResponse(all, "inbox")
    expect(inboxRes.items.map((i) => i.sessionId)).toEqual(["s-q", "s-done"])
    expect(inboxRes.counts).toEqual({
      inbox: 2,
      unread: 2,
      running: 1,
      bookmarked: 0,
      snoozed: 0,
      archived: 1,
    })

    const runningRes = buildInboxListResponse(all, "running")
    expect(runningRes.items.map((i) => i.sessionId)).toEqual(["s-run"])
  })

  test("subscribeInboxEvents receives broadcast and stops after unsubscribe", () => {
    const received: string[] = []
    const unsub = subscribeInboxEvents((evt) => received.push(evt.sessionId))
    emitInboxChange({ type: "inbox.changed", sessionId: "s1", repoId: "r1", at: 1 })
    unsub()
    emitInboxChange({ type: "inbox.changed", sessionId: "s2", repoId: "r1", at: 2 })
    expect(received).toEqual(["s1"])
  })

  test("multi-entity inbox helpers support issue and pr item keys, priorities, and resurfacing", () => {
    expect(resolveInboxItemKey("s1")).toBe("session:s1")
    expect(resolveInboxItemKey("session:s1")).toBe("session:s1")
    expect(resolveInboxItemKey("issue:r1_42")).toBe("issue:r1_42")
    expect(resolveInboxItemKey("pr:r1_pr_7")).toBe("pr:r1_pr_7")

    expect(computeInboxPriority({ eventType: "pr_conflict", readAt: 1000 })).toBe(1)
    expect(computeInboxPriority({ eventType: "issue_comment", readAt: null })).toBe(2)

    const initial = computeNextEntityInboxRow(
      null,
      {
        itemType: "issue",
        entityId: "r1_42",
        repoId: "r1",
        eventType: "issue_comment",
        previewText: "Agent 评论了 #42",
        eventAt: 10_000,
      },
      10_000,
    )
    expect(initial.itemKey).toBe("issue:r1_42")
    expect(initial.issueId).toBe("r1_42")
    expect(initial.sessionId).toBeNull()
    expect(initial.readAt).toBeNull()

    const archived: InboxStateRecord = { ...initial, triageStatus: "archived", archivedAt: 15_000, readAt: 12_000 }
    const resurfaced = computeNextEntityInboxRow(
      archived,
      {
        itemType: "issue",
        entityId: "r1_42",
        repoId: "r1",
        eventType: "issue_comment",
        previewText: "新增 1 条评论",
        eventAt: 30_000,
      },
      30_000,
    )
    expect(resurfaced.triageStatus).toBe("inbox")
    expect(resurfaced.readAt).toBeNull()
    expect(resurfaced.archivedAt).toBeNull()
    expect(resurfaced.previewText).toBe("新增 1 条评论")
  })

  test("parseInboxSources and resolveInboxItemSource classify and filter inbox sources accurately", () => {
    expect(parseInboxSources(undefined)).toBeUndefined()
    expect(parseInboxSources("")).toBeUndefined()
    expect(parseInboxSources("session,scheduled,issue,pr")).toBeUndefined()
    expect(parseInboxSources("session,issue,pr")).toEqual(["session", "issue", "pr"])
    expect(parseInboxSources("scheduled,invalid,scheduled")).toEqual(["scheduled"])
    expect(parseInboxSources(["issue", "pr"])).toEqual(["issue", "pr"])

    expect(resolveInboxItemSource({ itemType: "issue", sessionTitle: "#1 Bug" })).toBe("issue")
    expect(resolveInboxItemSource({ itemType: "pr", sessionTitle: "#2 PR" })).toBe("pr")
    expect(resolveInboxItemSource({ itemType: "session", scheduledTaskId: "t1", sessionTitle: "Daily check" })).toBe(
      "scheduled",
    )
    expect(resolveInboxItemSource({ itemType: "session", sessionTitle: "[定时] 巡检" })).toBe("scheduled")
    expect(resolveInboxItemSource({ itemType: "session", sessionTitle: "Manual task" })).toBe("session")
  })

  test("buildInboxListResponse excludes filtered-out sources from both items and unread/bucket counts", () => {
    const base = (overrides: Partial<InboxItemDto>): InboxItemDto => ({
      itemKey: `session:${overrides.sessionId ?? "x"}`,
      itemType: "session",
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

    const all: InboxItemDto[] = [
      base({ sessionId: "manual-1", source: "session", readAt: null }),
      base({
        sessionId: "sched-1",
        source: "scheduled",
        scheduledTaskId: "t1",
        sessionTitle: "[定时] 巡检",
        readAt: null,
      }),
      base({
        sessionId: "sched-run",
        source: "scheduled",
        scheduledTaskId: "t2",
        eventType: "running",
        liveStatus: "busy",
        readAt: 1000,
      }),
      base({
        itemKey: "issue:i1",
        itemType: "issue",
        source: "issue",
        sessionId: "",
        issueId: "i1",
        eventType: "issue_comment",
        readAt: null,
      }),
    ]

    // Hiding scheduled removes scheduled items from both list AND counts (unread drops from 3 to 2, running from 1 to 0)
    const hideScheduled = buildInboxListResponse(all, "inbox", { sources: ["session", "issue", "pr"] })
    expect(hideScheduled.items.map((i) => i.itemKey)).toEqual(["session:manual-1", "issue:i1"])
    expect(hideScheduled.counts).toEqual({
      inbox: 2,
      unread: 2,
      running: 0,
      bookmarked: 0,
      snoozed: 0,
      archived: 0,
    })

    // Filtering only scheduled shows scheduled items and counts only scheduled
    const onlyScheduled = buildInboxListResponse(all, "inbox", { sources: ["scheduled"] })
    expect(onlyScheduled.items.map((i) => i.sessionId)).toEqual(["sched-1"])
    expect(onlyScheduled.counts).toEqual({
      inbox: 1,
      unread: 1,
      running: 1,
      bookmarked: 0,
      snoozed: 0,
      archived: 0,
    })
  })

  test("parseExplicitInboxNotifyPolicy preserves null for regular user sessions", () => {
    expect(parseExplicitInboxNotifyPolicy(null)).toBeNull()
    expect(parseExplicitInboxNotifyPolicy(undefined)).toBeNull()
    expect(parseExplicitInboxNotifyPolicy("unknown")).toBeNull()
    expect(parseExplicitInboxNotifyPolicy("never")).toBe("never")
    expect(parseExplicitInboxNotifyPolicy("errors_only")).toBe("errors_only")
    expect(parseExplicitInboxNotifyPolicy("always")).toBe("always")
  })

  test("shouldSuppressSessionInboxEvent enforces never/errors_only/always/null semantics", () => {
    // Normal user sessions (policy=null): never suppressed
    expect(shouldSuppressSessionInboxEvent({ policy: null, eventType: "running", hasExistingRow: false })).toBe(false)
    expect(shouldSuppressSessionInboxEvent({ policy: null, eventType: "completed", hasExistingRow: false })).toBe(false)

    // Commander-dispatched child sessions (policy="never"): ALWAYS suppressed, even if row existed
    for (const eventType of ["running", "completed", "error", "needs_input"] as const) {
      expect(shouldSuppressSessionInboxEvent({ policy: "never", eventType, hasExistingRow: false })).toBe(true)
      expect(shouldSuppressSessionInboxEvent({ policy: "never", eventType, hasExistingRow: true })).toBe(true)
    }

    // Non-commander delegated / default scheduled tasks (policy="errors_only"):
    // suppress new running/completed, allow error/needs_input, and allow updates once already in inbox
    expect(
      shouldSuppressSessionInboxEvent({ policy: "errors_only", eventType: "running", hasExistingRow: false }),
    ).toBe(true)
    expect(
      shouldSuppressSessionInboxEvent({ policy: "errors_only", eventType: "completed", hasExistingRow: false }),
    ).toBe(true)
    expect(shouldSuppressSessionInboxEvent({ policy: "errors_only", eventType: "error", hasExistingRow: false })).toBe(
      false,
    )
    expect(
      shouldSuppressSessionInboxEvent({ policy: "errors_only", eventType: "needs_input", hasExistingRow: false }),
    ).toBe(false)
    expect(
      shouldSuppressSessionInboxEvent({ policy: "errors_only", eventType: "completed", hasExistingRow: true }),
    ).toBe(false)

    // Explicit always: never suppressed
    expect(shouldSuppressSessionInboxEvent({ policy: "always", eventType: "completed", hasExistingRow: false })).toBe(
      false,
    )
  })

  test("bookmarked items stay in bookmarked status on new events, leave inbox unread counts, and sort by bookmarkedAt", () => {
    const bookmarkedRow: InboxStateRecord = {
      itemKey: "session:s-star",
      itemType: "session",
      repoId: "r1",
      sessionId: "s-star",
      triageStatus: "bookmarked",
      eventType: "completed",
      previewText: "saved summary",
      snoozedUntil: null,
      readAt: 2000,
      archivedAt: null,
      bookmarkedAt: 2000,
      lastEventAt: 1500,
      createdAt: 1000,
      updatedAt: 2000,
    }

    // New completion keeps the item inside bookmarked while updating preview & unread dot
    const afterReply = computeNextInboxRow(
      bookmarkedRow,
      { sessionId: "s-star", repoId: "r1", eventType: "completed", previewText: "fresh update", eventAt: 10_000 },
      10_000,
    )
    expect(afterReply.triageStatus).toBe("bookmarked")
    expect(afterReply.bookmarkedAt).toBe(2000)
    expect(afterReply.readAt).toBeNull()
    expect(afterReply.previewText).toBe("fresh update")

    // Same for entity (issue/pr) rows
    const bookmarkedIssue: InboxStateRecord = {
      itemKey: "issue:i1",
      itemType: "issue",
      repoId: "r1",
      sessionId: null,
      issueId: "i1",
      prId: null,
      triageStatus: "bookmarked",
      eventType: "issue_updated",
      previewText: "old comment",
      snoozedUntil: null,
      readAt: 2000,
      archivedAt: null,
      bookmarkedAt: 2000,
      lastEventAt: 1500,
      createdAt: 1000,
      updatedAt: 2000,
    }
    const afterComment = computeNextEntityInboxRow(
      bookmarkedIssue,
      {
        itemType: "issue",
        entityId: "i1",
        repoId: "r1",
        eventType: "issue_comment",
        previewText: "new comment",
        eventAt: 12_000,
      },
      12_000,
    )
    expect(afterComment.triageStatus).toBe("bookmarked")
    expect(afterComment.bookmarkedAt).toBe(2000)
    expect(afterComment.readAt).toBeNull()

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
      bookmarkedAt: null,
      snoozedUntil: null,
      lastEventAt: 1000,
      linkCount: 0,
      sessionCompletedAt: null,
      ...overrides,
    })

    const all: InboxItemDto[] = [
      base({ sessionId: "s-inbox", triageStatus: "inbox", readAt: null }),
      base({ sessionId: "s-star-old", triageStatus: "bookmarked", bookmarkedAt: 3000, readAt: 3000 }),
      base({
        sessionId: "s-star-busy",
        triageStatus: "bookmarked",
        bookmarkedAt: 5000,
        eventType: "running",
        liveStatus: "busy",
        readAt: 5000,
      }),
    ]

    const inboxRes = buildInboxListResponse(all, "inbox")
    expect(inboxRes.items.map((i) => i.sessionId)).toEqual(["s-inbox"])
    expect(inboxRes.counts).toEqual({
      inbox: 1,
      unread: 1,
      running: 1,
      bookmarked: 2,
      snoozed: 0,
      archived: 0,
    })

    // Bookmarked bucket keeps actively running bookmarked items visible and sorts newest bookmarked first
    const starRes = buildInboxListResponse(all, "bookmarked")
    expect(starRes.items.map((i) => i.sessionId)).toEqual(["s-star-busy", "s-star-old"])
  })
})
