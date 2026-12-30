import { describe, expect, mock, test } from "bun:test"
import { createDefaultCommanderConfig } from "../../../src/lib/commander-config-service"
import {
  buildRepoProfileExplorationPrompt,
  CommanderProfileExplorer,
  parseRepoProfileExplorationOutput,
} from "../../../src/lib/commander-profile-explorer"
import {
  type CommanderRepoProfileRecord,
  type CommanderRepoProfileView,
  mergeMachineProfileUpdate,
  normalizeStructuredData,
} from "../../../src/lib/commander-repo-profile-service"
import { COMMANDER_WORKSPACE_ID, type CommanderError } from "../../../src/lib/commander-service"
import type { ClusterNodeInfo, DelegationApiItem, DispatchDelegationParams } from "../../../src/lib/delegation-service"
import { resolveStaticNodeRuntimeHealth } from "../../../src/lib/runtime-health"

const SAMPLE_MARKDOWN_BODY = `## 1. 一句话定位与归属
- 一句话定位：多节点多 Agent 研发指挥与编排控制面
- 归属与阶段：平台基础架构团队 / production
- 基线版本：分支 \`main\`，提交 \`f078297\`

## 2. 核心能力与职责边界
- **核心能力**：
  - 跨节点委派任务调度与运行态健康熔断
  - 仓库画像持久化与人工审批门禁
- **非目标 / 职责边界**：
  - 不替代 GitHub Actions 等 CI/CD 执行器
  - 不直接托管生产数据库

## 3. 技术栈与运行环境
- **技术栈**：TypeScript、Bun、Hono、Drizzle ORM、React
- **运行环境约束**：PostgreSQL 16、macOS / Linux、需安装至少一个 AI CLI 运行时

## 4. 跨仓上下游与外部依赖
- **上游依赖**：GitHub / Gitea、OpenCode / Claude Code / Codex CLI
- **下游消费方**：研发工程师 Web 控制台、MCP 客户端
- **通信协议 / 接口**：HTTP REST、WebSocket、MCP

## 5. 机械验收命令
- **Build**：\`bun run build\`
- **Test**：\`bun run test\`
- **Lint / Typecheck**：\`bun run lint && bun run typecheck\`
- **命令来源**：\`package.json\`

## 6. 高危红线与协作规范
- **高危路径**：\`packages/server/drizzle/\`、\`packages/server/src/lib/peers/\`
- **协作规范**：
  - 禁止直接 push 到 main 分支
  - 数据库 schema 变更必须配套迁移 SQL`

const SAMPLE_JSON_METADATA = {
  domainGroup: "platform",
  summaryOneLiner: "多节点多 Agent 研发指挥与编排控制面",
  analyzedBranch: "main",
  analyzedCommitSha: "f078297",
  positioning: {
    summary: "多节点多 Agent 研发指挥与编排控制面",
    ownership: "platform-core",
    stage: "production",
  },
  capabilities: ["跨节点委派调度", "运行态健康熔断", "仓库画像管理"],
  nonGoals: ["不替代 CI/CD 执行器"],
  techStack: ["TypeScript", "Bun", "Hono", "React"],
  envConstraints: ["PostgreSQL 16", "macOS / Linux"],
  relations: {
    upstream: ["GitHub", "Gitea"],
    downstream: ["Web 控制台", "MCP 客户端"],
    protocols: ["HTTP", "WebSocket", "MCP"],
  },
  verifyCommands: {
    build: "bun run build",
    test: "bun run test",
    lint: "bun run lint && bun run typecheck",
    sources: ["package.json"],
  },
  redlines: {
    highRiskPaths: ["packages/server/drizzle/"],
    collaborationRules: ["禁止直接 push 到 main"],
  },
}

const SAMPLE_FULL_OUTPUT = `${SAMPLE_MARKDOWN_BODY}

---

\`\`\`json
${JSON.stringify(SAMPLE_JSON_METADATA, null, 2)}
\`\`\`
`

function makeNode(
  peerId: string,
  peerName: string,
  isLocal: boolean,
  repos: ClusterNodeInfo["repos"],
): ClusterNodeInfo {
  return {
    peerId,
    peerName,
    isLocal,
    status: "online",
    platform: isLocal ? "darwin" : "linux",
    hostname: peerName.toLowerCase(),
    runtimes: ["claude-code", "codex"],
    runtimeHealth: resolveStaticNodeRuntimeHealth(
      { peerId, isLocal, runtimes: ["claude-code", "codex"] },
      1_700_000_000_000,
    ),
    tags: isLocal ? ["macos"] : ["linux"],
    description: "",
    latencyMs: isLocal ? 0 : 10,
    runningCount: 0,
    repoCount: repos.length,
    repos,
  }
}

function makeProfileView(overrides: Partial<CommanderRepoProfileView> = {}): CommanderRepoProfileView {
  return {
    repoKey: "github.com/org/repo-a",
    displayName: "repo-a",
    gitUrl: "https://github.com/org/repo-a.git",
    domainGroup: "uncategorized",
    summaryOneLiner: null,
    structuredData: null,
    profileMarkdown: null,
    humanNotes: "",
    pinnedFields: [],
    status: "empty",
    analyzedCommitSha: null,
    analyzedBranch: null,
    analyzedPeerId: null,
    analyzedAt: null,
    lastDelegationId: null,
    lastError: null,
    updatedByPeerId: null,
    createdAt: null,
    updatedAt: null,
    persisted: false,
    instances: [],
    ...overrides,
  }
}

function makeDelegation(
  id: string,
  params: DispatchDelegationParams,
  overrides: Partial<DelegationApiItem> = {},
): DelegationApiItem {
  return {
    id,
    parentSessionId: params.parentSessionId,
    parentRepoId: params.parentRepoId,
    targetPeerId: params.peer === "local" ? null : (params.peer ?? null),
    targetPeerName: params.peer ?? "local",
    targetRepoId: params.repo ?? "repo-a",
    qualifiedRepoId: params.repo ?? "repo-a",
    targetRepoName: params.title ?? "repo-a",
    isRemote: Boolean(params.peer && params.peer !== "local"),
    childSessionId: `child_${id}`,
    customAgentId: null,
    customAgentName: null,
    runtimeType: "claude-code",
    title: params.title ?? "L0 探索",
    prompt: params.prompt,
    depth: 1,
    status: "completed",
    riskLevel: params.riskLevel ?? "L0",
    acceptanceCriteria: params.acceptanceCriteria ?? [],
    maxRounds: params.maxRounds ?? 2,
    followupCount: 0,
    artifacts: null,
    resultSummary: SAMPLE_FULL_OUTPUT,
    error: null,
    todoDone: 0,
    todoTotal: 0,
    autoWakeParent: false,
    parentWokenAt: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_001_000,
    finishedAt: 1_700_000_001_000,
    ...overrides,
  }
}

describe("buildRepoProfileExplorationPrompt", () => {
  test("includes L0 read-only constraints, all 6 Chinese sections, and JSON metadata schema", () => {
    const prompt = buildRepoProfileExplorationPrompt("fourth-spark", {
      gitUrl: "https://github.com/kinminghao/fourth-spark.git",
      repoKey: "github.com/kinminghao/fourth-spark",
    })

    expect(prompt).toContain("L0")
    expect(prompt).toContain("严禁")
    expect(prompt).toContain("README")
    expect(prompt).toContain("AGENTS.md")
    expect(prompt).toContain("git log")
    expect(prompt).toContain("## 1. 一句话定位与归属")
    expect(prompt).toContain("## 2. 核心能力与职责边界")
    expect(prompt).toContain("## 3. 技术栈与运行环境")
    expect(prompt).toContain("## 4. 跨仓上下游与外部依赖")
    expect(prompt).toContain("## 5. 机械验收命令")
    expect(prompt).toContain("## 6. 高危红线与协作规范")
    expect(prompt).toContain('"domainGroup"')
    expect(prompt).toContain('"summaryOneLiner"')
    expect(prompt).toContain('"analyzedBranch"')
    expect(prompt).toContain('"analyzedCommitSha"')
    expect(prompt).toContain('"verifyCommands"')
    expect(prompt).toContain('"redlines"')
  })
})

describe("parseRepoProfileExplorationOutput", () => {
  test("parses JSON metadata block and strips it cleanly from profileMarkdown", () => {
    const parsed = parseRepoProfileExplorationOutput(SAMPLE_FULL_OUTPUT)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return

    expect(parsed.data.source).toBe("json+markdown")
    expect(parsed.data.domainGroup).toBe("platform")
    expect(parsed.data.summaryOneLiner).toBe("多节点多 Agent 研发指挥与编排控制面")
    expect(parsed.data.analyzedBranch).toBe("main")
    expect(parsed.data.analyzedCommitSha).toBe("f078297")
    expect(parsed.data.structuredData.positioning.ownership).toBe("platform-core")
    expect(parsed.data.structuredData.capabilities).toEqual(["跨节点委派调度", "运行态健康熔断", "仓库画像管理"])
    expect(parsed.data.structuredData.nonGoals).toEqual(["不替代 CI/CD 执行器"])
    expect(parsed.data.structuredData.techStack).toEqual(["TypeScript", "Bun", "Hono", "React"])
    expect(parsed.data.structuredData.envConstraints).toEqual(["PostgreSQL 16", "macOS / Linux"])
    expect(parsed.data.structuredData.relations.protocols).toEqual(["HTTP", "WebSocket", "MCP"])
    expect(parsed.data.structuredData.verifyCommands.test).toBe("bun run test")
    expect(parsed.data.structuredData.redlines.highRiskPaths).toEqual(["packages/server/drizzle/"])

    // JSON fence and trailing divider must be stripped from profileMarkdown
    expect(parsed.data.profileMarkdown).toContain("## 1. 一句话定位与归属")
    expect(parsed.data.profileMarkdown).toContain("## 6. 高危红线与协作规范")
    expect(parsed.data.profileMarkdown).not.toContain("```json")
    expect(parsed.data.profileMarkdown).not.toContain('"domainGroup"')
    expect(parsed.data.profileMarkdown.endsWith("---")).toBe(false)
  })

  test("falls back to structured Markdown regex extraction when JSON block is omitted", () => {
    const parsed = parseRepoProfileExplorationOutput(SAMPLE_MARKDOWN_BODY)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return

    expect(parsed.data.source).toBe("markdown_fallback")
    expect(parsed.data.summaryOneLiner).toBe("多节点多 Agent 研发指挥与编排控制面")
    expect(parsed.data.analyzedBranch).toBe("main")
    expect(parsed.data.analyzedCommitSha).toBe("f078297")
    expect(parsed.data.structuredData.capabilities).toEqual([
      "跨节点委派任务调度与运行态健康熔断",
      "仓库画像持久化与人工审批门禁",
    ])
    expect(parsed.data.structuredData.nonGoals).toEqual([
      "不替代 GitHub Actions 等 CI/CD 执行器",
      "不直接托管生产数据库",
    ])
    expect(parsed.data.structuredData.techStack).toEqual(["TypeScript", "Bun", "Hono", "Drizzle ORM", "React"])
    expect(parsed.data.structuredData.envConstraints).toEqual([
      "PostgreSQL 16",
      "macOS",
      "Linux",
      "需安装至少一个 AI CLI 运行时",
    ])
    expect(parsed.data.structuredData.verifyCommands).toEqual({
      build: "bun run build",
      test: "bun run test",
      lint: "bun run lint && bun run typecheck",
      sources: ["package.json"],
    })
    expect(parsed.data.structuredData.redlines.highRiskPaths).toEqual([
      "packages/server/drizzle/",
      "packages/server/src/lib/peers/",
    ])
    expect(parsed.data.structuredData.redlines.collaborationRules).toEqual([
      "禁止直接 push 到 main 分支",
      "数据库 schema 变更必须配套迁移 SQL",
    ])
    expect(parsed.data.profileMarkdown).toContain("## 5. 机械验收命令")
  })

  test("returns error for empty, garbage, or JSON-only output lacking valid Markdown", () => {
    expect(parseRepoProfileExplorationOutput("").ok).toBe(false)
    expect(parseRepoProfileExplorationOutput("   \n\t  ").ok).toBe(false)
    expect(parseRepoProfileExplorationOutput("Sorry, I could not inspect this repository.").ok).toBe(false)
    expect(parseRepoProfileExplorationOutput("## 标题\n").ok).toBe(false)

    const jsonOnly = `\`\`\`json\n${JSON.stringify(SAMPLE_JSON_METADATA)}\n\`\`\``
    const jsonOnlyRes = parseRepoProfileExplorationOutput(jsonOnly)
    expect(jsonOnlyRes.ok).toBe(false)
  })
})

describe("CommanderProfileExplorer", () => {
  test("filters targets accurately across single, missing, stale, all modes and skips offline repos", async () => {
    const nodeLocal = makeNode("peer-local", "MacBook-Pro", true, [
      {
        id: "r-empty",
        remoteRepoId: "r-empty",
        name: "repo-empty",
        gitUrl: "https://github.com/org/repo-empty.git",
        localPath: "/repos/empty",
        status: "idle",
        runtimeType: "claude-code",
        worktreeEnabled: false,
      },
      {
        id: "r-stale",
        remoteRepoId: "r-stale",
        name: "repo-stale",
        gitUrl: "https://github.com/org/repo-stale.git",
        localPath: "/repos/stale",
        status: "idle",
        runtimeType: "claude-code",
        worktreeEnabled: false,
      },
      {
        id: "r-ready",
        remoteRepoId: "r-ready",
        name: "repo-ready",
        gitUrl: "https://github.com/org/repo-ready.git",
        localPath: "/repos/ready",
        status: "idle",
        runtimeType: "claude-code",
        worktreeEnabled: false,
      },
      {
        id: "r-failed",
        remoteRepoId: "r-failed",
        name: "repo-failed",
        gitUrl: "https://github.com/org/repo-failed.git",
        localPath: "/repos/failed",
        status: "idle",
        runtimeType: "claude-code",
        worktreeEnabled: false,
      },
    ])

    const profiles: CommanderRepoProfileView[] = [
      makeProfileView({ repoKey: "github.com/org/repo-empty", displayName: "repo-empty", status: "empty" }),
      makeProfileView({ repoKey: "github.com/org/repo-stale", displayName: "repo-stale", status: "stale" }),
      makeProfileView({ repoKey: "github.com/org/repo-ready", displayName: "repo-ready", status: "ready" }),
      makeProfileView({ repoKey: "github.com/org/repo-failed", displayName: "repo-failed", status: "failed" }),
      makeProfileView({
        repoKey: "github.com/org/repo-offline",
        displayName: "repo-offline",
        gitUrl: "https://github.com/org/repo-offline.git",
        status: "empty",
        instances: [],
      }),
    ]

    let seq = 0
    const dispatchedRepos: string[] = []
    const dispatchSpy = mock(async (params: DispatchDelegationParams) => {
      seq += 1
      dispatchedRepos.push(params.repo ?? "")
      expect(params.parentRepoId).toBe(COMMANDER_WORKSPACE_ID)
      expect(params.riskLevel).toBe("L0")
      expect(params.maxRounds).toBe(2)
      expect(params.autoWakeParent).toBe(false)
      return makeDelegation(`del_${seq}`, params)
    })

    const explorer = new CommanderProfileExplorer({
      listRepoProfiles: mock(async () => profiles),
      listClusterNodes: mock(async () => [nodeLocal]),
      getCommanderConfig: mock(async () => createDefaultCommanderConfig()),
      setProfileStatus: mock(async (repoKey, status) => ({
        ...makeProfileView({ repoKey, status }),
        createdAt: 1,
        updatedAt: 1,
      })),
      upsertMachineProfile: mock(async (input) => mergeMachineProfileUpdate(null, input)),
      dispatchDelegatedTask: dispatchSpy,
      waitForDelegations: mock(async (ids) => ({
        tasks: ids.map((id) =>
          makeDelegation(id, { parentSessionId: "p", parentRepoId: "__commander__", prompt: "x" }),
        ),
        allDone: true,
        waitingForHuman: false,
        timedOut: false,
      })),
    })

    // 1. mode: "missing" -> repo-empty + repo-failed dispatched, repo-offline skipped
    const missingJob = await explorer.startRefresh({ mode: "missing" })
    const missingDone = await explorer.waitForJob(missingJob.id)
    expect(missingDone?.status).toBe("completed")
    expect(missingDone?.total).toBe(3)
    expect(missingDone?.succeeded).toBe(2)
    expect(missingDone?.skipped).toBe(1)
    expect(missingDone?.completed).toBe(3)
    expect(dispatchedRepos.sort()).toEqual(["r-empty", "r-failed"])
    expect(missingDone?.items.find((i) => i.repoKey === "github.com/org/repo-offline")?.status).toBe("skipped")

    // 2. mode: "stale" -> only repo-stale
    dispatchedRepos.length = 0
    const staleJob = await explorer.startRefresh({ mode: "stale" })
    const staleDone = await explorer.waitForJob(staleJob.id)
    expect(staleDone?.total).toBe(1)
    expect(staleDone?.succeeded).toBe(1)
    expect(dispatchedRepos).toEqual(["r-stale"])

    // 3. mode: "single" -> repo-ready
    dispatchedRepos.length = 0
    const singleJob = await explorer.startRefresh({ mode: "single", repo: "repo-ready" })
    const singleDone = await explorer.waitForJob(singleJob.id)
    expect(singleDone?.total).toBe(1)
    expect(singleDone?.succeeded).toBe(1)
    expect(dispatchedRepos).toEqual(["r-ready"])

    // 4. mode: "single" unknown repo -> CommanderError 404
    await expect(explorer.startRefresh({ mode: "single", repo: "does-not-exist" })).rejects.toMatchObject({
      name: "CommanderError",
      status: 404,
    } satisfies Partial<CommanderError>)

    // 5. mode: "all" -> all 4 online + 1 offline skipped
    dispatchedRepos.length = 0
    const allJob = await explorer.startRefresh({ mode: "all" })
    const allDone = await explorer.waitForJob(allJob.id)
    expect(allDone?.total).toBe(5)
    expect(allDone?.succeeded).toBe(4)
    expect(allDone?.skipped).toBe(1)

    // 6. Empty target returns completed empty job immediately
    const emptyExplorer = new CommanderProfileExplorer({
      listRepoProfiles: mock(async () => [makeProfileView({ status: "ready" })]),
      listClusterNodes: mock(async () => [nodeLocal]),
      getCommanderConfig: mock(async () => createDefaultCommanderConfig()),
    })
    const emptyJob = await emptyExplorer.startRefresh({ mode: "stale" })
    expect(emptyJob.status).toBe("completed")
    expect(emptyJob.total).toBe(0)
    expect(emptyJob.finishedAt).not.toBeNull()
  })

  test("strictly enforces routingPolicy.maxConcurrencyPerNode per target node while running nodes in parallel", async () => {
    const nodeARepos = Array.from({ length: 6 }, (_, i) => ({
      id: `a-${i}`,
      remoteRepoId: `a-${i}`,
      name: `node-a-repo-${i}`,
      gitUrl: `https://github.com/org/node-a-repo-${i}.git`,
      localPath: `/a/${i}`,
      status: "idle",
      runtimeType: "claude-code",
      worktreeEnabled: false,
    }))
    const nodeBRepos = Array.from({ length: 4 }, (_, i) => ({
      id: `peer~peer-b~b-${i}`,
      remoteRepoId: `b-${i}`,
      name: `node-b-repo-${i}`,
      gitUrl: `https://github.com/org/node-b-repo-${i}.git`,
      localPath: `/b/${i}`,
      status: "idle",
      runtimeType: "codex",
      worktreeEnabled: false,
    }))

    const nodeA = makeNode("peer-a", "Node-A", true, nodeARepos)
    const nodeB = makeNode("peer-b", "Node-B", false, nodeBRepos)

    const profiles: CommanderRepoProfileView[] = [
      ...nodeARepos.map((r) => makeProfileView({ repoKey: `github.com/org/${r.name}`, displayName: r.name })),
      ...nodeBRepos.map((r) => makeProfileView({ repoKey: `github.com/org/${r.name}`, displayName: r.name })),
    ]

    const limit = 2
    const activeByNode = new Map<string, number>()
    const maxObservedByNode = new Map<string, number>()
    let activeTotal = 0
    let maxObservedTotal = 0
    let seq = 0
    const delegationNodeMap = new Map<string, string>()

    const config = createDefaultCommanderConfig()
    config.routingPolicy.maxConcurrencyPerNode = limit

    const explorer = new CommanderProfileExplorer({
      listRepoProfiles: mock(async () => profiles),
      listClusterNodes: mock(async () => [nodeA, nodeB]),
      getCommanderConfig: mock(async () => config),
      setProfileStatus: mock(async (repoKey, status) => ({
        ...makeProfileView({ repoKey, status }),
        createdAt: 1,
        updatedAt: 1,
      })),
      upsertMachineProfile: mock(async (input) => mergeMachineProfileUpdate(null, input)),
      dispatchDelegatedTask: mock(async (params) => {
        seq += 1
        const id = `del_conc_${seq}`
        const nodeKey = params.peer === "local" ? "peer-a" : (params.peer ?? "peer-a")
        delegationNodeMap.set(id, nodeKey)

        const nextNodeActive = (activeByNode.get(nodeKey) ?? 0) + 1
        activeByNode.set(nodeKey, nextNodeActive)
        maxObservedByNode.set(nodeKey, Math.max(maxObservedByNode.get(nodeKey) ?? 0, nextNodeActive))

        activeTotal += 1
        maxObservedTotal = Math.max(maxObservedTotal, activeTotal)
        return makeDelegation(id, params)
      }),
      waitForDelegations: mock(async (ids) => {
        await new Promise((resolve) => setTimeout(resolve, 25))
        for (const id of ids) {
          const nodeKey = delegationNodeMap.get(id) ?? "peer-a"
          activeByNode.set(nodeKey, Math.max(0, (activeByNode.get(nodeKey) ?? 1) - 1))
          activeTotal = Math.max(0, activeTotal - 1)
        }
        return {
          tasks: ids.map((id) =>
            makeDelegation(id, { parentSessionId: "p", parentRepoId: "__commander__", prompt: "x" }),
          ),
          allDone: true,
          waitingForHuman: false,
          timedOut: false,
        }
      }),
    })

    const job = await explorer.startRefresh({ mode: "all" })
    const finished = await explorer.waitForJob(job.id)

    expect(finished?.status).toBe("completed")
    expect(finished?.succeeded).toBe(10)
    expect(finished?.failed).toBe(0)
    expect(maxObservedByNode.get("peer-a")).toBeLessThanOrEqual(limit)
    expect(maxObservedByNode.get("peer-b")).toBeLessThanOrEqual(limit)
    expect(maxObservedByNode.get("peer-a")).toBe(limit)
    expect(maxObservedByNode.get("peer-b")).toBe(limit)
    // Both nodes ran concurrently (up to limit * 2 = 4)
    expect(maxObservedTotal).toBeGreaterThan(limit)
    expect(maxObservedTotal).toBeLessThanOrEqual(limit * 2)
  })

  test("isolates single repo failure with lastError while succeeding sibling repos and preserving humanNotes & pinnedFields", async () => {
    const nodeLocal = makeNode("peer-local", "MacBook-Pro", true, [
      {
        id: "r-ok",
        remoteRepoId: "r-ok",
        name: "repo-ok",
        gitUrl: "https://github.com/org/repo-ok.git",
        localPath: "/repos/ok",
        status: "idle",
        runtimeType: "claude-code",
        worktreeEnabled: false,
      },
      {
        id: "r-fail",
        remoteRepoId: "r-fail",
        name: "repo-fail",
        gitUrl: "https://github.com/org/repo-fail.git",
        localPath: "/repos/fail",
        status: "idle",
        runtimeType: "claude-code",
        worktreeEnabled: false,
      },
      {
        id: "r-md",
        remoteRepoId: "r-md",
        name: "repo-md",
        gitUrl: "https://github.com/org/repo-md.git",
        localPath: "/repos/md",
        status: "idle",
        runtimeType: "claude-code",
        worktreeEnabled: false,
      },
    ])

    // Stateful in-memory profile store backed by real mergeMachineProfileUpdate
    const store = new Map<string, CommanderRepoProfileRecord>([
      [
        "github.com/org/repo-ok",
        {
          repoKey: "github.com/org/repo-ok",
          displayName: "repo-ok",
          gitUrl: "https://github.com/org/repo-ok.git",
          domainGroup: "pinned-domain",
          summaryOneLiner: "old summary",
          structuredData: normalizeStructuredData({ techStack: ["Legacy"] }),
          profileMarkdown: "old",
          humanNotes: "人工备注：绝对不可被自动刷新覆盖",
          pinnedFields: ["domainGroup"],
          status: "stale",
          analyzedCommitSha: "oldsha",
          analyzedBranch: "main",
          analyzedPeerId: "peer-local",
          analyzedAt: 1_600_000_000_000,
          lastDelegationId: null,
          lastError: null,
          updatedByPeerId: "peer-local",
          createdAt: 1_600_000_000_000,
          updatedAt: 1_600_000_000_000,
        },
      ],
      [
        "github.com/org/repo-fail",
        {
          repoKey: "github.com/org/repo-fail",
          displayName: "repo-fail",
          gitUrl: "https://github.com/org/repo-fail.git",
          domainGroup: "backend",
          summaryOneLiner: null,
          structuredData: null,
          profileMarkdown: null,
          humanNotes: "失败仓的人工备注也要保留",
          pinnedFields: [],
          status: "empty",
          analyzedCommitSha: null,
          analyzedBranch: null,
          analyzedPeerId: null,
          analyzedAt: null,
          lastDelegationId: null,
          lastError: null,
          updatedByPeerId: null,
          createdAt: 1_600_000_000_000,
          updatedAt: 1_600_000_000_000,
        },
      ],
    ])

    const initialOk = store.get("github.com/org/repo-ok")
    const initialFail = store.get("github.com/org/repo-fail")
    if (!initialOk || !initialFail) throw new Error("expected initial records")

    const views: CommanderRepoProfileView[] = [
      { ...initialOk, persisted: true, instances: [] },
      { ...initialFail, persisted: true, instances: [] },
      makeProfileView({
        repoKey: "github.com/org/repo-md",
        displayName: "repo-md",
        gitUrl: "https://github.com/org/repo-md.git",
        status: "empty",
      }),
    ]

    const taskResults = new Map<string, DelegationApiItem>()

    const explorer = new CommanderProfileExplorer({
      listRepoProfiles: mock(async () => views),
      listClusterNodes: mock(async () => [nodeLocal]),
      getCommanderConfig: mock(async () => createDefaultCommanderConfig()),
      setProfileStatus: mock(async (repoKey, status, meta) => {
        const existing = store.get(repoKey)
        const next: CommanderRepoProfileRecord = existing
          ? {
              ...existing,
              status,
              lastDelegationId:
                meta?.lastDelegationId !== undefined ? (meta.lastDelegationId ?? null) : existing.lastDelegationId,
              lastError: meta?.lastError !== undefined ? (meta.lastError ?? null) : existing.lastError,
              updatedAt: 1_700_000_005_000,
            }
          : {
              ...makeProfileView({ repoKey, status }),
              lastDelegationId: meta?.lastDelegationId ?? null,
              lastError: meta?.lastError ?? null,
              createdAt: 1_700_000_005_000,
              updatedAt: 1_700_000_005_000,
            }
        store.set(repoKey, next)
        return next
      }),
      upsertMachineProfile: mock(async (input) => {
        const existing = store.get(input.repoKey) ?? null
        const merged = mergeMachineProfileUpdate(existing, input)
        store.set(input.repoKey, merged)
        return merged
      }),
      dispatchDelegatedTask: mock(async (params) => {
        const id = `del_${params.repo}`
        if (params.repo === "r-fail") {
          const failedTask = makeDelegation(id, params, {
            status: "failed",
            resultSummary: null,
            error: "Runtime CLI exited with code 1",
          })
          taskResults.set(id, failedTask)
          return failedTask
        }
        if (params.repo === "r-md") {
          const mdTask = makeDelegation(id, params, {
            status: "completed",
            resultSummary: SAMPLE_MARKDOWN_BODY,
          })
          taskResults.set(id, mdTask)
          return mdTask
        }
        const okTask = makeDelegation(id, params, {
          status: "completed",
          resultSummary: SAMPLE_FULL_OUTPUT,
        })
        taskResults.set(id, okTask)
        return okTask
      }),
      waitForDelegations: mock(async (ids) => ({
        tasks: ids.map((id) => {
          const item = taskResults.get(id)
          if (!item) throw new Error(`missing task result for ${id}`)
          return item
        }),
        allDone: true,
        waitingForHuman: false,
        timedOut: false,
      })),
      now: () => 1_700_000_123_000,
    })

    const started = await explorer.startRefresh({ mode: "all" })
    const done = await explorer.waitForJob(started.id)

    expect(done?.status).toBe("completed")
    expect(done?.total).toBe(3)
    expect(done?.completed).toBe(3)
    expect(done?.succeeded).toBe(2)
    expect(done?.failed).toBe(1)

    // repo-ok: updated with fresh machine profile, humanNotes & pinned domainGroup strictly preserved
    const okSaved = store.get("github.com/org/repo-ok")
    expect(okSaved).toBeDefined()
    expect(okSaved?.status).toBe("ready")
    expect(okSaved?.humanNotes).toBe("人工备注：绝对不可被自动刷新覆盖")
    expect(okSaved?.pinnedFields).toEqual(["domainGroup"])
    expect(okSaved?.domainGroup).toBe("pinned-domain")
    expect(okSaved?.summaryOneLiner).toBe("多节点多 Agent 研发指挥与编排控制面")
    expect(okSaved?.analyzedCommitSha).toBe("f078297")
    expect(okSaved?.analyzedBranch).toBe("main")
    expect(okSaved?.analyzedPeerId).toBe("peer-local")
    expect(okSaved?.lastDelegationId).toBe("del_r-ok")
    expect(okSaved?.lastError).toBeNull()

    // repo-fail: isolated failure persisted with lastError and intact humanNotes
    const failSaved = store.get("github.com/org/repo-fail")
    expect(failSaved).toBeDefined()
    expect(failSaved?.status).toBe("failed")
    expect(failSaved?.lastError).toBe("Runtime CLI exited with code 1")
    expect(failSaved?.lastDelegationId).toBe("del_r-fail")
    expect(failSaved?.humanNotes).toBe("失败仓的人工备注也要保留")

    // repo-md: succeeded via Markdown fallback
    const mdSaved = store.get("github.com/org/repo-md")
    expect(mdSaved).toBeDefined()
    expect(mdSaved?.status).toBe("ready")
    expect(mdSaved?.structuredData?.verifyCommands.test).toBe("bun run test")
    expect(mdSaved?.analyzedPeerId).toBe("peer-local")
  })

  test("retains at most 50 recent refresh jobs in newest-first order", async () => {
    let tick = 1_700_000_000_000
    const explorer = new CommanderProfileExplorer({
      listRepoProfiles: mock(async () => []),
      listClusterNodes: mock(async () => []),
      getCommanderConfig: mock(async () => createDefaultCommanderConfig()),
      now: () => {
        tick += 100
        return tick
      },
    })

    const createdIds: string[] = []
    for (let i = 0; i < 55; i += 1) {
      const job = await explorer.startRefresh({ mode: "missing" })
      createdIds.push(job.id)
    }

    const listed = explorer.listRefreshJobs()
    expect(listed).toHaveLength(50)
    expect(listed[0].id).toBe(createdIds[54])
    expect(listed[49].id).toBe(createdIds[5])
    expect(explorer.getRefreshJob(createdIds[0])).toBeNull()
    expect(explorer.getRefreshJob(createdIds[54])?.status).toBe("completed")
  })

  test("cancels timed-out child delegation before releasing node concurrency slot and ignores cancel errors", async () => {
    const nodeLocal = makeNode("peer-local", "MacBook-Pro", true, [
      {
        id: "r-timeout-1",
        remoteRepoId: "r-timeout-1",
        name: "repo-timeout-1",
        gitUrl: "https://github.com/org/repo-timeout-1.git",
        localPath: "/repos/timeout-1",
        status: "idle",
        runtimeType: "claude-code",
        worktreeEnabled: false,
      },
      {
        id: "r-after-timeout",
        remoteRepoId: "r-after-timeout",
        name: "repo-after-timeout",
        gitUrl: "https://github.com/org/repo-after-timeout.git",
        localPath: "/repos/after-timeout",
        status: "idle",
        runtimeType: "claude-code",
        worktreeEnabled: false,
      },
    ])

    const profiles: CommanderRepoProfileView[] = [
      makeProfileView({ repoKey: "github.com/org/repo-timeout-1", displayName: "repo-timeout-1", status: "empty" }),
      makeProfileView({
        repoKey: "github.com/org/repo-after-timeout",
        displayName: "repo-after-timeout",
        status: "empty",
      }),
    ]

    const events: string[] = []
    const cancelledIds: string[] = []
    const config = createDefaultCommanderConfig()
    config.routingPolicy.maxConcurrencyPerNode = 1

    const explorer = new CommanderProfileExplorer({
      listRepoProfiles: mock(async () => profiles),
      listClusterNodes: mock(async () => [nodeLocal]),
      getCommanderConfig: mock(async () => config),
      setProfileStatus: mock(async (repoKey, status) => ({
        ...makeProfileView({ repoKey, status }),
        createdAt: 1,
        updatedAt: 1,
      })),
      upsertMachineProfile: mock(async (input) => mergeMachineProfileUpdate(null, input)),
      dispatchDelegatedTask: mock(async (params) => {
        const id = `del_${params.repo}`
        events.push(`dispatch:${params.repo}`)
        return makeDelegation(id, params)
      }),
      waitForDelegations: mock(async (ids) => {
        const id = ids[0]
        if (id === "del_r-timeout-1") {
          events.push("timeout:r-timeout-1")
          return {
            tasks: [makeDelegation(id, { parentSessionId: "p", parentRepoId: "__commander__", prompt: "x" })],
            allDone: false,
            waitingForHuman: false,
            timedOut: true,
          }
        }
        return {
          tasks: [makeDelegation(id, { parentSessionId: "p", parentRepoId: "__commander__", prompt: "x" })],
          allDone: true,
          waitingForHuman: false,
          timedOut: false,
        }
      }),
      cancelDelegatedTask: mock(async (id: string) => {
        cancelledIds.push(id)
        events.push(`cancel_start:${id}`)
        await new Promise((resolve) => setTimeout(resolve, 15))
        events.push(`cancel_throw:${id}`)
        // Even if cancel throws, explorer must ignore it, fail the item, and release the slot
        throw new Error("remote peer unreachable during cancel")
      }),
    })

    const job = await explorer.startRefresh({ mode: "all" })
    const done = await explorer.waitForJob(job.id)

    expect(cancelledIds).toEqual(["del_r-timeout-1"])
    expect(done?.status).toBe("completed")
    expect(done?.failed).toBe(1)
    expect(done?.succeeded).toBe(1)
    expect(done?.items.find((i) => i.repoKey === "github.com/org/repo-timeout-1")?.error).toContain("超时")

    // Verify cancel completed BEFORE the next queued repo on the same node was dispatched
    const cancelThrowIdx = events.indexOf("cancel_throw:del_r-timeout-1")
    const nextDispatchIdx = events.indexOf("dispatch:r-after-timeout")
    expect(cancelThrowIdx).toBeGreaterThan(-1)
    expect(nextDispatchIdx).toBeGreaterThan(cancelThrowIdx)
  })

  test("cancels child delegation on needs_input before releasing node concurrency slot and ignores cancel errors", async () => {
    const nodeLocal = makeNode("peer-local", "MacBook-Pro", true, [
      {
        id: "r-needs-input",
        remoteRepoId: "r-needs-input",
        name: "repo-needs-input",
        gitUrl: "https://github.com/org/repo-needs-input.git",
        localPath: "/repos/needs-input",
        status: "idle",
        runtimeType: "claude-code",
        worktreeEnabled: false,
      },
      {
        id: "r-unexpected-running",
        remoteRepoId: "r-unexpected-running",
        name: "repo-unexpected-running",
        gitUrl: "https://github.com/org/repo-unexpected-running.git",
        localPath: "/repos/unexpected-running",
        status: "idle",
        runtimeType: "claude-code",
        worktreeEnabled: false,
      },
      {
        id: "r-after-needs-input",
        remoteRepoId: "r-after-needs-input",
        name: "repo-after-needs-input",
        gitUrl: "https://github.com/org/repo-after-needs-input.git",
        localPath: "/repos/after-needs-input",
        status: "idle",
        runtimeType: "claude-code",
        worktreeEnabled: false,
      },
    ])

    const profiles: CommanderRepoProfileView[] = [
      makeProfileView({ repoKey: "github.com/org/repo-needs-input", displayName: "repo-needs-input", status: "empty" }),
      makeProfileView({
        repoKey: "github.com/org/repo-unexpected-running",
        displayName: "repo-unexpected-running",
        status: "empty",
      }),
      makeProfileView({
        repoKey: "github.com/org/repo-after-needs-input",
        displayName: "repo-after-needs-input",
        status: "empty",
      }),
    ]

    const events: string[] = []
    const cancelledIds: string[] = []
    const config = createDefaultCommanderConfig()
    config.routingPolicy.maxConcurrencyPerNode = 1

    const explorer = new CommanderProfileExplorer({
      listRepoProfiles: mock(async () => profiles),
      listClusterNodes: mock(async () => [nodeLocal]),
      getCommanderConfig: mock(async () => config),
      setProfileStatus: mock(async (repoKey, status) => ({
        ...makeProfileView({ repoKey, status }),
        createdAt: 1,
        updatedAt: 1,
      })),
      upsertMachineProfile: mock(async (input) => mergeMachineProfileUpdate(null, input)),
      dispatchDelegatedTask: mock(async (params) => {
        const id = `del_${params.repo}`
        events.push(`dispatch:${params.repo}`)
        return makeDelegation(id, params)
      }),
      waitForDelegations: mock(async (ids) => {
        const id = ids[0]
        if (id === "del_r-needs-input") {
          events.push("needs_input:r-needs-input")
          return {
            tasks: [
              makeDelegation(
                id,
                { parentSessionId: "p", parentRepoId: "__commander__", prompt: "x" },
                { status: "needs_input", resultSummary: null },
              ),
            ],
            allDone: false,
            waitingForHuman: true,
            timedOut: false,
          }
        }
        if (id === "del_r-unexpected-running") {
          events.push("unexpected:r-unexpected-running")
          return {
            tasks: [
              makeDelegation(
                id,
                { parentSessionId: "p", parentRepoId: "__commander__", prompt: "x" },
                { status: "running", resultSummary: null },
              ),
            ],
            allDone: false,
            waitingForHuman: false,
            timedOut: false,
          }
        }
        return {
          tasks: [makeDelegation(id, { parentSessionId: "p", parentRepoId: "__commander__", prompt: "x" })],
          allDone: true,
          waitingForHuman: false,
          timedOut: false,
        }
      }),
      cancelDelegatedTask: mock(async (id: string) => {
        cancelledIds.push(id)
        events.push(`cancel_start:${id}`)
        await new Promise((resolve) => setTimeout(resolve, 15))
        events.push(`cancel_done:${id}`)
        if (id === "del_r-needs-input") {
          throw new Error("cancel failed transiently")
        }
        return makeDelegation(
          id,
          { parentSessionId: "p", parentRepoId: "__commander__", prompt: "x" },
          { status: "cancelled" },
        )
      }),
    })

    const job = await explorer.startRefresh({ mode: "all" })
    const done = await explorer.waitForJob(job.id)

    expect(cancelledIds).toEqual(["del_r-needs-input", "del_r-unexpected-running"])
    expect(done?.status).toBe("completed")
    expect(done?.failed).toBe(2)
    expect(done?.succeeded).toBe(1)
    expect(done?.items.find((i) => i.repoKey === "github.com/org/repo-needs-input")?.error).toContain("人工输入")
    expect(done?.items.find((i) => i.repoKey === "github.com/org/repo-unexpected-running")?.error).toContain(
      "非预期状态: running",
    )

    // Verify cancel finished BEFORE releasing the node concurrency slot for the next queued repo
    const cancelNeedsInputIdx = events.indexOf("cancel_done:del_r-needs-input")
    const dispatchUnexpectedIdx = events.indexOf("dispatch:r-unexpected-running")
    const cancelUnexpectedIdx = events.indexOf("cancel_done:del_r-unexpected-running")
    const dispatchAfterIdx = events.indexOf("dispatch:r-after-needs-input")
    expect(cancelNeedsInputIdx).toBeGreaterThan(-1)
    expect(dispatchUnexpectedIdx).toBeGreaterThan(cancelNeedsInputIdx)
    expect(cancelUnexpectedIdx).toBeGreaterThan(dispatchUnexpectedIdx)
    expect(dispatchAfterIdx).toBeGreaterThan(cancelUnexpectedIdx)
  })
})
