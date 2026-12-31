import { describe, expect, mock, test } from "bun:test"
import { RUNTIME_INFO } from "../../../src/core/runtime-capabilities"
import type { RuntimeCatalogResponse } from "../../../src/core/runtime-discovery"
import { createDefaultCommanderConfig, mergeCommanderConfigUpdate } from "../../../src/lib/commander-config-service"
import type { RefreshJobSnapshot } from "../../../src/lib/commander-profile-explorer"
import type {
  CommanderRepoProfileRecord,
  CommanderRepoProfileView,
} from "../../../src/lib/commander-repo-profile-service"
import { CommanderError } from "../../../src/lib/commander-service"
import type { ClusterNodeInfo } from "../../../src/lib/delegation-service"
import type { PeerRow } from "../../../src/lib/peers/peer-manager"
import { DEFAULT_SYNC_SCOPE, type PeerInfo, type PeerSelfInfo } from "../../../src/lib/peers/types"
import { RuntimeHealthTracker } from "../../../src/lib/runtime-health"
import {
  type CommanderNodeSummary,
  createCommanderRoutes,
  sortCommanderSessionRows,
} from "../../../src/routes/commander"

function makeSampleProfile(overrides: Partial<CommanderRepoProfileView> = {}): CommanderRepoProfileView {
  return {
    repoKey: "github.com/kinminghao/fourth-spark",
    displayName: "fourth-spark",
    gitUrl: "https://github.com/kinminghao/fourth-spark.git",
    domainGroup: "platform",
    summaryOneLiner: "Multi-agent control plane",
    structuredData: null,
    profileMarkdown: null,
    humanNotes: "Human notes",
    pinnedFields: ["domainGroup"],
    status: "ready",
    analyzedCommitSha: "abc123",
    analyzedBranch: "main",
    analyzedPeerId: "peer-local",
    analyzedAt: 1_700_000_000_000,
    lastDelegationId: null,
    lastError: null,
    updatedByPeerId: "peer-local",
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    persisted: true,
    instances: [],
    ...overrides,
  }
}

describe("commander config & profile routes", () => {
  test("GET /config and PUT /config validate and update config", async () => {
    let stored = createDefaultCommanderConfig("system-commander", {
      agentId: "system-commander",
      now: 1_700_000_000_000,
    })

    const app = createCommanderRoutes({
      getCommanderConfig: mock(async () => stored),
      updateCommanderConfig: mock(async (patch) => {
        stored = mergeCommanderConfigUpdate(stored, patch, 1_700_000_100_000)
        return stored
      }),
    })

    const getRes = await app.request("/config")
    expect(getRes.status).toBe(200)
    const initial = (await getRes.json()) as typeof stored
    expect(initial.repoScope.mode).toBe("all")
    expect(initial.governancePolicy.defaultMaxRounds).toBe(3)

    const putRes = await app.request("/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        routingPolicy: {
          byRiskLevel: { L3: "claude-code" },
          maxConcurrencyPerNode: 8,
        },
        governancePolicy: {
          defaultMaxRounds: 5,
          requirePlanApprovalForL3: true,
          globalRedlines: ["禁止直接操作生产库"],
        },
      }),
    })
    expect(putRes.status).toBe(200)
    const updated = (await putRes.json()) as typeof stored
    expect(updated.routingPolicy.byRiskLevel.L3).toBe("claude-code")
    expect(updated.routingPolicy.maxConcurrencyPerNode).toBe(8)
    expect(updated.governancePolicy.defaultMaxRounds).toBe(5)
    expect(updated.governancePolicy.globalRedlines).toEqual(["禁止直接操作生产库"])

    // Invalid payload rejected by Zod
    const badRes = await app.request("/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        routingPolicy: { maxConcurrencyPerNode: 0 },
      }),
    })
    expect(badRes.status).toBe(400)
  })

  test("GET /profiles forwards query filters and returns items + total", async () => {
    const sample = makeSampleProfile()
    const listSpy = mock(async () => [sample])
    const app = createCommanderRoutes({ listRepoProfiles: listSpy })

    const res = await app.request("/profiles?query=spark&domain=platform&envTag=macos&peer=local&status=ready")
    expect(res.status).toBe(200)
    const body = (await res.json()) as { items: CommanderRepoProfileView[]; total: number }
    expect(body.total).toBe(1)
    expect(body.items[0].repoKey).toBe(sample.repoKey)
    expect(listSpy).toHaveBeenCalledWith({
      query: "spark",
      domain: "platform",
      envTag: "macos",
      peer: "local",
      status: "ready",
    })
  })

  test("GET / PATCH / DELETE /profiles/:repoKey decode URL-encoded repoKey with slashes", async () => {
    const sample = makeSampleProfile()
    const getSpy = mock(async (key: string) => (key === sample.repoKey ? sample : null))
    const patchSpy = mock(
      async (
        key: string,
        patch: { humanNotes?: string; pinnedFields?: string[] },
      ): Promise<CommanderRepoProfileRecord> => ({
        ...sample,
        repoKey: key,
        humanNotes: patch.humanNotes ?? sample.humanNotes,
        pinnedFields: patch.pinnedFields ?? sample.pinnedFields,
        createdAt: sample.createdAt ?? 1,
        updatedAt: 1_700_000_200_000,
      }),
    )
    const deleteSpy = mock(async (key: string) => ({ deleted: key === sample.repoKey, repoKey: key }))

    const app = createCommanderRoutes({
      getRepoProfile: getSpy,
      updateHumanProfile: patchSpy,
      deleteRepoProfile: deleteSpy,
    })

    const encodedKey = encodeURIComponent(sample.repoKey)

    const getRes = await app.request(`/profiles/${encodedKey}`)
    expect(getRes.status).toBe(200)
    expect(getSpy).toHaveBeenCalledWith(sample.repoKey)

    const notFoundRes = await app.request("/profiles/github.com%2Fmissing%2Frepo")
    expect(notFoundRes.status).toBe(404)

    const patchRes = await app.request(`/profiles/${encodedKey}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        humanNotes: "更新后的人工说明",
        pinnedFields: ["domainGroup", "summaryOneLiner"],
      }),
    })
    expect(patchRes.status).toBe(200)
    const patched = (await patchRes.json()) as CommanderRepoProfileRecord
    expect(patched.repoKey).toBe(sample.repoKey)
    expect(patched.humanNotes).toBe("更新后的人工说明")
    expect(patched.pinnedFields).toEqual(["domainGroup", "summaryOneLiner"])

    const delRes = await app.request(`/profiles/${encodedKey}`, { method: "DELETE" })
    expect(delRes.status).toBe(200)
    const delBody = (await delRes.json()) as { ok: boolean; deleted: boolean; repoKey: string }
    expect(delBody).toEqual({ ok: true, deleted: true, repoKey: sample.repoKey })

    const delMissingRes = await app.request("/profiles/github.com%2Fmissing%2Frepo", { method: "DELETE" })
    expect(delMissingRes.status).toBe(404)
  })

  test("GET / PATCH / DELETE /profiles/:repoKey decode URL-encoded repoKey exactly once without double-decoding", async () => {
    const literalPercentKey = "github.com/org/repo%20name"
    const sample = makeSampleProfile({ repoKey: literalPercentKey, displayName: "repo%20name" })
    const receivedKeys: string[] = []

    const app = createCommanderRoutes({
      getRepoProfile: mock(async (key: string) => {
        receivedKeys.push(`GET:${key}`)
        return key === literalPercentKey ? sample : null
      }),
      updateHumanProfile: mock(async (key: string, patch) => {
        receivedKeys.push(`PATCH:${key}`)
        return {
          ...sample,
          repoKey: key,
          humanNotes: patch.humanNotes ?? sample.humanNotes,
          createdAt: sample.createdAt ?? 1,
          updatedAt: 1_700_000_300_000,
        }
      }),
      deleteRepoProfile: mock(async (key: string) => {
        receivedKeys.push(`DELETE:${key}`)
        return { deleted: key === literalPercentKey, repoKey: key }
      }),
    })

    const encodedOnce = encodeURIComponent(literalPercentKey)
    expect(encodedOnce).toBe("github.com%2Forg%2Frepo%2520name")

    const getRes = await app.request(`/profiles/${encodedOnce}`)
    expect(getRes.status).toBe(200)

    const patchRes = await app.request(`/profiles/${encodedOnce}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ humanNotes: "keep literal percent" }),
    })
    expect(patchRes.status).toBe(200)

    const delRes = await app.request(`/profiles/${encodedOnce}`, { method: "DELETE" })
    expect(delRes.status).toBe(200)

    expect(receivedKeys).toEqual([
      `GET:${literalPercentKey}`,
      `PATCH:${literalPercentKey}`,
      `DELETE:${literalPercentKey}`,
    ])
  })

  test("POST /profiles/import validates batch items and propagates CommanderError status", async () => {
    const importSpy = mock(async (items: Array<{ repoKey?: string }>) => ({
      imported: items.length,
      created: items.length,
      updated: 0,
      items: [],
    }))

    const app = createCommanderRoutes({ importRepoProfiles: importSpy })

    const okRes = await app.request("/profiles/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        items: [
          {
            gitUrl: "https://github.com/org/repo-a.git",
            domainGroup: "core",
            summaryOneLiner: "Repo A",
          },
        ],
      }),
    })
    expect(okRes.status).toBe(200)
    const okBody = (await okRes.json()) as { imported: number }
    expect(okBody.imported).toBe(1)

    // Empty items rejected
    const emptyRes = await app.request("/profiles/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items: [] }),
    })
    expect(emptyRes.status).toBe(400)

    // Item missing repoKey/gitUrl/repoId rejected
    const missingKeyRes = await app.request("/profiles/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items: [{ displayName: "orphan" }] }),
    })
    expect(missingKeyRes.status).toBe(400)

    // CommanderError maps to custom status
    const errApp = createCommanderRoutes({
      updateCommanderConfig: mock(async () => {
        throw new CommanderError("Agent not found", 404)
      }),
    })
    const errRes = await errApp.request("/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agentId: "missing-agent" }),
    })
    expect(errRes.status).toBe(404)
  })

  test("POST /profiles/refresh and GET /profiles/refresh-jobs(/:jobId) start and inspect async refresh jobs", async () => {
    const sampleJob: RefreshJobSnapshot = {
      id: "profjob_abc123",
      mode: "missing",
      status: "running",
      total: 2,
      completed: 0,
      succeeded: 0,
      failed: 0,
      skipped: 0,
      items: [
        {
          repoKey: "github.com/org/repo-a",
          displayName: "repo-a",
          targetPeerId: "peer-local",
          targetPeerName: "MacBook-Pro",
          targetRepoId: "r-a",
          status: "queued",
          delegationId: null,
          error: null,
          startedAt: null,
          finishedAt: null,
        },
      ],
      startedAt: 1_700_000_000_000,
      finishedAt: null,
    }

    const startSpy = mock(async (input?: { mode?: string; repo?: string; force?: boolean }) => {
      if (input?.mode === "single" && input.repo === "unknown-repo") {
        throw new CommanderError("未找到目标仓库 (unknown-repo)", 404)
      }
      return {
        ...sampleJob,
        mode: (input?.mode as RefreshJobSnapshot["mode"]) ?? "missing",
      }
    })
    const listJobsSpy = mock(() => [sampleJob])
    const getJobSpy = mock((jobId: string) => (jobId === sampleJob.id ? sampleJob : null))
    const getProfileSpy = mock(async () => null)

    const app = createCommanderRoutes({
      getRepoProfile: getProfileSpy,
      profileExplorer: {
        startRefresh: startSpy,
        listRefreshJobs: listJobsSpy,
        getRefreshJob: getJobSpy,
      },
    })

    // Valid POST with JSON payload returns 202
    const postRes = await app.request("/profiles/refresh", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "stale", force: true }),
    })
    expect(postRes.status).toBe(202)
    const created = (await postRes.json()) as RefreshJobSnapshot
    expect(created.id).toBe("profjob_abc123")
    expect(created.mode).toBe("stale")
    expect(startSpy).toHaveBeenCalledWith({ mode: "stale", force: true })

    // Empty body POST defaults cleanly and returns 202
    const emptyBodyRes = await app.request("/profiles/refresh", { method: "POST" })
    expect(emptyBodyRes.status).toBe(202)
    expect(startSpy).toHaveBeenCalledWith({})

    // Invalid mode rejected with 400
    const badModeRes = await app.request("/profiles/refresh", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "invalid-mode" }),
    })
    expect(badModeRes.status).toBe(400)

    // mode: "single" with unknown repo returns 404
    const notFoundSingleRes = await app.request("/profiles/refresh", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "single", repo: "unknown-repo" }),
    })
    expect(notFoundSingleRes.status).toBe(404)

    // GET /profiles/refresh-jobs must NOT be shadowed by GET /profiles/:repoKey
    const listRes = await app.request("/profiles/refresh-jobs")
    expect(listRes.status).toBe(200)
    const listBody = (await listRes.json()) as { items: RefreshJobSnapshot[]; total: number }
    expect(listBody.total).toBe(1)
    expect(listBody.items[0].id).toBe("profjob_abc123")
    expect(getProfileSpy).not.toHaveBeenCalled()

    // GET /profiles/refresh-jobs/:jobId returns job or 404
    const getRes = await app.request("/profiles/refresh-jobs/profjob_abc123")
    expect(getRes.status).toBe(200)
    const got = (await getRes.json()) as RefreshJobSnapshot
    expect(got.id).toBe("profjob_abc123")

    const missingJobRes = await app.request("/profiles/refresh-jobs/profjob_missing")
    expect(missingJobRes.status).toBe(404)
  })

  test("sortCommanderSessionRows prioritizes pinned sessions before updated timestamps", () => {
    const sorted = sortCommanderSessionRows([
      { id: "old-pinned", pinnedAt: 100, timeUpdated: 1000, timeCreated: 500 },
      { id: "latest-normal", pinnedAt: null, timeUpdated: 9000, timeCreated: 8000 },
      { id: "new-pinned", pinnedAt: 500, timeUpdated: 2000, timeCreated: 1000 },
      { id: "older-normal", pinnedAt: null, timeUpdated: 3000, timeCreated: 2000 },
    ])
    expect(sorted.map((s) => s.id)).toEqual(["new-pinned", "old-pinned", "latest-normal", "older-normal"])
  })
})

describe("commander node diagnostic routes", () => {
  function makeCatalog(installedIds: string[]): RuntimeCatalogResponse {
    const set = new Set(installedIds)
    return {
      runtimes: RUNTIME_INFO.map((info) => ({
        ...info,
        installed: set.has(info.id),
        version: set.has(info.id) ? "2.0.0" : undefined,
        versionSupported: set.has(info.id),
        enabled: set.has(info.id),
        userDisabled: false,
        available: set.has(info.id),
      })),
      defaultRuntime: installedIds[0] ?? null,
      preferredDefaultRuntime: null,
    }
  }

  function makeSelf(overrides: Partial<PeerSelfInfo> = {}): PeerSelfInfo {
    return {
      peerId: "peer-local",
      peerName: "MacBook-Pro",
      hostname: "mbp",
      platform: "darwin",
      version: "0.19.4",
      pairToken: "tok",
      advertisedUrl: "http://127.0.0.1:3000",
      detectedUrls: [],
      runtimes: ["antigravity", "claude-code"],
      tags: ["macos"],
      description: "Main dev box",
      syncScope: { ...DEFAULT_SYNC_SCOPE },
      ...overrides,
    }
  }

  test("GET /nodes returns full cluster diagnostic fields including runtimeHealth", async () => {
    const tracker = new RuntimeHealthTracker({ now: () => 1_700_000_000_000 })
    const localHealth = tracker.buildLocalRuntimeHealth(makeCatalog(["antigravity", "claude-code"]))
    const nodes: ClusterNodeInfo[] = [
      {
        peerId: "peer-local",
        peerName: "MacBook-Pro",
        isLocal: true,
        status: "online",
        platform: "darwin",
        hostname: "mbp",
        runtimes: ["antigravity", "claude-code"],
        runtimeHealth: localHealth,
        tags: ["macos"],
        description: "Main dev box",
        latencyMs: 0,
        runningCount: 1,
        repoCount: 3,
        repos: [],
      },
    ]

    const app = createCommanderRoutes({
      listClusterNodes: mock(async () => nodes),
    })

    const res = await app.request("/nodes")
    expect(res.status).toBe(200)
    const body = (await res.json()) as { nodes: CommanderNodeSummary[] }
    expect(body.nodes).toHaveLength(1)
    expect(body.nodes[0]).toEqual({
      peerId: "peer-local",
      peerName: "MacBook-Pro",
      isLocal: true,
      platform: "darwin",
      tags: ["macos"],
      description: "Main dev box",
      runningCount: 1,
      repoCount: 3,
      latencyMs: 0,
      runtimes: ["antigravity", "claude-code"],
      runtimeHealth: localHealth,
    })
  })

  test("POST /nodes/:peerId/probe resets passive circuit breaker and refreshes local or remote node", async () => {
    let now = 1_700_000_000_000
    const tracker = new RuntimeHealthTracker({ now: () => now })
    tracker.recordFailure("local", "claude-code", "Your subscription has ended")
    tracker.recordFailure("peer-remote", "codex", "Invalid API key")

    const refreshCatalogSpy = mock(async () => makeCatalog(["antigravity", "claude-code"]))
    const refreshDeepHealthSpy = mock(async () => ({}))
    const remotePeerRow: PeerRow = {
      id: "peer-remote",
      name: "GPU-Box",
      url: "http://100.64.0.2:3000",
      authToken: "secret",
      enabled: 1,
      capabilities: {
        runtimes: ["codex"],
        platform: "linux",
        tags: ["gpu"],
        description: "GPU server",
      },
      lastSeenAt: now,
      lastSyncAt: null,
      createdAt: now,
      updatedAt: now,
    }
    const pingPeerSpy = mock(async () => true)
    const toPeerInfo = (row: PeerRow): PeerInfo => ({
      id: row.id,
      name: row.name,
      url: row.url,
      enabled: row.enabled === 1,
      status: "online",
      latencyMs: 9,
      repoCount: 2,
      runningCount: 0,
      capabilities: row.capabilities,
      lastSeenAt: row.lastSeenAt,
      lastSyncAt: row.lastSyncAt,
      lastError: null,
      lastSyncError: null,
      lastSyncSummary: null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    })

    const app = createCommanderRoutes({
      getLocalPeerIdentity: mock(async () => makeSelf()),
      refreshLocalRuntimeCatalog: refreshCatalogSpy,
      refreshLocalDeepHealth: refreshDeepHealthSpy,
      resetNodeHealth: (peerId, rt) => tracker.resetNodeHealth(peerId, rt),
      buildLocalRuntimeHealth: (cat, peerId) => tracker.buildLocalRuntimeHealth(cat, peerId),
      resolveNodeRuntimeHealth: (node) => tracker.resolveNodeRuntimeHealth(node),
      listClusterNodes: mock(async () => []),
      getPeerRow: mock(async (id: string) => (id === "peer-remote" ? remotePeerRow : null)),
      pingPeer: pingPeerSpy,
      toPeerInfo,
    })

    // Local probe resets breaker and refreshes catalog + deep health
    const localRes = await app.request("/nodes/peer-local/probe", { method: "POST" })
    expect(localRes.status).toBe(200)
    expect(refreshCatalogSpy).toHaveBeenCalledTimes(1)
    expect(refreshDeepHealthSpy).toHaveBeenCalledTimes(1)
    const localBody = (await localRes.json()) as { ok: boolean; node: CommanderNodeSummary }
    expect(localBody.ok).toBe(true)
    expect(localBody.node.runtimeHealth["claude-code"].health).toBe("healthy")
    expect(localBody.node.runtimeHealth.opencode.health).toBe("unavailable")

    // Remote probe resets breaker and pings peer with refresh=true
    now += 1_000
    const remoteRes = await app.request("/nodes/peer-remote/probe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runtimeType: "codex" }),
    })
    expect(remoteRes.status).toBe(200)
    expect(pingPeerSpy).toHaveBeenCalledTimes(1)
    expect(pingPeerSpy).toHaveBeenCalledWith(remotePeerRow, { refresh: true, runtimeType: "codex" })
    const remoteBody = (await remoteRes.json()) as { ok: boolean; online: boolean; node: CommanderNodeSummary }
    expect(remoteBody.ok).toBe(true)
    expect(remoteBody.online).toBe(true)
    expect(remoteBody.node.peerId).toBe("peer-remote")
    expect(remoteBody.node.runtimeHealth.codex.health).toBe("healthy")

    // Unknown peer returns 404
    const missingRes = await app.request("/nodes/peer-unknown/probe", { method: "POST" })
    expect(missingRes.status).toBe(404)
  })

  test("PATCH /nodes/:peerId updates local tags and description and rejects remote peers", async () => {
    let self = makeSelf()
    const broadcastSpy = mock(() => {})

    const app = createCommanderRoutes({
      getLocalPeerIdentity: mock(async () => self),
      updateLocalPeerIdentity: mock(async (patch) => {
        self = {
          ...self,
          tags: patch.tags ?? self.tags,
          description: patch.description ?? self.description,
        }
        return self
      }),
      broadcastPeerChange: broadcastSpy,
      listClusterNodes: mock(async () => []),
      getPeerRow: mock(async (id: string) =>
        id === "peer-remote"
          ? {
              id: "peer-remote",
              name: "Remote",
              url: "http://100.64.0.2:3000",
              authToken: "t",
              enabled: 1,
              capabilities: null,
              lastSeenAt: null,
              lastSyncAt: null,
              createdAt: 1,
              updatedAt: 1,
            }
          : null,
      ),
    })

    const patchRes = await app.request("/nodes/local", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tags: ["macos", "ios-build"],
        description: "主力开发机",
      }),
    })
    expect(patchRes.status).toBe(200)
    const updated = (await patchRes.json()) as CommanderNodeSummary
    expect(updated.tags).toEqual(["macos", "ios-build"])
    expect(updated.description).toBe("主力开发机")
    expect(broadcastSpy).toHaveBeenCalledWith("self_updated")

    const remotePatchRes = await app.request("/nodes/peer-remote", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tags: ["gpu"] }),
    })
    expect(remotePatchRes.status).toBe(400)

    const missingPatchRes = await app.request("/nodes/peer-missing", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tags: ["gpu"] }),
    })
    expect(missingPatchRes.status).toBe(404)
  })
})
