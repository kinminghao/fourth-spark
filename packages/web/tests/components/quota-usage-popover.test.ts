import { afterEach, describe, expect, test } from "bun:test"
import {
  clearQuotaPopoverCache,
  computeLowestRemainingPercent,
  fetchAllBaseQuotas,
  unavailableLabel,
} from "../../src/components/QuotaUsagePopover"

const originalFetch = globalThis.fetch

describe("QuotaUsagePopover helpers", () => {
  afterEach(() => {
    globalThis.fetch = originalFetch
    clearQuotaPopoverCache()
  })

  test("computeLowestRemainingPercent aggregates Claude Code, Antigravity, and Codex CLI quotas", () => {
    const lowest = computeLowestRemainingPercent({
      claude: {
        available: true,
        fetchedAt: 1,
        email: "dev@example.com",
        subscriptionType: "max",
        groups: [
          {
            name: "Claude 订阅额度",
            buckets: [
              {
                id: "five_hour",
                name: "5 小时窗口",
                window: "5h",
                remainingFraction: 0.4,
                remainingPercent: 40,
                usedPercent: 60,
              },
              {
                id: "seven_day",
                name: "每周窗口",
                window: "7d",
                remainingFraction: 0.18,
                remainingPercent: 18,
                usedPercent: 82,
              },
            ],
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

    expect(lowest).toBe(18)
  })

  test("computeLowestRemainingPercent ignores unavailable providers and returns null when none available", () => {
    const lowest = computeLowestRemainingPercent({
      claude: { available: false, fetchedAt: 1, groups: [], errorCode: "not_authenticated" },
      antigravity: { available: false, fetchedAt: 1, groups: [], errorCode: "not_installed" },
      codex: { available: false, fetchedAt: 1, groups: [], errorCode: "timeout" },
    })

    expect(lowest).toBeNull()
  })

  test("unavailableLabel maps all external CLI error codes", () => {
    expect(unavailableLabel("not_installed")).toBe("未安装")
    expect(unavailableLabel("not_authenticated")).toBe("未登录")
    expect(unavailableLabel("unsupported_auth")).toBe("不支持当前认证")
    expect(unavailableLabel("token_expired")).toBe("凭证已过期")
    expect(unavailableLabel("rate_limited")).toBe("请求限流")
    expect(unavailableLabel("timeout")).toBe("超时")
    expect(unavailableLabel("command_failed", "服务异常")).toBe("服务异常")
    expect(unavailableLabel(undefined)).toBe("不可用")
  })

  test("fetchAllBaseQuotas queries ONLY claude-code, antigravity, and codex CLI endpoints", async () => {
    const urls: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString()
      urls.push(url)
      return new Response(JSON.stringify({ available: true, fetchedAt: 1, groups: [] }), { status: 200 })
    }) as typeof fetch

    await fetchAllBaseQuotas({ refresh: true })

    expect(urls).toEqual([
      "/api/usage/claude-code?refresh=1",
      "/api/usage/antigravity?refresh=1",
      "/api/usage/codex?refresh=1",
    ])
    expect(urls.some((u) => u.includes("provider=anthropic") || u.includes("opencode") || u.includes("openai"))).toBe(
      false,
    )
  })
})
