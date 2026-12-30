import { describe, expect, test } from "bun:test"
import {
  createDefaultCommanderConfig,
  DEFAULT_COMMANDER_CONFIG_ID,
  DEFAULT_FALLBACK_ORDER,
  mergeCommanderConfigUpdate,
  normalizeGovernancePolicy,
  normalizeRepoScope,
  normalizeRoutingPolicy,
} from "../../../src/lib/commander-config-service"

describe("commander-config-service pure logic", () => {
  test("creates defaults matching spec", () => {
    const cfg = createDefaultCommanderConfig(DEFAULT_COMMANDER_CONFIG_ID, {
      agentId: "system-commander",
      now: 1_700_000_000_000,
    })

    expect(cfg.id).toBe("system-commander")
    expect(cfg.agentId).toBe("system-commander")
    expect(cfg.repoScope).toEqual({ mode: "all" })
    expect(cfg.routingPolicy).toEqual({
      byRiskLevel: {},
      fallbackOrder: [...DEFAULT_FALLBACK_ORDER],
      maxConcurrencyPerNode: 4,
    })
    expect(cfg.governancePolicy).toEqual({
      defaultMaxRounds: 3,
      requirePlanApprovalForL3: true,
      globalRedlines: [],
    })
  })

  test("normalizes repoScope, routingPolicy, and governancePolicy safely", () => {
    expect(normalizeRepoScope({ mode: "all", repoKeys: ["ignored"] })).toEqual({ mode: "all" })
    expect(
      normalizeRepoScope({
        mode: "include",
        repoKeys: ["github.com/a/b", " github.com/a/b ", ""],
        domains: ["platform"],
      }),
    ).toEqual({
      mode: "include",
      repoKeys: ["github.com/a/b"],
      domains: ["platform"],
    })

    expect(
      normalizeRoutingPolicy({
        byRiskLevel: { L0: "opencode", L3: "  " },
        fallbackOrder: [],
        maxConcurrencyPerNode: 999,
      }),
    ).toEqual({
      byRiskLevel: { L0: "opencode", L3: null },
      fallbackOrder: [...DEFAULT_FALLBACK_ORDER],
      maxConcurrencyPerNode: 64,
    })

    expect(
      normalizeGovernancePolicy({
        defaultMaxRounds: 0,
        requirePlanApprovalForL3: false,
        globalRedlines: ["禁止直接 git push", "禁止直接 git push", "  "],
      }),
    ).toEqual({
      defaultMaxRounds: 1,
      requirePlanApprovalForL3: false,
      globalRedlines: ["禁止直接 git push"],
    })
  })

  test("deep-merges partial updates without losing untouched fields", () => {
    const base = createDefaultCommanderConfig("system-commander", {
      agentId: "system-commander",
      now: 1_700_000_000_000,
    })

    const step1 = mergeCommanderConfigUpdate(
      base,
      {
        routingPolicy: {
          byRiskLevel: { L3: "claude-code", L1: "codex" },
          maxConcurrencyPerNode: 6,
        },
        governancePolicy: {
          globalRedlines: ["生产迁移需人工签字"],
        },
      },
      1_700_000_100_000,
    )

    expect(step1.routingPolicy.byRiskLevel).toEqual({ L3: "claude-code", L1: "codex" })
    expect(step1.routingPolicy.fallbackOrder).toEqual([...DEFAULT_FALLBACK_ORDER])
    expect(step1.routingPolicy.maxConcurrencyPerNode).toBe(6)
    expect(step1.governancePolicy.defaultMaxRounds).toBe(3)
    expect(step1.governancePolicy.requirePlanApprovalForL3).toBe(true)
    expect(step1.governancePolicy.globalRedlines).toEqual(["生产迁移需人工签字"])

    const step2 = mergeCommanderConfigUpdate(
      step1,
      {
        repoScope: { mode: "exclude", domains: ["archive"] },
        routingPolicy: { byRiskLevel: { L2: "antigravity" } },
        updatedByPeerId: "peer-1",
      },
      1_700_000_200_000,
    )

    expect(step2.repoScope).toEqual({ mode: "exclude", domains: ["archive"] })
    expect(step2.routingPolicy.byRiskLevel).toEqual({
      L1: "codex",
      L2: "antigravity",
      L3: "claude-code",
    })
    expect(step2.routingPolicy.maxConcurrencyPerNode).toBe(6)
    expect(step2.updatedByPeerId).toBe("peer-1")
    expect(step2.createdAt).toBe(1_700_000_000_000)
    expect(step2.updatedAt).toBe(1_700_000_200_000)
  })
})
