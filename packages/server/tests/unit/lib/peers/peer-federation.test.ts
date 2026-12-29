import { describe, expect, test } from "bun:test"
import type { ServerWebSocket } from "bun"
import {
  dedupeDevItemsByGitUrl,
  qualifyRemoteRepoPayload,
  rewriteRemoteRepoUrls,
} from "../../../../src/lib/peers/federation"
import { parseSyncScope } from "../../../../src/lib/peers/identity"
import { constantTimeTokenMatch, shouldBypassLanHttpsRedirect } from "../../../../src/lib/peers/peer-manager"
import { incomingWinsLww, isSyncableSettingKey, mergeMemoryHistory } from "../../../../src/lib/peers/sync-engine"
import {
  DEFAULT_SYNC_SCOPE,
  isQualifiedId,
  normalizePeerUrl,
  PEER_HEADER_FORWARDED,
  parseQualifiedId,
  peerHttpToWsUrl,
  qualifyId,
  stripPeerPrefix,
} from "../../../../src/lib/peers/types"
import { createEventWebSocketHub, type WsClientData } from "../../../../src/routes/events-ws"
import { peerRoutes } from "../../../../src/routes/peers"

describe("peer qualified IDs", () => {
  test("qualifies and parses UUID repo IDs, inbox keys, and task IDs cleanly", () => {
    const peerId = "peer-uuid-1"
    const repoId = "550e8400-e29b-41d4-a716-446655440000"
    const q = qualifyId(peerId, repoId)

    expect(q).toBe("peer~peer-uuid-1~550e8400-e29b-41d4-a716-446655440000")
    expect(isQualifiedId(q)).toBe(true)
    expect(parseQualifiedId(q)).toEqual({ peerId, innerId: repoId })
    expect(stripPeerPrefix(q)).toBe(repoId)

    // Idempotent when already qualified
    expect(qualifyId(peerId, q)).toBe(q)

    // Handles colon-delimited inbox item keys without collisions
    const itemKey = "session:sess_12345"
    const qKey = qualifyId(peerId, itemKey)
    expect(parseQualifiedId(qKey)).toEqual({ peerId, innerId: itemKey })
  })

  test("returns null for local IDs and malformed prefixes", () => {
    expect(parseQualifiedId("550e8400-e29b-41d4-a716-446655440000")).toBeNull()
    expect(parseQualifiedId("peer~")).toBeNull()
    expect(parseQualifiedId("peer~~inner")).toBeNull()
    expect(parseQualifiedId("peer~onlypeer~")).toBeNull()
    expect(parseQualifiedId(undefined)).toBeNull()
    expect(isQualifiedId("local-id")).toBe(false)
    expect(stripPeerPrefix("local-id")).toBe("local-id")
  })
})

describe("peer URL normalization", () => {
  test("normalizes Tailscale IPs, MagicDNS hosts, and converts HTTP to WS", () => {
    expect(normalizePeerUrl("100.64.0.10:3000/")).toBe("http://100.64.0.10:3000")
    expect(normalizePeerUrl("http://mac-studio:3000/api/repos")).toBe("http://mac-studio:3000")
    expect(normalizePeerUrl("https://linux-box.ts.net:3443/")).toBe("https://linux-box.ts.net:3443")

    expect(peerHttpToWsUrl("http://100.64.0.10:3000", "/api/ws")).toBe("ws://100.64.0.10:3000/api/ws")
    expect(peerHttpToWsUrl("https://linux-box:3443", "api/ws")).toBe("wss://linux-box:3443/api/ws")
  })

  test("rejects empty or non-HTTP schemes", () => {
    expect(() => normalizePeerUrl("")).toThrow()
    expect(() => normalizePeerUrl("ftp://100.64.0.1:21")).toThrow()
  })
})

describe("federation helpers", () => {
  test("qualifyRemoteRepoPayload rewrites repo objects and nested session repoId", () => {
    const qRepo = qualifyId("p2", "r1")
    const repoResp = qualifyRemoteRepoPayload(
      { id: "r1", name: "fourth-spark", localPath: "/Users/dev/fourth-spark" },
      "p2",
      "Linux-Box",
      qRepo,
      "r1",
    ) as Record<string, unknown>

    expect(repoResp.id).toBe(qRepo)
    expect(repoResp.remoteRepoId).toBe("r1")
    expect(repoResp.peerId).toBe("p2")
    expect(repoResp.peerName).toBe("Linux-Box")
    expect(repoResp.isLocal).toBe(false)

    const sessions = qualifyRemoteRepoPayload(
      [
        { id: "s1", repoId: "r1", title: "Fix bug" },
        { id: "s2", repoId: "r1", title: "Add tests" },
      ],
      "p2",
      "Linux-Box",
      qRepo,
      "r1",
    ) as Array<Record<string, unknown>>

    expect(sessions).toHaveLength(2)
    expect(sessions[0].repoId).toBe(qRepo)
    expect(sessions[0].peerName).toBe("Linux-Box")
    expect(sessions[1].repoId).toBe(qRepo)
  })

  test("qualifyRemoteRepoPayload recursively rewrites nested items and attachment URLs", () => {
    const qRepo = qualifyId("p2", "r1")
    const paged = qualifyRemoteRepoPayload(
      {
        items: [
          {
            id: "r1_10",
            repoId: "r1",
            body: "See screenshot ![shot](/api/repos/r1/issues/attachments/shot.png) and /api/repos/r1/files/a.ts",
          },
        ],
        total: 1,
      },
      "p2",
      "Linux-Box",
      qRepo,
      "r1",
    ) as { items: Array<Record<string, unknown>>; total: number }

    expect(paged.total).toBe(1)
    expect(paged.items[0].repoId).toBe(qRepo)
    expect(paged.items[0].peerName).toBe("Linux-Box")
    expect(paged.items[0].body).toBe(
      `See screenshot ![shot](/api/repos/${qRepo}/issues/attachments/shot.png) and /api/repos/${qRepo}/files/a.ts`,
    )
    expect(rewriteRemoteRepoUrls("no match here", "r1", qRepo)).toBe("no match here")
  })

  test("dedupeDevItemsByGitUrl merges duplicate issues across peers, preferring local and running agents", () => {
    const repoGitUrlMap = new Map<string, string>([
      ["local-r1", "git@github.com:org/fourth-spark.git"],
      ["peer~p2~remote-r1", "https://github.com/org/fourth-spark"],
      ["peer~p2~remote-r2", "https://github.com/org/other-repo.git"],
    ])

    const deduped = dedupeDevItemsByGitUrl(
      [
        {
          id: "remote-r1_42",
          repoId: "peer~p2~remote-r1",
          repoName: "fourth-spark",
          number: 42,
          updatedAt: 2000,
          sessionCount: 2,
          activeAgent: { id: "ag1", name: "Coder", running: true },
          peerId: "p2",
          peerName: "Linux-Box",
          isLocal: false,
        },
        {
          id: "local-r1_42",
          repoId: "local-r1",
          repoName: "fourth-spark",
          number: 42,
          updatedAt: 1500,
          sessionCount: 1,
          activeAgent: null,
          peerId: "p1",
          peerName: "MacBook",
          isLocal: true,
        },
        {
          id: "remote-r2_7",
          repoId: "peer~p2~remote-r2",
          repoName: "other-repo",
          number: 7,
          updatedAt: 3000,
          sessionCount: 0,
          activeAgent: null,
          peerId: "p2",
          peerName: "Linux-Box",
          isLocal: false,
        },
      ],
      repoGitUrlMap,
    )

    expect(deduped).toHaveLength(2)
    // Sorted by updatedAt desc: #7 (3000) then #42 (1500 from preferred local)
    const issue42 = deduped.find((i) => i.number === 42)!
    expect(issue42.repoId).toBe("local-r1")
    expect(issue42.isLocal).toBe(true)
    expect(issue42.sessionCount).toBe(3)
    expect(issue42.activeAgent?.running).toBe(true)
    expect(issue42.availablePeers).toHaveLength(2)
    expect(issue42.availablePeers?.map((p) => p.peerName)).toEqual(["Linux-Box", "MacBook"])
  })
})

describe("asset sync rules", () => {
  test("isSyncableSettingKey allows general settings and blocks account/machine-local keys", () => {
    expect(isSyncableSettingKey("pinned_models")).toBe(true)
    expect(isSyncableSettingKey("antigravity_command_blacklist")).toBe(true)
    expect(isSyncableSettingKey("quick_inputs")).toBe(true)
    expect(isSyncableSettingKey("smart_ops_max_continuations")).toBe(true)

    // Blocked machine-local and account/credential keys
    expect(isSyncableSettingKey("peer_self_id")).toBe(false)
    expect(isSyncableSettingKey("peer_pair_token")).toBe(false)
    expect(isSyncableSettingKey("sync_agents_md_ts:opencode")).toBe(false)
    expect(isSyncableSettingKey("cloud_master_url")).toBe(false)
    expect(isSyncableSettingKey("worker_id")).toBe(false)
    expect(isSyncableSettingKey("account_active_id")).toBe(false)
    expect(isSyncableSettingKey("auth_token")).toBe(false)
    expect(isSyncableSettingKey("oauth_state")).toBe(false)
    expect(isSyncableSettingKey("lease_state")).toBe(false)
    expect(isSyncableSettingKey("work_project_order")).toBe(false)
  })

  test("incomingWinsLww breaks exact timestamp ties deterministically by peerId", () => {
    expect(incomingWinsLww(200, 100, "a", "z")).toBe(true)
    expect(incomingWinsLww(100, 200, "z", "a")).toBe(false)
    expect(incomingWinsLww(150, 150, "peer-b", "peer-a")).toBe(true)
    expect(incomingWinsLww(150, 150, "peer-a", "peer-b")).toBe(false)
    expect(incomingWinsLww(150, 150, "peer-a", "peer-a")).toBe(false)
  })

  test("mergeMemoryHistory deduplicates entries and sorts chronologically", () => {
    const merged = mergeMemoryHistory(
      [
        { content: "v2", importance: 0.7, category: "decision", action: "update", ts: 200 },
        { content: "v1", importance: 0.5, category: "decision", action: "create", ts: 100 },
      ],
      [
        { content: "v1", importance: 0.5, category: "decision", action: "create", ts: 100 },
        { content: "v3", importance: 0.9, category: "decision", action: "reinforce", ts: 300 },
      ],
    )
    expect(merged.map((m) => m.content)).toEqual(["v1", "v2", "v3"])
  })

  test("parseSyncScope defaults all scopes including gitHosts to true", () => {
    expect(parseSyncScope(null)).toEqual(DEFAULT_SYNC_SCOPE)
    expect(DEFAULT_SYNC_SCOPE.gitHosts).toBe(true)
    expect(parseSyncScope("invalid json")).toEqual(DEFAULT_SYNC_SCOPE)
    expect(parseSyncScope(JSON.stringify({ gitHosts: false, settings: false }))).toEqual({
      ...DEFAULT_SYNC_SCOPE,
      gitHosts: false,
      settings: false,
    })
  })
})

describe("peer security & WebSocket bridging", () => {
  test("constantTimeTokenMatch validates exact tokens safely", () => {
    expect(constantTimeTokenMatch("abc123", "abc123")).toBe(true)
    expect(constantTimeTokenMatch("abc123", "abc124")).toBe(false)
    expect(constantTimeTokenMatch("abc123", "abc12")).toBe(false)
    expect(constantTimeTokenMatch("", "abc")).toBe(false)
  })

  test("shouldBypassLanHttpsRedirect skips HTTP->HTTPS redirect for peer calls but keeps browser redirect", () => {
    const handshakeUrl = new URL("http://100.64.0.67:3000/api/peers/handshake")
    expect(shouldBypassLanHttpsRedirect(new Request(handshakeUrl, { method: "POST" }), handshakeUrl)).toBe(true)

    const forwardedUrl = new URL("http://100.64.0.67:3000/api/repos")
    expect(
      shouldBypassLanHttpsRedirect(
        new Request(forwardedUrl, { headers: { [PEER_HEADER_FORWARDED]: "1" } }),
        forwardedUrl,
      ),
    ).toBe(true)

    const peerWsUrl = new URL("http://100.64.0.67:3000/api/ws?peerId=p1&token=t1")
    expect(shouldBypassLanHttpsRedirect(new Request(peerWsUrl), peerWsUrl)).toBe(true)

    // Normal browser page visit on LAN/Tailscale IP should still redirect to HTTPS
    const browserUrl = new URL("http://100.64.0.67:3000/inbox")
    expect(shouldBypassLanHttpsRedirect(new Request(browserUrl), browserUrl)).toBe(false)
  })

  test("peerRoutes rejects multi-hop forwarded proxy requests with 403", async () => {
    const req = new Request("http://localhost/p2/proxy/api/fs/browse", {
      method: "POST",
      headers: { [PEER_HEADER_FORWARDED]: "1" },
    })
    const res = await peerRoutes.fetch(req)
    expect(res.status).toBe(403)
  })

  test("eventWsHub bridges peers, remote inbox, and remote session streams cleanly", () => {
    const sent: Array<Record<string, unknown>> = []
    let emitPeerChange: ((evt: { type: "peers.changed"; reason: string; ts: number }) => void) | null = null
    let emitRemoteInbox:
      | ((evt: { peerId: string; peerName: string; event: string; data: Record<string, unknown> }) => void)
      | null = null
    const remoteStreamCalls: Array<{ peerId: string; spec: unknown }> = []

    const hub = createEventWebSocketHub({
      subscribeInbox: () => () => {},
      subscribeRemoteInbox: (listener) => {
        emitRemoteInbox = listener
        return () => {
          emitRemoteInbox = null
        }
      },
      subscribePeers: (listener) => {
        emitPeerChange = listener
        return () => {
          emitPeerChange = null
        }
      },
      subscribeRemoteStream: (peerId, spec, handlers) => {
        remoteStreamCalls.push({ peerId, spec })
        if (spec.kind === "session" && spec.sessionId === "offline-sess") {
          handlers.onError?.("目标设备当前离线", true)
        } else {
          handlers.onOpen?.()
          handlers.onEvent("session.status", { sessionID: "s1", status: { type: "busy" } })
        }
        return () => {}
      },
      listRepoClients: () => [],
      getSessionClient: async () => null,
      resolveSessionDirectory: async () => null,
      syncEvent: async () => {},
      heartbeatMs: 60_000,
    })

    const fakeWs = {
      readyState: 1,
      data: { subscriptions: new Map(), heartbeat: null, closed: false },
      send(raw: string) {
        sent.push(JSON.parse(raw) as Record<string, unknown>)
      },
      close() {},
    } as unknown as ServerWebSocket<WsClientData>

    hub.websocketHandler.open?.(fakeWs)
    hub.websocketHandler.message(fakeWs, JSON.stringify({ type: "subscribe", key: "peers", kind: "peers" }))
    hub.websocketHandler.message(fakeWs, JSON.stringify({ type: "subscribe", key: "inbox", kind: "inbox" }))
    hub.websocketHandler.message(
      fakeWs,
      JSON.stringify({ type: "subscribe", key: "s-online", kind: "session", repoId: "peer~p2~r1", sessionId: "s1" }),
    )
    hub.websocketHandler.message(
      fakeWs,
      JSON.stringify({
        type: "subscribe",
        key: "s-offline",
        kind: "session",
        repoId: "peer~p2~r1",
        sessionId: "offline-sess",
      }),
    )

    emitPeerChange?.({ type: "peers.changed", reason: "peer_online", ts: 123 })
    emitRemoteInbox?.({
      peerId: "p2",
      peerName: "Linux-Box",
      event: "inbox.changed",
      data: { repoId: "peer~p2~r1", itemKey: "peer~p2~session:s1" },
    })

    expect(remoteStreamCalls).toHaveLength(2)
    expect(remoteStreamCalls[0]).toEqual({ peerId: "p2", spec: { kind: "session", repoId: "r1", sessionId: "s1" } })
    expect(sent.some((m) => m.type === "event" && m.key === "peers" && m.event === "peers.changed")).toBe(true)
    expect(sent.some((m) => m.type === "event" && m.key === "inbox" && m.event === "inbox.changed")).toBe(true)
    expect(sent.some((m) => m.type === "event" && m.key === "s-online" && m.event === "session.status")).toBe(true)
    expect(
      sent.some((m) => m.type === "channel_error" && m.key === "s-offline" && m.error === "目标设备当前离线"),
    ).toBe(true)

    hub.closeAll()
  })
})
