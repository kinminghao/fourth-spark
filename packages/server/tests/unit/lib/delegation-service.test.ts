import { describe, expect, test } from "bun:test"
import { createMcpHandler } from "@modelcontextprotocol/server"
import {
  type ClusterNodeInfo,
  deriveDelegationState,
  extractAssistantSummary,
  MAX_DELEGATION_DEPTH,
  nodeMatchesRequiredTags,
  normalizeGitUrlForMatch,
  parseDelegatedDepthFromPrompt,
  resolveDelegationTarget,
} from "../../../src/lib/delegation-service"
import { normalizePeerTags } from "../../../src/lib/peers/identity"
import { PEER_HEADER_FORWARDED } from "../../../src/lib/peers/types"
import { buildMcpInstructions } from "../../../src/lib/repo-discovery"
import { resolveStaticNodeRuntimeHealth } from "../../../src/lib/runtime-health"
import { buildGitMcpServer } from "../../../src/mcp/git-tools"
import { delegationRoutes } from "../../../src/routes/delegations"

function makeHealth(runtimes: string[]) {
  return resolveStaticNodeRuntimeHealth({ peerId: "p", isLocal: false, runtimes }, 1_700_000_000_000)
}

const SAMPLE_NODES: ClusterNodeInfo[] = [
  {
    peerId: "peer-local",
    peerName: "MacBook-Pro",
    isLocal: true,
    status: "online",
    platform: "darwin",
    hostname: "macbook-pro",
    runtimes: ["opencode", "claude-code", "antigravity", "codex"],
    runtimeHealth: makeHealth(["opencode", "claude-code", "antigravity", "codex"]),
    tags: ["macos", "ios-build"],
    description: "日常开发主力笔记本",
    latencyMs: 0,
    runningCount: 2,
    repoCount: 2,
    repos: [
      {
        id: "repo-web",
        remoteRepoId: "repo-web",
        name: "acme/web-frontend",
        gitUrl: "https://github.com/acme/web-frontend.git",
        localPath: "/Users/dev/code/web-frontend",
        status: "active",
        runtimeType: "claude-code",
        worktreeEnabled: true,
      },
      {
        id: "repo-ml",
        remoteRepoId: "repo-ml",
        name: "acme/ml-trainer",
        gitUrl: "git@github.com:acme/ml-trainer.git",
        localPath: "/Users/dev/code/ml-trainer",
        status: "idle",
        runtimeType: "opencode",
        worktreeEnabled: true,
      },
    ],
  },
  {
    peerId: "peer-gpu",
    peerName: "GPU-Workstation",
    isLocal: false,
    status: "online",
    platform: "linux",
    hostname: "gpu-box",
    runtimes: ["opencode", "claude-code"],
    runtimeHealth: makeHealth(["opencode", "claude-code"]),
    tags: ["gpu", "docker", "high-mem"],
    description: "RTX 4090 训练与 Docker 构建机",
    latencyMs: 8,
    runningCount: 0,
    repoCount: 2,
    repos: [
      {
        id: "peer~peer-gpu~repo-ml-remote",
        remoteRepoId: "repo-ml-remote",
        name: "ml-trainer",
        gitUrl: "https://github.com/acme/ml-trainer.git",
        localPath: "/srv/code/ml-trainer",
        status: "idle",
        runtimeType: "opencode",
        worktreeEnabled: true,
      },
      {
        id: "peer~peer-gpu~repo-api",
        remoteRepoId: "repo-api",
        name: "acme/backend-api",
        gitUrl: "https://github.com/acme/backend-api.git",
        localPath: "/srv/code/backend-api",
        status: "active",
        runtimeType: "claude-code",
        worktreeEnabled: true,
      },
    ],
  },
  {
    peerId: "peer-office",
    peerName: "Office-Mac",
    isLocal: false,
    status: "online",
    platform: "darwin",
    hostname: "office-mac",
    runtimes: ["claude-code"],
    runtimeHealth: makeHealth(["claude-code"]),
    tags: ["prod-vpn"],
    description: "公司内网机器",
    latencyMs: 22,
    runningCount: 1,
    repoCount: 1,
    repos: [
      {
        id: "peer~peer-office~repo-api-office",
        remoteRepoId: "repo-api-office",
        name: "acme/backend-api",
        gitUrl: "https://github.com/acme/backend-api.git",
        localPath: "/Users/office/backend-api",
        status: "idle",
        runtimeType: "claude-code",
        worktreeEnabled: false,
      },
    ],
  },
]

describe("normalizePeerTags", () => {
  test("trims, lowercases, deduplicates, and caps length", () => {
    expect(normalizePeerTags([" GPU ", "linux", "gpu", "", "Docker"])).toEqual(["gpu", "linux", "docker"])
    expect(normalizePeerTags(null)).toEqual([])
    const many = Array.from({ length: 30 }, (_, i) => `tag-${i}`)
    expect(normalizePeerTags(many).length).toBe(20)
  })
})

describe("normalizeGitUrlForMatch", () => {
  test("matches HTTPS and SSH variants identically", () => {
    expect(normalizeGitUrlForMatch("https://github.com/Acme/ML-Trainer.git")).toBe("github.com/acme/ml-trainer")
    expect(normalizeGitUrlForMatch("git@github.com:acme/ml-trainer.git")).toBe("github.com/acme/ml-trainer")
    expect(normalizeGitUrlForMatch("https://github.com/acme/ml-trainer/")).toBe("github.com/acme/ml-trainer")
  })
})

describe("nodeMatchesRequiredTags", () => {
  test("matches explicit tags, platform aliases, and runtimes case-insensitively", () => {
    const mac = SAMPLE_NODES[0]
    const gpu = SAMPLE_NODES[1]

    expect(nodeMatchesRequiredTags(mac, ["MACOS", "codex"])).toBe(true)
    expect(nodeMatchesRequiredTags(mac, ["darwin", "ios-build"])).toBe(true)
    expect(nodeMatchesRequiredTags(mac, ["gpu"])).toBe(false)
    expect(nodeMatchesRequiredTags(gpu, ["gpu", "linux", "docker"])).toBe(true)
    expect(nodeMatchesRequiredTags(gpu, ["gpu", "codex"])).toBe(false)
  })
})

describe("resolveDelegationTarget", () => {
  test("routes by qualified remote repo ID directly", () => {
    const target = resolveDelegationTarget(SAMPLE_NODES, {
      repo: "peer~peer-gpu~repo-api",
    })
    expect(target.node.peerId).toBe("peer-gpu")
    expect(target.repo.remoteRepoId).toBe("repo-api")
    expect(target.matchReason).toBe("qualified_id")
  })

  test("routes by required_tags to matching peer", () => {
    const target = resolveDelegationTarget(SAMPLE_NODES, {
      repo: "acme/backend-api",
      requiredTags: ["prod-vpn"],
    })
    expect(target.node.peerId).toBe("peer-office")
    expect(target.repo.remoteRepoId).toBe("repo-api-office")
  })

  test("load-balances across nodes hosting the same repo when peer is omitted", () => {
    // Both peer-gpu (runningCount=0) and peer-office (runningCount=1) host acme/backend-api
    const target = resolveDelegationTarget(SAMPLE_NODES, {
      repo: "acme/backend-api",
    })
    expect(target.node.peerId).toBe("peer-gpu")
    expect(target.repo.remoteRepoId).toBe("repo-api")
  })

  test("matches parent repo's remote clone via gitUrl when repo is omitted and requiredTags targets another node", () => {
    const target = resolveDelegationTarget(SAMPLE_NODES, {
      requiredTags: ["gpu", "linux"],
      fallbackRepo: {
        id: "repo-ml",
        name: "acme/ml-trainer",
        gitUrl: "git@github.com:acme/ml-trainer.git",
      },
    })
    expect(target.node.peerId).toBe("peer-gpu")
    expect(target.repo.remoteRepoId).toBe("repo-ml-remote")
    expect(target.matchReason).toBe("parent_git_url")
  })

  test("respects explicit peer='local' selector", () => {
    const target = resolveDelegationTarget(SAMPLE_NODES, {
      peer: "local",
      repo: "ml-trainer",
    })
    expect(target.node.isLocal).toBe(true)
    expect(target.repo.remoteRepoId).toBe("repo-ml")
  })

  test("respects preferRemote when repo exists on both local and remote", () => {
    const equalLoadNodes = SAMPLE_NODES.map((n) => ({ ...n, runningCount: 0 }))
    const target = resolveDelegationTarget(equalLoadNodes, {
      repo: "https://github.com/acme/ml-trainer.git",
      preferRemote: true,
    })
    expect(target.node.isLocal).toBe(false)
    expect(target.node.peerId).toBe("peer-gpu")
  })

  test("respects preferRemote and load balancing even when repo is omitted (fallbackRepo)", () => {
    const equalLoadNodes = SAMPLE_NODES.map((n) => ({ ...n, runningCount: 0 }))
    const remoteTarget = resolveDelegationTarget(equalLoadNodes, {
      preferRemote: true,
      fallbackRepo: {
        id: "repo-ml",
        name: "acme/ml-trainer",
        gitUrl: "git@github.com:acme/ml-trainer.git",
      },
    })
    expect(remoteTarget.node.isLocal).toBe(false)
    expect(remoteTarget.node.peerId).toBe("peer-gpu")

    // Without preferRemote and equal load, local still wins as tie-breaker
    const localTarget = resolveDelegationTarget(equalLoadNodes, {
      fallbackRepo: {
        id: "repo-ml",
        name: "acme/ml-trainer",
        gitUrl: "git@github.com:acme/ml-trainer.git",
      },
    })
    expect(localTarget.node.isLocal).toBe(true)
    expect(localTarget.repo.remoteRepoId).toBe("repo-ml")
  })

  test("throws helpful error listing available nodes when no node matches tags", () => {
    expect(() =>
      resolveDelegationTarget(SAMPLE_NODES, {
        repo: "acme/backend-api",
        requiredTags: ["tpu"],
      }),
    ).toThrow(/GPU-Workstation/)
  })
})

describe("extractAssistantSummary & deriveDelegationState", () => {
  test("extracts latest assistant text and error from runtime message envelopes", () => {
    const msgs = [
      { info: { role: "user" }, parts: [{ type: "text", text: "Fix bug" }] },
      {
        info: { role: "assistant" },
        parts: [
          { type: "tool", text: "ignored" },
          { type: "text", text: "Fixed auth middleware and verified 12 tests pass." },
        ],
      },
    ]
    const extracted = extractAssistantSummary(msgs)
    expect(extracted.hasAssistantReply).toBe(true)
    expect(extracted.summary).toBe("Fixed auth middleware and verified 12 tests pass.")
    expect(extracted.errorMessage).toBeNull()
  })

  test("extracts assistant error message cleanly", () => {
    const msgs = [{ info: { role: "assistant", error: { message: "Rate limit exceeded" } }, parts: [] }]
    const extracted = extractAssistantSummary(msgs)
    expect(extracted.errorMessage).toBe("Rate limit exceeded")
  })

  test("does not mistake previous turn assistant reply as completion after a follow-up user message", () => {
    const msgs = [
      { info: { role: "user" }, parts: [{ type: "text", text: "Initial task" }] },
      { info: { role: "assistant" }, parts: [{ type: "text", text: "Turn 1 completed" }] },
      { info: { role: "user" }, parts: [{ type: "text", text: "Follow-up: add unit tests" }] },
    ]
    const extracted = extractAssistantSummary(msgs)
    expect(extracted.hasAssistantReply).toBe(false)
    expect(extracted.summary).toBeNull()

    const now = 2_000_000
    const state = deriveDelegationState({
      currentStatus: "running",
      liveStatus: { type: "idle" },
      pendingQuestionsCount: 0,
      assistantSummary: extracted.summary,
      hasAssistantReply: extracted.hasAssistantReply,
      assistantError: extracted.errorMessage,
      createdAt: now - 120_000,
      turnStartedAt: now - 2_000,
      now,
    })
    expect(state.status).toBe("running")
  })

  test("extracts DB flat message content parts and parses cross-peer delegation depth", () => {
    const msgs = [{ role: "assistant", parts: [{ type: "text", content: "DB persisted summary" }] }]
    expect(extractAssistantSummary(msgs).summary).toBe("DB persisted summary")

    const header =
      "[DELEGATED TASK]\nTask: Run tests\nTarget: ml-trainer @ GPU-Workstation (delegation depth 2/2)\n[/DELEGATED TASK]\n\nDo it"
    expect(parseDelegatedDepthFromPrompt(header)).toBe(2)
    expect(parseDelegatedDepthFromPrompt("Normal prompt without header")).toBeNull()
  })

  test("derives needs_input, running, failed, completed, and startup grace properly", () => {
    const now = 1_000_000
    expect(
      deriveDelegationState({
        currentStatus: "running",
        liveStatus: { type: "idle" },
        pendingQuestionsCount: 1,
        assistantSummary: null,
        hasAssistantReply: false,
        assistantError: null,
        createdAt: now - 30_000,
        now,
      }).status,
    ).toBe("needs_input")

    expect(
      deriveDelegationState({
        currentStatus: "running",
        liveStatus: { type: "busy" },
        pendingQuestionsCount: 0,
        assistantSummary: "partial",
        hasAssistantReply: true,
        assistantError: null,
        createdAt: now - 30_000,
        now,
      }).status,
    ).toBe("running")

    expect(
      deriveDelegationState({
        currentStatus: "running",
        liveStatus: { type: "idle" },
        pendingQuestionsCount: 0,
        assistantSummary: "All done!",
        hasAssistantReply: true,
        assistantError: null,
        createdAt: now - 30_000,
        now,
      }),
    ).toEqual({ status: "completed", resultSummary: "All done!", error: null })

    expect(
      deriveDelegationState({
        currentStatus: "running",
        liveStatus: { type: "error", message: "Process crashed" },
        pendingQuestionsCount: 0,
        assistantSummary: null,
        hasAssistantReply: false,
        assistantError: null,
        createdAt: now - 30_000,
        now,
      }),
    ).toEqual({ status: "failed", resultSummary: null, error: "Process crashed" })

    // Startup grace period keeps fresh tasks in running state
    expect(
      deriveDelegationState({
        currentStatus: "running",
        liveStatus: { type: "idle" },
        pendingQuestionsCount: 0,
        assistantSummary: null,
        hasAssistantReply: false,
        assistantError: null,
        createdAt: now - 3_000,
        now,
      }).status,
    ).toBe("running")

    // Cancelled is sticky
    expect(
      deriveDelegationState({
        currentStatus: "cancelled",
        liveStatus: { type: "idle" },
        pendingQuestionsCount: 0,
        assistantSummary: "done",
        hasAssistantReply: true,
        assistantError: null,
        createdAt: now - 30_000,
        now,
      }).status,
    ).toBe("cancelled")
  })
})

describe("MCP instructions & delegation tool registration", () => {
  test("buildMcpInstructions renders online cluster nodes, tags, and delegation workflow", () => {
    const instructions = buildMcpInstructions("repo-web", [], SAMPLE_NODES)
    expect(instructions).toContain("Multi-repo & multi-node task delegation")
    expect(instructions).toContain("dispatch_task")
    expect(instructions).toContain("wait_for_tasks")
    expect(instructions).toContain("GPU-Workstation")
    expect(instructions).toContain("tags: gpu, docker, high-mem")
    expect(instructions).toContain("RTX 4090")
    expect(MAX_DELEGATION_DEPTH).toBe(2)
  })

  test("buildGitMcpServer registers all delegation tools", async () => {
    const handler = createMcpHandler(() =>
      buildGitMcpServer("repo-web", "sess-parent", {
        repoDeps: {
          listRepos: async () => [],
        },
      }),
    )
    const callRpc = async (method: string, params: Record<string, unknown>, id: number) => {
      const res = await handler.fetch(
        new Request("http://127.0.0.1:3000/api/repos/repo-web/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        }),
      )
      const raw = await res.text()
      return raw.includes("data:")
        ? JSON.parse(
            raw
              .split("\n")
              .find((l) => l.startsWith("data:"))
              ?.slice(5)
              .trim() ?? "{}",
          )
        : JSON.parse(raw)
    }

    await callRpc(
      "initialize",
      {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      },
      1,
    )
    const payload = await callRpc("tools/list", {}, 2)
    const toolNames = ((payload.result?.tools ?? []) as Array<{ name: string }>).map((t) => t.name)
    for (const expected of [
      "list_cluster_nodes",
      "dispatch_task",
      "list_delegated_tasks",
      "get_delegated_task",
      "wait_for_tasks",
      "followup_delegated_task",
      "cancel_delegated_task",
    ]) {
      expect(toolNames).toContain(expected)
    }
  })

  test("delegationRoutes rejects multi-hop forwarded requests with 403", async () => {
    const res = await delegationRoutes.fetch(
      new Request("http://127.0.0.1:3000/?parentSessionId=s1&parentRepoId=peer~p1~r1", {
        method: "GET",
        headers: { [PEER_HEADER_FORWARDED]: "1" },
      }),
    )
    expect(res.status).toBe(403)
  })
})
