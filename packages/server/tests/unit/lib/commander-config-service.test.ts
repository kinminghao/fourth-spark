import { describe, expect, mock, test } from "bun:test"
import {
  type CommanderConfigRecord,
  type CommanderConfigStore,
  createCommanderConfigService,
  createDefaultCommanderConfig,
  DEFAULT_COMMANDER_CONFIG_ID,
  DEFAULT_FALLBACK_ORDER,
  mergeCommanderConfigUpdate,
  normalizeGovernancePolicy,
  normalizeRepoScope,
  normalizeRoutingPolicy,
} from "../../../src/lib/commander-config-service"
import {
  applyCommanderAssetsDelta,
  type CommanderAssetsSyncStore,
  type SyncCommanderConfigPayload,
} from "../../../src/lib/peers/sync-engine"

describe("commander-config-service pure logic", () => {
  test("creates defaults matching spec", () => {
    const cfg = createDefaultCommanderConfig(DEFAULT_COMMANDER_CONFIG_ID, {
      agentId: "system-commander",
      now: 1_700_000_000_000,
    })

    expect(cfg.id).toBe("system-commander")
    expect(cfg.agentId).toBe("system-commander")
    expect(cfg.repoScope).toEqual({ mode: "all" })
    expect(cfg.routingPolicy).toEqual({
      byRiskLevel: {},
      fallbackOrder: [...DEFAULT_FALLBACK_ORDER],
      maxConcurrencyPerNode: 4,
    })
    expect(cfg.governancePolicy).toEqual({
      defaultMaxRounds: 3,
      requirePlanApprovalForL3: true,
      globalRedlines: [],
    })
  })

  test("normalizes repoScope, routingPolicy, and governancePolicy safely", () => {
    expect(normalizeRepoScope({ mode: "all", repoKeys: ["ignored"] })).toEqual({ mode: "all" })
    expect(
      normalizeRepoScope({
        mode: "include",
        repoKeys: ["github.com/a/b", " github.com/a/b ", ""],
        domains: ["platform"],
      }),
    ).toEqual({
      mode: "include",
      repoKeys: ["github.com/a/b"],
      domains: ["platform"],
    })

    expect(
      normalizeRoutingPolicy({
        byRiskLevel: { L0: "opencode", L3: "  " },
        fallbackOrder: [],
        maxConcurrencyPerNode: 999,
      }),
    ).toEqual({
      byRiskLevel: { L0: "opencode", L3: null },
      fallbackOrder: [...DEFAULT_FALLBACK_ORDER],
      maxConcurrencyPerNode: 64,
    })

    expect(
      normalizeGovernancePolicy({
        defaultMaxRounds: 0,
        requirePlanApprovalForL3: false,
        globalRedlines: ["禁止直接 git push", "禁止直接 git push", "  "],
      }),
    ).toEqual({
      defaultMaxRounds: 1,
      requirePlanApprovalForL3: false,
      globalRedlines: ["禁止直接 git push"],
    })
  })

  test("deep-merges partial updates without losing untouched fields", () => {
    const base = createDefaultCommanderConfig("system-commander", {
      agentId: "system-commander",
      now: 1_700_000_000_000,
    })

    const step1 = mergeCommanderConfigUpdate(
      base,
      {
        routingPolicy: {
          byRiskLevel: { L3: "claude-code", L1: "codex" },
          maxConcurrencyPerNode: 6,
        },
        governancePolicy: {
          globalRedlines: ["生产迁移需人工签字"],
        },
      },
      1_700_000_100_000,
    )

    expect(step1.routingPolicy.byRiskLevel).toEqual({ L3: "claude-code", L1: "codex" })
    expect(step1.routingPolicy.fallbackOrder).toEqual([...DEFAULT_FALLBACK_ORDER])
    expect(step1.routingPolicy.maxConcurrencyPerNode).toBe(6)
    expect(step1.governancePolicy.defaultMaxRounds).toBe(3)
    expect(step1.governancePolicy.requirePlanApprovalForL3).toBe(true)
    expect(step1.governancePolicy.globalRedlines).toEqual(["生产迁移需人工签字"])

    const step2 = mergeCommanderConfigUpdate(
      step1,
      {
        repoScope: { mode: "exclude", domains: ["archive"] },
        routingPolicy: { byRiskLevel: { L2: "antigravity" } },
        updatedByPeerId: "peer-1",
      },
      1_700_000_200_000,
    )

    expect(step2.repoScope).toEqual({ mode: "exclude", domains: ["archive"] })
    expect(step2.routingPolicy.byRiskLevel).toEqual({
      L1: "codex",
      L2: "antigravity",
      L3: "claude-code",
    })
    expect(step2.routingPolicy.maxConcurrencyPerNode).toBe(6)
    expect(step2.updatedByPeerId).toBe("peer-1")
    expect(step2.createdAt).toBe(1_700_000_000_000)
    expect(step2.updatedAt).toBe(1_700_000_200_000)
  })
})

describe("commander-config-service persistence & federation LWW safety", () => {
  test("getCommanderConfig returns in-memory defaults without inserting or triggering sync; updateCommanderConfig persists via upsert", async () => {
    const dbRows = new Map<string, CommanderConfigRecord>()
    const upsertSpy = mock(async (record: CommanderConfigRecord) => {
      dbRows.set(record.id, { ...record })
    })
    const notifySpy = mock(() => {})

    const store: CommanderConfigStore = {
      async findConfig(id) {
        return dbRows.get(id) ?? null
      },
      upsertConfig: upsertSpy,
      async hasAgent(agentId) {
        return agentId === "system-commander"
      },
      async resolveActorPeerId(explicit) {
        return explicit ?? "peer-new"
      },
      notifyChanged: notifySpy,
      now: () => 5_000,
    }

    const svc = createCommanderConfigService(store)

    // Read-only access on a fresh node must NOT write to DB or emit sync notifications
    const initial = await svc.getCommanderConfig()
    expect(initial.id).toBe(DEFAULT_COMMANDER_CONFIG_ID)
    expect(initial.agentId).toBe("system-commander")
    expect(initial.repoScope).toEqual({ mode: "all" })
    expect(initial.routingPolicy.maxConcurrencyPerNode).toBe(4)
    expect(initial.createdAt).toBe(0)
    expect(initial.updatedAt).toBe(0)
    expect(dbRows.size).toBe(0)
    expect(upsertSpy).not.toHaveBeenCalled()
    expect(notifySpy).not.toHaveBeenCalled()

    // Explicit update persists via upsert with real timestamp and triggers asset sync
    const saved = await svc.updateCommanderConfig({
      routingPolicy: { byRiskLevel: { L3: "claude-code" }, maxConcurrencyPerNode: 6 },
      governancePolicy: { globalRedlines: ["禁止直接推送 main"] },
      repoScope: { mode: "include", domains: ["platform"] },
    })
    expect(upsertSpy).toHaveBeenCalledTimes(1)
    expect(notifySpy).toHaveBeenCalledTimes(1)
    expect(dbRows.size).toBe(1)
    expect(saved.createdAt).toBe(5_000)
    expect(saved.updatedAt).toBe(5_000)
    expect(saved.updatedByPeerId).toBe("peer-new")

    // Subsequent read returns the persisted config without writing
    const reloaded = await svc.getCommanderConfig()
    expect(reloaded).toEqual(saved)
    expect(upsertSpy).toHaveBeenCalledTimes(1)
  })

  test("fresh node reading getCommanderConfig before initial federation sync never overwrites older peer's custom config", async () => {
    // Old peer customized its config earlier at t = 1_000
    const oldPeerConfigs = new Map<string, SyncCommanderConfigPayload>([
      [
        DEFAULT_COMMANDER_CONFIG_ID,
        {
          id: DEFAULT_COMMANDER_CONFIG_ID,
          agentId: "system-commander",
          repoScope: { mode: "include", domains: ["platform"] },
          routingPolicy: {
            byRiskLevel: { L1: "codex", L3: "claude-code" },
            fallbackOrder: ["claude-code", "codex", "antigravity", "opencode"],
            maxConcurrencyPerNode: 6,
          },
          governancePolicy: {
            defaultMaxRounds: 5,
            requirePlanApprovalForL3: true,
            globalRedlines: ["禁止跳过测试直接合并"],
          },
          updatedByPeerId: "peer-old",
          createdAt: 1_000,
          updatedAt: 1_000,
        },
      ],
    ])

    // New peer boots at t = 9_999 and performs read-only getCommanderConfig() before syncing
    const newPeerConfigs = new Map<string, SyncCommanderConfigPayload>()
    const newPeerService = createCommanderConfigService({
      async findConfig(id) {
        return newPeerConfigs.get(id) ?? null
      },
      async upsertConfig(record) {
        newPeerConfigs.set(record.id, { ...record })
      },
      async hasAgent(agentId) {
        return agentId === "system-commander"
      },
      async resolveActorPeerId() {
        return "peer-new"
      },
      now: () => 9_999,
    })

    const readBeforeSync = await newPeerService.getCommanderConfig()
    expect(readBeforeSync.repoScope).toEqual({ mode: "all" })
    // Critical invariant: DB table on new peer remains empty after read-only access
    expect(newPeerConfigs.size).toBe(0)

    const makeSyncStore = (configs: Map<string, SyncCommanderConfigPayload>): CommanderAssetsSyncStore => ({
      async getProfile() {
        return null
      },
      async upsertProfile() {},
      async deleteProfile() {},
      async getConfig(id) {
        return configs.get(id) ?? null
      },
      async upsertConfig(cfg) {
        configs.set(cfg.id, { ...cfg })
      },
      async deleteConfig(id) {
        configs.delete(id)
      },
      async hasAgent(agentId) {
        return agentId === "system-commander"
      },
    })

    // 1. New peer pushes its DB rows (empty!) to old peer -> old peer keeps its custom config intact
    const pushToOld = await applyCommanderAssetsDelta({
      store: makeSyncStore(oldPeerConfigs),
      tombstones: new Map(),
      incomingConfigs: Array.from(newPeerConfigs.values()),
      sourcePeerId: "peer-new",
      localPeerId: "peer-old",
    })
    expect(pushToOld.configsApplied).toBe(0)
    expect(oldPeerConfigs.get(DEFAULT_COMMANDER_CONFIG_ID)?.routingPolicy.byRiskLevel.L3).toBe("claude-code")
    expect(oldPeerConfigs.get(DEFAULT_COMMANDER_CONFIG_ID)?.repoScope).toEqual({
      mode: "include",
      domains: ["platform"],
    })

    // 2. New peer pulls old peer's delta -> new peer adopts old peer's custom config
    const pullToNew = await applyCommanderAssetsDelta({
      store: makeSyncStore(newPeerConfigs),
      tombstones: new Map(),
      incomingConfigs: Array.from(oldPeerConfigs.values()),
      sourcePeerId: "peer-old",
      localPeerId: "peer-new",
    })
    expect(pullToNew.configsApplied).toBe(1)

    const readAfterSync = await newPeerService.getCommanderConfig()
    expect(readAfterSync.repoScope).toEqual({ mode: "include", domains: ["platform"] })
    expect(readAfterSync.routingPolicy.byRiskLevel).toEqual({ L1: "codex", L3: "claude-code" })
    expect(readAfterSync.governancePolicy.globalRedlines).toEqual(["禁止跳过测试直接合并"])
  })
})
