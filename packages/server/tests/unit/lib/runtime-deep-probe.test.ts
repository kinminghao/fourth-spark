import { describe, expect, mock, test } from "bun:test"
import { RUNTIME_INFO } from "../../../src/core/runtime-capabilities"
import type { RuntimeCatalogResponse } from "../../../src/core/runtime-discovery"
import type { RuntimeHealthEntry } from "../../../src/db/schema"
import {
  type ClusterNodeInfo,
  resolveDelegationRuntime,
  resolveDelegationTarget,
} from "../../../src/lib/delegation-service"
import {
  createRuntimeDeepProbeService,
  evaluateAntigravityDeepProbe,
  evaluateClaudeCodeDeepProbe,
  evaluateCodexDeepProbe,
} from "../../../src/lib/runtime-deep-probe"
import { RuntimeHealthTracker } from "../../../src/lib/runtime-health"

function makeCatalog(enabledIds: string[]): RuntimeCatalogResponse {
  const set = new Set(enabledIds)
  const runtimes = RUNTIME_INFO.map((info) => {
    const enabled = set.has(info.id)
    return {
      ...info,
      installed: enabled,
      ...(enabled ? { version: "2.0.0" } : {}),
      versionSupported: enabled,
      enabled,
      userDisabled: false,
      available: enabled,
    }
  })
  return {
    runtimes,
    defaultRuntime: enabledIds[0] ?? null,
    preferredDefaultRuntime: null,
  }
}

describe("evaluateClaudeCodeDeepProbe", () => {
  const now = 1_700_000_000_000

  test("marks not_authenticated and token_expired as unavailable", () => {
    const unauth = evaluateClaudeCodeDeepProbe(
      {
        available: false,
        fetchedAt: now,
        groups: [],
        errorCode: "not_authenticated",
        error: "not logged in",
      },
      now,
    )
    expect(unauth.authStatus).toBe("unauthenticated")
    expect(unauth.healthOverride).toBe("unavailable")
    expect(unauth.reason).toContain("尚未登录")

    const expired = evaluateClaudeCodeDeepProbe(
      {
        available: false,
        fetchedAt: now,
        groups: [],
        errorCode: "token_expired",
        error: "expired",
      },
      now,
    )
    expect(expired.authStatus).toBe("expired")
    expect(expired.healthOverride).toBe("unavailable")
    expect(expired.reason).toContain("已过期")
  })

  test("keeps unsupported_auth (e.g. API key / Bedrock) authenticated and healthy, and ignores transient errors", () => {
    const apiKey = evaluateClaudeCodeDeepProbe(
      {
        available: false,
        fetchedAt: now,
        authMethod: "api_key",
        groups: [],
        errorCode: "unsupported_auth",
      },
      now,
    )
    expect(apiKey.authStatus).toBe("authenticated")
    expect(apiKey.authMethod).toBe("api_key")
    expect(apiKey.quotaStatus).toBe("unknown")
    expect(apiKey.healthOverride).toBeUndefined()

    const rateLimited = evaluateClaudeCodeDeepProbe(
      {
        available: false,
        fetchedAt: now,
        email: "dev@example.com",
        authMethod: "claude.ai",
        groups: [],
        errorCode: "rate_limited",
      },
      now,
    )
    expect(rateLimited.authStatus).toBe("authenticated")
    expect(rateLimited.quotaStatus).toBe("unknown")
    expect(rateLimited.healthOverride).toBeUndefined()
  })

  test("marks 0% core window as unavailable (or degraded with extraUsage), <=10% as degraded, >10% as ok", () => {
    const resetIso = new Date(now + 3_600_000).toISOString()

    const exhausted = evaluateClaudeCodeDeepProbe(
      {
        available: true,
        fetchedAt: now,
        authMethod: "claude.ai",
        groups: [
          {
            name: "Claude 订阅额度",
            buckets: [
              {
                id: "five_hour",
                name: "5h",
                window: "5h",
                remainingFraction: 0,
                remainingPercent: 0,
                usedPercent: 100,
                resetTime: resetIso,
              },
              {
                id: "seven_day",
                name: "7d",
                window: "7d",
                remainingFraction: 0.6,
                remainingPercent: 60,
                usedPercent: 40,
              },
            ],
          },
        ],
      },
      now,
    )
    expect(exhausted.authStatus).toBe("authenticated")
    expect(exhausted.quotaStatus).toBe("exhausted")
    expect(exhausted.quotaMinRemainingPercent).toBe(0)
    expect(exhausted.quotaResetAt).toBe(now + 3_600_000)
    expect(exhausted.healthOverride).toBe("unavailable")

    const withExtra = evaluateClaudeCodeDeepProbe(
      {
        available: true,
        fetchedAt: now,
        authMethod: "claude.ai",
        extraUsage: { isEnabled: true },
        groups: [
          {
            name: "Claude 订阅额度",
            buckets: [
              {
                id: "five_hour",
                name: "5h",
                window: "5h",
                remainingFraction: 0,
                remainingPercent: 0,
                usedPercent: 100,
                resetTime: resetIso,
              },
            ],
          },
        ],
      },
      now,
    )
    expect(withExtra.quotaStatus).toBe("low")
    expect(withExtra.healthOverride).toBe("degraded")

    const low = evaluateClaudeCodeDeepProbe(
      {
        available: true,
        fetchedAt: now,
        groups: [
          {
            name: "Claude 订阅额度",
            buckets: [
              {
                id: "five_hour",
                name: "5h",
                window: "5h",
                remainingFraction: 0.1,
                remainingPercent: 10,
                usedPercent: 90,
                resetTime: resetIso,
              },
              {
                id: "seven_day",
                name: "7d",
                window: "7d",
                remainingFraction: 0.8,
                remainingPercent: 80,
                usedPercent: 20,
              },
            ],
          },
        ],
      },
      now,
    )
    expect(low.quotaStatus).toBe("low")
    expect(low.quotaMinRemainingPercent).toBe(10)
    expect(low.healthOverride).toBe("degraded")

    const ok = evaluateClaudeCodeDeepProbe(
      {
        available: true,
        fetchedAt: now,
        groups: [
          {
            name: "Claude 订阅额度",
            buckets: [
              {
                id: "five_hour",
                name: "5h",
                window: "5h",
                remainingFraction: 0.11,
                remainingPercent: 11,
                usedPercent: 89,
              },
            ],
          },
        ],
      },
      now,
    )
    expect(ok.quotaStatus).toBe("ok")
    expect(ok.quotaMinRemainingPercent).toBe(11)
    expect(ok.healthOverride).toBeUndefined()
  })
})

describe("evaluateAntigravityDeepProbe", () => {
  const now = 1_700_000_000_000

  test("handles not_authenticated, all-groups exhausted, partial-group exhausted, and low threshold (<=10%)", () => {
    const unauth = evaluateAntigravityDeepProbe(
      { available: false, fetchedAt: now, groups: [], errorCode: "not_authenticated" },
      now,
    )
    expect(unauth.authStatus).toBe("unauthenticated")
    expect(unauth.healthOverride).toBe("unavailable")

    const resetIso = new Date(now + 1_800_000).toISOString()
    const allExhausted = evaluateAntigravityDeepProbe(
      {
        available: true,
        fetchedAt: now,
        groups: [
          {
            name: "Gemini",
            buckets: [
              {
                id: "b1",
                name: "b1",
                window: "w",
                remainingFraction: 0,
                remainingPercent: 0,
                usedPercent: 100,
                resetTime: resetIso,
              },
            ],
          },
          {
            name: "Claude",
            buckets: [
              { id: "b2", name: "b2", window: "w", remainingFraction: 0, remainingPercent: 0, usedPercent: 100 },
            ],
          },
        ],
      },
      now,
    )
    expect(allExhausted.quotaStatus).toBe("exhausted")
    expect(allExhausted.healthOverride).toBe("unavailable")
    expect(allExhausted.quotaResetAt).toBe(now + 1_800_000)

    const partialExhausted = evaluateAntigravityDeepProbe(
      {
        available: true,
        fetchedAt: now,
        groups: [
          {
            name: "Gemini",
            buckets: [
              { id: "b1", name: "b1", window: "w", remainingFraction: 0, remainingPercent: 0, usedPercent: 100 },
            ],
          },
          {
            name: "Claude",
            buckets: [
              { id: "b2", name: "b2", window: "w", remainingFraction: 0.7, remainingPercent: 70, usedPercent: 30 },
            ],
          },
        ],
      },
      now,
    )
    expect(partialExhausted.quotaStatus).toBe("low")
    expect(partialExhausted.healthOverride).toBe("degraded")

    const low = evaluateAntigravityDeepProbe(
      {
        available: true,
        fetchedAt: now,
        groups: [
          {
            name: "Gemini",
            buckets: [
              { id: "b1", name: "b1", window: "w", remainingFraction: 0.08, remainingPercent: 8, usedPercent: 92 },
            ],
          },
        ],
      },
      now,
    )
    expect(low.quotaStatus).toBe("low")
    expect(low.quotaMinRemainingPercent).toBe(8)
    expect(low.healthOverride).toBe("degraded")
  })
})

describe("evaluateCodexDeepProbe", () => {
  const now = 1_700_000_000_000

  test("handles not_authenticated, 0% exhaustion, credits fallback, and 10% threshold", () => {
    const unauth = evaluateCodexDeepProbe(
      { available: false, fetchedAt: now, groups: [], errorCode: "not_authenticated" },
      now,
    )
    expect(unauth.authStatus).toBe("unauthenticated")
    expect(unauth.healthOverride).toBe("unavailable")

    const exhausted = evaluateCodexDeepProbe(
      {
        available: true,
        fetchedAt: now,
        planType: "plus",
        groups: [
          {
            name: "Codex",
            buckets: [
              { id: "p", name: "主窗口", window: "5h", remainingFraction: 0, remainingPercent: 0, usedPercent: 100 },
            ],
          },
        ],
      },
      now,
    )
    expect(exhausted.quotaStatus).toBe("exhausted")
    expect(exhausted.healthOverride).toBe("unavailable")

    const withCredits = evaluateCodexDeepProbe(
      {
        available: true,
        fetchedAt: now,
        planType: "pro",
        credits: { hasCredits: true, unlimited: false, balance: "$12.50" },
        groups: [
          {
            name: "Codex",
            buckets: [
              { id: "p", name: "主窗口", window: "5h", remainingFraction: 0, remainingPercent: 0, usedPercent: 100 },
            ],
          },
        ],
      },
      now,
    )
    expect(withCredits.quotaStatus).toBe("low")
    expect(withCredits.healthOverride).toBe("degraded")

    const unlimited = evaluateCodexDeepProbe(
      {
        available: true,
        fetchedAt: now,
        credits: { hasCredits: true, unlimited: true },
        groups: [
          {
            name: "Codex",
            buckets: [
              { id: "p", name: "主窗口", window: "5h", remainingFraction: 0, remainingPercent: 0, usedPercent: 100 },
            ],
          },
        ],
      },
      now,
    )
    expect(unlimited.quotaStatus).toBe("ok")
    expect(unlimited.healthOverride).toBeUndefined()
  })
})

describe("createRuntimeDeepProbeService & RuntimeHealthTracker integration", () => {
  test("skips opencode, caches snapshots within TTL, overlays onto RuntimeHealthTracker, and auto-recovers after quotaResetAt", async () => {
    let now = 1_700_000_000_000
    const resetAt = now + 60_000

    const claudeSpy = mock(async () => ({
      available: true,
      fetchedAt: now,
      authMethod: "claude.ai",
      groups: [
        {
          name: "Claude 订阅额度",
          buckets: [
            {
              id: "five_hour",
              name: "5h",
              window: "5h",
              remainingFraction: 0,
              remainingPercent: 0,
              usedPercent: 100,
              resetTime: new Date(resetAt).toISOString(),
            },
          ],
        },
      ],
    }))
    const agySpy = mock(async () => ({
      available: false,
      fetchedAt: now,
      groups: [],
      errorCode: "not_authenticated" as const,
    }))
    const codexSpy = mock(async () => ({
      available: true,
      fetchedAt: now,
      planType: "plus",
      groups: [
        {
          name: "Codex",
          buckets: [
            { id: "p", name: "主窗口", window: "5h", remainingFraction: 0.75, remainingPercent: 75, usedPercent: 25 },
          ],
        },
      ],
    }))

    const deepService = createRuntimeDeepProbeService({
      collectClaudeCode: claudeSpy,
      collectAntigravity: agySpy,
      collectCodex: codexSpy,
      now: () => now,
      cacheTtlMs: 120_000,
    })

    const catalog = makeCatalog(["opencode", "claude-code", "antigravity", "codex"])
    await deepService.refresh({ catalog })

    expect(claudeSpy).toHaveBeenCalledTimes(1)
    expect(agySpy).toHaveBeenCalledTimes(1)
    expect(codexSpy).toHaveBeenCalledTimes(1)
    expect(deepService.getCachedSnapshots().opencode).toBeUndefined()

    // Within TTL, non-forced refresh hits cache
    await deepService.refresh({ catalog })
    expect(claudeSpy).toHaveBeenCalledTimes(1)

    const tracker = new RuntimeHealthTracker({
      now: () => now,
      getDeepProbes: () => deepService.getCachedSnapshots(),
    })

    const health = tracker.buildLocalRuntimeHealth(catalog)
    expect(health.opencode.health).toBe("healthy")
    expect(health.opencode.authStatus).toBeUndefined()
    expect(health.antigravity.health).toBe("unavailable")
    expect(health.antigravity.authStatus).toBe("unauthenticated")
    expect(health["claude-code"].health).toBe("unavailable")
    expect(health["claude-code"].quotaStatus).toBe("exhausted")
    expect(health.codex.health).toBe("healthy")
    expect(health.codex.quotaMinRemainingPercent).toBe(75)

    // Routing automatically skips unauthenticated antigravity & exhausted claude-code and falls back to codex
    const localNode: ClusterNodeInfo = {
      peerId: "local",
      peerName: "Mac",
      isLocal: true,
      status: "online",
      platform: "darwin",
      hostname: "mac",
      runtimes: ["opencode", "claude-code", "antigravity", "codex"],
      runtimeHealth: health,
      tags: [],
      description: "",
      latencyMs: 0,
      runningCount: 0,
      repoCount: 0,
      repos: [],
    }
    const routed = resolveDelegationRuntime({
      node: localNode,
      riskLevel: "L2",
      routingPolicy: {
        byRiskLevel: { L2: "claude-code" },
        fallbackOrder: ["antigravity", "claude-code", "codex", "opencode"],
      },
      now,
    })
    expect(routed.tier).toBe("P4_fallback")
    expect(routed.runtimeType).toBe("codex")
    expect(routed.fallbackFrom).toBe("claude-code")

    // Once quotaResetAt elapses, stale exhaustion no longer blocks claude-code
    now = resetAt + 1_000
    const afterReset = tracker.buildLocalRuntimeHealth(catalog)
    expect(afterReset["claude-code"].health).toBe("healthy")
    expect(afterReset["claude-code"].quotaStatus).toBe("unknown")
    // Unauthenticated antigravity stays unavailable until re-probed
    expect(afterReset.antigravity.health).toBe("unavailable")
  })

  test("matches passive quota exhaustion errors and prefers node with higher remaining quota on ties", () => {
    const now = 1_700_000_000_000
    const tracker = new RuntimeHealthTracker({ now: () => now })
    const failed = tracker.recordFailure("local", "claude-code", "Error: You have hit your usage limit. Resets at 8pm.")
    expect(failed.health).toBe("unavailable")
    expect(failed.reason).toContain("额度已耗尽")

    const mkEntry = (overrides: Partial<RuntimeHealthEntry>): RuntimeHealthEntry => ({
      installed: true,
      enabled: true,
      health: "healthy",
      checkedAt: now,
      ...overrides,
    })

    const lowQuotaNode: ClusterNodeInfo = {
      peerId: "peer-a",
      peerName: "Node-A",
      isLocal: false,
      status: "online",
      platform: "linux",
      hostname: "a",
      runtimes: ["claude-code"],
      runtimeHealth: { "claude-code": mkEntry({ quotaStatus: "ok", quotaMinRemainingPercent: 25 }) },
      tags: [],
      description: "",
      latencyMs: 10,
      runningCount: 0,
      repoCount: 1,
      repos: [
        {
          id: "peer~peer-a~r1",
          remoteRepoId: "r1",
          name: "acme/app",
          gitUrl: "https://github.com/acme/app.git",
          localPath: "/app",
          status: "idle",
          runtimeType: "claude-code",
          worktreeEnabled: true,
        },
      ],
    }

    const highQuotaNode: ClusterNodeInfo = {
      ...lowQuotaNode,
      peerId: "peer-b",
      peerName: "Node-B",
      hostname: "b",
      runtimeHealth: { "claude-code": mkEntry({ quotaStatus: "ok", quotaMinRemainingPercent: 90 }) },
      repos: [{ ...lowQuotaNode.repos[0], id: "peer~peer-b~r1" }],
    }

    const picked = resolveDelegationTarget([lowQuotaNode, highQuotaNode], {
      repo: "acme/app",
      runtimeType: "claude-code",
    })
    expect(picked.node.peerId).toBe("peer-b")
  })
})
