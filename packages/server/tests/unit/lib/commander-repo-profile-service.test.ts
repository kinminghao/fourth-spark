import { describe, expect, test } from "bun:test"
import {
  buildRepoProfileViews,
  type CommanderRepoProfileRecord,
  computeCanonicalRepoKey,
  filterRepoProfiles,
  matchRepoProfile,
  mergeMachineProfileUpdate,
  normalizeStructuredData,
} from "../../../src/lib/commander-repo-profile-service"
import type { ClusterNodeInfo } from "../../../src/lib/delegation-service"
import { resolveStaticNodeRuntimeHealth } from "../../../src/lib/runtime-health"

function makeProfileRecord(overrides: Partial<CommanderRepoProfileRecord> = {}): CommanderRepoProfileRecord {
  return {
    repoKey: "github.com/kinminghao/fourth-spark",
    displayName: "fourth-spark",
    gitUrl: "https://github.com/kinminghao/fourth-spark.git",
    domainGroup: "platform",
    summaryOneLiner: "Multi-agent orchestration platform",
    structuredData: normalizeStructuredData({
      positioning: { summary: "Control plane", ownership: "core-team", stage: "prod" },
      capabilities: ["delegation", "approvals"],
      nonGoals: ["ci-runner"],
      techStack: ["TypeScript", "Bun", "React"],
      envConstraints: ["postgres-16", "macos"],
      relations: { upstream: ["github"], downstream: ["workers"], protocols: ["MCP", "HTTP"] },
      verifyCommands: { build: "bun run build", test: "bun run test", lint: "bun run lint" },
      redlines: { highRiskPaths: ["packages/server/drizzle/"], collaborationRules: ["no direct push"] },
    }),
    profileMarkdown: "# fourth-spark\nOriginal markdown",
    humanNotes: "核心平台仓库，发版前需人工确认迁移脚本",
    pinnedFields: [],
    status: "ready",
    analyzedCommitSha: "abc1234",
    analyzedBranch: "main",
    analyzedPeerId: "peer-local",
    analyzedAt: 1_700_000_000_000,
    lastDelegationId: "del_001",
    lastError: null,
    updatedByPeerId: "peer-local",
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  }
}

function makeClusterNodes(): ClusterNodeInfo[] {
  return [
    {
      peerId: "peer-mac",
      peerName: "MacBook-Pro",
      isLocal: true,
      status: "online",
      platform: "darwin",
      hostname: "mbp.local",
      runtimes: ["opencode", "claude-code", "antigravity"],
      runtimeHealth: resolveStaticNodeRuntimeHealth(
        { peerId: "peer-mac", isLocal: true, runtimes: ["opencode", "claude-code", "antigravity"] },
        1_700_000_000_000,
      ),
      tags: ["apple-silicon", "dev"],
      description: "Local workstation",
      latencyMs: 0,
      runningCount: 1,
      repoCount: 2,
      repos: [
        {
          id: "repo-fs-local",
          remoteRepoId: "repo-fs-local",
          name: "fourth-spark",
          gitUrl: "git@github.com:kinminghao/fourth-spark.git",
          localPath: "/Users/dev/fourth-spark",
          status: "running",
          runtimeType: "antigravity",
          worktreeEnabled: true,
        },
        {
          id: "repo-local-only",
          remoteRepoId: "repo-local-only",
          name: "scratch-lab",
          gitUrl: "",
          localPath: "/Users/dev/scratch-lab",
          status: "inactive",
          runtimeType: "opencode",
          worktreeEnabled: false,
        },
      ],
    },
    {
      peerId: "peer-gpu",
      peerName: "Linux-GPU-01",
      isLocal: false,
      status: "online",
      platform: "linux",
      hostname: "gpu-01",
      runtimes: ["codex", "claude-code"],
      runtimeHealth: resolveStaticNodeRuntimeHealth(
        { peerId: "peer-gpu", isLocal: false, runtimes: ["codex", "claude-code"] },
        1_700_000_000_000,
      ),
      tags: ["cuda", "a100"],
      description: "GPU node",
      latencyMs: 12,
      runningCount: 0,
      repoCount: 2,
      repos: [
        {
          id: "peer~peer-gpu~repo-fs-remote",
          remoteRepoId: "repo-fs-remote",
          name: "fourth-spark-mirror",
          gitUrl: "https://github.com/KinMingHao/Fourth-Spark.git",
          localPath: "/srv/fourth-spark",
          status: "idle",
          runtimeType: "codex",
          worktreeEnabled: true,
        },
        {
          id: "peer~peer-gpu~repo-sim",
          remoteRepoId: "repo-sim",
          name: "sim-engine",
          gitUrl: "https://git.btsai.work/Sim/sim-engine.git",
          localPath: "/srv/sim-engine",
          status: "idle",
          runtimeType: "claude-code",
          worktreeEnabled: true,
        },
      ],
    },
  ]
}

describe("computeCanonicalRepoKey", () => {
  test("deduplicates HTTPS, SSH, ssh://, uppercase, and trailing slash variants", () => {
    const k1 = computeCanonicalRepoKey({
      gitUrl: "https://github.com/kinminghao/fourth-spark.git",
      peerId: "peer-1",
      repoId: "r1",
    })
    const k2 = computeCanonicalRepoKey({
      gitUrl: "git@github.com:kinminghao/fourth-spark.git",
      peerId: "peer-2",
      repoId: "r2",
    })
    const k3 = computeCanonicalRepoKey({
      gitUrl: "https://GITHUB.COM/KinMingHao/Fourth-Spark/",
      peerId: "peer-3",
      repoId: "r3",
    })
    const k4 = computeCanonicalRepoKey({
      gitUrl: "ssh://git@github.com/kinminghao/fourth-spark.git/",
      peerId: "peer-4",
      repoId: "r4",
    })

    expect(k1).toBe("github.com/kinminghao/fourth-spark")
    expect(k2).toBe(k1)
    expect(k3).toBe(k1)
    expect(k4).toBe(k1)
  })

  test("falls back to local:<peerId>:<repoId> when gitUrl is absent or blank", () => {
    expect(computeCanonicalRepoKey({ gitUrl: null, peerId: "peer-mac", repoId: "repo-42" })).toBe(
      "local:peer-mac:repo-42",
    )
    expect(computeCanonicalRepoKey({ gitUrl: "   ", peerId: null, repoId: "peer~gpu-1~repo-99" })).toBe(
      "local:gpu-1:repo-99",
    )
    expect(computeCanonicalRepoKey({ gitUrl: undefined, peerId: undefined, repoId: "repo-standalone" })).toBe(
      "local:local:repo-standalone",
    )
  })
})

describe("mergeMachineProfileUpdate", () => {
  test("creates a normalized profile when existing is null and never accepts machine humanNotes/pinnedFields", () => {
    const created = mergeMachineProfileUpdate(null, {
      repoKey: "github.com/org/demo",
      displayName: "demo",
      gitUrl: "https://github.com/org/demo.git",
      domainGroup: "backend",
      summaryOneLiner: "Demo service",
      structuredData: {
        techStack: ["Go", "Go", "PostgreSQL"],
        verifyCommands: { test: "go test ./..." },
      },
      humanNotes: "should-be-ignored",
      pinnedFields: ["domainGroup"],
      analyzedCommitSha: "deadbeef",
      now: 1_700_000_001_000,
    })

    expect(created.repoKey).toBe("github.com/org/demo")
    expect(created.domainGroup).toBe("backend")
    expect(created.humanNotes).toBe("")
    expect(created.pinnedFields).toEqual([])
    expect(created.status).toBe("ready")
    expect(created.structuredData?.techStack).toEqual(["Go", "PostgreSQL"])
    expect(created.structuredData?.verifyCommands.test).toBe("go test ./...")
    expect(created.analyzedAt).toBe(1_700_000_001_000)
    expect(created.createdAt).toBe(1_700_000_001_000)
  })

  test("never overwrites humanNotes or pinnedFields and preserves pinned top-level & nested fields", () => {
    const existing = makeProfileRecord({
      domainGroup: "core-control-plane",
      summaryOneLiner: "Human-curated summary",
      humanNotes: "绝对不要自动改写这段人工备注",
      pinnedFields: ["domainGroup", "summaryOneLiner", "structuredData.redlines"],
      lastError: "previous timeout",
    })

    const updated = mergeMachineProfileUpdate(existing, {
      repoKey: existing.repoKey,
      displayName: "fourth-spark-renamed",
      domainGroup: "auto-detected-domain",
      summaryOneLiner: "Machine generated summary",
      profileMarkdown: "# Updated markdown",
      humanNotes: "malicious overwrite attempt",
      pinnedFields: [],
      structuredData: {
        techStack: ["TypeScript", "Bun", "PostgreSQL"],
        redlines: {
          highRiskPaths: ["unrelated/"],
          collaborationRules: ["auto rule"],
        },
      },
      analyzedCommitSha: "fff9999",
      analyzedBranch: "main",
      status: "ready",
      now: 1_700_000_500_000,
    })

    // Human notes and pinnedFields list are strictly preserved
    expect(updated.humanNotes).toBe("绝对不要自动改写这段人工备注")
    expect(updated.pinnedFields).toEqual(["domainGroup", "summaryOneLiner", "structuredData.redlines"])

    // Pinned top-level fields keep old values
    expect(updated.domainGroup).toBe("core-control-plane")
    expect(updated.summaryOneLiner).toBe("Human-curated summary")

    // Unpinned fields are updated
    expect(updated.displayName).toBe("fourth-spark-renamed")
    expect(updated.profileMarkdown).toBe("# Updated markdown")
    expect(updated.structuredData?.techStack).toEqual(["TypeScript", "Bun", "PostgreSQL"])
    expect(updated.analyzedCommitSha).toBe("fff9999")
    expect(updated.lastError).toBeNull()
    expect(updated.createdAt).toBe(existing.createdAt)
    expect(updated.updatedAt).toBe(1_700_000_500_000)

    // Pinned nested structuredData field keeps old value
    expect(updated.structuredData?.redlines).toEqual({
      highRiskPaths: ["packages/server/drizzle/"],
      collaborationRules: ["no direct push"],
    })
  })
})

describe("buildRepoProfileViews, filterRepoProfiles, and matchRepoProfile", () => {
  test("merges cross-node repo instances by canonical repoKey and synthesizes empty entries for unanalyzed repos", () => {
    const persisted = [
      makeProfileRecord(),
      makeProfileRecord({
        repoKey: "github.com/kinminghao/archived-service",
        displayName: "archived-service",
        gitUrl: "https://github.com/kinminghao/archived-service.git",
        domainGroup: "legacy",
        status: "stale",
      }),
    ]
    const views = buildRepoProfileViews(persisted, makeClusterNodes())

    // 4 distinct logical repos: fourth-spark (merged from 2 nodes), archived-service (persisted only),
    // sim-engine (cluster only), scratch-lab (local cluster only)
    expect(views).toHaveLength(4)

    const fsView = views.find((v) => v.repoKey === "github.com/kinminghao/fourth-spark")
    expect(fsView).toBeDefined()
    expect(fsView?.persisted).toBe(true)
    expect(fsView?.status).toBe("ready")
    expect(fsView?.instances).toHaveLength(2)
    expect(fsView?.instances[0].isLocal).toBe(true)
    expect(fsView?.instances[0].repoId).toBe("repo-fs-local")
    expect(fsView?.instances[1].isLocal).toBe(false)
    expect(fsView?.instances[1].qualifiedRepoId).toBe("peer~peer-gpu~repo-fs-remote")

    const simView = views.find((v) => v.repoKey === "git.btsai.work/sim/sim-engine")
    expect(simView).toBeDefined()
    expect(simView?.persisted).toBe(false)
    expect(simView?.status).toBe("empty")
    expect(simView?.domainGroup).toBe("uncategorized")
    expect(simView?.instances).toHaveLength(1)

    const scratchView = views.find((v) => v.repoKey === "local:peer-mac:repo-local-only")
    expect(scratchView).toBeDefined()
    expect(scratchView?.status).toBe("empty")
    expect(scratchView?.displayName).toBe("scratch-lab")

    const archivedView = views.find((v) => v.repoKey === "github.com/kinminghao/archived-service")
    expect(archivedView?.instances).toEqual([])
  })

  test("filters profiles by domain, status, peer, envTag, and query", () => {
    const views = buildRepoProfileViews([makeProfileRecord()], makeClusterNodes())

    expect(filterRepoProfiles(views, { domain: "platform" }).map((v) => v.displayName)).toEqual(["fourth-spark"])
    expect(filterRepoProfiles(views, { status: "empty" })).toHaveLength(2)
    expect(
      filterRepoProfiles(views, { peer: "peer-gpu" })
        .map((v) => v.displayName)
        .sort(),
    ).toEqual(["fourth-spark", "sim-engine"])
    expect(
      filterRepoProfiles(views, { peer: "local" })
        .map((v) => v.displayName)
        .sort(),
    ).toEqual(["fourth-spark", "scratch-lab"])
    expect(
      filterRepoProfiles(views, { envTag: "cuda" })
        .map((v) => v.displayName)
        .sort(),
    ).toEqual(["fourth-spark", "sim-engine"])
    expect(filterRepoProfiles(views, { envTag: "postgres-16" }).map((v) => v.displayName)).toEqual(["fourth-spark"])
    expect(filterRepoProfiles(views, { query: "迁移脚本" }).map((v) => v.displayName)).toEqual(["fourth-spark"])
    expect(filterRepoProfiles(views, { query: "sim-engine" }).map((v) => v.displayName)).toEqual(["sim-engine"])
  })

  test("matches profile by repoKey, gitUrl, qualifiedRepoId, raw repoId, and displayName", () => {
    const views = buildRepoProfileViews([makeProfileRecord()], makeClusterNodes())

    expect(matchRepoProfile(views, "github.com/kinminghao/fourth-spark")?.displayName).toBe("fourth-spark")
    expect(matchRepoProfile(views, "git@github.com:kinminghao/fourth-spark.git")?.displayName).toBe("fourth-spark")
    expect(matchRepoProfile(views, "peer~peer-gpu~repo-fs-remote")?.displayName).toBe("fourth-spark")
    expect(matchRepoProfile(views, "repo-fs-local")?.displayName).toBe("fourth-spark")
    expect(matchRepoProfile(views, "FOURTH-SPARK")?.displayName).toBe("fourth-spark")
    expect(matchRepoProfile(views, "peer~peer-gpu~repo-sim")?.displayName).toBe("sim-engine")
    expect(matchRepoProfile(views, "repo-sim")?.displayName).toBe("sim-engine")
    expect(matchRepoProfile(views, "non-existent")).toBeNull()
  })
})
