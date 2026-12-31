import { describe, expect, test } from "bun:test"
import type { TaskDelegation } from "../../src/lib/api-client"
import { buildDelegationOrchestrationView, formatRoundRange } from "../../src/lib/delegation-clusters"

function makeDelegation(overrides: Partial<TaskDelegation>): TaskDelegation {
  return {
    id: overrides.id ?? "del_1",
    parentSessionId: "sess-cmd",
    parentRepoId: "__commander__",
    targetPeerId: null,
    targetPeerName: "MacBook-Pro",
    targetRepoId: "repo-1",
    qualifiedRepoId: "repo-1",
    targetRepoName: "dophine",
    isRemote: false,
    childSessionId: overrides.childSessionId ?? "child-1",
    customAgentId: null,
    customAgentName: "默认助手",
    runtimeType: "antigravity",
    title: overrides.title ?? "Task",
    prompt: "Do work",
    depth: 1,
    status: overrides.status ?? "completed",
    riskLevel: overrides.riskLevel ?? "L1",
    acceptanceCriteria: [],
    maxRounds: 3,
    followupCount: 0,
    resultSummary: null,
    error: null,
    todoDone: 0,
    todoTotal: 0,
    autoWakeParent: true,
    parentWokenAt: null,
    createdAt: overrides.createdAt ?? 1_000_000,
    updatedAt: overrides.updatedAt ?? 1_000_000,
    finishedAt: overrides.finishedAt ?? null,
    ...overrides,
  }
}

describe("buildDelegationOrchestrationView", () => {
  test("clusters reused session multi-phase names and computes global orchestration rounds across sessions", () => {
    const t0 = 1_700_000_000_000
    // Wave 1 (parallel): Session #1 starts with L0 code audit, Session #2 runs L0 live test
    // Wave 2 (10 min later): Session #1 is reused for L1 code fix (preserving BOTH phase names!)
    // Wave 3 (25 min later): Session #3 opens fresh for independent L0 Maker-Checker Review
    const reusedCoding = makeDelegation({
      id: "del_s1",
      childSessionId: "sess-child-1",
      title: "L1 代码修复 A+B",
      riskLevel: "L1",
      status: "completed",
      createdAt: t0,
      updatedAt: t0 + 20 * 60_000,
      finishedAt: t0 + 20 * 60_000,
      phaseHistory: [
        {
          phase: 1,
          title: "L0 代码链路审计",
          riskLevel: "L0",
          status: "completed",
          followupCount: 0,
          maxRounds: 2,
          startedAt: t0,
          finishedAt: t0 + 8 * 60_000,
        },
        {
          phase: 2,
          title: "L1 代码修复 A+B",
          riskLevel: "L1",
          status: "completed",
          followupCount: 1,
          maxRounds: 3,
          startedAt: t0 + 10 * 60_000,
          finishedAt: t0 + 20 * 60_000,
        },
      ],
    })
    const liveTest = makeDelegation({
      id: "del_s2",
      childSessionId: "sess-child-2",
      title: "L0 线上实测对比",
      riskLevel: "L0",
      status: "completed",
      createdAt: t0 + 5_000,
      updatedAt: t0 + 7 * 60_000,
      finishedAt: t0 + 7 * 60_000,
    })
    const review = makeDelegation({
      id: "del_s3",
      childSessionId: "sess-child-3",
      title: "L0 独立 Review PR #356",
      riskLevel: "L0",
      status: "running",
      createdAt: t0 + 25 * 60_000,
      updatedAt: t0 + 26 * 60_000,
      finishedAt: null,
    })

    const view = buildDelegationOrchestrationView([review, liveTest, reusedCoding])

    expect(view.clusters).toHaveLength(3)
    expect(view.totalPhases).toBe(4)
    expect(view.reusedSessionCount).toBe(1)
    expect(view.waves).toHaveLength(3)

    // Wave 1 has 2 parallel steps from Session #1 and Session #2
    expect(view.waves[0].waveIndex).toBe(1)
    expect(view.waves[0].steps.map((s) => s.title)).toEqual(["L0 代码链路审计", "L0 线上实测对比"])
    expect(view.waves[0].status).toBe("completed")

    // Wave 2 is Phase 2 inside reused Session #1
    expect(view.waves[1].waveIndex).toBe(2)
    expect(view.waves[1].steps).toHaveLength(1)
    expect(view.waves[1].steps[0].sessionIndex).toBe(1)
    expect(view.waves[1].steps[0].phase).toBe(2)
    expect(view.waves[1].steps[0].title).toBe("L1 代码修复 A+B")

    // Wave 3 is running independent review in Session #3
    expect(view.waves[2].waveIndex).toBe(3)
    expect(view.waves[2].status).toBe("running")
    expect(view.waves[2].steps[0].sessionIndex).toBe(3)

    // Session #1 cluster preserves BOTH historical phase names and round range 1–2
    const c1 = view.clusters[0]
    expect(c1.sessionIndex).toBe(1)
    expect(c1.isReused).toBe(true)
    expect(c1.steps.map((s) => s.title)).toEqual(["L0 代码链路审计", "L1 代码修复 A+B"])
    expect(c1.roundRange).toEqual([1, 2])
    expect(formatRoundRange(c1.roundRange)).toBe("第 1–2 轮")

    const c3 = view.clusters[2]
    expect(c3.isReused).toBe(false)
    expect(c3.overallStatus).toBe("running")
    expect(formatRoundRange(c3.roundRange)).toBe("第 3 轮")
  })
})
