import { afterEach, describe, expect, mock, test } from "bun:test"
import { act, type ReactElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { CodexUsageSection, clearCodexUsageCache } from "../../src/components/CodexUsageSection"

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

afterEach(() => {
  while (mounted.length > 0) {
    const view = mounted.pop()
    if (!view) continue
    act(() => {
      view.root.unmount()
    })
    view.container.remove()
  }
  clearCodexUsageCache()
  globalThis.fetch = originalFetch
})

describe("CodexUsageSection", () => {
  test("renders quota windows, plan badge, and credits when available", async () => {
    globalThis.fetch = mock(async () =>
      Response.json({
        available: true,
        fetchedAt: Date.now(),
        planType: "pro",
        credits: { hasCredits: true, unlimited: false, balance: "$18.00" },
        groups: [
          {
            name: "Codex",
            planType: "pro",
            buckets: [
              {
                id: "codex-5h",
                name: "主窗口",
                window: "5h",
                remainingFraction: 0.72,
                remainingPercent: 72,
                usedPercent: 28,
                resetTime: new Date(Date.now() + 90 * 60_000).toISOString(),
              },
              {
                id: "codex-7d",
                name: "次窗口",
                window: "7d",
                remainingFraction: 0.85,
                remainingPercent: 85,
                usedPercent: 15,
              },
            ],
          },
        ],
      }),
    ) as unknown as typeof fetch

    const view = render(<CodexUsageSection localOnly />)
    await flushPromises()
    await flushPromises()

    expect(view.container.textContent).toContain("Codex 额度")
    expect(view.container.textContent).toContain("pro")
    expect(view.container.textContent).toContain("5 小时窗口")
    expect(view.container.textContent).toContain("剩余 72%")
    expect(view.container.textContent).toContain("每周窗口")
    expect(view.container.textContent).toContain("剩余 85%")
    expect(view.container.textContent).toContain("$18.00")
    expect(view.container.textContent).toContain("仅本地")
  })

  test("renders clean hint when codex CLI is not authenticated", async () => {
    globalThis.fetch = mock(async () =>
      Response.json({
        available: false,
        fetchedAt: Date.now(),
        groups: [],
        errorCode: "not_authenticated",
        error: "Codex CLI 尚未登录，请先在终端运行 `codex login` 后刷新。",
      }),
    ) as unknown as typeof fetch

    const view = render(<CodexUsageSection />)
    await flushPromises()
    await flushPromises()

    expect(view.container.textContent).toContain("Codex CLI 尚未登录")
  })
})
