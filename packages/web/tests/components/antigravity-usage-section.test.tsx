import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { act, type ReactElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import {
  AntigravityUsageSection,
  clearAntigravityUsageCache,
  formatAntigravityBucketLabel,
  formatAntigravityModels,
  formatAntigravityReset,
  remainingBarColor,
} from "../../src/components/AntigravityUsageSection"
import type { AntigravityUsageResult } from "../../src/lib/api-client"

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

describe("AntigravityUsageSection helpers", () => {
  test("formats bucket labels, model descriptions, reset countdowns, and bar colors", () => {
    expect(formatAntigravityBucketLabel({ window: "5h", name: "Five Hour Limit Remaining" })).toBe("5 小时窗口")
    expect(formatAntigravityBucketLabel({ window: "weekly", name: "Weekly Limit Remaining" })).toBe("每周窗口")
    expect(formatAntigravityBucketLabel({ window: "custom", name: "Custom Quota" })).toBe("Custom Quota")

    expect(formatAntigravityModels("Models within this group: Gemini 4 Neon, Gemini 4 Carbon")).toBe(
      "Gemini 4 Neon, Gemini 4 Carbon",
    )
    expect(formatAntigravityModels("")).toBeNull()

    const now = Date.parse("2026-12-06T12:00:00Z")
    expect(formatAntigravityReset(undefined, now)).toBeNull()
    expect(formatAntigravityReset("1970-01-01T00:00:00Z", now)).toBeNull()
    expect(formatAntigravityReset("2026-12-06T16:56:00Z", now)).toBe("4h 56m 后重置")
    expect(formatAntigravityReset("2026-12-13T00:00:00Z", now)).toBe("6d 12h 后重置")
    expect(formatAntigravityReset("2026-12-06T11:00:00Z", now)).toBe("已重置")

    expect(remainingBarColor(89)).toBe("bg-emerald-500")
    expect(remainingBarColor(25)).toBe("bg-amber-500")
    expect(remainingBarColor(8)).toBe("bg-red-500")
  })
})

describe("AntigravityUsageSection component", () => {
  beforeEach(() => {
    clearAntigravityUsageCache()
  })

  afterEach(() => {
    while (mounted.length > 0) {
      const view = mounted.pop()
      if (!view) continue
      act(() => view.root.unmount())
      view.container.remove()
    }
    globalThis.fetch = originalFetch
    clearAntigravityUsageCache()
  })

  test("renders quota groups, remaining percentages, and triggers force refresh", async () => {
    const requestedUrls: string[] = []
    const payload: AntigravityUsageResult = {
      available: true,
      fetchedAt: Date.now(),
      description: "Within each group, models share a weekly limit and a 5-hour limit.",
      groups: [
        {
          name: "Gemini Models",
          description: "Models within this group: Gemini 4 Neon, Gemini 4 Carbon",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remainingFraction: 0.89,
              remainingPercent: 89,
              usedPercent: 11,
              resetTime: new Date(Date.now() + 2 * 24 * 3_600_000).toISOString(),
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remainingFraction: 0.95,
              remainingPercent: 95,
              usedPercent: 5,
            },
          ],
        },
      ],
    }

    globalThis.fetch = mock(async (input: RequestInfo | URL) => {
      requestedUrls.push(String(input))
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    }) as unknown as typeof fetch

    const { container } = render(<AntigravityUsageSection localOnly />)
    await flushPromises()

    expect(requestedUrls).toEqual(["/api/usage/antigravity"])
    expect(container.textContent).toContain("Antigravity 额度")
    expect(container.textContent).toContain("/usage")
    expect(container.textContent).toContain("仅本地")
    expect(container.textContent).toContain("Gemini Models")
    expect(container.textContent).toContain("Gemini 4 Neon, Gemini 4 Carbon")
    expect(container.textContent).toContain("每周窗口")
    expect(container.textContent).toContain("剩余 89%")
    expect(container.textContent).toContain("5 小时窗口")
    expect(container.textContent).toContain("剩余 95%")

    const refreshBtn = container.querySelector<HTMLButtonElement>('button[aria-label="刷新 Antigravity 额度"]')
    expect(refreshBtn).not.toBeNull()
    act(() => {
      refreshBtn?.click()
    })
    await flushPromises()

    expect(requestedUrls).toEqual(["/api/usage/antigravity", "/api/usage/antigravity?refresh=1"])
  })

  test("renders calm notice when agy CLI is not installed", async () => {
    const payload: AntigravityUsageResult = {
      available: false,
      fetchedAt: Date.now(),
      groups: [],
      errorCode: "not_installed",
      error: "未检测到 agy CLI，请先安装并登录官方 Antigravity CLI。",
    }

    globalThis.fetch = mock(async () => {
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    }) as unknown as typeof fetch

    const { container } = render(<AntigravityUsageSection />)
    await flushPromises()

    expect(container.textContent).toContain("未检测到 agy CLI")
  })
})
