import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createMcpHandler } from "@modelcontextprotocol/server"
import type { RefreshJobSnapshot, StartProfileRefreshInput } from "../../../src/lib/commander-profile-explorer"
import type {
  CommanderRepoProfileRecord,
  CommanderRepoProfileView,
  HumanProfilePatch,
  RepoProfileFilter,
} from "../../../src/lib/commander-repo-profile-service"
import { COMMANDER_WORKSPACE_ID, CommanderError } from "../../../src/lib/commander-service"
import type { PeerRow } from "../../../src/lib/peers/peer-manager"
import {
  buildCommanderFleetSummary,
  buildMcpInstructions,
  type ClusterNodeInstructionSummary,
  clearRepoDiscoveryCache,
  type RepoCatalogEntry,
  type RepoRecord,
} from "../../../src/lib/repo-discovery"
import { buildGitMcpServer } from "../../../src/mcp/git-tools"
import type { CommanderProfileToolDeps } from "../../../src/mcp/git-tools/commander-profile-tools"
import type { RemotePeerRepoRecord } from "../../../src/mcp/git-tools/helpers"
import type { PeerReadProxyDeps, RepoToolDeps } from "../../../src/mcp/git-tools/repo-tools"
import { createRepoInspectRoutes } from "../../../src/routes/repos"

const tempDirs: string[] = []

function makeTempRepo(prefix: string, files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  Bun.spawnSync(["git", "init", "-b", "main"], { cwd: dir })
  Bun.spawnSync(["git", "config", "user.email", "test@example.com"], { cwd: dir })
  Bun.spawnSync(["git", "config", "user.name", "Test User"], { cwd: dir })
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(dir, relPath)
    mkdirSync(join(full, ".."), { recursive: true })
    writeFileSync(full, content)
  }
  Bun.spawnSync(["git", "add", "."], { cwd: dir })
  Bun.spawnSync(["git", "commit", "-m", "chore: seed test repo"], { cwd: dir })
  return dir
}

afterEach(() => {
  clearRepoDiscoveryCache()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

async function rpc(
  handler: ReturnType<typeof createMcpHandler>,
  method: string,
  params: Record<string, unknown> = {},
  id = 1,
): Promise<Record<string, unknown>> {
  const req = new Request("http://127.0.0.1:3000/api/repos/__commander__/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  })
  const res = await handler.fetch(req)
  const contentType = res.headers.get("content-type") ?? ""
  const text = await res.text()
  if (contentType.includes("text/event-stream")) {
    const dataLine = text
      .split("\n")
      .find((line) => line.startsWith("data:"))
      ?.slice(5)
      .trim()
    return JSON.parse(dataLine ?? "{}") as Record<string, unknown>
  }
  return JSON.parse(text) as Record<string, unknown>
}

function parseToolJson(resp: Record<string, unknown>): Record<string, unknown> {
  const content = (resp.result as { content: Array<{ text: string }> }).content
  return JSON.parse(content[0]?.text ?? "{}") as Record<string, unknown>
}

function getToolText(resp: Record<string, unknown>): string {
  const content = (resp.result as { content: Array<{ text: string }> }).content
  return content[0]?.text ?? ""
}

function makeFakePeerRow(id: string, name: string, enabled = 1): PeerRow {
  const now = Date.now()
  return {
    id,
    name,
    url: `http://${id}.local:3000`,
    authToken: "secret-token",
    enabled,
    capabilities: null,
    lastSeenAt: now,
    lastSyncAt: now,
    createdAt: now,
    updatedAt: now,
  }
}

function makeSampleProfiles(): CommanderRepoProfileView[] {
  const now = Date.now()
  return [
    {
      repoKey: "github.com/potentia/core-api",
      displayName: "potentia/core-api",
      gitUrl: "https://github.com/potentia/core-api.git",
      domainGroup: "Potentia核心平台",
      summaryOneLiner: "核心业务网关与订单编排服务",
      structuredData: {
        positioning: { summary: "核心业务网关", ownership: "Platform", stage: "production" },
        capabilities: ["订单编排", "鉴权网关"],
        nonGoals: ["离线数仓计算"],
        techStack: ["Go", "PostgreSQL"],
        envConstraints: ["PostgreSQL 16", "Linux x86_64"],
        relations: { upstream: ["auth-service"], downstream: ["web-console"], protocols: ["gRPC", "HTTP"] },
        verifyCommands: { build: "go build ./...", test: "go test ./...", lint: "golangci-lint run" },
        redlines: { highRiskPaths: ["migrations/"], collaborationRules: ["禁止跳过迁移评审"] },
      },
      profileMarkdown: "## 1. 一句话定位与归属\n核心业务网关与订单编排服务\n\n## 6. 高危红线\nmigrations/ 需人工审批",
      humanNotes: "线上灰度发布前必须通知 SRE",
      pinnedFields: ["domainGroup"],
      status: "ready",
      analyzedCommitSha: "abc1234",
      analyzedBranch: "main",
      analyzedPeerId: "peer-local",
      analyzedAt: now - 60_000,
      lastDelegationId: "del_001",
      lastError: null,
      updatedByPeerId: "peer-local",
      createdAt: now - 120_000,
      updatedAt: now - 60_000,
      persisted: true,
      instances: [
        {
          peerId: "peer-local",
          peerName: "MacBook-Pro",
          isLocal: true,
          repoId: "repo-core",
          qualifiedRepoId: "repo-core",
          name: "potentia/core-api",
          gitUrl: "https://github.com/potentia/core-api.git",
          localPath: "/work/core-api",
          status: "active",
          runtimeType: "claude-code",
          platform: "darwin",
          tags: ["macos"],
        },
        {
          peerId: "peer-gpu",
          peerName: "GPU-Workstation",
          isLocal: false,
          repoId: "r-core",
          qualifiedRepoId: "peer~peer-gpu~r-core",
          name: "potentia/core-api",
          gitUrl: "https://github.com/potentia/core-api.git",
          localPath: "/srv/core-api",
          status: "active",
          runtimeType: "opencode",
          platform: "linux",
          tags: ["gpu", "linux"],
        },
      ],
    },
    {
      repoKey: "github.com/potentia/ml-trainer",
      displayName: "potentia/ml-trainer",
      gitUrl: "https://github.com/potentia/ml-trainer.git",
      domainGroup: "AI与数据",
      summaryOneLiner: "分布式模型训练与评估管线",
      structuredData: {
        positioning: { summary: "训练管线", ownership: "AI Team", stage: "active" },
        capabilities: ["LoRA 微调", "离线评测"],
        nonGoals: [],
        techStack: ["Python", "PyTorch"],
        envConstraints: ["CUDA 12", "RTX 4090"],
        relations: { upstream: [], downstream: ["inference-engine"], protocols: ["CLI"] },
        verifyCommands: { test: "pytest -q" },
        redlines: { highRiskPaths: ["configs/prod/"], collaborationRules: [] },
      },
      profileMarkdown: "## 1. 一句话定位与归属\n分布式模型训练与评估管线",
      humanNotes: "",
      pinnedFields: [],
      status: "stale",
      analyzedCommitSha: "def5678",
      analyzedBranch: "main",
      analyzedPeerId: "peer-gpu",
      analyzedAt: now - 300_000,
      lastDelegationId: "del_002",
      lastError: null,
      updatedByPeerId: "peer-gpu",
      createdAt: now - 400_000,
      updatedAt: now - 300_000,
      persisted: true,
      instances: [
        {
          peerId: "peer-gpu",
          peerName: "GPU-Workstation",
          isLocal: false,
          repoId: "r-ml",
          qualifiedRepoId: "peer~peer-gpu~r-ml",
          name: "potentia/ml-trainer",
          gitUrl: "https://github.com/potentia/ml-trainer.git",
          localPath: "/srv/ml-trainer",
          status: "active",
          runtimeType: "opencode",
          platform: "linux",
          tags: ["gpu", "linux"],
        },
      ],
    },
  ]
}

describe("Layer 0 slim Commander instructions", () => {
  test("__commander__ buildMcpInstructions omits per-repo paths/summaries and emits compact Layer 0 fleet summary", () => {
    // Seed 20 business repos with long summaries & paths to prove none leak into __commander__ instructions
    const largeCatalog: RepoCatalogEntry[] = Array.from({ length: 20 }, (_, i) => ({
      id: `repo-${i}`,
      name: `org/service-${i}`,
      isCurrent: false,
      localPath: `/Users/dev/secret-workspace/service-${i}`,
      gitUrl: `https://github.com/org/service-${i}.git`,
      host: "github.com",
      owner: "org",
      repo: `service-${i}`,
      branch: "main",
      status: "active",
      runtimeType: "claude-code",
      techStack: ["TypeScript", "Bun"],
      summary: `UNIQUE_LONG_SUMMARY_${i}_${"x".repeat(150)}`,
      hasReadme: true,
      hasAgentsMd: true,
    }))

    const clusterNodes: ClusterNodeInstructionSummary[] = [
      {
        peerId: "peer-local",
        peerName: "MacBook-Pro",
        isLocal: true,
        platform: "darwin",
        tags: ["macos", "arm64", "dev-laptop"],
        description: "Primary MacBook developer machine with lots of detail",
        runtimes: ["claude-code", "opencode", "codex"],
        runningCount: 1,
        runtimeHealth: {
          "claude-code": { health: "healthy", installed: true, enabled: true },
          opencode: { health: "healthy", installed: true, enabled: true },
          codex: { health: "degraded", installed: true, enabled: true },
        },
        repos: largeCatalog.slice(0, 10).map((r) => ({ name: r.name })),
      },
      {
        peerId: "peer-gpu",
        peerName: "GPU-Workstation",
        isLocal: false,
        platform: "linux",
        tags: ["gpu", "docker", "rtx4090"],
        description: "Ubuntu GPU box with 2x RTX 4090",
        runtimes: ["opencode", "antigravity"],
        runningCount: 2,
        runtimeHealth: {
          opencode: { health: "healthy", installed: true, enabled: true },
          antigravity: { health: "unavailable", installed: true, enabled: true },
        },
        repos: largeCatalog.slice(10).map((r) => ({ name: r.name })),
      },
    ]

    const fleetSummary = buildCommanderFleetSummary([
      ...Array.from({ length: 5 }, () => ({ domainGroup: "Potentia核心平台" })),
      ...Array.from({ length: 5 }, () => ({ domainGroup: "AI与数据" })),
      ...Array.from({ length: 8 }, () => ({ domainGroup: "uncategorized" })),
    ])

    const instructions = buildMcpInstructions(COMMANDER_WORKSPACE_ID, largeCatalog, clusterNodes, {
      isCommander: true,
      fleetSummary,
    })

    // Must contain Layer 0 fleet summary & progressive disclosure guidance
    expect(instructions).toContain("Commander Control Room")
    expect(instructions).toContain("Fleet Summary (Layer 0)")
    expect(instructions).toContain("Logical repos: 18")
    expect(instructions).toContain("AI与数据(5) · Potentia核心平台(5) · 未分类(8)")
    expect(instructions).toContain("MacBook-Pro[local](darwin, 2 healthy)")
    expect(instructions).toContain("GPU-Workstation(linux, 1 healthy)")
    expect(instructions).toContain("list_repo_profiles")
    expect(instructions).toContain("get_repo_profile")
    expect(instructions).toContain("refresh_repo_profile")
    expect(instructions).toContain("update_repo_profile_notes")
    expect(instructions).toContain("request_human_approval")
    expect(instructions).toContain("list_pending_approvals")
    expect(instructions).toContain("acceptance_criteria")
    // search_workspace is local-only and must not be lumped into peer~ cross-peer inspection tools
    expect(instructions).toContain("local workspace search: `search_workspace`")
    expect(instructions).not.toContain("`search_repo_code`, `search_workspace`")

    // Must NOT leak per-repo paths, gitUrls, 200-char summaries, or node descriptions
    expect(instructions).not.toContain("/Users/dev/secret-workspace/")
    expect(instructions).not.toContain("UNIQUE_LONG_SUMMARY_")
    expect(instructions).not.toContain("https://github.com/org/service-")
    expect(instructions).not.toContain("org/service-0")
    expect(instructions).not.toContain("Ubuntu GPU box")

    // Fleet summary section itself must stay strictly compact (~80–120 tokens)
    const fleetStart = instructions.indexOf("Fleet Summary (Layer 0):")
    const fleetEnd = instructions.indexOf("Progressive Repository Discovery")
    const fleetSection = instructions.slice(fleetStart, fleetEnd).trim()
    expect(fleetSection.length).toBeLessThan(350)
    expect(instructions.length).toBeLessThan(2_200)
  })
})

describe("Commander Profile MCP Tools (Layer 1/2, refresh, human notes)", () => {
  test("registers and executes all 4 new profile MCP tools end-to-end", async () => {
    const sampleProfiles = makeSampleProfiles()
    const listFilters: Array<RepoProfileFilter | undefined> = []
    const refreshCalls: Array<StartProfileRefreshInput | undefined> = []
    const notePatches: Array<{ repo: string; patch: HumanProfilePatch }> = []

    const profileDeps: CommanderProfileToolDeps = {
      listRepoProfiles: async (filter) => {
        listFilters.push(filter)
        return sampleProfiles.filter((p) => {
          if (filter?.domain && p.domainGroup !== filter.domain) return false
          if (filter?.status && p.status !== filter.status) return false
          if (filter?.query && !p.displayName.toLowerCase().includes(filter.query.toLowerCase())) return false
          return true
        })
      },
      getRepoProfile: async (identifier) => {
        return (
          sampleProfiles.find(
            (p) =>
              p.repoKey === identifier ||
              p.displayName === identifier ||
              p.instances.some((i) => i.qualifiedRepoId === identifier || i.repoId === identifier),
          ) ?? null
        )
      },
      startRefresh: async (input) => {
        refreshCalls.push(input)
        if (input?.mode === "single" && !input.repo) {
          throw new CommanderError("mode 为 single 时必须指定目标仓库 repo", 400)
        }
        const now = Date.now()
        const snapshot: RefreshJobSnapshot = {
          id: "profjob_abc123",
          mode: input?.mode ?? "missing",
          status: "running",
          total: 1,
          completed: 0,
          succeeded: 0,
          failed: 0,
          skipped: 0,
          items: [
            {
              repoKey: "github.com/potentia/ml-trainer",
              displayName: "potentia/ml-trainer",
              targetPeerId: "peer-gpu",
              targetPeerName: "GPU-Workstation",
              targetRepoId: "peer~peer-gpu~r-ml",
              status: "queued",
              delegationId: null,
              error: null,
              startedAt: null,
              finishedAt: null,
            },
          ],
          startedAt: now,
          finishedAt: null,
        }
        return snapshot
      },
      updateHumanProfile: async (identifier, patch) => {
        notePatches.push({ repo: identifier, patch })
        const found = sampleProfiles.find((p) => p.repoKey === identifier || p.displayName === identifier)
        if (!found) {
          throw new CommanderError(`未找到仓库画像 (${identifier})`, 404)
        }
        const updated: CommanderRepoProfileRecord = {
          repoKey: found.repoKey,
          displayName: found.displayName,
          gitUrl: found.gitUrl,
          domainGroup: patch.domainGroup ?? found.domainGroup,
          summaryOneLiner: patch.summaryOneLiner !== undefined ? patch.summaryOneLiner : found.summaryOneLiner,
          structuredData: found.structuredData,
          profileMarkdown: found.profileMarkdown,
          humanNotes: patch.humanNotes ?? found.humanNotes,
          pinnedFields: patch.pinnedFields ?? found.pinnedFields,
          status: found.status,
          analyzedCommitSha: found.analyzedCommitSha,
          analyzedBranch: found.analyzedBranch,
          analyzedPeerId: found.analyzedPeerId,
          analyzedAt: found.analyzedAt,
          lastDelegationId: found.lastDelegationId,
          lastError: found.lastError,
          updatedByPeerId: "peer-local",
          createdAt: found.createdAt ?? Date.now(),
          updatedAt: Date.now(),
        }
        return updated
      },
    }

    const repoDeps: RepoToolDeps = {
      listRepos: async () => [],
    }

    const handler = createMcpHandler(() =>
      buildGitMcpServer(COMMANDER_WORKSPACE_ID, "sess-cmd", {
        repoDeps,
        profileDeps,
        clusterNodes: [
          {
            peerId: "peer-local",
            peerName: "MacBook-Pro",
            isLocal: true,
            platform: "darwin",
            tags: ["macos"],
            description: "local",
            runtimes: ["claude-code"],
            runningCount: 0,
            runtimeHealth: { "claude-code": { health: "healthy", installed: true, enabled: true } },
            repos: [{ name: "potentia/core-api" }],
          },
        ],
      }),
    )

    // 1. initialize returns Layer 0 summary built from profileDeps without hitting DB
    const initResp = await rpc(handler, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    })
    const initInstructions = (initResp.result as { instructions?: string }).instructions ?? ""
    expect(initInstructions).toContain("Logical repos: 2")
    expect(initInstructions).toContain("AI与数据(1)")
    expect(initInstructions).toContain("Potentia核心平台(1)")
    expect(initInstructions).not.toContain("/work/core-api")

    // 2. tools/list contains all 4 new tools + commander approval tools
    const toolsResp = await rpc(handler, "tools/list", {}, 2)
    const toolNames = ((toolsResp.result as { tools: Array<{ name: string }> }).tools ?? []).map((t) => t.name)
    expect(toolNames).toContain("list_repo_profiles")
    expect(toolNames).toContain("get_repo_profile")
    expect(toolNames).toContain("refresh_repo_profile")
    expect(toolNames).toContain("update_repo_profile_notes")
    expect(toolNames).toContain("request_human_approval")
    expect(toolNames).toContain("list_pending_approvals")

    // 3. list_repo_profiles returns compact Layer 1 objects (NO profileMarkdown, NO structuredData)
    const listResp = await rpc(
      handler,
      "tools/call",
      {
        name: "list_repo_profiles",
        arguments: { domain: "Potentia核心平台", env_tag: "linux", peer: "GPU", status: "ready" },
      },
      3,
    )
    const listJson = parseToolJson(listResp) as {
      total: number
      profiles: Array<Record<string, unknown>>
    }
    expect(listFilters[listFilters.length - 1]).toEqual({
      query: undefined,
      domain: "Potentia核心平台",
      envTag: "linux",
      peer: "GPU",
      status: "ready",
    })
    expect(listJson.total).toBe(1)
    const first = listJson.profiles[0]
    expect(first).toEqual({
      repoKey: "github.com/potentia/core-api",
      displayName: "potentia/core-api",
      domainGroup: "Potentia核心平台",
      summaryOneLiner: "核心业务网关与订单编排服务",
      envConstraints: ["PostgreSQL 16", "Linux x86_64"],
      status: "ready",
      peers: ["MacBook-Pro", "GPU-Workstation"],
    })
    expect(first).not.toHaveProperty("profileMarkdown")
    expect(first).not.toHaveProperty("structuredData")

    // 4. get_repo_profile returns full Layer 2 details (lookup via peer~ qualified ID)
    const getResp = await rpc(
      handler,
      "tools/call",
      { name: "get_repo_profile", arguments: { repo: "peer~peer-gpu~r-ml" } },
      4,
    )
    const getJson = parseToolJson(getResp)
    expect(getJson.repoKey).toBe("github.com/potentia/ml-trainer")
    expect(getJson.profileMarkdown).toContain("分布式模型训练与评估管线")
    expect((getJson.structuredData as { techStack: string[] }).techStack).toEqual(["Python", "PyTorch"])
    expect(getJson.analyzedCommitSha).toBe("def5678")
    expect(getJson.analyzedBranch).toBe("main")
    expect(getJson.status).toBe("stale")
    expect(Array.isArray(getJson.instances)).toBe(true)

    // 4b. get_repo_profile missing repo gives clear error
    const missingResp = await rpc(
      handler,
      "tools/call",
      { name: "get_repo_profile", arguments: { repo: "nonexistent-repo" } },
      5,
    )
    expect((missingResp.result as { isError?: boolean }).isError).toBe(true)
    expect(getToolText(missingResp)).toContain("list_repo_profiles")

    // 5. refresh_repo_profile triggers explorer and returns job summary + targets
    const refreshResp = await rpc(
      handler,
      "tools/call",
      { name: "refresh_repo_profile", arguments: { mode: "stale", force: true } },
      6,
    )
    const refreshJson = parseToolJson(refreshResp)
    expect(refreshCalls[0]).toEqual({ mode: "stale", repo: undefined, force: true })
    expect(refreshJson.jobId).toBe("profjob_abc123")
    expect(refreshJson.status).toBe("running")
    expect(refreshJson.total).toBe(1)
    expect((refreshJson.targets as Array<{ targetPeerName: string }>)[0]?.targetPeerName).toBe("GPU-Workstation")

    // 6. update_repo_profile_notes persists protected human fields
    const updateResp = await rpc(
      handler,
      "tools/call",
      {
        name: "update_repo_profile_notes",
        arguments: {
          repo: "github.com/potentia/core-api",
          human_notes: "严禁直接修改 migrations/ 目录，必须走审批",
          domain_group: "核心交易域",
          summary_one_liner: "订单编排核心网关",
          pinned_fields: ["domainGroup", "summaryOneLiner"],
        },
      },
      7,
    )
    const updateJson = parseToolJson(updateResp) as { ok: boolean; profile: Record<string, unknown> }
    expect(updateJson.ok).toBe(true)
    expect(updateJson.profile.domainGroup).toBe("核心交易域")
    expect(updateJson.profile.humanNotes).toContain("严禁直接修改 migrations/")
    expect(updateJson.profile.pinnedFields).toEqual(["domainGroup", "summaryOneLiner"])
    expect(notePatches[0]).toEqual({
      repo: "github.com/potentia/core-api",
      patch: {
        humanNotes: "严禁直接修改 migrations/ 目录，必须走审批",
        domainGroup: "核心交易域",
        summaryOneLiner: "订单编排核心网关",
        pinnedFields: ["domainGroup", "summaryOneLiner"],
      },
    })

    // 6b. update_repo_profile_notes rejects empty patch
    const emptyPatchResp = await rpc(
      handler,
      "tools/call",
      { name: "update_repo_profile_notes", arguments: { repo: "github.com/potentia/core-api" } },
      8,
    )
    expect((emptyPatchResp.result as { isError?: boolean }).isError).toBe(true)
  })

  test("restricts refresh_repo_profile and update_repo_profile_notes exclusively to __commander__ workspace", async () => {
    const sampleProfiles = makeSampleProfiles()
    let refreshInvoked = false
    let updateInvoked = false

    const profileDeps: CommanderProfileToolDeps = {
      listRepoProfiles: async () => sampleProfiles,
      getRepoProfile: async (identifier) => sampleProfiles.find((p) => p.repoKey === identifier) ?? null,
      startRefresh: async () => {
        refreshInvoked = true
        throw new Error("should not be called from business repo session")
      },
      updateHumanProfile: async () => {
        updateInvoked = true
        throw new Error("should not be called from business repo session")
      },
    }

    const businessHandler = createMcpHandler(() =>
      buildGitMcpServer("repo-business-subsession", "sess-sub-depth-2", {
        repoDeps: { listRepos: async () => [] },
        profileDeps,
        isCommander: true,
      }),
    )

    await rpc(businessHandler, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "sub-agent", version: "1.0.0" },
    })

    const toolsResp = await rpc(businessHandler, "tools/list", {}, 2)
    const toolNames = ((toolsResp.result as { tools: Array<{ name: string }> }).tools ?? []).map((t) => t.name)

    // Read-only profile tools remain available
    expect(toolNames).toContain("list_repo_profiles")
    expect(toolNames).toContain("get_repo_profile")
    // Write-capable profile tools must NOT be registered outside __commander__
    expect(toolNames).not.toContain("refresh_repo_profile")
    expect(toolNames).not.toContain("update_repo_profile_notes")

    // Attempting to call unregistered refresh_repo_profile fails without invoking startRefresh
    const callResp = await rpc(
      businessHandler,
      "tools/call",
      { name: "refresh_repo_profile", arguments: { mode: "all" } },
      3,
    )
    const hasError = Boolean(callResp.error) || Boolean((callResp.result as { isError?: boolean } | undefined)?.isError)
    expect(hasError).toBe(true)
    expect(refreshInvoked).toBe(false)
    expect(updateInvoked).toBe(false)
  })
})

describe("Cross-peer list_repos aggregation & read-only MCP proxy", () => {
  test("aggregates local + peer repos, proxies peer~ & unique remote names via inspect routes, and handles offline peers", async () => {
    const localDir = makeTempRepo("fs-local-api-", {
      "package.json": JSON.stringify({ name: "local-api", description: "Local REST service" }),
      "README.md": "# Local API\n\nRuns on MacBook.\n",
      "src/index.ts": "export const SERVICE = 'local-api'\n",
    })

    const remoteDir = makeTempRepo("fs-remote-ml-", {
      "pyproject.toml": '[project]\nname = "ml-trainer"\ndescription = "Remote GPU training pipeline"\n',
      "README.md": "# ML Trainer\n\nRuns distributed PyTorch jobs on GPU-Workstation.\n",
      "AGENTS.md": "# ML Agent Rules\n\nNever modify prod checkpoints.\n",
      "src/train.py": "LEARNING_RATE = 3e-4\nBATCH_SIZE = 32\nprint('training')\n",
      ".env": "WANDB_API_KEY=super-secret-token\n",
    })

    const localRecords: RepoRecord[] = [
      {
        id: "repo-local-1",
        name: "acme/local-api",
        gitUrl: "https://github.com/acme/local-api.git",
        localPath: localDir,
        runtimeType: "claude-code",
        status: "active",
      },
    ]

    const remoteRepoRecord: RepoRecord = {
      id: "r-ml",
      name: "acme/ml-trainer",
      gitUrl: "https://github.com/acme/ml-trainer.git",
      localPath: remoteDir,
      runtimeType: "opencode",
      status: "active",
    }

    // Real Hono inspect routes serving the remote temp git repository!
    const remoteInspectApp = createRepoInspectRoutes({
      getRepoById: async (id) => (id === "r-ml" ? remoteRepoRecord : null),
      getActivityCounts: async () => ({ openIssuesCount: 3, openPrsCount: 1, activeWorkspacesCount: 2 }),
    })

    const onlinePeer = makeFakePeerRow("peer-gpu", "GPU-Workstation", 1)
    const offlinePeer = makeFakePeerRow("peer-offline", "Linux-Offline", 1)
    const failingPeer = makeFakePeerRow("peer-flaky", "Flaky-Node", 1)

    const remotePeerRepos: RemotePeerRepoRecord[] = [
      {
        id: "peer~peer-gpu~r-ml",
        qualifiedRepoId: "peer~peer-gpu~r-ml",
        remoteRepoId: "r-ml",
        peerId: "peer-gpu",
        peerName: "GPU-Workstation",
        name: "acme/ml-trainer",
        gitUrl: "https://github.com/acme/ml-trainer.git",
        localPath: remoteDir,
        branch: "main",
        status: "active",
        runtimeType: "opencode",
      },
    ]

    const forwardedPaths: string[] = []

    const peerProxy: PeerReadProxyDeps = {
      getLocalPeerMeta: async () => ({ peerId: "peer-local", peerName: "MacBook-Pro" }),
      listRemoteRepos: async () => remotePeerRepos,
      resolvePeer: async (peerId) => {
        if (peerId === "peer-gpu") return { peer: onlinePeer, online: true }
        if (peerId === "peer-offline") return { peer: offlinePeer, online: false }
        if (peerId === "peer-flaky") return { peer: failingPeer, online: true }
        return null
      },
      fetchPeerJson: async <T>(peer: PeerRow, path: string) => {
        forwardedPaths.push(`${peer.id}:${path}`)
        if (peer.id === "peer-flaky") {
          return { ok: false, error: "ECONNREFUSED: peer dropped connection" }
        }
        // Strip `/api/repos` prefix to dispatch directly to `remoteInspectApp`
        const localPath = path.replace(/^\/api\/repos/, "")
        const res = await remoteInspectApp.fetch(new Request(`http://peer-gpu.local${localPath}`))
        if (!res.ok) {
          return { ok: false, error: await res.text(), status: res.status }
        }
        return { ok: true, data: (await res.json()) as T, status: res.status }
      },
    }

    const handler = createMcpHandler(() =>
      buildGitMcpServer(COMMANDER_WORKSPACE_ID, "sess-cmd-proxy", {
        repoDeps: {
          listRepos: async () => localRecords,
          peerProxy,
        },
      }),
    )

    await rpc(handler, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    })

    // 1. list_repos aggregates local + online peer repos with peer metadata
    const listReposResp = await rpc(handler, "tools/call", { name: "list_repos", arguments: {} }, 2)
    const listReposJson = parseToolJson(listReposResp) as {
      total: number
      localCount: number
      remoteCount: number
      repos: Array<Record<string, unknown>>
    }
    expect(listReposJson.total).toBe(2)
    expect(listReposJson.localCount).toBe(1)
    expect(listReposJson.remoteCount).toBe(1)
    const localItem = listReposJson.repos.find((r) => r.id === "repo-local-1")
    expect(localItem?.isRemote).toBe(false)
    expect(localItem?.peerId).toBe("peer-local")
    expect(localItem?.peerName).toBe("MacBook-Pro")
    expect(localItem?.qualifiedRepoId).toBe("repo-local-1")

    const remoteItem = listReposJson.repos.find((r) => r.qualifiedRepoId === "peer~peer-gpu~r-ml")
    expect(remoteItem?.isRemote).toBe(true)
    expect(remoteItem?.peerId).toBe("peer-gpu")
    expect(remoteItem?.peerName).toBe("GPU-Workstation")
    expect(remoteItem?.name).toBe("acme/ml-trainer")

    // 2. get_repo_overview via explicit peer~<peerId>~<innerRepoId>
    const overviewResp = await rpc(
      handler,
      "tools/call",
      { name: "get_repo_overview", arguments: { repo: "peer~peer-gpu~r-ml" } },
      3,
    )
    const overviewJson = parseToolJson(overviewResp)
    expect(overviewJson.id).toBe("peer~peer-gpu~r-ml")
    expect(overviewJson.isRemote).toBe(true)
    expect(overviewJson.peerId).toBe("peer-gpu")
    expect(overviewJson.peerName).toBe("GPU-Workstation")
    expect(overviewJson.agentsMdExcerpt).toContain("Never modify prod checkpoints.")
    expect(overviewJson.openIssuesCount).toBe(3)
    expect(overviewJson.openPrsCount).toBe(1)
    expect(forwardedPaths).toContain("peer-gpu:/api/repos/r-ml/overview")

    // 3. list_repo_files via unique remote repo short name (`ml-trainer`)
    const filesResp = await rpc(
      handler,
      "tools/call",
      { name: "list_repo_files", arguments: { repo: "ml-trainer", max_depth: 2 } },
      4,
    )
    const filesJson = parseToolJson(filesResp) as {
      isRemote: boolean
      repoId: string
      peerName: string
      entries: Array<{ path: string; type: string }>
    }
    expect(filesJson.isRemote).toBe(true)
    expect(filesJson.repoId).toBe("peer~peer-gpu~r-ml")
    expect(filesJson.peerName).toBe("GPU-Workstation")
    expect(filesJson.entries.some((e) => e.path === "src/train.py")).toBe(true)
    // Sensitive .env must remain hidden by remote repo-fs
    expect(filesJson.entries.some((e) => e.path === ".env")).toBe(false)

    // 4. read_repo_file on remote peer succeeds for normal source file & blocks .env
    const readResp = await rpc(
      handler,
      "tools/call",
      { name: "read_repo_file", arguments: { repo: "peer~peer-gpu~r-ml", path: "src/train.py", max_lines: 2 } },
      5,
    )
    const readJson = parseToolJson(readResp)
    expect(readJson.isRemote).toBe(true)
    expect(readJson.repoId).toBe("peer~peer-gpu~r-ml")
    expect(readJson.content).toContain("LEARNING_RATE = 3e-4")
    expect(readJson.truncated).toBe(true)

    const envBlockedResp = await rpc(
      handler,
      "tools/call",
      { name: "read_repo_file", arguments: { repo: "peer~peer-gpu~r-ml", path: ".env" } },
      6,
    )
    expect((envBlockedResp.result as { isError?: boolean }).isError).toBe(true)
    expect(getToolText(envBlockedResp)).toContain("Access denied")

    // 5. search_repo_code on remote peer rewrites match repoId to qualified ID
    const searchResp = await rpc(
      handler,
      "tools/call",
      { name: "search_repo_code", arguments: { repo: "peer~peer-gpu~r-ml", query: "LEARNING_RATE" } },
      7,
    )
    const searchJson = parseToolJson(searchResp) as {
      isRemote: boolean
      totalMatches: number
      matches: Array<{ repoId: string; filePath: string; text: string }>
    }
    expect(searchJson.isRemote).toBe(true)
    expect(searchJson.totalMatches).toBe(1)
    expect(searchJson.matches[0]?.repoId).toBe("peer~peer-gpu~r-ml")
    expect(searchJson.matches[0]?.filePath).toBe("src/train.py")

    // 6. Offline peer returns friendly fallback error explicitly mentioning get_repo_profile
    const offlineResp = await rpc(
      handler,
      "tools/call",
      { name: "read_repo_file", arguments: { repo: "peer~peer-offline~r-old", path: "README.md" } },
      8,
    )
    expect((offlineResp.result as { isError?: boolean }).isError).toBe(true)
    const offlineMsg = getToolText(offlineResp)
    expect(offlineMsg).toContain("Linux-Offline")
    expect(offlineMsg).toContain("离线")
    expect(offlineMsg).toContain("get_repo_profile")

    // 7. Network failure on an online peer also degrades cleanly to get_repo_profile guidance
    const flakyResp = await rpc(
      handler,
      "tools/call",
      { name: "get_repo_overview", arguments: { repo: "peer~peer-flaky~r-99" } },
      9,
    )
    expect((flakyResp.result as { isError?: boolean }).isError).toBe(true)
    const flakyMsg = getToolText(flakyResp)
    expect(flakyMsg).toContain("Flaky-Node")
    expect(flakyMsg).toContain("get_repo_profile")
  })
})
