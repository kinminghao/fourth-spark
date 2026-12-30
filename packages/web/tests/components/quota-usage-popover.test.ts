import { afterEach, describe, expect, test } from "bun:test"
import {
  clearQuotaPopoverCache,
  computeLowestRemainingPercent,
  extractClaudeQuotaBars,
  fetchAllBaseQuotas,
  sortClaudeAccounts,
} from "../../src/components/QuotaUsagePopover"
import type { AccountUsage } from "../../src/lib/api-client"

const originalFetch = globalThis.fetch

describe("QuotaUsagePopover helpers", () => {
  afterEach(() => {
    globalThis.fetch = originalFetch
    clearQuotaPopoverCache()
  })

  test("extractClaudeQuotaBars converts utilization to remainingPercent across all windows", () => {
    const account: AccountUsage = {
      id: "acc-1",
      label: "work@claude.ai",
      active: true,
      excluded: false,
      usage: {
        five_hour: { utilization: 35.4, resets_at: "2026-12-30T23:00:00Z" },
        seven_day: { utilization: 82.6, resets_at: "2027-01-03T00:00:00Z" },
        monthly: null,
        scoped: [{ label: "Opus 7d", utilization: 100 }],
      },
    }

    const bars = extractClaudeQuotaBars(account)
    expect(bars).toEqual([
      {
        id: "five_hour",
        label: "5 小时窗口",
        usedPercent: 35,
        remainingPercent: 65,
        resetTime: "2026-12-30T23:00:00Z",
      },
      {
        id: "seven_day",
        label: "7 天窗口",
        usedPercent: 83,
        remainingPercent: 17,
        resetTime: "2027-01-03T00:00:00Z",
      },
      {
        id: "scoped:Opus 7d",
        label: "Opus 7d",
        usedPercent: 100,
        remainingPercent: 0,
        resetTime: undefined,
      },
    ])
  })

  test("sortClaudeAccounts places active account first", () => {
    const accounts: AccountUsage[] = [
      { id: "2", label: "a@test.com", active: false, excluded: false },
      { id: "1", label: "z@test.com", active: true, excluded: false },
      { id: "3", label: "b@test.com", active: false, excluded: false },
    ]
    expect(sortClaudeAccounts(accounts).map((a) => a.id)).toEqual(["1", "2", "3"])
  })

  test("computeLowestRemainingPercent aggregates active Claude, Antigravity, and Codex quotas", () => {
    const lowest = computeLowestRemainingPercent({
      claude: {
        activeId: "c1",
        accounts: [
          {
            id: "c1",
            label: "primary",
            active: true,
            excluded: false,
            usage: { five_hour: { utilization: 60 } }, // 40% remaining
          },
          {
            id: "c2",
            label: "inactive",
            active: false,
            excluded: false,
            usage: { five_hour: { utilization: 95 } }, // ignored because c1 is active
          },
        ],
      },
      antigravity: {
        available: true,
        fetchedAt: 1,
        groups: [
          {
            name: "Gemini",
            buckets: [
              {
                id: "b1",
                name: "5h",
                window: "5h",
                remainingFraction: 0.25,
                remainingPercent: 25,
                usedPercent: 75,
              },
            ],
          },
        ],
      },
      codex: {
        available: true,
        fetchedAt: 1,
        planType: "pro",
        groups: [
          {
            name: "Codex",
            buckets: [
              {
                id: "b2",
                name: "5h",
                window: "5h",
                remainingFraction: 0.8,
                remainingPercent: 80,
                usedPercent: 20,
              },
            ],
          },
        ],
      },
    })

    expect(lowest).toBe(25)
  })

  test("fetchAllBaseQuotas queries ONLY anthropic, antigravity, and codex (never opencode-go or openai)", async () => {
    const urls: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString()
      urls.push(url)
      if (url.includes("/api/usage/antigravity")) {
        return new Response(JSON.stringify({ available: true, fetchedAt: 1, groups: [] }), { status: 200 })
      }
      if (url.includes("/api/usage/codex")) {
        return new Response(JSON.stringify({ available: true, fetchedAt: 1, groups: [] }), { status: 200 })
      }
      return new Response(JSON.stringify({ accounts: [] }), { status: 200 })
    }) as typeof fetch

    await fetchAllBaseQuotas({ refresh: true })

    expect(urls).toEqual([
      "/api/usage?provider=anthropic",
      "/api/usage/antigravity?refresh=1",
      "/api/usage/codex?refresh=1",
    ])
    expect(urls.some((u) => u.includes("opencode") || u.includes("openai"))).toBe(false)
  })
})
