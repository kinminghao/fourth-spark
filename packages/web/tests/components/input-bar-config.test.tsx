import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { act, type ReactElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { InputBar } from "../../src/components/InputBar"
import type { RuntimeCapabilities } from "../../src/lib/api-client"
import { useRepoStore } from "../../src/stores/repo-store"
import { useSessionStore } from "../../src/stores/session-store"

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
    await new Promise((resolve) => setTimeout(resolve, 10))
  })
}

const ANTIGRAVITY_CAPS: RuntimeCapabilities = {
  models: true,
  agents: false,
  customAgents: false,
  attachments: false,
  worktree: true,
  revert: false,
  automation: false,
  queueing: false,
  multiSession: true,
  sessionConfig: true,
  todos: false,
  questions: true,
  mcp: false,
  diff: true,
  git: true,
}

describe("InputBar Antigravity config queuing while busy", () => {
  beforeEach(() => {
    useRepoStore.setState({ activeRepoId: "repo-1" })
    useSessionStore.setState({
      activeSessionId: "sess-1",
      sessions: [
        {
          id: "sess-1",
          title: "Test Session",
          runtimeType: "antigravity",
          mode: "default",
        },
      ],
      sessionStatuses: { "sess-1": "busy" },
      messages: [],
    })
  })

  afterEach(() => {
    while (mounted.length > 0) {
      const view = mounted.pop()
      if (!view) continue
      act(() => view.root.unmount())
      view.container.remove()
    }
    globalThis.fetch = originalFetch
  })

  test("queues mode change while busy and auto-applies once turn becomes idle", async () => {
    let currentMode = "default"
    const configPostBodies: Array<{ configId: string; value: string }> = []

    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith("/api/settings")) {
        return new Response(JSON.stringify({}), { status: 200, headers: { "Content-Type": "application/json" } })
      }
      if (url.endsWith("/api/repos/repo-1/sessions/sess-1/config")) {
        return new Response(
          JSON.stringify({
            configOptions: [
              {
                id: "mode",
                name: "Mode",
                currentValue: currentMode,
                options: [
                  { value: "default", name: "Default" },
                  { value: "auto", name: "Auto" },
                ],
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }
      if (url.endsWith("/api/repos/repo-1/sessions/sess-1/actions/config") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { configId: string; value: string }
        configPostBodies.push(body)
        if (body.configId === "mode") currentMode = body.value
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { "Content-Type": "application/json" } })
    }) as unknown as typeof fetch

    const { container } = render(<InputBar capabilities={ANTIGRAVITY_CAPS} />)
    await flushPromises()

    const modeSelect = container.querySelector<HTMLSelectElement>('select[aria-label="Mode"]')
    expect(modeSelect).not.toBeNull()
    expect(modeSelect?.value).toBe("default")

    // Change mode while session is busy -> queued locally without firing POST or showing error
    act(() => {
      if (!modeSelect) return
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set
      setter?.call(modeSelect, "auto")
      modeSelect.dispatchEvent(new Event("change", { bubbles: true }))
    })
    await flushPromises()

    expect(configPostBodies).toEqual([])
    expect(modeSelect?.value).toBe("auto")
    expect(container.textContent).toContain("本轮结束后自动生效")

    // Turn finishes -> queued config change flushes automatically
    act(() => {
      useSessionStore.setState({ sessionStatuses: { "sess-1": "idle" } })
    })
    await flushPromises()

    expect(configPostBodies).toEqual([{ configId: "mode", value: "auto" }])
    expect(modeSelect?.value).toBe("auto")
    expect(container.textContent).not.toContain("本轮结束后自动生效")
  })

  test("applies mode=bypass immediately even while turn is busy", async () => {
    let currentMode = "default"
    const configPostBodies: Array<{ configId: string; value: string }> = []

    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith("/api/settings")) {
        return new Response(JSON.stringify({}), { status: 200, headers: { "Content-Type": "application/json" } })
      }
      if (url.endsWith("/api/repos/repo-1/sessions/sess-1/config")) {
        return new Response(
          JSON.stringify({
            configOptions: [
              {
                id: "mode",
                name: "Mode",
                currentValue: currentMode,
                options: [
                  { value: "default", name: "Default" },
                  { value: "auto", name: "Auto" },
                  { value: "bypass", name: "Bypass (免审)" },
                ],
              },
            ],
            modes: { currentModeId: currentMode },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }
      if (url.endsWith("/api/repos/repo-1/sessions/sess-1/actions/config") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { configId: string; value: string }
        configPostBodies.push(body)
        if (body.configId === "mode") currentMode = body.value
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { "Content-Type": "application/json" } })
    }) as unknown as typeof fetch

    const { container } = render(<InputBar capabilities={ANTIGRAVITY_CAPS} />)
    await flushPromises()

    const modeSelect = container.querySelector<HTMLSelectElement>('select[aria-label="Mode"]')
    expect(modeSelect?.value).toBe("default")

    // Switch to bypass while busy -> POST fires immediately without queuing
    act(() => {
      if (!modeSelect) return
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set
      setter?.call(modeSelect, "bypass")
      modeSelect.dispatchEvent(new Event("change", { bubbles: true }))
    })
    await flushPromises()

    expect(configPostBodies).toEqual([{ configId: "mode", value: "bypass" }])
    expect(modeSelect?.value).toBe("bypass")
    expect(container.textContent).not.toContain("本轮结束后自动生效")
  })
})
