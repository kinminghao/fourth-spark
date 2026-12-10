import { describe, expect, test } from "bun:test"
import { type BoardCard, deriveBoardState, sortBoardCards } from "../../../src/routes/board"

function makeCard(overrides: Partial<BoardCard>): BoardCard {
  return {
    issueId: "i-1",
    repoId: "r-1",
    repoName: "org/repo",
    number: 1,
    title: "Test issue",
    state: "open",
    htmlUrl: null,
    labels: [],
    authorLogin: null,
    authorAvatar: null,
    commentCount: 0,
    createdAt: 1000,
    updatedAt: 1000,
    column: "backlog",
    attention: null,
    liveStatus: null,
    latestSessionId: null,
    latestSessionTitle: null,
    sessionCount: 0,
    activeAgent: null,
    linkedPrs: [],
    ...overrides,
  }
}

describe("deriveBoardState", () => {
  test("places open issue without sessions or PRs into backlog", () => {
    expect(deriveBoardState({ issueState: "open", linkedPrs: [], sessions: [] })).toEqual({
      column: "backlog",
      attention: null,
      liveStatus: null,
    })
  })

  test("moves issue with active or running session into in_progress with attention flag", () => {
    expect(
      deriveBoardState({
        issueState: "open",
        linkedPrs: [],
        sessions: [{ sessionId: "s1", liveStatus: "busy", inboxEventType: "running", completedAt: null }],
      }),
    ).toEqual({
      column: "in_progress",
      attention: null,
      liveStatus: "busy",
    })

    expect(
      deriveBoardState({
        issueState: "open",
        linkedPrs: [],
        sessions: [{ sessionId: "s1", liveStatus: "idle", inboxEventType: "needs_input", completedAt: null }],
      }),
    ).toEqual({
      column: "in_progress",
      attention: "needs_input",
      liveStatus: "idle",
    })
  })

  test("moves issue with open linked PR into in_review", () => {
    expect(
      deriveBoardState({
        issueState: "open",
        linkedPrs: [{ state: "open", mergedAt: null }],
        sessions: [{ sessionId: "s1", liveStatus: "idle", inboxEventType: "completed", completedAt: null }],
      }),
    ).toEqual({
      column: "in_review",
      attention: null,
      liveStatus: "idle",
    })
  })

  test("moves closed issue or all-merged-PR issue into done", () => {
    expect(
      deriveBoardState({
        issueState: "closed",
        linkedPrs: [{ state: "open", mergedAt: null }],
        sessions: [],
      }),
    ).toEqual({
      column: "done",
      attention: null,
      liveStatus: null,
    })

    expect(
      deriveBoardState({
        issueState: "open",
        linkedPrs: [{ state: "merged", mergedAt: 1700000000 }],
        sessions: [],
      }),
    ).toEqual({
      column: "done",
      attention: null,
      liveStatus: null,
    })
  })
})

describe("sortBoardCards", () => {
  test("pins needs_input > error > running > idle at top of in_progress column", () => {
    const cards = [
      makeCard({ issueId: "idle-new", column: "in_progress", updatedAt: 5000 }),
      makeCard({ issueId: "running", column: "in_progress", liveStatus: "busy", updatedAt: 2000 }),
      makeCard({ issueId: "errored", column: "in_progress", attention: "error", updatedAt: 1000 }),
      makeCard({ issueId: "needs", column: "in_progress", attention: "needs_input", updatedAt: 500 }),
    ]

    const sorted = sortBoardCards("in_progress", cards)
    expect(sorted.map((c) => c.issueId)).toEqual(["needs", "errored", "running", "idle-new"])
  })

  test("prioritizes conflicted PRs in in_review column", () => {
    const cards = [
      makeCard({
        issueId: "clean",
        column: "in_review",
        updatedAt: 5000,
        linkedPrs: [
          {
            id: "p1",
            number: 1,
            title: "ok",
            state: "open",
            draft: 0,
            mergeable: "true",
            mergedAt: null,
            htmlUrl: null,
          },
        ],
      }),
      makeCard({
        issueId: "conflict",
        column: "in_review",
        updatedAt: 1000,
        linkedPrs: [
          {
            id: "p2",
            number: 2,
            title: "conf",
            state: "open",
            draft: 0,
            mergeable: "false",
            mergedAt: null,
            htmlUrl: null,
          },
        ],
      }),
    ]

    const sorted = sortBoardCards("in_review", cards)
    expect(sorted.map((c) => c.issueId)).toEqual(["conflict", "clean"])
  })
})
