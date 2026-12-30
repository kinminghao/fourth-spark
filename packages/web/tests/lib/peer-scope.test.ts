import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { getActivePeerScope, type InboxItem, setActivePeerScope } from "../../src/lib/api-client"
import { channelKey } from "../../src/lib/event-transport"
import { useInboxStore } from "../../src/stores/inbox-store"

describe("web peer scope & event channel keys", () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    setActivePeerScope("all")
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  test("persists active peer scope", () => {
    expect(getActivePeerScope()).toBe("all")
    setActivePeerScope("local")
    expect(getActivePeerScope()).toBe("local")
    setActivePeerScope("peer-123")
    expect(getActivePeerScope()).toBe("peer-123")
    setActivePeerScope("")
    expect(getActivePeerScope()).toBe("all")
  })

  test("generates distinct event channel keys for peers and qualified remote repos", () => {
    expect(channelKey({ kind: "peers" })).toBe("peers")
    expect(channelKey({ kind: "repo", repoId: "peer~p2~r1" })).toBe("repo:peer~p2~r1")
    expect(channelKey({ kind: "session", repoId: "peer~p2~r1", sessionId: "s1" })).toBe("session:peer~p2~r1:s1")
  })

  test("inbox-store routes remote session archive/read actions using qualified itemKey", async () => {
    const patchUrls: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString()
      if (init?.method === "PATCH") {
        patchUrls.push(url)
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      return new Response(
        JSON.stringify({
          items: [],
          counts: { inbox: 0, unread: 0, running: 0, bookmarked: 0, snoozed: 0, archived: 0 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    }) as typeof fetch

    const remoteItem: InboxItem = {
      itemKey: "peer~p2~session:sess_remote_1",
      itemType: "session",
      sessionId: "sess_remote_1",
      repoId: "peer~p2~repo_remote_1",
      repoName: "fourth-spark",
      peerId: "p2",
      peerName: "Linux-Box",
      isLocal: false,
      repoLocalPath: "/srv/fourth-spark",
      sessionTitle: "Remote task",
      agent: "build",
      customAgentId: null,
      customAgentName: null,
      runtimeType: "opencode",
      issueId: null,
      triageStatus: "inbox",
      eventType: "completed",
      liveStatus: "idle",
      previewText: "Done",
      readAt: null,
      archivedAt: null,
      snoozedUntil: null,
      lastEventAt: Date.now(),
      linkCount: 0,
      sessionCompletedAt: null,
    }

    useInboxStore.setState({ items: [remoteItem], bucket: "inbox", selectedSessionId: "sess_remote_1" })
    await useInboxStore.getState().performAction("sess_remote_1", "archive")

    expect(patchUrls).toEqual(["/api/inbox/peer~p2~session%3Asess_remote_1"])

    // Undo after removal from current bucket still routes via cached qualified key
    await useInboxStore.getState().performAction("sess_remote_1", "unarchive")
    expect(patchUrls).toEqual([
      "/api/inbox/peer~p2~session%3Asess_remote_1",
      "/api/inbox/peer~p2~session%3Asess_remote_1",
    ])
  })
})
