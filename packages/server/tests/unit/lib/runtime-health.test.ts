import { describe, expect, test } from "bun:test"
import { RUNTIME_INFO } from "../../../src/core/runtime-capabilities"
import type { RuntimeCatalogResponse } from "../../../src/core/runtime-discovery"
import type { RuntimeHealthEntry } from "../../../src/db/schema"
import {
  type ClusterNodeInfo,
  DelegationError,
  resolveDelegationRuntime,
  resolveDelegationTarget,
} from "../../../src/lib/delegation-service"
import {
  DEFAULT_RUNTIME_COOLDOWN_MS,
  isSilentEmptyCompletion,
  RuntimeHealthTracker,
} from "../../../src/lib/runtime-health"

function makeCatalog(
  overrides: Partial<
    Record<
      string,
      {
        installed?: boolean
        version?: string
        versionSupported?: boolean
        versionWarning?: string
        enabled?: boolean
        userDisabled?: boolean
      }
    >
  > = {},
): RuntimeCatalogResponse {
  const runtimes = RUNTIME_INFO.map((info) => {
    const ov = overrides[info.id] ?? {}
    const installed = ov.installed ?? true
    const versionSupported = ov.versionSupported ?? installed
    const userDisabled = ov.userDisabled ?? false
    const enabled = ov.enabled ?? (installed && versionSupported && !userDisabled)
    return {
      ...info,
      installed,
      ...(ov.version ? { version: ov.version } : installed ? { version: "2.0.0" } : {}),
      versionSupported,
      ...(ov.versionWarning ? { versionWarning: ov.versionWarning } : {}),
      enabled,
      userDisabled,
      available: enabled,
    }
  })

  return {
    runtimes,
    defaultRuntime: runtimes.find((r) => r.available)?.id ?? null,
    preferredDefaultRuntime: null,
  }
}

function makeHealthEntry(overrides: Partial<RuntimeHealthEntry> = {}): RuntimeHealthEntry {
  return {
    installed: true,
    enabled: true,
    version: "2.0.0",
    health: "healthy",
    checkedAt: 1_700_000_000_000,
    ...overrides,
  }
}

function makeNode(
  peerId: string,
  runtimeHealth: Record<string, RuntimeHealthEntry>,
  overrides: Partial<ClusterNodeInfo> = {},
): ClusterNodeInfo {
  const runtimes = Object.entries(runtimeHealth)
    .filter(([, entry]) => entry.installed && entry.enabled)
    .map(([id]) => id)
  return {
    peerId,
    peerName: overrides.peerName ?? peerId,
    isLocal: overrides.isLocal ?? false,
    status: "online",
    platform: overrides.platform ?? "linux",
    hostname: overrides.hostname ?? peerId,
    runtimes,
    runtimeHealth,
    tags: overrides.tags ?? [],
    description: overrides.description ?? "",
    latencyMs: overrides.latencyMs ?? 10,
    runningCount: overrides.runningCount ?? 0,
    repoCount: overrides.repos?.length ?? 0,
    repos: overrides.repos ?? [],
  }
}

describe("RuntimeHealthTracker", () => {
  test("maps static probe results (installed, missing, unsupported version, user disabled)", () => {
    const now = 1_700_000_000_000
    const tracker = new RuntimeHealthTracker({ now: () => now })
    const catalog = makeCatalog({
      opencode: { installed: true, version: "1.2.0", versionSupported: false, versionWarning: "OpenCode 版本过低" },
      "claude-code": { installed: true, enabled: true, version: "1.0.50" },
      antigravity: { installed: false },
      codex: { installed: true, userDisabled: true, enabled: false },
    })

    const health = tracker.buildLocalRuntimeHealth(catalog)
    expect(health["claude-code"]).toEqual({
      installed: true,
      enabled: true,
      version: "1.0.50",
      health: "healthy",
      checkedAt: now,
    })
    expect(health.opencode.health).toBe("unavailable")
    expect(health.opencode.installed).toBe(true)
    expect(health.opencode.enabled).toBe(false)
    expect(health.opencode.reason).toContain("版本过低")

    expect(health.antigravity.health).toBe("unavailable")
    expect(health.antigravity.installed).toBe(false)
    expect(health.antigravity.enabled).toBe(false)
    expect(health.antigravity.reason).toContain("未安装")

    expect(health.codex.health).toBe("unavailable")
    expect(health.codex.installed).toBe(true)
    expect(health.codex.enabled).toBe(false)
    expect(health.codex.reason).toContain("停用")
  })

  test("immediately circuit-breaks on fatal subscription, CLI missing, and auth errors", () => {
    const now = 1_700_000_000_000
    const tracker = new RuntimeHealthTracker({ now: () => now, cooldownMs: DEFAULT_RUNTIME_COOLDOWN_MS })

    const sub = tracker.recordFailure(
      "local",
      "claude-code",
      "Error: Your subscription has ended. Update payment method.",
    )
    expect(sub.health).toBe("unavailable")
    expect(sub.cooldownUntil).toBe(now + DEFAULT_RUNTIME_COOLDOWN_MS)
    expect(sub.reason).toContain("订阅")

    const cli = tracker.recordFailure("peer-1", "codex", "Binary 'codex' is not on PATH or not installed")
    expect(cli.health).toBe("unavailable")
    expect(cli.cooldownUntil).toBe(now + DEFAULT_RUNTIME_COOLDOWN_MS)
    expect(cli.reason).toContain("CLI")

    const auth = tracker.recordFailure(
      "peer-1",
      "antigravity",
      "401 Unauthorized: Authentication required (Invalid API key)",
    )
    expect(auth.health).toBe("unavailable")
    expect(auth.cooldownUntil).toBe(now + DEFAULT_RUNTIME_COOLDOWN_MS)
    expect(auth.reason).toContain("鉴权")

    const localHealth = tracker.buildLocalRuntimeHealth(makeCatalog())
    expect(localHealth["claude-code"].health).toBe("unavailable")
    expect(localHealth["claude-code"].cooldownUntil).toBe(now + DEFAULT_RUNTIME_COOLDOWN_MS)
    expect(localHealth.opencode.health).toBe("healthy")
  })

  test("detects silent empty completion (<15s) and circuit-breaks after 2 consecutive occurrences", () => {
    let now = 1_700_000_000_000
    const tracker = new RuntimeHealthTracker({ now: () => now })

    expect(isSilentEmptyCompletion({ status: "completed", resultSummary: null, durationMs: 3_500 })).toBe(true)
    expect(isSilentEmptyCompletion({ status: "completed", resultSummary: "   ", durationMs: 14_999 })).toBe(true)
    expect(isSilentEmptyCompletion({ status: "completed", resultSummary: null, durationMs: 15_000 })).toBe(false)
    expect(isSilentEmptyCompletion({ status: "completed", resultSummary: "Done", durationMs: 2_000 })).toBe(false)
    expect(isSilentEmptyCompletion({ status: "failed", resultSummary: null, durationMs: 2_000 })).toBe(false)

    // 1st silent empty -> degraded (no cooldown yet)
    const first = tracker.recordFailure("local", "antigravity", { kind: "silent_empty", durationMs: 4_200 })
    expect(first.health).toBe("degraded")
    expect(first.cooldownUntil).toBeUndefined()

    // 2nd consecutive silent empty -> unavailable with cooldown
    now += 10_000
    const second = tracker.recordFailure("local", "antigravity", { kind: "silent_empty", durationMs: 3_100 })
    expect(second.health).toBe("unavailable")
    expect(second.cooldownUntil).toBe(now + DEFAULT_RUNTIME_COOLDOWN_MS)
    expect(second.reason).toContain("静默空返")
  })

  test("recovers to healthy after recordSuccess, cooldown expiry, or manual resetNodeHealth", () => {
    let now = 1_700_000_000_000
    const cooldownMs = 60_000
    const tracker = new RuntimeHealthTracker({ now: () => now, cooldownMs })
    const catalog = makeCatalog()

    // 1) Recovery via recordSuccess
    tracker.recordFailure("local", "antigravity", { kind: "silent_empty", durationMs: 2_000 })
    expect(tracker.buildLocalRuntimeHealth(catalog).antigravity.health).toBe("degraded")
    tracker.recordSuccess("local", "antigravity")
    expect(tracker.buildLocalRuntimeHealth(catalog).antigravity.health).toBe("healthy")

    // Counter reset confirmed: next silent empty goes to degraded, not unavailable
    tracker.recordFailure("local", "antigravity", { kind: "silent_empty", durationMs: 2_000 })
    expect(tracker.buildLocalRuntimeHealth(catalog).antigravity.health).toBe("degraded")
    tracker.recordSuccess("local", "antigravity")

    // 2) Recovery via cooldown expiry
    tracker.recordFailure("local", "claude-code", "Your subscription has ended")
    expect(tracker.buildLocalRuntimeHealth(catalog)["claude-code"].health).toBe("unavailable")
    now += cooldownMs - 1
    expect(tracker.buildLocalRuntimeHealth(catalog)["claude-code"].health).toBe("unavailable")
    now += 1
    expect(tracker.buildLocalRuntimeHealth(catalog)["claude-code"].health).toBe("healthy")

    // 3) Recovery via manual resetNodeHealth (single runtime & whole node)
    tracker.recordFailure("peer-2", "codex", "Invalid API key")
    tracker.recordFailure("peer-2", "opencode", "Authentication required")
    const legacyPeer = { peerId: "peer-2", isLocal: false, runtimes: ["codex", "opencode"] }
    expect(tracker.resolveNodeRuntimeHealth(legacyPeer).codex.health).toBe("unavailable")
    expect(tracker.resolveNodeRuntimeHealth(legacyPeer).opencode.health).toBe("unavailable")

    tracker.resetNodeHealth("peer-2", "codex")
    expect(tracker.resolveNodeRuntimeHealth(legacyPeer).codex.health).toBe("healthy")
    expect(tracker.resolveNodeRuntimeHealth(legacyPeer).opencode.health).toBe("unavailable")

    tracker.resetNodeHealth("peer-2")
    expect(tracker.resolveNodeRuntimeHealth(legacyPeer).opencode.health).toBe("healthy")
  })

  test("resolves legacy peers without runtimeHealth and overlays local passive circuit-breaker state", () => {
    const now = 1_700_000_000_000
    const tracker = new RuntimeHealthTracker({ now: () => now })
    tracker.recordFailure("peer-legacy", "claude-code", "Unauthorized")

    const resolved = tracker.resolveNodeRuntimeHealth({
      peerId: "peer-legacy",
      isLocal: false,
      runtimes: ["claude-code", "opencode"],
      runtimeHealth: undefined,
    })

    expect(resolved["claude-code"].installed).toBe(true)
    expect(resolved["claude-code"].health).toBe("unavailable")
    expect(resolved["claude-code"].reason).toContain("鉴权")
    expect(resolved.opencode.installed).toBe(true)
    expect(resolved.opencode.health).toBe("healthy")
    expect(resolved.codex.installed).toBe(false)
    expect(resolved.codex.health).toBe("unavailable")
  })

  test("deduplicates repeated failure reports for the same delegationId to prevent false circuit breaking", () => {
    let now = 1_700_000_000_000
    const tracker = new RuntimeHealthTracker({ now: () => now })

    // Generic failure: same delegationId reported twice by concurrent pollers -> counted once (degraded, not unavailable)
    const first = tracker.recordFailure("local", "claude-code", {
      error: "transient timeout",
      delegationId: "del_dup_1",
      now,
    })
    expect(first.health).toBe("degraded")
    expect(first.cooldownUntil).toBeUndefined()

    now += 1_000
    const duplicate = tracker.recordFailure("local", "claude-code", {
      error: "transient timeout",
      delegationId: "del_dup_1",
      now,
    })
    expect(duplicate.health).toBe("degraded")
    expect(duplicate.cooldownUntil).toBeUndefined()

    // Distinct delegationId triggers the 2nd strike -> unavailable
    now += 1_000
    const secondDistinct = tracker.recordFailure("local", "claude-code", {
      error: "transient timeout",
      delegationId: "del_dup_2",
      now,
    })
    expect(secondDistinct.health).toBe("unavailable")
    expect(secondDistinct.cooldownUntil).toBe(now + DEFAULT_RUNTIME_COOLDOWN_MS)

    // Silent empty completion: same delegationId reported twice -> still degraded, not unavailable
    const empty1 = tracker.recordFailure("peer-1", "antigravity", {
      kind: "silent_empty",
      durationMs: 2_500,
      delegationId: "del_empty_1",
      now,
    })
    expect(empty1.health).toBe("degraded")

    const emptyDup = tracker.recordFailure("peer-1", "antigravity", {
      kind: "silent_empty",
      durationMs: 2_500,
      delegationId: "del_empty_1",
      now,
    })
    expect(emptyDup.health).toBe("degraded")
    expect(emptyDup.cooldownUntil).toBeUndefined()

    const empty2 = tracker.recordFailure("peer-1", "antigravity", {
      kind: "silent_empty",
      durationMs: 2_100,
      delegationId: "del_empty_2",
      now,
    })
    expect(empty2.health).toBe("unavailable")
  })
})

describe("resolveDelegationRuntime (5-tier routing & fallback)", () => {
  test("P1 explicit runtime_type wins when healthy and throws diagnostics when uninstalled or unavailable", () => {
    const node = makeNode("node-a", {
      opencode: makeHealthEntry({ health: "healthy" }),
      "claude-code": makeHealthEntry({ health: "unavailable", reason: "订阅/账单异常: subscription ended" }),
      antigravity: makeHealthEntry({
        installed: false,
        enabled: false,
        health: "unavailable",
        reason: "Antigravity CLI 未安装",
      }),
      codex: makeHealthEntry({ health: "healthy" }),
    })

    const ok = resolveDelegationRuntime({
      node,
      explicitRuntimeType: "opencode",
      customAgent: { name: "Builder", runtimeType: "codex" },
      riskLevel: "L3",
      routingPolicy: { byRiskLevel: { L3: "codex" }, fallbackOrder: ["codex", "opencode"] },
      repoRuntimeType: "codex",
    })
    expect(ok).toEqual({ runtimeType: "opencode", tier: "P1_explicit", health: "healthy" })

    // Explicit runtime not installed -> throws DelegationError with diagnostic reason
    expect(() =>
      resolveDelegationRuntime({
        node,
        explicitRuntimeType: "antigravity",
      }),
    ).toThrow(/Antigravity CLI 未安装/)

    // Explicit runtime circuit-broken -> throws DelegationError(503) with diagnostic reason
    let caught: unknown
    try {
      resolveDelegationRuntime({
        node,
        explicitRuntimeType: "claude-code",
      })
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(DelegationError)
    expect((caught as DelegationError).status).toBe(503)
    expect((caught as DelegationError).message).toContain("subscription ended")
  })

  test("P1 customAgent beats P2/P3 when healthy and falls back cleanly when unavailable", () => {
    const healthyNode = makeNode("node-a", {
      opencode: makeHealthEntry({ health: "healthy" }),
      "claude-code": makeHealthEntry({ health: "healthy" }),
      antigravity: makeHealthEntry({ health: "healthy" }),
      codex: makeHealthEntry({ health: "healthy" }),
    })

    const fromAgent = resolveDelegationRuntime({
      node: healthyNode,
      customAgent: { name: "Reviewer", runtimeType: "codex" },
      riskLevel: "L2",
      routingPolicy: { byRiskLevel: { L2: "claude-code" }, fallbackOrder: ["antigravity", "claude-code"] },
      repoRuntimeType: "opencode",
    })
    expect(fromAgent).toEqual({ runtimeType: "codex", tier: "P1_custom_agent", health: "healthy" })

    const brokenAgentNode = makeNode("node-b", {
      opencode: makeHealthEntry({ health: "healthy" }),
      "claude-code": makeHealthEntry({ health: "healthy" }),
      antigravity: makeHealthEntry({ installed: false, enabled: false, health: "unavailable", reason: "未安装" }),
      codex: makeHealthEntry({ health: "unavailable", reason: "Invalid API key" }),
    })

    const fallback = resolveDelegationRuntime({
      node: brokenAgentNode,
      customAgent: { name: "Reviewer", runtimeType: "codex" },
      routingPolicy: { byRiskLevel: {}, fallbackOrder: ["antigravity", "claude-code", "opencode"] },
    })
    expect(fallback.tier).toBe("P4_fallback")
    expect(fallback.runtimeType).toBe("claude-code")
    expect(fallback.fallbackFrom).toBe("codex")
    expect(fallback.fallbackReason).toContain("Invalid API key")
  })

  test("P2 riskLevel policy beats P3 repo default; P3 wins when P2 is unset", () => {
    const node = makeNode("node-a", {
      opencode: makeHealthEntry({ health: "healthy" }),
      "claude-code": makeHealthEntry({ health: "healthy" }),
      antigravity: makeHealthEntry({ health: "healthy" }),
      codex: makeHealthEntry({ health: "healthy" }),
    })

    const p2 = resolveDelegationRuntime({
      node,
      riskLevel: "L3",
      routingPolicy: {
        byRiskLevel: { L3: "claude-code" },
        fallbackOrder: ["antigravity", "claude-code", "codex", "opencode"],
      },
      repoRuntimeType: "opencode",
    })
    expect(p2).toEqual({ runtimeType: "claude-code", tier: "P2_risk_policy", health: "healthy" })

    const p3 = resolveDelegationRuntime({
      node,
      riskLevel: "L1",
      routingPolicy: {
        byRiskLevel: { L3: "claude-code" },
        fallbackOrder: ["antigravity", "claude-code", "codex", "opencode"],
      },
      repoRuntimeType: "opencode",
    })
    expect(p3).toEqual({ runtimeType: "opencode", tier: "P3_repo_default", health: "healthy" })
  })

  test("P4 prefers first healthy runtime in fallbackOrder over degraded, then uses degraded if no healthy exists", () => {
    // P2 target is unavailable, fallbackOrder[0] is degraded, fallbackOrder[1] is healthy -> picks healthy
    const mixedNode = makeNode("node-mixed", {
      antigravity: makeHealthEntry({ health: "degraded", reason: "最近 1 次静默空返" }),
      "claude-code": makeHealthEntry({ health: "healthy" }),
      codex: makeHealthEntry({ health: "unavailable", reason: "Authentication required" }),
      opencode: makeHealthEntry({ installed: false, enabled: false, health: "unavailable", reason: "CLI 未安装" }),
    })

    const pickHealthy = resolveDelegationRuntime({
      node: mixedNode,
      riskLevel: "L2",
      routingPolicy: {
        byRiskLevel: { L2: "codex" },
        fallbackOrder: ["antigravity", "claude-code", "codex", "opencode"],
      },
    })
    expect(pickHealthy.tier).toBe("P4_fallback")
    expect(pickHealthy.runtimeType).toBe("claude-code")
    expect(pickHealthy.health).toBe("healthy")
    expect(pickHealthy.fallbackFrom).toBe("codex")
    expect(pickHealthy.fallbackReason).toContain("Authentication required")

    // When no healthy runtime exists, falls back to first degraded runtime in fallbackOrder
    const degradedOnlyNode = makeNode("node-degraded", {
      antigravity: makeHealthEntry({ health: "degraded", reason: "最近 1 次静默空返" }),
      "claude-code": makeHealthEntry({ health: "unavailable", reason: "subscription ended" }),
      codex: makeHealthEntry({ installed: false, enabled: false, health: "unavailable", reason: "未安装" }),
      opencode: makeHealthEntry({ installed: false, enabled: false, health: "unavailable", reason: "未安装" }),
    })

    const pickDegraded = resolveDelegationRuntime({
      node: degradedOnlyNode,
      repoRuntimeType: "claude-code",
      routingPolicy: {
        byRiskLevel: {},
        fallbackOrder: ["antigravity", "claude-code", "codex", "opencode"],
      },
    })
    expect(pickDegraded.tier).toBe("P4_fallback")
    expect(pickDegraded.runtimeType).toBe("antigravity")
    expect(pickDegraded.health).toBe("degraded")
    expect(pickDegraded.fallbackFrom).toBe("claude-code")
    expect(pickDegraded.fallbackReason).toContain("subscription ended")
  })

  test("P5 fails fast with DelegationError(503) listing every runtime health and reason when all are unavailable", () => {
    const deadNode = makeNode("dead-node", {
      opencode: makeHealthEntry({
        installed: false,
        enabled: false,
        health: "unavailable",
        reason: "OpenCode CLI 未安装",
      }),
      "claude-code": makeHealthEntry({ health: "unavailable", reason: "订阅/账单异常: subscription ended" }),
      antigravity: makeHealthEntry({ health: "unavailable", reason: "连续 2 次静默空返，已自动熔断" }),
      codex: makeHealthEntry({ health: "unavailable", reason: "鉴权失败: Invalid API key" }),
    })

    let caught: unknown
    try {
      resolveDelegationRuntime({
        node: deadNode,
        repoRuntimeType: "claude-code",
      })
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(DelegationError)
    const err = caught as DelegationError
    expect(err.status).toBe(503)
    expect(err.message).toContain("dead-node")
    expect(err.message).toContain("opencode: unavailable")
    expect(err.message).toContain("OpenCode CLI 未安装")
    expect(err.message).toContain("claude-code: unavailable")
    expect(err.message).toContain("subscription ended")
    expect(err.message).toContain("antigravity: unavailable")
    expect(err.message).toContain("连续 2 次静默空返")
    expect(err.message).toContain("codex: unavailable")
    expect(err.message).toContain("Invalid API key")
  })
})

describe("resolveDelegationTarget health-aware multi-node routing", () => {
  test("avoids nodes where all runtimes are unavailable even when preferRemote=true and load is lower", () => {
    const deadRemote = makeNode(
      "peer-dead-gpu",
      {
        opencode: makeHealthEntry({ installed: false, enabled: false, health: "unavailable", reason: "未安装" }),
        "claude-code": makeHealthEntry({ health: "unavailable", reason: "subscription ended" }),
        antigravity: makeHealthEntry({ installed: false, enabled: false, health: "unavailable", reason: "未安装" }),
        codex: makeHealthEntry({ health: "unavailable", reason: "Unauthorized" }),
      },
      {
        peerName: "Dead-GPU",
        isLocal: false,
        runningCount: 0,
        latencyMs: 5,
        repos: [
          {
            id: "peer~peer-dead-gpu~repo-shared",
            remoteRepoId: "repo-shared",
            name: "acme/shared-service",
            gitUrl: "https://github.com/acme/shared-service.git",
            localPath: "/srv/shared-service",
            status: "idle",
            runtimeType: "claude-code",
            worktreeEnabled: true,
          },
        ],
      },
    )

    const healthyLocal = makeNode(
      "peer-local",
      {
        opencode: makeHealthEntry({ health: "healthy" }),
        "claude-code": makeHealthEntry({ health: "healthy" }),
        antigravity: makeHealthEntry({ health: "unavailable", reason: "未安装", installed: false, enabled: false }),
        codex: makeHealthEntry({ health: "unavailable", reason: "未安装", installed: false, enabled: false }),
      },
      {
        peerName: "Local-Mac",
        isLocal: true,
        runningCount: 3,
        latencyMs: 0,
        repos: [
          {
            id: "repo-shared-local",
            remoteRepoId: "repo-shared-local",
            name: "acme/shared-service",
            gitUrl: "https://github.com/acme/shared-service.git",
            localPath: "/Users/dev/shared-service",
            status: "active",
            runtimeType: "claude-code",
            worktreeEnabled: true,
          },
        ],
      },
    )

    const target = resolveDelegationTarget([deadRemote, healthyLocal], {
      repo: "acme/shared-service",
      preferRemote: true,
    })
    expect(target.node.peerId).toBe("peer-local")
    expect(target.repo.remoteRepoId).toBe("repo-shared-local")
  })

  test("prefers node with a healthy runtime over a node that only has degraded runtimes", () => {
    const degradedRemote = makeNode(
      "peer-degraded",
      {
        opencode: makeHealthEntry({ health: "degraded", reason: "最近 1 次静默空返" }),
        "claude-code": makeHealthEntry({ installed: false, enabled: false, health: "unavailable" }),
        antigravity: makeHealthEntry({ installed: false, enabled: false, health: "unavailable" }),
        codex: makeHealthEntry({ installed: false, enabled: false, health: "unavailable" }),
      },
      {
        peerName: "Degraded-Box",
        isLocal: false,
        runningCount: 0,
        repos: [
          {
            id: "peer~peer-degraded~repo-1",
            remoteRepoId: "repo-1",
            name: "acme/app",
            gitUrl: "https://github.com/acme/app.git",
            localPath: "/srv/app",
            status: "idle",
            runtimeType: "opencode",
            worktreeEnabled: true,
          },
        ],
      },
    )

    const healthyRemote = makeNode(
      "peer-healthy",
      {
        opencode: makeHealthEntry({ health: "healthy" }),
        "claude-code": makeHealthEntry({ installed: false, enabled: false, health: "unavailable" }),
        antigravity: makeHealthEntry({ installed: false, enabled: false, health: "unavailable" }),
        codex: makeHealthEntry({ installed: false, enabled: false, health: "unavailable" }),
      },
      {
        peerName: "Healthy-Box",
        isLocal: false,
        runningCount: 2,
        repos: [
          {
            id: "peer~peer-healthy~repo-2",
            remoteRepoId: "repo-2",
            name: "acme/app",
            gitUrl: "https://github.com/acme/app.git",
            localPath: "/srv/app",
            status: "active",
            runtimeType: "opencode",
            worktreeEnabled: true,
          },
        ],
      },
    )

    const target = resolveDelegationTarget([degradedRemote, healthyRemote], { repo: "acme/app" })
    expect(target.node.peerId).toBe("peer-healthy")
  })

  test("immediately trips circuit breaker to unavailable on CLI not-logged-in auth failure", () => {
    const now = 1_700_000_000_000
    const tracker = new RuntimeHealthTracker({ now: () => now })
    const catalog = makeCatalog()

    tracker.recordFailure("local", "claude-code", {
      error: "Not logged in · Please run /login",
      delegationId: "del_auth_fail",
      now,
    })

    const health = tracker.buildLocalRuntimeHealth(catalog)
    expect(health["claude-code"].health).toBe("unavailable")
    expect(health["claude-code"].reason).toContain("鉴权失败")
    expect(health["claude-code"].reason).toContain("Not logged in")
    expect(health["claude-code"].cooldownUntil).toBe(now + DEFAULT_RUNTIME_COOLDOWN_MS)
  })
})
