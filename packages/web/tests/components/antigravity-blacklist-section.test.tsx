import { afterEach, describe, expect, mock, test } from "bun:test"
import { act, type ReactElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import {
  ANTIGRAVITY_BLACKLIST_SETTING_KEY,
  AntigravityBlacklistSection,
  DEFAULT_ANTIGRAVITY_COMMAND_BLACKLIST,
  validateBlacklistRule,
} from "../../src/components/AntigravityBlacklistSection"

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
    await new Promise((resolve) => setTimeout(resolve, 15))
  })
}

afterEach(() => {
  while (mounted.length > 0) {
    const view = mounted.pop()
    if (!view) continue
    act(() => view.root.unmount())
    view.container.remove()
  }
  globalThis.fetch = originalFetch
})

describe("AntigravityBlacklistSection", () => {
  test("validates regex rules cleanly", () => {
    expect(validateBlacklistRule("git push --force")).toBeNull()
    expect(validateBlacklistRule("/\\brm\\s+-rf\\b/i")).toBeNull()
    expect(validateBlacklistRule("/[unclosed/")).toContain("正则表达式语法错误")
    expect(validateBlacklistRule("   ")).toBe("规则不能为空")
  })

  test("loads defaults, adds/removes rules, saves via PUT, and resets via DELETE", async () => {
    const requests: Array<{ url: string; method: string; body?: string }> = []

    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? "GET"
      requests.push({ url, method, body: typeof init?.body === "string" ? init.body : undefined })
      if (url.endsWith("/api/settings") && method === "GET") {
        return new Response(JSON.stringify({}), { status: 200, headers: { "Content-Type": "application/json" } })
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    }) as unknown as typeof fetch

    const view = render(<AntigravityBlacklistSection />)
    await flushPromises()

    expect(view.container.textContent).toContain("Bypass 高危命令黑名单（Antigravity / Codex / Claude Code）")
    expect(view.container.textContent).toContain(`默认 · ${DEFAULT_ANTIGRAVITY_COMMAND_BLACKLIST.length} 条`)
    expect(view.container.textContent).toContain("git push --force")

    // Add a custom rule
    const input = view.container.querySelector('input[aria-label="新增高危命令规则"]') as HTMLInputElement
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set
      setter?.call(input, "psql -c")
      input.dispatchEvent(new Event("input", { bubbles: true }))
    })
    const addBtn = Array.from(view.container.querySelectorAll("button")).find((b) => b.textContent?.includes("添加"))
    act(() => {
      addBtn?.click()
    })
    expect(view.container.textContent).toContain("psql -c")

    // Remove a default rule
    const delBtn = view.container.querySelector('button[aria-label="删除规则 reboot"]') as HTMLButtonElement
    act(() => {
      delBtn.click()
    })
    expect(view.container.textContent).not.toContain("reboot")

    // Save via PUT
    const saveBtn = Array.from(view.container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("保存黑名单"),
    )
    await act(async () => {
      saveBtn?.click()
      await new Promise((resolve) => setTimeout(resolve, 15))
    })

    const putReq = requests.find(
      (r) => r.method === "PUT" && r.url.endsWith(`/api/settings/${ANTIGRAVITY_BLACKLIST_SETTING_KEY}`),
    )
    expect(putReq).toBeTruthy()
    const savedPayload = JSON.parse(putReq?.body ?? "{}") as { value: string }
    const savedRules = JSON.parse(savedPayload.value) as string[]
    expect(savedRules).toContain("psql -c")
    expect(savedRules).not.toContain("reboot")

    // Reset via DELETE
    const resetBtn = Array.from(view.container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("恢复默认"),
    )
    await act(async () => {
      resetBtn?.click()
      await new Promise((resolve) => setTimeout(resolve, 15))
    })

    const delReq = requests.find(
      (r) => r.method === "DELETE" && r.url.endsWith(`/api/settings/${ANTIGRAVITY_BLACKLIST_SETTING_KEY}`),
    )
    expect(delReq).toBeTruthy()
    expect(view.container.textContent).toContain("reboot")
  })
})
