import { afterEach, describe, expect, mock, test } from "bun:test"
import { act, type ReactElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { RuntimesSettingsSection } from "../../src/components/RuntimesSettingsSection"
import type { RuntimeCapabilities, RuntimeCatalogResponse } from "../../src/lib/api-client"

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

const CAPS: RuntimeCapabilities = {
  todo: true,
  revert: false,
  subSessions: false,
  models: true,
  mcp: true,
  customAgents: true,
  multiSession: true,
  questions: true,
  permission: true,
  systemPrompt: true,
  automation: false,
  instructionFile: true,
  attachments: true,
  queueing: true,
  sessionConfig: true,
  costTracking: true,
  issueContext: true,
}

function makeCatalog(overrides?: {
  claudeEnabled?: boolean
  codexEnabled?: boolean
  defaultRuntime?: string | null
}): RuntimeCatalogResponse {
  const claudeEnabled = overrides?.claudeEnabled ?? true
  const codexEnabled = overrides?.codexEnabled ?? true
  const defaultRuntime = overrides?.defaultRuntime !== undefined ? overrides.defaultRuntime : "claude-code"
  return {
    defaultRuntime,
    preferredDefaultRuntime: defaultRuntime,
    runtimes: [
      {
        id: "opencode",
        name: "OpenCode",
        shortLabel: "OC",
        description: "开源终端 AI 编程代理",
        installUrl: "https://opencode.ai/docs",
        minVersion: "1.4.0",
        capabilities: CAPS,
        installed: false,
        versionSupported: false,
        enabled: false,
        userDisabled: false,
        available: false,
      },
      {
        id: "claude-code",
        name: "Claude Code",
        shortLabel: "CC",
        description: "Anthropic 官方终端编程代理",
        installUrl: "https://docs.anthropic.com/en/docs/claude-code/overview",
        capabilities: CAPS,
        installed: true,
        version: "2.1.196 (Claude Code)",
        versionSupported: true,
        enabled: claudeEnabled,
        userDisabled: !claudeEnabled,
        available: claudeEnabled,
      },
      {
        id: "codex",
        name: "Codex",
        shortLabel: "CDX",
        description: "OpenAI Codex CLI",
        installUrl: "https://github.com/openai/codex",
        capabilities: CAPS,
        installed: true,
        version: "codex-cli 0.180.0",
        versionSupported: true,
        enabled: codexEnabled,
        userDisabled: !codexEnabled,
        available: codexEnabled,
      },
    ],
  }
}

describe("RuntimesSettingsSection", () => {
  test("displays detected status, external install links, toggles runtime, sets default, and refreshes", async () => {
    let state = makeCatalog()
    const requests: Array<{ url: string; method: string; body?: string }> = []

    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? "GET"
      const body = typeof init?.body === "string" ? init.body : undefined
      requests.push({ url, method, body })

      if (url.includes("/api/runtimes/codex") && method === "PATCH") {
        const parsed = JSON.parse(body ?? "{}") as { enabled: boolean }
        state = makeCatalog({ claudeEnabled: true, codexEnabled: parsed.enabled, defaultRuntime: "claude-code" })
        return new Response(JSON.stringify(state), { status: 200, headers: { "Content-Type": "application/json" } })
      }
      if (url.includes("/api/runtimes/default") && method === "PUT") {
        const parsed = JSON.parse(body ?? "{}") as { runtimeId: string | null }
        state = makeCatalog({ claudeEnabled: true, codexEnabled: true, defaultRuntime: parsed.runtimeId })
        return new Response(JSON.stringify(state), { status: 200, headers: { "Content-Type": "application/json" } })
      }
      return new Response(JSON.stringify(state), { status: 200, headers: { "Content-Type": "application/json" } })
    }) as unknown as typeof fetch

    const view = render(<RuntimesSettingsSection />)
    await flushPromises()

    expect(view.container.textContent).toContain("已启用 2 / 3")
    expect(view.container.textContent).toContain("2.1.196 (Claude Code)")
    expect(view.container.textContent).toContain("未安装")

    // Uninstalled OpenCode has disabled switch and external install link
    const ocSwitch = view.container.querySelector('button[aria-label="启用 OpenCode"]') as HTMLButtonElement
    expect(ocSwitch.disabled).toBe(true)
    const ocLink = view.container.querySelector('a[href="https://opencode.ai/docs"]') as HTMLAnchorElement
    expect(ocLink).toBeTruthy()
    expect(ocLink.getAttribute("target")).toBe("_blank")
    expect(ocLink.textContent).toContain("安装指引")

    // Set Codex as default
    const codexCard = view.container.querySelector('[data-runtime-card="codex"]') as HTMLElement
    const setDefaultBtn = Array.from(codexCard.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("设为默认"),
    )
    expect(setDefaultBtn).toBeTruthy()
    await act(async () => {
      setDefaultBtn?.click()
      await new Promise((resolve) => setTimeout(resolve, 15))
    })
    expect(requests.some((r) => r.method === "PUT" && r.url.endsWith("/api/runtimes/default"))).toBe(true)
    expect(codexCard.textContent).toContain("默认引擎")

    // Toggle Codex off
    const codexSwitch = view.container.querySelector('button[aria-label="启用 Codex"]') as HTMLButtonElement
    await act(async () => {
      codexSwitch.click()
      await new Promise((resolve) => setTimeout(resolve, 15))
    })
    expect(requests.some((r) => r.method === "PATCH" && r.url.endsWith("/api/runtimes/codex"))).toBe(true)
    expect(view.container.textContent).toContain("已启用 1 / 3")
    expect(codexCard.textContent).toContain("已停用")

    // Click refresh button -> calls /api/runtimes?refresh=1
    const refreshBtn = Array.from(view.container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("重新检测"),
    )
    await act(async () => {
      refreshBtn?.click()
      await new Promise((resolve) => setTimeout(resolve, 15))
    })
    expect(requests.some((r) => r.method === "GET" && r.url.endsWith("/api/runtimes?refresh=1"))).toBe(true)
  })

  test("shows guidance banner when zero runtimes are active", async () => {
    const emptyCatalog = makeCatalog({ claudeEnabled: false, codexEnabled: false, defaultRuntime: null })
    globalThis.fetch = mock(
      async () =>
        new Response(JSON.stringify(emptyCatalog), { status: 200, headers: { "Content-Type": "application/json" } }),
    ) as unknown as typeof fetch

    const view = render(<RuntimesSettingsSection />)
    await flushPromises()

    expect(view.container.textContent).toContain("当前未检测到已启用的执行引擎")
    expect(view.container.textContent).toContain("已启用 0 / 3")
  })
})
