import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { act, type ReactElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter } from "react-router-dom"
import { RunView } from "../../src/components/RunView"
import type { CustomAgent, RuntimeCapabilities, RuntimeInfo } from "../../src/lib/api-client"
import { useCustomAgentStore } from "../../src/stores/custom-agent-store"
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
    root.render(<MemoryRouter>{ui}</MemoryRouter>)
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

const OPENCODE_CAPS: RuntimeCapabilities = {
  todo: true,
  revert: true,
  subSessions: true,
  models: true,
  mcp: true,
  customAgents: true,
  multiSession: true,
  questions: true,
  permission: true,
  systemPrompt: true,
  automation: true,
  instructionFile: true,
  attachments: true,
  queueing: true,
  sessionConfig: false,
  costTracking: true,
  issueContext: true,
}

const ANTIGRAVITY_CAPS: RuntimeCapabilities = {
  todo: false,
  revert: false,
  subSessions: false,
  models: true,
  mcp: false,
  customAgents: true,
  multiSession: true,
  questions: true,
  permission: true,
  systemPrompt: true,
  automation: false,
  instructionFile: false,
  attachments: false,
  queueing: false,
  sessionConfig: true,
  costTracking: false,
  issueContext: false,
}

const RUNTIMES: RuntimeInfo[] = [
  { id: "opencode", name: "OpenCode", capabilities: OPENCODE_CAPS },
  { id: "antigravity", name: "Antigravity", capabilities: ANTIGRAVITY_CAPS },
]

const CUSTOM_AGENTS: CustomAgent[] = [
  {
    id: "agent-oc",
    repoId: "repo-1",
    name: "编码助手",
    baseAgent: "build",
    runtimeType: "opencode",
    mode: null,
    description: "OpenCode coder",
    systemPrompt: "Write clean code",
    model: null,
    variant: null,
    fragmentIds: [],
    isSystem: 0,
    createdAt: "2026-12-07T00:00:00.000Z",
    updatedAt: "2026-12-07T00:00:00.000Z",
  },
  {
    id: "agent-agy",
    repoId: "repo-1",
    name: "部署专家",
    baseAgent: "ops-agent",
    runtimeType: "antigravity",
    mode: "plan",
    description: "Antigravity deploy agent",
    systemPrompt: "Deploy safely",
    model: "gemini-4-neon",
    variant: "high",
    fragmentIds: [],
    isSystem: 0,
    createdAt: "2026-12-07T00:00:00.000Z",
    updatedAt: "2026-12-07T00:00:00.000Z",
  },
]

describe("RunView Custom Agent ↔ Runtime auto-linkage and manual override", () => {
  const originalCreateSession = useSessionStore.getState().createSession

  beforeEach(() => {
    useRepoStore.setState({
      repos: [
        {
          id: "repo-1",
          name: "demo-repo",
          localPath: "/tmp/demo",
          status: "active",
          runtimeType: "opencode",
          runningRuntimes: ["opencode", "antigravity"],
        },
      ],
      activeRepoId: "repo-1",
    })
    useSessionStore.setState({
      activeSessionId: null,
      sessions: [],
      sessionStatuses: {},
      messages: [],
      createSession: originalCreateSession,
    })
    useCustomAgentStore.setState({
      agents: CUSTOM_AGENTS,
      loaded: true,
    })
  })

  afterEach(() => {
    while (mounted.length > 0) {
      const view = mounted.pop()
      if (!view) continue
      act(() => view.root.unmount())
      view.container.remove()
    }
    useSessionStore.setState({ createSession: originalCreateSession })
    globalThis.fetch = originalFetch
  })

  test("selecting an Antigravity-bound Custom Agent auto-switches runtime, pre-fills config, and supports manual override without losing draft", async () => {
    const configDefaultsUrls: string[] = []
    const createSessionCalls: Array<unknown[]> = []
    useSessionStore.setState({
      createSession: async (...args: unknown[]) => {
        createSessionCalls.push(args)
        return { id: "sess-new", title: "demo", runtimeType: String(args[9] ?? "opencode") }
      },
    })

    globalThis.fetch = mock(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes("/custom-agents")) {
        return new Response(JSON.stringify(CUSTOM_AGENTS), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      if (url.includes("/issues")) {
        return new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } })
      }
      if (url.includes("/config-defaults")) {
        configDefaultsUrls.push(url)
        return new Response(
          JSON.stringify({
            configOptions: [
              {
                id: "model",
                name: "Model",
                currentValue: "claude-opus-5-5",
                options: [
                  { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
                  { value: "gemini-4-neon", name: "Gemini 4 Neon" },
                ],
              },
              {
                id: "mode",
                name: "Mode",
                currentValue: "default",
                options: [
                  { value: "default", name: "Default" },
                  { value: "plan", name: "Plan" },
                ],
              },
              {
                id: "thought_level",
                name: "Thinking",
                currentValue: "medium",
                options: [
                  { value: "medium", name: "Medium" },
                  { value: "high", name: "High" },
                ],
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }
      if (url.includes("/models")) {
        return new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } })
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { "Content-Type": "application/json" } })
    }) as unknown as typeof fetch

    const view = render(<RunView capabilities={OPENCODE_CAPS} runtimes={RUNTIMES} />)
    await flushPromises()

    // Type draft text first
    const textarea = view.container.querySelector("textarea") as HTMLTextAreaElement
    expect(textarea).toBeTruthy()
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set
      setter?.call(textarea, "请帮我部署到测试集群")
      textarea.dispatchEvent(new Event("input", { bubbles: true }))
    })

    // Click Custom Agent bound to Antigravity
    const agyAgentBtn = Array.from(view.container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("部署专家"),
    )
    expect(agyAgentBtn).toBeTruthy()
    expect(agyAgentBtn?.textContent).toContain("AGY")

    act(() => {
      agyAgentBtn?.click()
    })
    await flushPromises()

    // Runtime switched to Antigravity → fetches config-defaults with runtimeType=antigravity
    expect(configDefaultsUrls.some((u) => u.includes("runtimeType=antigravity"))).toBe(true)

    // Pre-filled Antigravity dropdowns match Custom Agent's model / mode / variant
    const modelSelect = view.container.querySelector('select[aria-label="Model"]') as HTMLSelectElement | null
    const modeSelect = view.container.querySelector('select[aria-label="Mode"]') as HTMLSelectElement | null
    const thinkingSelect = view.container.querySelector('select[aria-label="Thinking"]') as HTMLSelectElement | null
    expect(modelSelect?.value).toBe("gemini-4-neon")
    expect(modeSelect?.value).toBe("plan")
    expect(thinkingSelect?.value).toBe("high")

    // Draft text is preserved after switching Custom Agent
    expect(textarea.value).toBe("请帮我部署到测试集群")

    // Manually override Runtime back to OpenCode
    const ocRuntimeBtn = Array.from(view.container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "OpenCode",
    )
    expect(ocRuntimeBtn).toBeTruthy()
    act(() => {
      ocRuntimeBtn?.click()
    })
    await flushPromises()

    // Draft is still preserved and Antigravity selects disappear
    expect(textarea.value).toBe("请帮我部署到测试集群")
    expect(view.container.querySelector('select[aria-label="Mode"]')).toBeNull()

    // Submit message #1 → sends manual override runtimeType: "opencode" and customAgentId: "agent-agy"
    const sendBtn = Array.from(view.container.querySelectorAll("button")).find(
      (btn) => btn.getAttribute("title") === "开始运行 (⌘⏎)" || btn.getAttribute("aria-label") === "开始运行",
    )
    const submitBtn =
      sendBtn ??
      Array.from(view.container.querySelectorAll("button")).find((btn) => btn.querySelector("svg.lucide-arrow-up"))
    expect(submitBtn).toBeTruthy()
    await act(async () => {
      submitBtn?.click()
      await new Promise((resolve) => setTimeout(resolve, 20))
    })

    expect(createSessionCalls).toHaveLength(1)
    const [repoId, message, , , , , customAgentId, , , runtimeType] = createSessionCalls[0]
    expect(repoId).toBe("repo-1")
    expect(message).toBe("请帮我部署到测试集群")
    expect(customAgentId).toBe("agent-agy")
    expect(runtimeType).toBe("opencode")
  })
})
