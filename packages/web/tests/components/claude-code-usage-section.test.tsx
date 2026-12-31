import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { act, type ReactElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import {
  ClaudeCodeUsageSection,
  clearClaudeCodeUsageCache,
  formatClaudeExtraUsageSummary,
} from "../../src/components/ClaudeCodeUsageSection"
import type { ClaudeCodeUsageResult } from "../../src/lib/api-client"

globalThis.IS_REACT_ACT_ENVIRONMENT = true

type Mounted = { container: HTMLDivElement; root: Root }
const mounted: Mounted[] = []
const originalFetch = globalThis.fetch

function render(ui: ReactElement): Mounted {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => {
    root.render(ui)
  })
  const view = { container, root }
  mounted.push(view)
  return view
}

async function flushPromises(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

describe("ClaudeCodeUsageSection", () => {
  beforeEach(() => {
    clearClaudeCodeUsageCache()
  })

  afterEach(() => {
    while (mounted.length > 0) {
      const view = mounted.pop()
      if (!view) continue
      act(() => view.root.unmount())
      view.container.remove()
    }
    globalThis.fetch = originalFetch
    clearClaudeCodeUsageCache()
  })

  test("formats extra usage summary cleanly", () => {
    expect(formatClaudeExtraUsageSummary(undefined)).toBeNull()
    expect(formatClaudeExtraUsageSummary({ isEnabled: false })).toBeNull()
    expect(
      formatClaudeExtraUsageSummary({
        isEnabled: true,
        usedCredits: 1200,
        monthlyLimit: 5000,
        utilization: 24,
        currency: "USD",
      }),
    ).toBe("1200 / 5000 USD · 24%")
  })

  test("renders quota groups, subscription badge, account email, extra usage, and supports force refresh", async () => {
    const requestedUrls: string[] = []
    const payload: ClaudeCodeUsageResult = {
      available: true,
      fetchedAt: Date.now(),
      email: "dev@example.com",
      orgName: "Acme Org",
      subscriptionType: "max",
      authMethod: "claude.ai",
      groups: [
        {
          name: "Claude 订阅额度",
          buckets: [
            {
              id: "five_hour",
              name: "5 小时窗口",
              window: "5h",
              remainingFraction: 0.68,
              remainingPercent: 68,
              usedPercent: 32,
              resetTime: new Date(Date.now() + 90 * 60_000).toISOString(),
            },
            {
              id: "seven_day",
              name: "每周窗口",
              window: "7d",
              remainingFraction: 0.35,
              remainingPercent: 35,
              usedPercent: 65,
            },
          ],
        },
        {
          name: "模型专属窗口",
          buckets: [
            {
              id: "seven_day_opus",
              name: "Opus（7 天）",
              window: "seven_day_opus",
              remainingFraction: 0.55,
              remainingPercent: 55,
              usedPercent: 45,
            },
          ],
        },
      ],
      extraUsage: {
        isEnabled: true,
        usedCredits: 500,
        monthlyLimit: 2000,
        utilization: 25,
        currency: "USD",
      },
    }

    globalThis.fetch = mock(async (input: RequestInfo | URL) => {
      requestedUrls.push(String(input))
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    }) as unknown as typeof fetch

    const view = render(<ClaudeCodeUsageSection />)
    await flushPromises()

    expect(requestedUrls).toEqual(["/api/usage/claude-code"])
    expect(view.container.textContent).toContain("Claude Code 额度")
    expect(view.container.textContent).toContain("max")
    expect(view.container.textContent).toContain("dev@example.com")
    expect(view.container.textContent).toContain("Acme Org")
    expect(view.container.textContent).toContain("5 小时窗口")
    expect(view.container.textContent).toContain("剩余 68%")
    expect(view.container.textContent).toContain("每周窗口")
    expect(view.container.textContent).toContain("剩余 35%")
    expect(view.container.textContent).toContain("Opus（7 天）")
    expect(view.container.textContent).toContain("500 / 2000 USD · 25%")

    const refreshBtn = view.container.querySelector<HTMLButtonElement>('button[aria-label="刷新 Claude Code 额度"]')
    expect(refreshBtn).not.toBeNull()
    act(() => {
      refreshBtn?.click()
    })
    await flushPromises()

    expect(requestedUrls).toEqual(["/api/usage/claude-code", "/api/usage/claude-code?refresh=1"])
  })

  test("renders calm or warning hints for not_installed, unsupported_auth, and token_expired", async () => {
    const cases: Array<{ errorCode: ClaudeCodeUsageResult["errorCode"]; error: string }> = [
      { errorCode: "not_installed", error: "未检测到 claude CLI" },
      { errorCode: "unsupported_auth", error: "仅 Claude 订阅账号支持窗口额度查询" },
      { errorCode: "token_expired", error: "Claude Code 登录凭证已过期" },
    ]

    for (const c of cases) {
      clearClaudeCodeUsageCache()
      globalThis.fetch = mock(async () =>
        Response.json({
          available: false,
          fetchedAt: Date.now(),
          groups: [],
          errorCode: c.errorCode,
          error: c.error,
        }),
      ) as unknown as typeof fetch

      const view = render(<ClaudeCodeUsageSection />)
      await flushPromises()
      expect(view.container.textContent).toContain(c.error)
    }
  })
})
