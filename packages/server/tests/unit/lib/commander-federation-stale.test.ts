import { describe, expect, mock, test } from "bun:test"
import { CommanderError } from "../../../src/lib/commander-service"
import {
  checkLocalRepoProfilesStaleness,
  evaluateProfileStaleness,
  isStructuralManifestFile,
  STRUCTURAL_MANIFEST_FILES,
} from "../../../src/lib/commander-stale-detector"
import { parseSyncScope } from "../../../src/lib/peers/identity"
import {
  applyCommanderAssetsDelta,
  type CommanderAssetsSyncStore,
  filterSyncTombstonesByScope,
  isTombstoneAllowedByScope,
  type SyncCommanderConfigPayload,
  type SyncCommanderRepoProfilePayload,
  shouldApplyCommanderProfileSync,
} from "../../../src/lib/peers/sync-engine"
import { DEFAULT_SYNC_SCOPE } from "../../../src/lib/peers/types"
import { createCommanderRoutes } from "../../../src/routes/commander"

function makeInMemoryCommanderStore(options?: {
  profiles?: SyncCommanderRepoProfilePayload[]
  configs?: SyncCommanderConfigPayload[]
  agentIds?: string[]
}) {
  const profiles = new Map<string, SyncCommanderRepoProfilePayload>(
    (options?.profiles ?? []).map((p) => [p.repoKey, { ...p }]),
  )
  const configs = new Map<string, SyncCommanderConfigPayload>((options?.configs ?? []).map((c) => [c.id, { ...c }]))
  const agentIds = new Set<string>(options?.agentIds ?? ["system-commander"])

  const store: CommanderAssetsSyncStore = {
    async getProfile(repoKey) {
      return profiles.get(repoKey) ?? null
    },
    async upsertProfile(profile) {
      profiles.set(profile.repoKey, { ...profile })
    },
    async deleteProfile(repoKey) {
      profiles.delete(repoKey)
    },
    async getConfig(id) {
      return configs.get(id) ?? null
    },
    async upsertConfig(config) {
      configs.set(config.id, { ...config })
    },
    async deleteConfig(id) {
      configs.delete(id)
    },
    async hasAgent(agentId) {
      return agentIds.has(agentId)
    },
  }

  return { store, profiles, configs, agentIds }
}

function makeSyncProfile(overrides: Partial<SyncCommanderRepoProfilePayload> = {}): SyncCommanderRepoProfilePayload {
  return {
    repoKey: "github.com/org/fourth-spark",
    displayName: "fourth-spark",
    gitUrl: "https://github.com/org/fourth-spark.git",
    domainGroup: "platform",
    summaryOneLiner: "Multi-agent control plane",
    structuredData: null,
    profileMarkdown: "# fourth-spark",
    humanNotes: "",
    pinnedFields: [],
    status: "ready",
    analyzedCommitSha: "aaaa1111bbbb2222",
    analyzedBranch: "main",
    analyzedPeerId: "peer-a",
    analyzedAt: 1_000,
    lastDelegationId: null,
    lastError: null,
    updatedByPeerId: "peer-a",
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  }
}

function makeSyncConfig(overrides: Partial<SyncCommanderConfigPayload> = {}): SyncCommanderConfigPayload {
  return {
    id: "system-commander",
    agentId: "system-commander",
    repoScope: { mode: "all" },
    routingPolicy: {
      byRiskLevel: { L3: "claude-code" },
      fallbackOrder: ["antigravity", "claude-code", "codex", "opencode"],
      maxConcurrencyPerNode: 4,
    },
    governancePolicy: {
      defaultMaxRounds: 3,
      requirePlanApprovalForL3: true,
      globalRedlines: [],
    },
    updatedByPeerId: "peer-a",
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  }
}

describe("PeerSyncScope backward compatibility", () => {
  test("parseSyncScope defaults commanderConfig & commanderProfiles to true and migrates legacy commanderAssets", () => {
    expect(DEFAULT_SYNC_SCOPE.commanderConfig).toBe(true)
    expect(DEFAULT_SYNC_SCOPE.commanderProfiles).toBe(true)
    expect(DEFAULT_SYNC_SCOPE.commanderAssets).toBe(true)
    expect(parseSyncScope(null)).toEqual(DEFAULT_SYNC_SCOPE)
    expect(parseSyncScope("not-valid-json")).toEqual(DEFAULT_SYNC_SCOPE)

    // Legacy peer_sync_scope JSON saved before commanderConfig/commanderProfiles existed
    const legacyJson = JSON.stringify({
      customAgents: true,
      promptFragments: false,
      agentMemories: true,
      agentsMd: true,
      settings: false,
      gitHosts: true,
    })
    const parsedLegacy = parseSyncScope(legacyJson)
    expect(parsedLegacy).toEqual({
      customAgents: true,
      promptFragments: false,
      agentMemories: true,
      agentsMd: true,
      settings: false,
      gitHosts: true,
      commanderConfig: true,
      commanderProfiles: true,
      commanderAssets: true,
    })

    // Legacy combined false disables both split flags
    const disabled = parseSyncScope(JSON.stringify({ commanderAssets: false }))
    expect(disabled.commanderConfig).toBe(false)
    expect(disabled.commanderProfiles).toBe(false)
    expect(disabled.commanderAssets).toBe(false)
    expect(disabled.customAgents).toBe(true)

    // Split flags can be toggled independently
    const split = parseSyncScope(JSON.stringify({ commanderConfig: true, commanderProfiles: false }))
    expect(split.commanderConfig).toBe(true)
    expect(split.commanderProfiles).toBe(false)
    expect(split.commanderAssets).toBe(false)
  })
})

describe("commander_repo_profiles & commander_config LWW + Tombstone sync", () => {
  test("merges commander_repo_profiles with LWW (newer wins, older ignored, tie-break by peerId)", async () => {
    const localProfile = makeSyncProfile({
      repoKey: "github.com/org/repo-1",
      summaryOneLiner: "Local v1",
      humanNotes: "Local human note",
      updatedAt: 2_000,
      updatedByPeerId: "peer-b",
    })
    const tieProfile = makeSyncProfile({
      repoKey: "github.com/org/repo-tie",
      summaryOneLiner: "Local tie",
      updatedAt: 3_000,
      updatedByPeerId: "peer-b",
    })
    const { store, profiles } = makeInMemoryCommanderStore({ profiles: [localProfile, tieProfile] })
    const tombstones = new Map<string, number>()

    // 1. Incoming older record loses, incoming newer record wins, tie broken by sourcePeerId > localPeerId
    const res1 = await applyCommanderAssetsDelta({
      store,
      tombstones,
      sourcePeerId: "peer-c",
      localPeerId: "peer-b",
      incomingProfiles: [
        makeSyncProfile({
          repoKey: "github.com/org/repo-1",
          summaryOneLiner: "Remote older",
          updatedAt: 1_500,
          updatedByPeerId: "peer-c",
        }),
        makeSyncProfile({
          repoKey: "github.com/org/repo-tie",
          summaryOneLiner: "Remote tie winner (peer-c > peer-b)",
          updatedAt: 3_000,
          updatedByPeerId: "peer-c",
        }),
        makeSyncProfile({
          repoKey: "github.com/org/repo-new",
          summaryOneLiner: "Brand new remote profile",
          updatedAt: 2_500,
          updatedByPeerId: "peer-c",
        }),
      ],
    })

    expect(res1.profilesApplied).toBe(2)
    expect(profiles.get("github.com/org/repo-1")?.summaryOneLiner).toBe("Local v1")
    expect(profiles.get("github.com/org/repo-tie")?.summaryOneLiner).toBe("Remote tie winner (peer-c > peer-b)")
    expect(profiles.get("github.com/org/repo-new")?.summaryOneLiner).toBe("Brand new remote profile")

    // 2. Tie where sourcePeerId < localPeerId loses; strictly newer wins
    const res2 = await applyCommanderAssetsDelta({
      store,
      tombstones,
      sourcePeerId: "peer-a",
      localPeerId: "peer-b",
      incomingProfiles: [
        makeSyncProfile({
          repoKey: "github.com/org/repo-tie",
          summaryOneLiner: "Remote tie loser (peer-a < peer-b)",
          updatedAt: 3_000,
          updatedByPeerId: "peer-a",
        }),
        makeSyncProfile({
          repoKey: "github.com/org/repo-1",
          summaryOneLiner: "Remote v2 newer",
          humanNotes: "Remote updated notes",
          updatedAt: 4_000,
          updatedByPeerId: "peer-a",
        }),
      ],
    })

    expect(res2.profilesApplied).toBe(1)
    expect(res2.conflictsResolved).toBe(1)
    expect(profiles.get("github.com/org/repo-tie")?.summaryOneLiner).toBe("Remote tie winner (peer-c > peer-b)")
    expect(profiles.get("github.com/org/repo-1")?.summaryOneLiner).toBe("Remote v2 newer")
    expect(profiles.get("github.com/org/repo-1")?.humanNotes).toBe("Remote updated notes")
  })

  test("protects local refreshing profiles from same-or-older incoming updates and skips remote refreshing states", () => {
    // Transient incoming refreshing is always ignored
    expect(
      shouldApplyCommanderProfileSync(
        { status: "ready", updatedAt: 1_000 },
        { status: "refreshing", updatedAt: 5_000 },
        "peer-z",
        "peer-a",
      ),
    ).toEqual({ apply: false, conflict: false })

    // Local refreshing is protected against older or equal timestamps even if sourcePeerId > localPeerId
    expect(
      shouldApplyCommanderProfileSync(
        { status: "refreshing", updatedAt: 3_000 },
        { status: "ready", updatedAt: 2_999 },
        "peer-z",
        "peer-a",
      ),
    ).toEqual({ apply: false, conflict: false })
    expect(
      shouldApplyCommanderProfileSync(
        { status: "refreshing", updatedAt: 3_000 },
        { status: "ready", updatedAt: 3_000 },
        "peer-z",
        "peer-a",
      ),
    ).toEqual({ apply: false, conflict: false })

    // Strictly newer remote ready state can still advance via LWW
    expect(
      shouldApplyCommanderProfileSync(
        { status: "refreshing", updatedAt: 3_000 },
        { status: "ready", updatedAt: 4_000 },
        "peer-a",
        "peer-z",
      ),
    ).toEqual({ apply: true, conflict: true })
  })

  test("merges commander_config with LWW and sanitizes missing local agentId FK", async () => {
    const localCfg = makeSyncConfig({
      routingPolicy: {
        byRiskLevel: { L2: "opencode" },
        fallbackOrder: ["opencode"],
        maxConcurrencyPerNode: 2,
      },
      updatedAt: 2_000,
    })
    const { store, configs } = makeInMemoryCommanderStore({
      configs: [localCfg],
      agentIds: ["system-commander"],
    })
    const tombstones = new Map<string, number>()

    // Older incoming config ignored
    const resOlder = await applyCommanderAssetsDelta({
      store,
      tombstones,
      sourcePeerId: "peer-z",
      localPeerId: "peer-a",
      incomingConfigs: [
        makeSyncConfig({
          routingPolicy: {
            byRiskLevel: { L3: "codex" },
            fallbackOrder: ["codex"],
            maxConcurrencyPerNode: 8,
          },
          updatedAt: 1_000,
        }),
      ],
    })
    expect(resOlder.configsApplied).toBe(0)
    expect(configs.get("system-commander")?.routingPolicy.maxConcurrencyPerNode).toBe(2)

    // Tie-break winner updates config and sanitizes unknown agentId to null
    const resTie = await applyCommanderAssetsDelta({
      store,
      tombstones,
      sourcePeerId: "peer-z",
      localPeerId: "peer-a",
      incomingConfigs: [
        makeSyncConfig({
          agentId: "non-existent-remote-agent",
          routingPolicy: {
            byRiskLevel: { L3: "claude-code" },
            fallbackOrder: ["claude-code", "antigravity"],
            maxConcurrencyPerNode: 6,
          },
          governancePolicy: {
            defaultMaxRounds: 5,
            requirePlanApprovalForL3: true,
            globalRedlines: ["禁止删除生产表"],
          },
          updatedAt: 2_000,
        }),
      ],
    })
    expect(resTie.configsApplied).toBe(1)
    expect(configs.get("system-commander")?.agentId).toBeNull()
    expect(configs.get("system-commander")?.routingPolicy.maxConcurrencyPerNode).toBe(6)
    expect(configs.get("system-commander")?.governancePolicy.globalRedlines).toEqual(["禁止删除生产表"])
  })

  test("applies commander tombstones when newer than local record and prevents stale resurrection", async () => {
    const repoKey = "github.com/org/deleted-repo"
    const keptKey = "github.com/org/kept-repo"
    const { store, profiles, configs } = makeInMemoryCommanderStore({
      profiles: [
        makeSyncProfile({ repoKey, updatedAt: 2_000 }),
        makeSyncProfile({ repoKey: keptKey, updatedAt: 5_000 }),
      ],
      configs: [makeSyncConfig({ id: "custom-cmd", updatedAt: 2_000 })],
    })
    const tombstones = new Map<string, number>()

    const delRes = await applyCommanderAssetsDelta({
      store,
      tombstones,
      sourcePeerId: "peer-remote",
      localPeerId: "peer-local",
      incomingTombstones: [
        { entityType: "commander_repo_profile", entityId: repoKey, deletedAt: 3_000, deletedByPeerId: "peer-remote" },
        // Stale tombstone older than local keptKey (5_000) must NOT delete it
        { entityType: "commander_repo_profile", entityId: keptKey, deletedAt: 4_000, deletedByPeerId: "peer-remote" },
        { entityType: "commander_config", entityId: "custom-cmd", deletedAt: 3_000, deletedByPeerId: "peer-remote" },
      ],
    })

    expect(delRes.tombstonesApplied).toBe(2)
    expect(profiles.has(repoKey)).toBe(false)
    expect(profiles.has(keptKey)).toBe(true)
    expect(configs.has("custom-cmd")).toBe(false)

    // Old re-arrival at updatedAt <= deletedAt (3_000) is suppressed by tombstone
    const resurrectBlocked = await applyCommanderAssetsDelta({
      store,
      tombstones,
      sourcePeerId: "peer-old",
      localPeerId: "peer-local",
      incomingProfiles: [makeSyncProfile({ repoKey, updatedAt: 3_000 })],
    })
    expect(resurrectBlocked.profilesApplied).toBe(0)
    expect(profiles.has(repoKey)).toBe(false)

    // Newer re-creation after deletion (updatedAt > deletedAt) succeeds
    const recreated = await applyCommanderAssetsDelta({
      store,
      tombstones,
      sourcePeerId: "peer-new",
      localPeerId: "peer-local",
      incomingProfiles: [makeSyncProfile({ repoKey, summaryOneLiner: "Recreated", updatedAt: 6_000 })],
    })
    expect(recreated.profilesApplied).toBe(1)
    expect(profiles.get(repoKey)?.summaryOneLiner).toBe("Recreated")
  })

  test("respects enabled=false (commanderAssets scope disabled), filters commander tombstones, and handles missing optional fields from older peers", async () => {
    const existingRepoKey = "github.com/org/local-protected"
    const { store, profiles, configs } = makeInMemoryCommanderStore({
      profiles: [makeSyncProfile({ repoKey: existingRepoKey, updatedAt: 1_000 })],
      configs: [makeSyncConfig({ id: "system-commander", updatedAt: 1_000 })],
    })
    const tombstones = new Map<string, number>()

    const disabledRes = await applyCommanderAssetsDelta({
      store,
      tombstones,
      sourcePeerId: "peer-remote",
      localPeerId: "peer-local",
      enabled: false,
      incomingProfiles: [makeSyncProfile({ repoKey: "github.com/org/new-remote", updatedAt: 5_000 })],
      incomingConfigs: [makeSyncConfig({ id: "other-cmd", updatedAt: 5_000 })],
      incomingTombstones: [
        {
          entityType: "commander_repo_profile",
          entityId: existingRepoKey,
          deletedAt: 9_000,
          deletedByPeerId: "peer-remote",
        },
        {
          entityType: "commander_config",
          entityId: "system-commander",
          deletedAt: 9_000,
          deletedByPeerId: "peer-remote",
        },
      ],
    })
    expect(disabledRes.profilesApplied).toBe(0)
    expect(disabledRes.configsApplied).toBe(0)
    expect(disabledRes.tombstonesApplied).toBe(0)
    expect(profiles.has(existingRepoKey)).toBe(true)
    expect(profiles.has("github.com/org/new-remote")).toBe(false)
    expect(configs.has("system-commander")).toBe(true)
    expect(configs.has("other-cmd")).toBe(false)
    // Commander tombstones must NOT be recorded into local tombstone map when disabled
    expect(tombstones.size).toBe(0)

    // Export / apply tombstone scope filtering excludes commander tombstones when commanderAssets=false
    const mixedTombstones = [
      { entityType: "custom_agent", entityId: "ag-1", deletedAt: 1_000, deletedByPeerId: "peer-a" },
      { entityType: "commander_repo_profile", entityId: existingRepoKey, deletedAt: 2_000, deletedByPeerId: "peer-a" },
      { entityType: "commander_config", entityId: "system-commander", deletedAt: 3_000, deletedByPeerId: "peer-a" },
      { entityType: "prompt_fragment", entityId: "frag-1", deletedAt: 4_000, deletedByPeerId: "peer-a" },
    ]
    expect(isTombstoneAllowedByScope("commander_repo_profile", { commanderAssets: false })).toBe(false)
    expect(isTombstoneAllowedByScope("commander_config", { commanderAssets: false })).toBe(false)
    expect(isTombstoneAllowedByScope("custom_agent", { commanderAssets: false })).toBe(true)
    expect(filterSyncTombstonesByScope(mixedTombstones, { commanderAssets: false }).map((t) => t.entityType)).toEqual([
      "custom_agent",
      "prompt_fragment",
    ])
    expect(filterSyncTombstonesByScope(mixedTombstones, { commanderAssets: true }).map((t) => t.entityType)).toEqual([
      "custom_agent",
      "commander_repo_profile",
      "commander_config",
      "prompt_fragment",
    ])
    // Independent split scope filtering
    expect(
      filterSyncTombstonesByScope(mixedTombstones, { commanderConfig: true, commanderProfiles: false }).map(
        (t) => t.entityType,
      ),
    ).toEqual(["custom_agent", "commander_config", "prompt_fragment"])
    expect(
      filterSyncTombstonesByScope(mixedTombstones, { commanderConfig: false, commanderProfiles: true }).map(
        (t) => t.entityType,
      ),
    ).toEqual(["custom_agent", "commander_repo_profile", "prompt_fragment"])

    // Undefined arrays from older peer payload do not throw
    const legacyPeerRes = await applyCommanderAssetsDelta({
      store,
      tombstones,
      sourcePeerId: "peer-legacy",
      localPeerId: "peer-local",
      enabled: true,
    })
    expect(legacyPeerRes.profilesApplied).toBe(0)
    expect(legacyPeerRes.configsApplied).toBe(0)
    expect(legacyPeerRes.tombstonesApplied).toBe(0)
  })
})

describe("lightweight zero-token stale detection", () => {
  test("STRUCTURAL_MANIFEST_FILES and path matchers recognize manifest/instruction/workflow/drizzle files", () => {
    expect(STRUCTURAL_MANIFEST_FILES.has("Makefile")).toBe(true)
    expect(STRUCTURAL_MANIFEST_FILES.has("AGENTS.md")).toBe(true)
    expect(STRUCTURAL_MANIFEST_FILES.has("CLAUDE.md")).toBe(true)
    expect(STRUCTURAL_MANIFEST_FILES.has("package.json")).toBe(true)
    expect(STRUCTURAL_MANIFEST_FILES.has("project.yml")).toBe(true)

    expect(isStructuralManifestFile("Makefile")).toBe(true)
    expect(isStructuralManifestFile("AGENTS.md")).toBe(true)
    expect(isStructuralManifestFile("packages/server/package.json")).toBe(true)
    expect(isStructuralManifestFile(".github/workflows/ci.yml")).toBe(true)
    expect(isStructuralManifestFile(".gitea/workflows/release.yml")).toBe(true)
    expect(isStructuralManifestFile("packages/server/drizzle/0021_commander.sql")).toBe(true)
    expect(isStructuralManifestFile("services/api/Dockerfile.prod")).toBe(true)

    expect(isStructuralManifestFile("packages/server/src/routes/commander.ts")).toBe(false)
    expect(isStructuralManifestFile("packages/web/src/components/Button.tsx")).toBe(false)
  })

  test("evaluateProfileStaleness handles same SHA, commit threshold, manifest files, and normal business commits", () => {
    // Missing SHA -> not stale
    expect(
      evaluateProfileStaleness({
        analyzedCommitSha: null,
        currentHeadSha: "deadbeef1234",
        commitsAhead: 20,
        changedFiles: ["Makefile"],
      }),
    ).toEqual({ stale: false })

    // Same SHA -> not stale
    expect(
      evaluateProfileStaleness({
        analyzedCommitSha: "abcdef1234567890",
        currentHeadSha: "abcdef1234567890",
        commitsAhead: 0,
        changedFiles: [],
      }),
    ).toEqual({ stale: false })

    // Short SHA prefix match -> not stale
    expect(
      evaluateProfileStaleness({
        analyzedCommitSha: "abcdef12",
        currentHeadSha: "abcdef1234567890",
        commitsAhead: 0,
        changedFiles: [],
      }),
    ).toEqual({ stale: false })

    // >= 15 commits ahead -> stale
    const tooManyCommits = evaluateProfileStaleness({
      analyzedCommitSha: "1111111",
      currentHeadSha: "2222222",
      commitsAhead: 15,
      changedFiles: ["src/index.ts"],
    })
    expect(tooManyCommits.stale).toBe(true)
    expect(tooManyCommits.reason).toBe("距上次分析已推进 15 个提交")

    // Key manifest files (Makefile / AGENTS.md) even with 1 commit -> stale
    const manifestHit = evaluateProfileStaleness({
      analyzedCommitSha: "1111111",
      currentHeadSha: "2222222",
      commitsAhead: 1,
      changedFiles: ["src/app.ts", "Makefile", "AGENTS.md"],
    })
    expect(manifestHit.stale).toBe(true)
    expect(manifestHit.reason).toContain("关键结构/配置文件变更:")
    expect(manifestHit.reason).toContain("Makefile")
    expect(manifestHit.reason).toContain("AGENTS.md")

    // Normal business files with 3 commits -> NOT stale
    expect(
      evaluateProfileStaleness({
        analyzedCommitSha: "1111111",
        currentHeadSha: "2222222",
        commitsAhead: 3,
        changedFiles: ["src/services/order.ts", "src/utils/format.ts", "tests/order.test.ts"],
      }),
    ).toEqual({ stale: false })
  })

  test("checkLocalRepoProfilesStaleness only inspects local ready profiles and skips failing repos silently", async () => {
    const marked: Array<{ repoKey: string; reason: string }> = []

    const gitCommands: Array<{ cwd: string; args: string[] }> = []
    const fakeRunGit = (args: string[], cwd: string) => {
      gitCommands.push({ cwd, args })

      if (cwd === "/repos/broken-repo") {
        return { ok: false, stdout: "", stderr: "fatal: not a git repository" }
      }
      if (cwd === "/repos/clean-repo") {
        if (args[0] === "rev-parse") return { ok: true, stdout: "aaa1111", stderr: "" }
      }
      if (cwd === "/repos/minor-repo") {
        if (args[0] === "rev-parse") return { ok: true, stdout: "bbb2222", stderr: "" }
        if (args[0] === "rev-list") return { ok: true, stdout: "3", stderr: "" }
        if (args[0] === "diff") return { ok: true, stdout: "src/foo.ts\nsrc/bar.ts", stderr: "" }
      }
      if (cwd === "/repos/manifest-repo") {
        if (args[0] === "rev-parse") return { ok: true, stdout: "ccc3333", stderr: "" }
        if (args[0] === "rev-list") return { ok: true, stdout: "2", stderr: "" }
        if (args[0] === "diff") return { ok: true, stdout: "src/foo.ts\nAGENTS.md", stderr: "" }
      }
      if (cwd === "/repos/ahead-repo") {
        if (args[0] === "rev-parse") return { ok: true, stdout: "ddd4444", stderr: "" }
        if (args[0] === "rev-list") return { ok: true, stdout: "18", stderr: "" }
        if (args[0] === "diff") return { ok: true, stdout: "src/feature.ts", stderr: "" }
      }
      return { ok: false, stdout: "", stderr: "unexpected" }
    }

    const result = await checkLocalRepoProfilesStaleness({
      getLocalPeerId: async () => "peer-local",
      listLocalRepos: async () => [
        {
          id: "r1",
          name: "clean-repo",
          gitUrl: "https://github.com/org/clean-repo.git",
          localPath: "/repos/clean-repo",
        },
        {
          id: "r2",
          name: "minor-repo",
          gitUrl: "https://github.com/org/minor-repo.git",
          localPath: "/repos/minor-repo",
        },
        {
          id: "r3",
          name: "manifest-repo",
          gitUrl: "https://github.com/org/manifest-repo.git",
          localPath: "/repos/manifest-repo",
        },
        {
          id: "r4",
          name: "ahead-repo",
          gitUrl: "https://github.com/org/ahead-repo.git",
          localPath: "/repos/ahead-repo",
        },
        {
          id: "r5",
          name: "broken-repo",
          gitUrl: "https://github.com/org/broken-repo.git",
          localPath: "/repos/broken-repo",
        },
        {
          id: "r6",
          name: "refreshing-repo",
          gitUrl: "https://github.com/org/refreshing-repo.git",
          localPath: "/repos/refreshing-repo",
        },
      ],
      listProfiles: async () => [
        {
          repoKey: "github.com/org/clean-repo",
          displayName: "clean-repo",
          status: "ready",
          analyzedCommitSha: "aaa1111",
        },
        {
          repoKey: "github.com/org/minor-repo",
          displayName: "minor-repo",
          status: "ready",
          analyzedCommitSha: "bbb1111",
        },
        {
          repoKey: "github.com/org/manifest-repo",
          displayName: "manifest-repo",
          status: "ready",
          analyzedCommitSha: "ccc1111",
        },
        {
          repoKey: "github.com/org/ahead-repo",
          displayName: "ahead-repo",
          status: "ready",
          analyzedCommitSha: "ddd1111",
        },
        {
          repoKey: "github.com/org/broken-repo",
          displayName: "broken-repo",
          status: "ready",
          analyzedCommitSha: "eee1111",
        },
        // Non-ready statuses must never be touched or checked
        {
          repoKey: "github.com/org/refreshing-repo",
          displayName: "refreshing-repo",
          status: "refreshing",
          analyzedCommitSha: "fff1111",
        },
        {
          repoKey: "github.com/org/empty-repo",
          displayName: "empty-repo",
          status: "empty",
          analyzedCommitSha: "1234567",
        },
        {
          repoKey: "github.com/org/failed-repo",
          displayName: "failed-repo",
          status: "failed",
          analyzedCommitSha: "1234567",
        },
        {
          repoKey: "github.com/org/already-stale",
          displayName: "already-stale",
          status: "stale",
          analyzedCommitSha: "1234567",
        },
        // Remote-only repo (not in localRepos) must be skipped
        {
          repoKey: "github.com/org/remote-only",
          displayName: "remote-only",
          status: "ready",
          analyzedCommitSha: "9999999",
        },
      ],
      runGit: fakeRunGit,
      markProfileStale: async (repoKey, reason) => {
        marked.push({ repoKey, reason })
        return true
      },
    })

    // Checked: clean-repo, minor-repo, manifest-repo, ahead-repo (broken-repo skipped on git error)
    expect(result.checked).toBe(4)
    expect(result.markedStale).toBe(2)
    expect(result.staleRepos).toEqual([
      {
        repoKey: "github.com/org/manifest-repo",
        displayName: "manifest-repo",
        reason: "关键结构/配置文件变更: AGENTS.md",
      },
      {
        repoKey: "github.com/org/ahead-repo",
        displayName: "ahead-repo",
        reason: "距上次分析已推进 18 个提交",
      },
    ])
    expect(marked).toHaveLength(2)
    // Refreshing repo must never have git invoked
    expect(gitCommands.some((c) => c.cwd === "/repos/refreshing-repo")).toBe(false)
  })
})

describe("POST /api/commander/profiles/check-stale route", () => {
  test("triggers stale check without colliding with /profiles/:repoKey", async () => {
    const checkStaleSpy = mock(async () => ({
      checked: 3,
      markedStale: 1,
      staleRepos: [
        {
          repoKey: "github.com/org/fourth-spark",
          displayName: "fourth-spark",
          reason: "关键结构/配置文件变更: package.json",
        },
      ],
    }))
    const getProfileSpy = mock(async () => null)
    const updateHumanSpy = mock(async () => {
      throw new Error("should not be invoked")
    })

    const app = createCommanderRoutes({
      checkLocalRepoProfilesStaleness: checkStaleSpy,
      getRepoProfile: getProfileSpy,
      updateHumanProfile: updateHumanSpy,
    })

    const res = await app.request("/profiles/check-stale", { method: "POST" })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      checked: number
      markedStale: number
      staleRepos: Array<{ repoKey: string; displayName: string; reason: string }>
    }
    expect(body).toEqual({
      checked: 3,
      markedStale: 1,
      staleRepos: [
        {
          repoKey: "github.com/org/fourth-spark",
          displayName: "fourth-spark",
          reason: "关键结构/配置文件变更: package.json",
        },
      ],
    })
    expect(checkStaleSpy).toHaveBeenCalledTimes(1)
    expect(getProfileSpy).not.toHaveBeenCalled()
    expect(updateHumanSpy).not.toHaveBeenCalled()
  })

  test("maps CommanderError from check-stale to proper HTTP status", async () => {
    const app = createCommanderRoutes({
      checkLocalRepoProfilesStaleness: mock(async () => {
        throw new CommanderError("Stale detector unavailable", 503)
      }),
    })

    const res = await app.request("/profiles/check-stale", { method: "POST" })
    expect(res.status).toBe(503)
    const body = (await res.json()) as { error: string }
    expect(body.error).toBe("Stale detector unavailable")
  })
})
