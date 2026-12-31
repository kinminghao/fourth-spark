import { describe, expect, test } from "bun:test"
import { createMcpHandler } from "@modelcontextprotocol/server"
import type { RuntimeClient } from "../../../src/core/runtime-client"
import { RuntimeError } from "../../../src/core/runtime-types"
import type { taskDelegations } from "../../../src/db/schema"
import { type CollaboratorAgentDetail, summarizeAgentSystemPrompt } from "../../../src/lib/agent-roster"
import { COMMANDER_WORKSPACE_ID } from "../../../src/lib/commander-service"
import {
  advancePhaseHistory,
  buildParentWakePrompt,
  buildPhaseTransitionPrompt,
  type ClusterNodeInfo,
  type DelegationApiItem,
  deriveDelegationState,
  evaluateDelegatedInputPolicy,
  extractAssistantSummary,
  formatRepoProfileHintsForChild,
  MAX_DELEGATION_DEPTH,
  MAX_SUMMARY_LENGTH,
  MCP_WAIT_DEFAULT_TIMEOUT_SECONDS,
  MCP_WAIT_MAX_TIMEOUT_SECONDS,
  nodeMatchesRequiredTags,
  normalizeGitUrlForMatch,
  normalizePhaseHistory,
  PARTIAL_WAKE_MERGE_WINDOW_MS,
  parseDelegatedDepthFromPrompt,
  resolveDelegationTarget,
  selectDefaultWorkerAgent,
  selectDelegationsReadyToWake,
  shouldResetParentWokenAt,
  summarizePendingQuestions,
  syncLatestPhaseEntry,
  truncateSummaryPreservingTail,
  type WakeParentSessionDeps,
  wakeParentSessionWithDeps,
} from "../../../src/lib/delegation-service"
import { normalizePeerTags } from "../../../src/lib/peers/identity"
import { PEER_HEADER_FORWARDED } from "../../../src/lib/peers/types"
import { buildMcpInstructions } from "../../../src/lib/repo-discovery"
import { resolveStaticNodeRuntimeHealth } from "../../../src/lib/runtime-health"
import { buildGitMcpServer } from "../../../src/mcp/git-tools"
import { clampMcpWaitTimeoutSeconds, formatDelegationForMcp } from "../../../src/mcp/git-tools/delegation-tools"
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

  test("truncateSummaryPreservingTail fits 8k reports without truncation and preserves head+tail beyond limit", () => {
    expect(MAX_SUMMARY_LENGTH).toBe(12_000)

    const mediumReport = "A".repeat(8_000)
    expect(truncateSummaryPreservingTail(mediumReport)).toBe(mediumReport)

    const hugeReport = `START_HEADER\n${"x".repeat(15_000)}\nFINAL_CHECKLIST_OK`
    const truncated = truncateSummaryPreservingTail(hugeReport, 1_000)
    expect(truncated.length).toBeLessThanOrEqual(1_000)
    expect(truncated).toContain("START_HEADER")
    expect(truncated).toContain("FINAL_CHECKLIST_OK")
    expect(truncated).toContain("已省略中间")

    const tiny = truncateSummaryPreservingTail("0123456789abcdef", 10)
    expect(tiny.length).toBe(10)
    expect(tiny.endsWith("…")).toBe(true)
  })

  test("formatDelegationForMcp strips full multi-KB prompt echo while keeping summary and contract metadata", () => {
    const longPrompt = `Task header\n${"line content ".repeat(700)}END`
    const item: DelegationApiItem = {
      id: "del_compact123",
      parentSessionId: "sess-parent",
      parentRepoId: "__commander__",
      targetPeerId: null,
      targetPeerName: "MacBook-Pro",
      targetRepoId: "repo-1",
      qualifiedRepoId: "repo-1",
      targetRepoName: "fourth-spark",
      isRemote: false,
      childSessionId: "sess-child",
      customAgentId: null,
      customAgentName: null,
      runtimeType: "antigravity",
      title: "L0 research",
      prompt: longPrompt,
      depth: 1,
      status: "completed",
      riskLevel: "L0",
      acceptanceCriteria: ["check A", "check B"],
      maxRounds: 3,
      followupCount: 0,
      phaseHistory: [],
      artifacts: { prUrl: null, branch: null, verificationPassed: true },
      resultSummary: "Full research report",
      error: null,
      todoDone: 2,
      todoTotal: 2,
      autoWakeParent: true,
      wakeMode: "auto",
      parentWokenAt: null,
      createdAt: 1000,
      updatedAt: 2000,
      finishedAt: 2000,
    }
    const formatted = formatDelegationForMcp(item)
    expect("prompt" in formatted).toBe(false)
    expect(formatted.promptChars).toBe(longPrompt.length)
    expect(formatted.promptPreview.length).toBeLessThanOrEqual(200)
    expect(formatted.resultSummary).toBe("Full research report")
    expect(formatted.acceptanceCriteria).toEqual(["check A", "check B"])
    expect(formatted.autoWakeParent).toBe(true)
  })

  test("clampMcpWaitTimeoutSeconds keeps MCP waits safely below transport timeouts", () => {
    expect(MCP_WAIT_DEFAULT_TIMEOUT_SECONDS).toBe(90)
    expect(MCP_WAIT_MAX_TIMEOUT_SECONDS).toBe(120)
    expect(clampMcpWaitTimeoutSeconds(undefined)).toBe(90)
    expect(clampMcpWaitTimeoutSeconds(600)).toBe(120)
    expect(clampMcpWaitTimeoutSeconds(1800)).toBe(120)
    expect(clampMcpWaitTimeoutSeconds(1)).toBe(5)
    expect(clampMcpWaitTimeoutSeconds(45)).toBe(45)
  })

  test("buildGitMcpServer registers commander approval tools even on a non-commander repo when isCommander=true", async () => {
    const handler = createMcpHandler(() =>
      buildGitMcpServer("repo-photo", "sess-not-in-db-yet", {
        isCommander: true,
        repoDeps: {
          listRepos: async () => [],
        },
      }),
    )
    const callRpc = async (method: string, params: Record<string, unknown>, id: number) => {
      const res = await handler.fetch(
        new Request("http://127.0.0.1:3000/api/repos/repo-photo/mcp/s/sess-not-in-db-yet?commander=1", {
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

    const init = await callRpc(
      "initialize",
      {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      },
      1,
    )
    expect(init.result?.instructions).toContain("request_human_approval")

    const payload = await callRpc("tools/list", {}, 2)
    const toolNames = ((payload.result?.tools ?? []) as Array<{ name: string }>).map((t) => t.name)
    expect(toolNames).toContain("request_human_approval")
    expect(toolNames).toContain("list_pending_approvals")
  })

  test("deriveDelegationState preserves assistantSummary as error when liveStatus is error without message", () => {
    const state = deriveDelegationState({
      currentStatus: "running",
      liveStatus: { type: "error" },
      pendingQuestionsCount: 0,
      assistantSummary: "Not logged in · Please run /login",
      hasAssistantReply: true,
      assistantError: null,
      createdAt: 1_000_000,
      now: 1_001_000,
    })
    expect(state.status).toBe("failed")
    expect(state.error).toBe("Not logged in · Please run /login")
  })

  test("selectDelegationsReadyToWake fails fast on failed/needs_input while sibling tasks are running", () => {
    const failedPhase0 = { id: "del_p0", status: "failed" }
    const runningPhase1 = { id: "del_p1", status: "running" }
    const completedTask = { id: "del_ok", status: "completed" }

    // Fail-fast when one fails while another is still running
    const urgentPlan = selectDelegationsReadyToWake([failedPhase0, runningPhase1])
    expect(urgentPlan.mode).toBe("urgent_interrupt")
    expect(urgentPlan.ready.map((r) => r.id)).toEqual(["del_p0"])
    expect(urgentPlan.stillRunning.map((r) => r.id)).toEqual(["del_p1"])

    // Normal wait when one completed and sibling still running
    const waitPlan = selectDelegationsReadyToWake([completedTask, runningPhase1])
    expect(waitPlan.mode).toBe("wait")
    expect(waitPlan.ready).toEqual([])

    // Full batch wake when all are terminal
    const batchPlan = selectDelegationsReadyToWake([completedTask, failedPhase0])
    expect(batchPlan.mode).toBe("batch_complete")
    expect(batchPlan.ready.map((r) => r.id)).toEqual(["del_ok", "del_p0"])
  })

  test("buildParentWakePrompt renders urgent alert with error details and still-running siblings", () => {
    const prompt = buildParentWakePrompt({
      mode: "urgent_interrupt",
      batch: [
        {
          id: "del_p0",
          title: "Phase 0",
          status: "failed",
          targetRepoName: "fourth-spark",
          targetPeerName: "MacBook-Pro",
          runtimeType: "claude-code",
          riskLevel: "L2",
          followupCount: 0,
          maxRounds: 3,
          acceptanceCriteria: ["bun run typecheck"],
          error: "Not logged in · Please run /login",
          resultSummary: "Not logged in · Please run /login",
        },
      ],
      stillRunning: [
        {
          id: "del_p1",
          title: "Phase 1 预研",
          runtimeType: "antigravity",
          targetRepoName: "fourth-spark",
        },
      ],
    })
    expect(prompt).toContain("[DELEGATED TASK ALERT — IMMEDIATE ATTENTION]")
    expect(prompt).toContain("Not logged in · Please run /login")
    expect(prompt).toContain("Still running in parallel (1)")
    expect(prompt).toContain("del_p1")
  })

  test("selectDefaultWorkerAgent picks system-default, excludes commander/internal/other-repo agents, and falls back gracefully", () => {
    const agents = [
      {
        id: "system-commander",
        name: "总指挥官",
        role: "commander",
        isSystem: 1,
        runtimeType: "antigravity",
        sortOrder: -110,
      },
      { id: "system-default", name: "默认助手", role: "worker", isSystem: 1, runtimeType: null, sortOrder: -100 },
      { id: "agent-gemini", name: "Gemini助手", role: "worker", isSystem: 0, runtimeType: "antigravity", sortOrder: 0 },
      { id: "agent-codex", name: "Codex", role: "worker", isSystem: 0, runtimeType: "codex", sortOrder: 1 },
      {
        id: "agent-other-repo",
        name: "私有助手",
        role: "worker",
        isSystem: 0,
        runtimeType: "codex",
        repoId: "repo-other",
        sortOrder: -200,
      },
      {
        id: "system-memory-extractor",
        name: "记忆提炼助手",
        role: "worker",
        isSystem: 3,
        runtimeType: null,
        sortOrder: -1,
      },
    ]

    // Prefer system-default so generic delegations never accidentally inherit a specialist's prompt
    expect(selectDefaultWorkerAgent(agents, { resolvedRuntimeType: "antigravity", targetRepoId: "repo-web" })?.id).toBe(
      "system-default",
    )

    // Without system-default, prefer a worker matching resolvedRuntimeType (and ignore other-repo/commander/internal)
    const withoutDefault = agents.filter((a) => a.id !== "system-default")
    expect(
      selectDefaultWorkerAgent(withoutDefault, { resolvedRuntimeType: "codex", targetRepoId: "repo-web" })?.id,
    ).toBe("agent-codex")

    // When only commander and internal system utility agents exist, returns null
    const ineligibleOnly = agents.filter((a) => a.role === "commander" || a.isSystem >= 2)
    expect(selectDefaultWorkerAgent(ineligibleOnly, { resolvedRuntimeType: "antigravity" })).toBeNull()
  })

  test("Commander MCP instructions include collaborator worker roster and enriched list_agents supports role filtering", async () => {
    const sampleAgents: CollaboratorAgentDetail[] = [
      {
        id: "system-commander",
        name: "总指挥官",
        description: "跨仓库与跨设备全局指挥官",
        role: "commander",
        isSystem: 1,
        isDefault: false,
        canDispatchAsWorker: false,
        runtimeType: "antigravity",
        baseAgent: "Sisyphus - ultraworker",
        model: null,
        variant: null,
        mode: "bypass",
        runtimeConfigs: { antigravity: { mode: "bypass" } },
        repoId: null,
        memoryEnabled: true,
        activeMemoryCount: 4,
        fragmentNames: [],
        hasSystemPrompt: true,
        systemPromptPreview: "你是全局总指挥官",
      },
      {
        id: "system-default",
        name: "默认助手",
        description: "通用开发助手，适合日常编码、调试和问答",
        role: "worker",
        isSystem: 1,
        isDefault: true,
        canDispatchAsWorker: true,
        runtimeType: null,
        baseAgent: "Sisyphus - ultraworker",
        model: null,
        variant: null,
        mode: null,
        runtimeConfigs: {},
        repoId: null,
        memoryEnabled: true,
        activeMemoryCount: 2,
        fragmentNames: ["通用工程纪律"],
        hasSystemPrompt: false,
        systemPromptPreview: null,
      },
      {
        id: "agent-codex",
        name: "Codex",
        description: "",
        role: "worker",
        isSystem: 0,
        isDefault: false,
        canDispatchAsWorker: true,
        runtimeType: "codex",
        baseAgent: "default",
        model: "gpt-5.4",
        variant: null,
        mode: "bypass",
        runtimeConfigs: { codex: { model: "gpt-5.4", mode: "bypass" } },
        repoId: null,
        memoryEnabled: true,
        activeMemoryCount: 0,
        fragmentNames: ["严格测试规范"],
        hasSystemPrompt: true,
        systemPromptPreview: summarizeAgentSystemPrompt("专注后端 TypeScript 与数据库修复，必须附带单测证据。"),
      },
    ]

    const handler = createMcpHandler(() =>
      buildGitMcpServer(COMMANDER_WORKSPACE_ID, "sess-cmd-agents", {
        isCommander: true,
        repoDeps: {
          listRepos: async () => [],
          listPeerRepos: async () => [],
        },
        clusterNodes: SAMPLE_NODES,
        scheduleDeps: {
          listAgents: async () => sampleAgents,
        },
      }),
    )

    const callRpc = async (method: string, params: Record<string, unknown>, id: number) => {
      const res = await handler.fetch(
        new Request("http://127.0.0.1:3000/api/repos/__commander__/mcp", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        }),
      )
      const ct = res.headers.get("content-type") ?? ""
      const raw = await res.text()
      return ct.includes("text/event-stream")
        ? JSON.parse(
            raw
              .split("\n")
              .find((l) => l.startsWith("data:"))
              ?.slice(5)
              .trim() ?? "{}",
          )
        : JSON.parse(raw)
    }

    const init = await callRpc(
      "initialize",
      {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      },
      1,
    )
    const instructions = String(init.result?.instructions ?? "")
    expect(instructions).toContain("Collaborator Worker Agents (2 available")
    expect(instructions).toContain("**默认助手** (`system-default`)")
    expect(instructions).toContain("default | runtime: auto")
    expect(instructions).toContain("**Codex** (`agent-codex`)")
    expect(instructions).toContain("runtime: codex | model: gpt-5.4")
    expect(instructions).toContain("fragments: 严格测试规范")
    expect(instructions).toContain("专注后端 TypeScript 与数据库修复")
    // Commander itself must NOT be listed as a dispatchable worker in the worker roster
    expect(instructions).not.toContain("**总指挥官** (`system-commander`)")

    const listResp = await callRpc("tools/call", { name: "list_agents", arguments: { role: "worker" } }, 2)
    const listPayload = JSON.parse(listResp.result.content[0].text)
    expect(listPayload.defaultWorkerAgentId).toBe("system-default")
    expect(listPayload.count).toBe(2)
    expect(listPayload.agents.map((a: { id: string }) => a.id)).toEqual(["system-default", "agent-codex"])
    expect(listPayload.agents[1].model).toBe("gpt-5.4")
    expect(listPayload.agents[1].fragmentNames).toEqual(["严格测试规范"])
    expect(listPayload.agents[1].canDispatchAsWorker).toBe(true)

    // Commander must NOT have blocking wait_for_tasks and must instruct ending the turn without sleep/polling
    expect(instructions).toContain("NEVER run `sleep`")
    expect(instructions).not.toContain("wait_for_tasks")
    const toolsResp = await callRpc("tools/list", {}, 3)
    const tools = (toolsResp.result?.tools ?? []) as Array<{ name: string; description?: string }>
    const toolNames = tools.map((t) => t.name)
    expect(toolNames).not.toContain("wait_for_tasks")
    expect(toolNames).toContain("dispatch_task")
    expect(toolNames).toContain("followup_delegated_task")
    expect(toolNames).toContain("respond_delegated_input")
    expect(tools.find((t) => t.name === "dispatch_task")?.description).toContain("END YOUR TURN")
    expect(tools.find((t) => t.name === "dispatch_task")?.description).toContain("NEVER run shell sleep")
  })

  test("summarizePendingQuestions, evaluateDelegatedInputPolicy, shouldResetParentWokenAt, and wake prompt enforce permission arbitration", () => {
    const summarized = summarizePendingQuestions(
      [
        {
          id: "sess-1:1",
          sessionID: "sess-1",
          kind: "permission",
          questions: [
            {
              header: "Permission",
              question:
                "[高危命令拦截] 命中黑名单规则「git push --force」— Allow run_command: git -C /tmp/wt push --force-with-lease origin feat/x?",
              options: [
                { id: "allow", label: "Allow", kind: "allow_once" },
                { id: "deny", label: "Deny", kind: "reject_once" },
              ],
            },
          ],
        },
        {
          id: "sess-other:1",
          sessionID: "sess-other",
          kind: "question",
          questions: [{ question: "Other session question", options: [] }],
        },
      ],
      "sess-1",
    )

    expect(summarized).toHaveLength(1)
    expect(summarized[0].requestId).toBe("sess-1:1")
    expect(summarized[0].kind).toBe("permission")
    expect(summarized[0].blacklistRule).toBe("git push --force")

    // Commander can ALWAYS reject a blacklisted high-risk command immediately
    const rejectDecision = evaluateDelegatedInputPolicy({
      request: summarized[0],
      action: "reject",
      callerIsCommander: true,
    })
    expect(rejectDecision).toEqual({ allowed: true, resolvedMode: "reject" })

    // Commander CANNOT silently approve a blacklisted high-risk command without human approval
    const blockedApprove = evaluateDelegatedInputPolicy({
      request: summarized[0],
      action: "approve",
      callerIsCommander: true,
      hasApprovedHumanGate: false,
    })
    expect(blockedApprove.allowed).toBe(false)
    expect(blockedApprove.reason).toContain("git push --force")
    expect(blockedApprove.reason).toContain("request_human_approval")

    // Commander CANNOT smuggle an allow via action="answer" on a blacklisted command
    const smuggledApprove = evaluateDelegatedInputPolicy({
      request: summarized[0],
      action: "answer",
      option: "allow",
      callerIsCommander: true,
      hasApprovedHumanGate: false,
    })
    expect(smuggledApprove.allowed).toBe(false)

    // With an approved human gate, approve succeeds using allow_once
    const humanBackedApprove = evaluateDelegatedInputPolicy({
      request: summarized[0],
      action: "approve",
      callerIsCommander: true,
      hasApprovedHumanGate: true,
    })
    expect(humanBackedApprove).toEqual({
      allowed: true,
      resolvedMode: "reply",
      resolvedAnswers: [["allow"]],
    })

    // Non-blacklisted permission approves directly preferring allow_once over allow_always
    const normalApprove = evaluateDelegatedInputPolicy({
      request: {
        requestId: "sess-1:2",
        kind: "permission",
        question: "Allow run_command: bun run test?",
        options: [
          { id: "acceptForSession", label: "始终允许", kind: "allow_always" },
          { id: "accept", label: "允许一次", kind: "allow_once" },
          { id: "decline", label: "拒绝", kind: "reject_once" },
        ],
      },
      action: "approve",
      callerIsCommander: true,
    })
    expect(normalApprove).toEqual({
      allowed: true,
      resolvedMode: "reply",
      resolvedAnswers: [["accept"]],
    })

    // Wake prompt includes full pending request details & respond_delegated_input instructions
    const wakePrompt = buildParentWakePrompt({
      mode: "urgent_interrupt",
      batch: [
        {
          id: "del_1b",
          title: "Phase 1B",
          status: "needs_input",
          targetRepoName: "fourth-spark",
          targetPeerName: "MacBook-Pro",
          runtimeType: "antigravity",
          riskLevel: "L3",
          followupCount: 1,
          maxRounds: 3,
          acceptanceCriteria: [],
          error: null,
          resultSummary: null,
          pendingRequests: summarized,
        },
      ],
      stillRunning: [],
    })
    expect(wakePrompt).toContain("Pending Input / Permission Requests (1)")
    expect(wakePrompt).toContain("request_id: `sess-1:1`")
    expect(wakePrompt).toContain("BLACKLISTED (rule: `git push --force`)")
    expect(wakePrompt).toContain("respond_delegated_input")

    // Re-wake reset rules
    expect(
      shouldResetParentWokenAt({
        previousStatus: "needs_input",
        nextStatus: "running",
        lastWokenPendingKey: "sess-1:1",
        currentPendingKey: "",
      }),
    ).toBe(true)
    expect(
      shouldResetParentWokenAt({
        previousStatus: "needs_input",
        nextStatus: "needs_input",
        lastWokenPendingKey: "sess-1:1",
        currentPendingKey: "sess-1:2",
      }),
    ).toBe(true)
    expect(
      shouldResetParentWokenAt({
        previousStatus: "needs_input",
        nextStatus: "needs_input",
        lastWokenPendingKey: "sess-1:1",
        currentPendingKey: "sess-1:1",
      }),
    ).toBe(false)
  })
})

type DelegationRow = typeof taskDelegations.$inferSelect

function makeWakeDelegationRow(overrides: Partial<DelegationRow> = {}): DelegationRow {
  const now = 1_700_000_000_000
  return {
    id: "del_wake_001",
    parentSessionId: "sess-cmd-1",
    parentRepoId: COMMANDER_WORKSPACE_ID,
    targetPeerId: null,
    targetPeerName: "MacBook-Pro",
    targetRepoId: "repo-web",
    targetRepoName: "acme/web-frontend",
    childSessionId: "sess-child-1",
    customAgentId: null,
    customAgentName: null,
    runtimeType: "codex",
    title: "Implement login validation",
    prompt: "Add email validation",
    depth: 1,
    status: "completed",
    riskLevel: "L1",
    acceptanceCriteria: ["bun test passes"],
    maxRounds: 3,
    followupCount: 0,
    phaseHistory: null,
    artifacts: null,
    resultSummary: "Implemented validation and all 14 tests passed.",
    error: null,
    todoDone: 2,
    todoTotal: 2,
    autoWakeParent: 1,
    wakeMode: "auto",
    parentWokenAt: null,
    createdAt: now - 30_000,
    updatedAt: now,
    finishedAt: now,
    ...overrides,
  }
}

function makeFakeWakeClient(opts?: {
  automationAllowed?: boolean
  status?: { type: string }
  questions?: Array<{ sessionID: string; id: string }>
  onPrompt?: (sessionId: string, content: string, promptOpts?: Record<string, unknown>) => Promise<void>
}): RuntimeClient {
  return {
    directory: "/tmp/commander",
    automationAllowed: opts?.automationAllowed ?? false,
    withDirectory() {
      return this
    },
    async listSessions() {
      return []
    },
    async createSession() {
      throw new Error("not implemented")
    },
    async getSession() {
      throw new Error("not implemented")
    },
    async deleteSession() {},
    async getMessages() {
      return []
    },
    async prompt(sessionId, content, promptOpts) {
      if (opts?.onPrompt) {
        await opts.onPrompt(sessionId, content, promptOpts as Record<string, unknown> | undefined)
      }
    },
    async abort() {},
    async getTodos() {
      return []
    },
    async getSessionStatus() {
      return opts?.status ? { "sess-cmd-1": opts.status as never } : {}
    },
    async eventStream() {
      return new Response()
    },
    async listQuestions() {
      return (opts?.questions ?? []) as never
    },
    async replyQuestion() {},
    async rejectQuestion() {},
    async listAgents() {
      return []
    },
    async getProviders() {
      return { all: [], default: {}, connected: [] }
    },
    async revert() {
      throw new Error("not implemented")
    },
  }
}

describe("wakeParentSessionWithDeps reliability", () => {
  test("wakes unloaded Commander session with load=true, marks active, emits running inbox event, and reminds no sleep", async () => {
    const loadCalls: Array<boolean | undefined> = []
    const prompts: string[] = []
    const inboxEvents: Array<{ eventType: string; previewText: string }> = []
    let activeAt: number | null = null
    const client = makeFakeWakeClient({
      automationAllowed: false,
      onPrompt: async (_sid, content) => {
        prompts.push(content)
      },
    })

    const deps: WakeParentSessionDeps = {
      getSessionClient: async (_repoId, _sid, opts) => {
        loadCalls.push(opts?.load)
        return opts?.load ? client : null
      },
      collectProbeClients: async (_repoId, _sid, c) => (c ? [c] : []),
      getSessionRuntimeType: async () => "codex",
      claimBatch: async (ids) => ids,
      releaseClaim: async () => {},
      markSessionActive: async (_sid, ts) => {
        activeAt = ts
      },
      recordInbox: (evt) => {
        inboxEvents.push({ eventType: evt.eventType, previewText: evt.previewText })
      },
      now: () => 1_700_000_010_000,
    }

    const outcome = await wakeParentSessionWithDeps(
      COMMANDER_WORKSPACE_ID,
      "sess-cmd-1",
      [makeWakeDelegationRow()],
      "batch_complete",
      [],
      deps,
    )

    expect(outcome).toBe("woken")
    expect(loadCalls).toEqual([false, true])
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain("[DELEGATED TASKS COMPLETED]")
    expect(prompts[0]).toContain("NEVER run sleep, timers, or polling loops")
    expect(activeAt).toBe(1_700_000_010_000)
    expect(inboxEvents).toHaveLength(1)
    expect(inboxEvents[0].eventType).toBe("running")
  })

  test("defers wake-up without claiming when parent is busy or has a pending question/permission", async () => {
    let claimCalls = 0
    for (const client of [
      makeFakeWakeClient({ status: { type: "busy" } }),
      makeFakeWakeClient({ status: { type: "idle" }, questions: [{ id: "q1", sessionID: "sess-cmd-1" }] }),
    ]) {
      const outcome = await wakeParentSessionWithDeps(
        COMMANDER_WORKSPACE_ID,
        "sess-cmd-1",
        [makeWakeDelegationRow()],
        "batch_complete",
        [],
        {
          getSessionClient: async () => client,
          collectProbeClients: async (_repoId, _sid, c) => (c ? [c] : []),
          getSessionRuntimeType: async () => "claude-code",
          claimBatch: async (ids) => {
            claimCalls += 1
            return ids
          },
          releaseClaim: async () => {},
          markSessionActive: async () => {},
          recordInbox: () => {},
        },
      )
      expect(outcome).toBe("deferred")
    }
    expect(claimCalls).toBe(0)
  })

  test("releases parentWokenAt claim and returns deferred when client.prompt throws 409 conflict", async () => {
    const released: Array<{ ids: string[]; now: number }> = []
    const client = makeFakeWakeClient({
      automationAllowed: false,
      onPrompt: async () => {
        throw new RuntimeError("codex", "Pending interaction", 409, "")
      },
    })

    const outcome = await wakeParentSessionWithDeps(
      COMMANDER_WORKSPACE_ID,
      "sess-cmd-1",
      [makeWakeDelegationRow()],
      "batch_complete",
      [],
      {
        getSessionClient: async () => client,
        collectProbeClients: async (_repoId, _sid, c) => (c ? [c] : []),
        getSessionRuntimeType: async () => "codex",
        claimBatch: async (ids) => ids,
        releaseClaim: async (ids, now) => {
          released.push({ ids, now })
        },
        markSessionActive: async () => {},
        recordInbox: () => {},
        now: () => 55_000,
      },
    )

    expect(outcome).toBe("deferred")
    expect(released).toEqual([{ ids: ["del_wake_001"], now: 55_000 }])
  })

  test("selectDelegationsReadyToWake decouples fast L0 / immediate / starved tasks from slow siblings", () => {
    const now = 2_000_000
    const l0Done = {
      id: "del_l0",
      status: "completed",
      wakeMode: "auto",
      riskLevel: "L0",
      finishedAt: now - 5_000,
    }
    const l1Running = {
      id: "del_l1",
      status: "running",
      wakeMode: "auto",
      riskLevel: "L1",
      finishedAt: null,
    }
    // Mixed risk tier: L0 done + L1 still running -> partial_complete immediately
    const mixedPlan = selectDelegationsReadyToWake([l0Done, l1Running], now)
    expect(mixedPlan.mode).toBe("partial_complete")
    expect(mixedPlan.ready.map((r) => r.id)).toEqual(["del_l0"])
    expect(mixedPlan.stillRunning.map((r) => r.id)).toEqual(["del_l1"])

    // Explicit batch mode overrides early wake
    const batchLocked = selectDelegationsReadyToWake(
      [{ ...l0Done, wakeMode: "batch", finishedAt: now - PARTIAL_WAKE_MERGE_WINDOW_MS - 10_000 }, l1Running],
      now,
    )
    expect(batchLocked.mode).toBe("wait")

    // Explicit immediate mode wakes even when both are L0 and just finished
    const l0SiblingRunning = { ...l1Running, id: "del_l0_b", riskLevel: "L0" }
    const immPlan = selectDelegationsReadyToWake([{ ...l0Done, wakeMode: "immediate" }, l0SiblingRunning], now)
    expect(immPlan.mode).toBe("partial_complete")
    expect(immPlan.ready.map((r) => r.id)).toEqual(["del_l0"])

    // Same-tier auto waits inside 90s merge window, then wakes after anti-starvation threshold
    const withinWindow = selectDelegationsReadyToWake([l0Done, l0SiblingRunning], now)
    expect(withinWindow.mode).toBe("wait")

    const starved = selectDelegationsReadyToWake(
      [{ ...l0Done, finishedAt: now - PARTIAL_WAKE_MERGE_WINDOW_MS }, l0SiblingRunning],
      now,
    )
    expect(starved.mode).toBe("partial_complete")
    expect(starved.ready.map((r) => r.id)).toEqual(["del_l0"])
  })

  test("buildParentWakePrompt renders partial_complete prompt with still-running siblings", () => {
    const prompt = buildParentWakePrompt({
      mode: "partial_complete",
      batch: [
        {
          id: "del_dcgm",
          title: "L0只读核查 T4 监控",
          status: "completed",
          targetRepoName: "dophine",
          targetPeerName: "MacBook-Pro",
          runtimeType: "antigravity",
          riskLevel: "L0",
          followupCount: 0,
          maxRounds: 3,
          acceptanceCriteria: ["定位根因"],
          error: null,
          resultSummary: "根因已定位，方案 A 完整归档。",
        },
      ],
      stillRunning: [
        {
          id: "del_fix",
          title: "L1代码修复 A+B",
          runtimeType: "antigravity",
          targetRepoName: "dophine",
        },
      ],
    })
    expect(prompt).toContain("[DELEGATED TASK COMPLETED — SIBLINGS STILL RUNNING]")
    expect(prompt).toContain("context_from")
    expect(prompt).toContain("del_fix")
    expect(prompt).toContain("DO NOT re-dispatch or poll them")
  })

  test("buildPhaseTransitionPrompt lifts L0 read-only restrictions and attaches updated contract", () => {
    const msg = buildPhaseTransitionPrompt({
      message: "请直接基于你刚审计的 7 大类问题落地选项 A+B。",
      newPhase: true,
      previousRiskLevel: "L0",
      nextRiskLevel: "L1",
      title: "L1代码修复 A+B",
      acceptanceCriteria: ["Go 全仓单测通过", "前端 vitest 全通过"],
      maxRounds: 3,
    })
    expect(msg).toContain("[PHASE TRANSITION — UPDATED CONTRACT]")
    expect(msg).toContain("Risk Level: L0 -> L1")
    expect(msg).toContain("Previous read-only L0 restrictions are now lifted")
    expect(msg).toContain("Go 全仓单测通过")
  })

  test("formatRepoProfileHintsForChild formats verifyCommands, envConstraints, redlines, and humanNotes", () => {
    const hints = formatRepoProfileHintsForChild(
      {
        verifyCommands: { build: "make build", test: "make test", lint: "make vet" },
        envConstraints: ["PATH 需包含 ~/go/bin", "pnpm 使用 --config.verify-deps-before-run=false"],
        redlines: { highRiskPaths: ["services/scheduler-svc"], collaborationRules: ["禁止 force push"] },
      },
      "主工作区常有未提交改动，编码优先用 worktree",
    )
    expect(hints).toContain("[REPO PROFILE HINTS]")
    expect(hints).toContain("make build")
    expect(hints).toContain("PATH 需包含 ~/go/bin")
    expect(hints).toContain("services/scheduler-svc")
    expect(hints).toContain("主工作区常有未提交改动")
  })

  test("MCP tool schemas expose context_from, wake_mode, new_phase, include_full_output, and 600-char acceptance_criteria", async () => {
    const handler = createMcpHandler(() =>
      buildGitMcpServer("repo-web", "sess-cmd", {
        isCommander: true,
        repoDeps: { listRepos: async () => [] },
      }),
    )
    const callRpc = async (method: string, params: Record<string, unknown>, id: number) => {
      const res = await handler.fetch(
        new Request("http://127.0.0.1:3000/api/repos/repo-web/mcp/s/sess-cmd?commander=1", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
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

    const init = await callRpc(
      "initialize",
      { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } },
      1,
    )
    expect(init.result?.instructions).toContain("call_mcp_tool")
    expect(init.result?.instructions).toContain("context_from")
    expect(init.result?.instructions).toContain("new_phase=true")

    const listed = await callRpc("tools/list", {}, 2)
    const tools = new Map(
      (
        (listed.result?.tools ?? []) as Array<{
          name: string
          inputSchema?: { properties?: Record<string, { items?: { maxLength?: number } }> }
        }>
      ).map((t) => [t.name, t]),
    )

    const dispatchProps = tools.get("dispatch_task")?.inputSchema?.properties ?? {}
    expect(dispatchProps.context_from).toBeDefined()
    expect(dispatchProps.wake_mode).toBeDefined()
    expect(dispatchProps.use_worktree).toBeDefined()
    expect(dispatchProps.acceptance_criteria?.items?.maxLength).toBe(600)

    const getProps = tools.get("get_delegated_task")?.inputSchema?.properties ?? {}
    expect(getProps.include_full_output).toBeDefined()
    expect(getProps.section).toBeDefined()
    expect(getProps.offset).toBeDefined()
    expect(getProps.limit).toBeDefined()

    const followupProps = tools.get("followup_delegated_task")?.inputSchema?.properties ?? {}
    expect(followupProps.new_phase).toBeDefined()
    expect(followupProps.risk_level).toBeDefined()
    expect(followupProps.acceptance_criteria?.items?.maxLength).toBe(600)
    expect(followupProps.context_from).toBeDefined()
    expect(followupProps.wake_mode).toBeDefined()
  })

  test("normalizePhaseHistory, advancePhaseHistory, and syncLatestPhaseEntry preserve every renamed phase on session reuse", () => {
    // Synthesizes phase 1 for legacy rows with null phaseHistory
    const legacy = normalizePhaseHistory({
      phaseHistory: null,
      title: "Phase 2 技术预研",
      riskLevel: "L0",
      status: "completed",
      followupCount: 0,
      maxRounds: 2,
      createdAt: 1_000,
      finishedAt: 2_000,
      resultSummary: "预研结论完成",
    })
    expect(legacy).toHaveLength(1)
    expect(legacy[0]).toMatchObject({
      phase: 1,
      title: "Phase 2 技术预研",
      riskLevel: "L0",
      status: "completed",
    })

    // Promoting to a new phase preserves Phase 1 title and appends Phase 2
    const phase2 = advancePhaseHistory(legacy, {
      isNewPhase: true,
      title: "Phase 2 编码实现",
      riskLevel: "L3",
      maxRounds: 3,
      previousStatus: "completed",
      previousFollowupCount: 0,
      previousSummary: "预研结论完成",
      now: 3_000,
    })
    expect(phase2).toHaveLength(2)
    expect(phase2[0].title).toBe("Phase 2 技术预研")
    expect(phase2[0].status).toBe("completed")
    expect(phase2[1]).toMatchObject({
      phase: 2,
      title: "Phase 2 编码实现",
      riskLevel: "L3",
      status: "running",
      followupCount: 0,
      maxRounds: 3,
    })

    // Same-title corrective followup increments followupCount without duplicating phase
    const phase2Fix = advancePhaseHistory(phase2, {
      isNewPhase: false,
      title: "Phase 2 编码实现",
      riskLevel: "L3",
      maxRounds: 3,
      previousStatus: "completed",
      previousFollowupCount: 0,
      previousSummary: "PR #782 已创建",
      now: 4_000,
    })
    expect(phase2Fix).toHaveLength(2)
    expect(phase2Fix[1].followupCount).toBe(1)

    // Syncing latest phase completion does not mutate historical Phase 1
    const synced = syncLatestPhaseEntry(phase2Fix, {
      status: "completed",
      followupCount: 1,
      finishedAt: 5_000,
      summaryPreview: "所有 Review 意见已修复",
    })
    expect(synced[0].title).toBe("Phase 2 技术预研")
    expect(synced[0].finishedAt).toBe(2_000)
    expect(synced[1].status).toBe("completed")
    expect(synced[1].finishedAt).toBe(5_000)
  })
})
