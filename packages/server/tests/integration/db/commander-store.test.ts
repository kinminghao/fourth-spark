import { beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { execSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { sql } from "drizzle-orm"
import { db } from "../../../src/db/index"
import { commanderConfig, customAgents, repos, syncTombstones } from "../../../src/db/schema"
import { getCommanderConfig, updateCommanderConfig } from "../../../src/lib/commander-config-service"
import {
  deleteRepoProfile,
  getRepoProfile,
  importRepoProfiles,
  listRepoProfiles,
  setProfileStatus,
  updateHumanProfile,
  upsertMachineProfile,
} from "../../../src/lib/commander-repo-profile-service"
import { applySyncDelta, exportSyncDelta, recordSyncTombstone } from "../../../src/lib/peers/sync-engine"
import { DEFAULT_SYNC_SCOPE } from "../../../src/lib/peers/types"
import { COMMANDER_AGENT_ID } from "../../../src/lib/system-agents"
import { truncateAll } from "../../helpers/db"

beforeAll(async () => {
  execSync("bunx drizzle-kit push --force", {
    cwd: new URL("../../../", import.meta.url).pathname,
    env: { ...process.env },
    stdio: "pipe",
  })

  // Also verify raw migration 0022 SQL executes idempotently against PostgreSQL
  const migrationPath = join(
    new URL("../../../drizzle/0022_commander_profiles_and_config.sql", import.meta.url).pathname,
  )
  const statements = readFileSync(migrationPath, "utf-8")
    .split("--> statement-breakpoint")
    .map((s) => s.trim())
    .filter(Boolean)
  for (const stmt of statements) {
    await db.execute(sql.raw(stmt))
  }
})

beforeEach(async () => {
  await truncateAll(db as unknown as Parameters<typeof truncateAll>[0])
})

describe("commander_config DB persistence", () => {
  test("initializes defaults, links system-commander agent, and persists partial updates", async () => {
    const now = Date.now()
    await db.insert(customAgents).values({
      id: COMMANDER_AGENT_ID,
      name: "总指挥官",
      description: "Commander",
      baseAgent: "Sisyphus",
      role: "commander",
      isSystem: 1,
      createdAt: now,
      updatedAt: now,
    })

    const initial = await getCommanderConfig()
    expect(initial.id).toBe(COMMANDER_AGENT_ID)
    expect(initial.agentId).toBe(COMMANDER_AGENT_ID)
    expect(initial.repoScope).toEqual({ mode: "all" })
    expect(initial.routingPolicy.maxConcurrencyPerNode).toBe(4)
    expect(initial.governancePolicy.defaultMaxRounds).toBe(3)
    expect(initial.governancePolicy.requirePlanApprovalForL3).toBe(true)

    // Read-only default resolution must NOT insert a row into commander_config
    const rowsBeforeUpdate = await db.select().from(commanderConfig)
    expect(rowsBeforeUpdate).toHaveLength(0)

    const updated = await updateCommanderConfig({
      repoScope: { mode: "include", domains: ["platform"] },
      routingPolicy: { byRiskLevel: { L3: "claude-code" }, maxConcurrencyPerNode: 6 },
      governancePolicy: { globalRedlines: ["禁止直接推送 main"] },
    })
    expect(updated.repoScope).toEqual({ mode: "include", domains: ["platform"] })
    expect(updated.routingPolicy.byRiskLevel.L3).toBe("claude-code")
    expect(updated.routingPolicy.maxConcurrencyPerNode).toBe(6)
    expect(updated.governancePolicy.globalRedlines).toEqual(["禁止直接推送 main"])

    const rowsAfterUpdate = await db.select().from(commanderConfig)
    expect(rowsAfterUpdate).toHaveLength(1)

    const reloaded = await getCommanderConfig()
    expect(reloaded.repoScope).toEqual({ mode: "include", domains: ["platform"] })
    expect(reloaded.routingPolicy.byRiskLevel.L3).toBe("claude-code")
  })

  test("exportSyncDelta and applySyncDelta filter commander tombstones when scope.commanderAssets is false", async () => {
    await db.delete(syncTombstones)
    const repoKey = "github.com/org/protected-repo"
    await upsertMachineProfile({
      repoKey,
      displayName: "protected-repo",
      domainGroup: "platform",
      summaryOneLiner: "Must stay when commanderAssets sync is disabled",
      status: "ready",
    })
    await updateCommanderConfig({
      repoScope: { mode: "include", domains: ["platform"] },
    })

    await recordSyncTombstone("commander_repo_profile", "github.com/org/deleted-local", 2_000, "peer-local")
    await recordSyncTombstone("commander_config", "custom-deleted-cfg", 2_000, "peer-local")
    await recordSyncTombstone("custom_agent", "deleted-agent-1", 2_000, "peer-local")

    const exportedDisabled = await exportSyncDelta(0, {
      ...DEFAULT_SYNC_SCOPE,
      commanderConfig: false,
      commanderProfiles: false,
      commanderAssets: false,
    })
    expect(exportedDisabled.tombstones.map((t) => t.entityType)).toEqual(["custom_agent"])
    expect(exportedDisabled.commanderConfigs).toEqual([])
    expect(exportedDisabled.commanderRepoProfiles).toEqual([])

    const exportedConfigOnly = await exportSyncDelta(0, {
      ...DEFAULT_SYNC_SCOPE,
      commanderConfig: true,
      commanderProfiles: false,
      commanderAssets: false,
    })
    expect(exportedConfigOnly.tombstones.map((t) => t.entityType).sort()).toEqual(["commander_config", "custom_agent"])
    expect(exportedConfigOnly.commanderConfigs?.length).toBeGreaterThan(0)
    expect(exportedConfigOnly.commanderRepoProfiles).toEqual([])

    const exportedEnabled = await exportSyncDelta(0, {
      ...DEFAULT_SYNC_SCOPE,
      commanderConfig: true,
      commanderProfiles: true,
      commanderAssets: true,
    })
    expect(exportedEnabled.tombstones.map((t) => t.entityType).sort()).toEqual([
      "commander_config",
      "commander_repo_profile",
      "custom_agent",
    ])

    const applyDisabled = await applySyncDelta(
      {
        sourcePeerId: "peer-remote",
        sourcePeerName: "Remote",
        exportedAt: Date.now(),
        since: 0,
        promptFragments: [],
        customAgents: [],
        agentMemories: [],
        gitHosts: [],
        settings: [],
        agentsMd: [],
        commanderRepoProfiles: [],
        commanderConfigs: [],
        tombstones: [
          {
            entityType: "commander_repo_profile",
            entityId: repoKey,
            deletedAt: Date.now() + 10_000,
            deletedByPeerId: "peer-remote",
          },
          {
            entityType: "commander_config",
            entityId: COMMANDER_AGENT_ID,
            deletedAt: Date.now() + 10_000,
            deletedByPeerId: "peer-remote",
          },
        ],
      },
      { ...DEFAULT_SYNC_SCOPE, commanderConfig: false, commanderProfiles: false, commanderAssets: false },
    )
    expect(applyDisabled.details.tombstones).toBe(0)
    expect(await getRepoProfile(repoKey)).not.toBeNull()
    expect(await db.select().from(commanderConfig)).toHaveLength(1)

    // Remote commander tombstones must NOT be persisted to sync_tombstones when commanderAssets=false
    const persistedTombstones = await db.select().from(syncTombstones)
    expect(persistedTombstones.some((t) => t.entityId === repoKey)).toBe(false)
    expect(persistedTombstones.some((t) => t.entityId === COMMANDER_AGENT_ID)).toBe(false)
  })
})

describe("commander_repo_profiles DB persistence", () => {
  test("protects humanNotes and pinnedFields across machine refreshes and merges live local repos", async () => {
    const now = Date.now()
    await db.insert(repos).values({
      id: "repo-local-1",
      name: "fourth-spark",
      gitUrl: "git@github.com:kinminghao/fourth-spark.git",
      localPath: "/tmp/fourth-spark",
      kind: "repo",
      createdAt: now,
      updatedAt: now,
    })

    // Unanalyzed cluster repo appears as status="empty"
    const beforeAnalysis = await listRepoProfiles()
    expect(beforeAnalysis).toHaveLength(1)
    expect(beforeAnalysis[0].repoKey).toBe("github.com/kinminghao/fourth-spark")
    expect(beforeAnalysis[0].status).toBe("empty")
    expect(beforeAnalysis[0].instances).toHaveLength(1)

    // Human can annotate and pin fields even before first machine analysis
    const annotated = await updateHumanProfile("github.com/kinminghao/fourth-spark", {
      domainGroup: "control-plane",
      summaryOneLiner: "人类维护的核心简介",
      humanNotes: "严禁自动覆盖的人类备注",
      pinnedFields: ["domainGroup", "summaryOneLiner"],
    })
    expect(annotated.domainGroup).toBe("control-plane")
    expect(annotated.humanNotes).toBe("严禁自动覆盖的人类备注")

    // Set refreshing status
    const refreshing = await setProfileStatus("github.com/kinminghao/fourth-spark", "refreshing", {
      lastDelegationId: "del_refresh_1",
    })
    expect(refreshing.status).toBe("refreshing")
    expect(refreshing.lastDelegationId).toBe("del_refresh_1")

    // Machine refresh updates unpinned fields while preserving humanNotes & pinnedFields
    const refreshed = await upsertMachineProfile({
      repoKey: "github.com/kinminghao/fourth-spark",
      displayName: "fourth-spark",
      domainGroup: "auto-domain",
      summaryOneLiner: "Auto summary",
      structuredData: {
        techStack: ["TypeScript", "Bun"],
        verifyCommands: { test: "bun run test" },
      },
      profileMarkdown: "# fourth-spark",
      humanNotes: "should not overwrite",
      analyzedCommitSha: "abc1234",
      analyzedBranch: "main",
      status: "ready",
    })

    expect(refreshed.status).toBe("ready")
    expect(refreshed.domainGroup).toBe("control-plane")
    expect(refreshed.summaryOneLiner).toBe("人类维护的核心简介")
    expect(refreshed.humanNotes).toBe("严禁自动覆盖的人类备注")
    expect(refreshed.pinnedFields).toEqual(["domainGroup", "summaryOneLiner"])
    expect(refreshed.structuredData?.techStack).toEqual(["TypeScript", "Bun"])

    // Bulk import + lookup + delete
    const imported = await importRepoProfiles([
      {
        gitUrl: "https://github.com/org/service-b.git",
        domainGroup: "backend",
        summaryOneLiner: "Service B",
      },
    ])
    expect(imported.created).toBe(1)
    expect(imported.imported).toBe(1)

    const fetchedByDisplayName = await getRepoProfile("service-b")
    expect(fetchedByDisplayName?.repoKey).toBe("github.com/org/service-b")

    const del = await deleteRepoProfile("github.com/org/service-b")
    expect(del).toEqual({ deleted: true, repoKey: "github.com/org/service-b" })
    expect(await getRepoProfile("github.com/org/service-b")).toBeNull()
  })

  test("preserves humanNotes and pinnedFields when upsertMachineProfile and updateHumanProfile run concurrently", async () => {
    const repoKey = "github.com/org/concurrent-repo"
    await upsertMachineProfile({
      repoKey,
      displayName: "concurrent-repo",
      domainGroup: "initial-domain",
      summaryOneLiner: "Initial summary",
      status: "ready",
    })

    // Fire concurrent machine refreshes and human saves against the same row
    await Promise.all([
      upsertMachineProfile({
        repoKey,
        displayName: "concurrent-repo",
        domainGroup: "machine-domain-1",
        summaryOneLiner: "Machine summary 1",
        profileMarkdown: "# Machine 1",
        status: "ready",
      }),
      updateHumanProfile(repoKey, {
        domainGroup: "human-pinned-domain",
        humanNotes: "并发保存的人工红线备注",
        pinnedFields: ["domainGroup"],
      }),
      upsertMachineProfile({
        repoKey,
        displayName: "concurrent-repo",
        domainGroup: "machine-domain-2",
        summaryOneLiner: "Machine summary 2",
        profileMarkdown: "# Machine 2",
        status: "ready",
      }),
    ])

    const finalProfile = await getRepoProfile(repoKey)
    expect(finalProfile).not.toBeNull()
    expect(finalProfile?.humanNotes).toBe("并发保存的人工红线备注")
    expect(finalProfile?.pinnedFields).toEqual(["domainGroup"])
    expect(finalProfile?.domainGroup).toBe("human-pinned-domain")
  })
})
