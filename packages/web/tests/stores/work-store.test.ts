import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import type { InboxItem, WorkOverviewResponse, WorkViewResponse } from "../../src/lib/api-client"
import { useInboxStore } from "../../src/stores/inbox-store"
import { applyRepoOrder, useWorkStore } from "../../src/stores/work-store"

const originalFetch = globalThis.fetch

describe("useWorkStore", () => {
  beforeEach(() => {
    useWorkStore.setState({
      overview: null,
      overviewLoading: false,
      overviewLoaded: false,
      projectOrder: [],
      stage: { kind: "inbox" },
      viewFilters: { repoId: null, agentId: null, q: "", state: "open" },
      viewData: null,
      viewLoading: false,
      issueDetail: { loading: false, issue: null, milestone: null, error: null },
      prDetail: { loading: false, pr: null, error: null },
    })
    useInboxStore.setState({
      items: [],
      bookmarkedItems: [],
      counts: { inbox: 0, unread: 0, running: 0, bookmarked: 0, snoozed: 0, archived: 0 },
      bucket: "inbox",
      repoFilter: null,
      agentFilter: null,
      selectedSessionId: null,
      loading: false,
      loaded: false,
      detail: null,
    })
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  test("loads overview, opens 3-tab project view defaulting to sessions, and preserves filters across back navigation", async () => {
    const calls: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString()
      calls.push(url)

      if (url === "/api/work/overview") {
        const res: WorkOverviewResponse = {
          viewCounts: { running: 1, attention: 2, issues: 5, pulls: 3, recent: 9 },
          projects: [
            {
              repoId: "r1",
              repoName: "org/sdk",
              localPath: "/tmp/sdk",
              branch: "main",
              runningCount: 1,
              activeSessionCount: 2,
              openIssueCount: 5,
              openPrCount: 3,
            },
          ],
        }
        return new Response(JSON.stringify(res), { status: 200, headers: { "Content-Type": "application/json" } })
      }

      if (url.startsWith("/api/work/views/recent")) {
        const res: WorkViewResponse = {
          viewId: "recent",
          total: 1,
          items: [
            {
              kind: "session",
              id: "s1",
              repoId: "r1",
              repoName: "org/sdk",
              title: "Fix build pipeline",
              agent: "Coder",
              customAgentId: null,
              customAgentName: null,
              runtimeType: "opencode",
              liveStatus: "busy",
              eventType: "running",
              previewText: "",
              todoDone: 0,
              todoTotal: 0,
              issueId: null,
              completedAt: null,
              updatedAt: 2000,
            },
          ],
        }
        return new Response(JSON.stringify(res), { status: 200, headers: { "Content-Type": "application/json" } })
      }

      if (url.startsWith("/api/work/views/issues")) {
        const res: WorkViewResponse = {
          viewId: "issues",
          total: 1,
          items: [
            {
              kind: "issue",
              id: "r1_42",
              repoId: "r1",
              repoName: "org/sdk",
              number: 42,
              title: "Fix USB detection",
              state: "open",
              labels: [],
              milestoneTitle: null,
              authorLogin: "alice",
              commentCount: 2,
              sessionCount: 1,
              activeAgentName: "codex-sol",
              activeAgentRunning: false,
              updatedAt: 1000,
            },
          ],
        }
        return new Response(JSON.stringify(res), { status: 200, headers: { "Content-Type": "application/json" } })
      }

      if (url === "/api/repos/r1/issues/42") {
        return new Response(
          JSON.stringify({
            issue: {
              id: "r1_42",
              repoId: "r1",
              number: 42,
              title: "Fix USB detection",
              body: "details",
              state: "open",
              commentCount: 2,
              createdAt: 1000,
              updatedAt: 1000,
            },
            milestone: null,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }

      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } })
    }) as typeof fetch

    await useWorkStore.getState().loadOverview()
    expect(useWorkStore.getState().overview?.viewCounts.issues).toBe(5)

    // Clicking a project defaults directly to sessions tab
    await useWorkStore.getState().openProject("r1", "org/sdk")
    expect(useWorkStore.getState().stage).toEqual({
      kind: "project",
      repoId: "r1",
      repoName: "org/sdk",
      tab: "sessions",
    })
    expect(
      calls.some(
        (u) => u.startsWith("/api/work/views/recent") && u.includes("repoId=r1") && u.includes("state=session"),
      ),
    ).toBe(true)

    // Switching to issues tab and filtering preserves filters across detail back-navigation
    await useWorkStore.getState().switchProjectTab("issues")
    await useWorkStore.getState().setViewFilters({ q: "USB" })
    expect(useWorkStore.getState().viewFilters.q).toBe("USB")

    await useWorkStore.getState().openIssueDetail({
      repoId: "r1",
      repoName: "org/sdk",
      issueId: "r1_42",
      issueNumber: 42,
      from: {
        kind: "project",
        label: "sdk · Issues",
        repoId: "r1",
        repoName: "org/sdk",
        tab: "issues",
        filters: { ...useWorkStore.getState().viewFilters },
      },
    })
    expect(useWorkStore.getState().stage.kind).toBe("issue")
    expect(useWorkStore.getState().issueDetail.issue?.number).toBe(42)

    await useWorkStore.getState().goBack()
    expect(useWorkStore.getState().stage).toEqual({
      kind: "project",
      repoId: "r1",
      repoName: "org/sdk",
      tab: "issues",
    })
    expect(useWorkStore.getState().viewFilters.q).toBe("USB")
    expect(calls.some((u) => u.includes("q=USB"))).toBe(true)
  })

  test("openInboxItem opens issue inbox entries in place and marks them read by itemKey", async () => {
    const patchCalls: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString()
      if (init?.method === "PATCH") patchCalls.push(url)
      if (url === "/api/repos/r1/issues/9") {
        return new Response(
          JSON.stringify({
            issue: {
              id: "r1_9",
              repoId: "r1",
              number: 9,
              title: "New comment issue",
              body: "body",
              state: "open",
              commentCount: 1,
              createdAt: 1000,
              updatedAt: 1000,
            },
            milestone: null,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } })
    }) as typeof fetch

    const issueInboxItem: InboxItem = {
      itemKey: "issue:r1_9",
      itemType: "issue",
      sessionId: "",
      repoId: "r1",
      repoName: "org/sdk",
      repoLocalPath: "/tmp/sdk",
      sessionTitle: "#9 New comment issue",
      agent: null,
      customAgentId: null,
      customAgentName: null,
      runtimeType: "",
      issueId: "r1_9",
      issueNumber: 9,
      prId: null,
      prNumber: null,
      entityState: "open",
      triageStatus: "inbox",
      eventType: "issue_comment",
      liveStatus: "idle",
      previewText: "Agent 评论了 #9",
      readAt: null,
      archivedAt: null,
      snoozedUntil: null,
      lastEventAt: 2000,
      linkCount: 0,
      sessionCompletedAt: null,
    }

    useInboxStore.setState({
      items: [issueInboxItem],
      counts: { inbox: 1, unread: 1, running: 0, bookmarked: 0, snoozed: 0, archived: 0 },
    })

    await useWorkStore.getState().openInboxItem(issueInboxItem)
    expect(useWorkStore.getState().stage.kind).toBe("issue")
    expect(useWorkStore.getState().issueDetail.issue?.number).toBe(9)
    expect(useInboxStore.getState().counts.unread).toBe(0)
    expect(patchCalls).toContain("/api/inbox/issue%3Ar1_9")
  })

  test("reorderProjects optimistically updates overview projects and persists to server", async () => {
    const putBodies: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString()
      if (url === "/api/work/projects/order" && init?.method === "PUT" && typeof init.body === "string") {
        putBodies.push(init.body)
      }
      return new Response(JSON.stringify({ ok: true, repoIds: ["r2", "r1"] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    }) as typeof fetch

    useWorkStore.setState({
      overview: {
        viewCounts: { running: 0, attention: 0, issues: 0, pulls: 0, recent: 0 },
        projects: [
          {
            repoId: "r1",
            repoName: "org/a",
            localPath: "/a",
            branch: "main",
            runningCount: 0,
            activeSessionCount: 0,
            openIssueCount: 0,
            openPrCount: 0,
          },
          {
            repoId: "r2",
            repoName: "org/b",
            localPath: "/b",
            branch: "main",
            runningCount: 0,
            activeSessionCount: 0,
            openIssueCount: 0,
            openPrCount: 0,
          },
        ],
      },
    })

    await useWorkStore.getState().reorderProjects(["r2", "r1"])
    expect(useWorkStore.getState().projectOrder).toEqual(["r2", "r1"])
    expect(useWorkStore.getState().overview?.projects.map((p) => p.repoId)).toEqual(["r2", "r1"])
    expect(putBodies).toEqual([JSON.stringify({ repoIds: ["r2", "r1"] })])
  })

  test("applyRepoOrder sorts repos by shared projectOrder and places new repos alphabetically at end", () => {
    const repos = [
      { id: "r1", name: "org/zebra" },
      { id: "r2", name: "org/alpha" },
      { id: "r3", name: "org/beta" },
      { id: "r4", name: "org/gamma" },
    ]
    expect(applyRepoOrder(repos, ["r3", "r1"]).map((r) => r.id)).toEqual(["r3", "r1", "r2", "r4"])
    expect(applyRepoOrder(repos, []).map((r) => r.id)).toEqual(["r1", "r2", "r3", "r4"])
  })
})
