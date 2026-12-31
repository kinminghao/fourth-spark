import { afterEach, describe, expect, mock, test } from "bun:test"
import { act, type ReactElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter } from "react-router-dom"
import { CommanderSettingsPanel } from "../../src/components/commander/CommanderSettingsPanel"
import type { CommanderConfig, CommanderRepoProfile, CustomAgent } from "../../src/lib/api-client"
import { usePeerStore } from "../../src/stores/peer-store"
import { useToastStore } from "../../src/stores/toast-store"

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
    await new Promise((resolve) => setTimeout(resolve, 25))
  })
}

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set
  act(() => {
    setter?.call(el, value)
    el.dispatchEvent(new Event("input", { bubbles: true }))
    el.dispatchEvent(new Event("change", { bubbles: true }))
  })
}

function setSelectValue(el: HTMLSelectElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set
  act(() => {
    setter?.call(el, value)
    el.dispatchEvent(new Event("change", { bubbles: true }))
  })
}

function clickButtonByText(container: HTMLElement, text: string): HTMLButtonElement {
  const btn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.trim().includes(text))
  if (!btn) {
    throw new Error(`Button containing "${text}" not found`)
  }
  act(() => {
    btn.click()
  })
  return btn
}

function makeConfig(overrides?: Partial<CommanderConfig>): CommanderConfig {
  const now = Date.now()
  return {
    id: "system-commander",
    agentId: "system-commander",
    repoScope: { mode: "all" },
    routingPolicy: {
      byRiskLevel: {
        L0: "opencode",
        L1: "codex",
        L2: null,
        L3: "claude-code",
      },
      fallbackOrder: ["antigravity", "claude-code", "codex", "opencode"],
      maxConcurrencyPerNode: 4,
    },
    governancePolicy: {
      defaultMaxRounds: 3,
      requirePlanApprovalForL3: true,
      globalRedlines: ["禁止直接向 main 分支 force push", "禁止跳过单测直接合并"],
    },
    updatedByPeerId: "local-1",
    createdAt: now - 60_000,
    updatedAt: now - 10_000,
    ...overrides,
  }
}

function makeCommanderAgent(overrides?: Partial<CustomAgent>): CustomAgent {
  const now = Date.now()
  return {
    id: "system-commander",
    name: "总指挥官",
    description: "跨仓库全局编排指挥官",
    role: "commander",
    runtimeType: "opencode",
    baseAgent: "build",
    model: "anthropic/claude-sonnet-4-6",
    variant: null,
    mode: null,
    systemPrompt: "你是全局总指挥官，只做拆解、派单与证据验收。",
    systemPromptPosition: -1,
    isSystem: 1,
    memoryModel: null,
    fragments: [],
    repoId: null,
    sortOrder: -110,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

function makeProfiles(): CommanderRepoProfile[] {
  const now = Date.now()
  return [
    {
      repoKey: "github.com/acme/spark-core",
      displayName: "spark-core",
      gitUrl: "https://github.com/acme/spark-core.git",
      domainGroup: "platform",
      summaryOneLiner: "核心编排控制面",
      structuredData: null,
      profileMarkdown: null,
      humanNotes: "",
      pinnedFields: [],
      status: "ready",
      analyzedCommitSha: null,
      analyzedBranch: null,
      analyzedPeerId: null,
      analyzedAt: now,
      lastDelegationId: null,
      lastError: null,
      updatedByPeerId: null,
      createdAt: now,
      updatedAt: now,
      persisted: true,
      instances: [],
    },
    {
      repoKey: "github.com/acme/ios-app",
      displayName: "ios-app",
      gitUrl: "https://github.com/acme/ios-app.git",
      domainGroup: "mobile",
      summaryOneLiner: "移动端应用",
      structuredData: null,
      profileMarkdown: null,
      humanNotes: "",
      pinnedFields: [],
      status: "ready",
      analyzedCommitSha: null,
      analyzedBranch: null,
      analyzedPeerId: null,
      analyzedAt: now,
      lastDelegationId: null,
      lastError: null,
      updatedByPeerId: null,
      createdAt: now,
      updatedAt: now,
      persisted: true,
      instances: [],
    },
  ]
}

afterEach(() => {
  while (mounted.length > 0) {
    const view = mounted.pop()
    if (!view) continue
    act(() => view.root.unmount())
    view.container.remove()
  }
  globalThis.fetch = originalFetch
  useToastStore.setState({ toasts: [] })
})

describe("CommanderSettingsPanel", () => {
  test("loads and renders existing routingPolicy, governancePolicy, repoScope, and bound Commander agent", async () => {
    const initialConfig = makeConfig()
    const initialAgent = makeCommanderAgent()
    const profiles = makeProfiles()

    globalThis.fetch = mock(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.startsWith("/api/commander/config")) {
        return new Response(JSON.stringify(initialConfig), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      if (url.startsWith("/api/custom-agents")) {
        return new Response(JSON.stringify([initialAgent]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      if (url.startsWith("/api/commander/profiles")) {
        return new Response(JSON.stringify({ items: profiles, total: profiles.length }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      if (url.startsWith("/api/runtimes")) {
        return new Response(JSON.stringify({ runtimes: [], defaultRuntime: "opencode" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } })
    }) as unknown as typeof fetch

    const view = render(<CommanderSettingsPanel />)
    await flushPromises()

    // 4 section cards rendered
    expect(view.container.textContent).toContain("指挥官本体设定")
    expect(view.container.textContent).toContain("子任务 5 级 Runtime 路由策略")
    expect(view.container.textContent).toContain("治理与风控策略")
    expect(view.container.textContent).toContain("管辖仓库范围")

    // Commander agent values
    const nameInput = view.container.querySelector('input[aria-label="指挥官名称"]') as HTMLInputElement
    const runtimeSelect = view.container.querySelector(
      'select[aria-label="指挥官自身默认 Runtime"]',
    ) as HTMLSelectElement
    const modelInput = view.container.querySelector('input[aria-label="指挥官默认模型"]') as HTMLInputElement
    expect(nameInput.value).toBe("总指挥官")
    expect(runtimeSelect.value).toBe("opencode")
    expect(modelInput.value).toBe("anthropic/claude-sonnet-4-6")

    // byRiskLevel selects
    expect((view.container.querySelector('select[aria-label="L0 默认 Runtime"]') as HTMLSelectElement).value).toBe(
      "opencode",
    )
    expect((view.container.querySelector('select[aria-label="L1 默认 Runtime"]') as HTMLSelectElement).value).toBe(
      "codex",
    )
    expect((view.container.querySelector('select[aria-label="L2 默认 Runtime"]') as HTMLSelectElement).value).toBe("")
    expect((view.container.querySelector('select[aria-label="L3 默认 Runtime"]') as HTMLSelectElement).value).toBe(
      "claude-code",
    )

    // fallbackOrder items in exact order
    const fallbackItems = Array.from(view.container.querySelectorAll('ol[aria-label="Fallback 优先级序列"] li')).map(
      (li) => li.getAttribute("data-testid"),
    )
    expect(fallbackItems).toEqual([
      "fallback-item-antigravity",
      "fallback-item-claude-code",
      "fallback-item-codex",
      "fallback-item-opencode",
    ])

    // governance values
    expect((view.container.querySelector('input[aria-label="单节点最大并发数"]') as HTMLInputElement).value).toBe("4")
    expect((view.container.querySelector('input[aria-label="默认熔断上限"]') as HTMLInputElement).value).toBe("3")
    const l3Switch = view.container.querySelector('button[aria-label="L3 强制方案审批闸门"]') as HTMLButtonElement
    expect(l3Switch.getAttribute("aria-checked")).toBe("true")

    // globalRedlines rendered
    expect(view.container.textContent).toContain("禁止直接向 main 分支 force push")
    expect(view.container.textContent).toContain("禁止跳过单测直接合并")
  })

  test("updates byRiskLevel, reorders fallbackOrder, edits redlines and repoScope, and submits exact PUT /api/commander/config payload", async () => {
    const initialConfig = makeConfig()
    const initialAgent = makeCommanderAgent()
    const profiles = makeProfiles()
    const savedPayloads: Array<{ url: string; body: unknown }> = []
    const onSaved = mock(() => {})

    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = (init?.method ?? "GET").toUpperCase()
      if (url.startsWith("/api/commander/config") && method === "GET") {
        return new Response(JSON.stringify(initialConfig), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      if (url.startsWith("/api/commander/config") && method === "PUT") {
        const body = JSON.parse(String(init?.body ?? "{}"))
        savedPayloads.push({ url, body })
        return new Response(
          JSON.stringify({
            ...initialConfig,
            routingPolicy: body.routingPolicy,
            governancePolicy: body.governancePolicy,
            repoScope: body.repoScope,
            updatedAt: Date.now(),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }
      if (url.startsWith("/api/custom-agents")) {
        return new Response(JSON.stringify([initialAgent]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      if (url.startsWith("/api/commander/profiles")) {
        return new Response(JSON.stringify({ items: profiles, total: profiles.length }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      if (url.startsWith("/api/runtimes")) {
        return new Response(JSON.stringify({ runtimes: [], defaultRuntime: "opencode" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } })
    }) as unknown as typeof fetch

    const view = render(<CommanderSettingsPanel onSaved={onSaved} />)
    await flushPromises()

    // 1. Modify byRiskLevel: L0 -> antigravity, clear L3 -> ""
    setSelectValue(
      view.container.querySelector('select[aria-label="L0 默认 Runtime"]') as HTMLSelectElement,
      "antigravity",
    )
    setSelectValue(view.container.querySelector('select[aria-label="L3 默认 Runtime"]') as HTMLSelectElement, "")

    // 2. Reorder fallbackOrder: move Claude Code up (#2 -> #1), move Codex down (#3 -> #4)
    const moveUpClaude = view.container.querySelector('button[aria-label="上移 Claude Code"]') as HTMLButtonElement
    act(() => moveUpClaude.click())
    const moveDownCodex = view.container.querySelector('button[aria-label="下移 Codex"]') as HTMLButtonElement
    act(() => moveDownCodex.click())

    const reordered = Array.from(view.container.querySelectorAll('ol[aria-label="Fallback 优先级序列"] li')).map((li) =>
      li.getAttribute("data-testid"),
    )
    expect(reordered).toEqual([
      "fallback-item-claude-code",
      "fallback-item-antigravity",
      "fallback-item-opencode",
      "fallback-item-codex",
    ])

    // 3. Update maxConcurrencyPerNode -> 6, defaultMaxRounds -> 5, toggle L3 approval off
    setInputValue(view.container.querySelector('input[aria-label="单节点最大并发数"]') as HTMLInputElement, "6")
    setInputValue(view.container.querySelector('input[aria-label="默认熔断上限"]') as HTMLInputElement, "5")
    const l3Switch = view.container.querySelector('button[aria-label="L3 强制方案审批闸门"]') as HTMLButtonElement
    act(() => l3Switch.click())
    expect(l3Switch.getAttribute("aria-checked")).toBe("false")

    // 4. Delete one redline and add a new redline
    const deleteRedlineBtn = view.container.querySelector(
      'button[aria-label="删除红线：禁止跳过单测直接合并"]',
    ) as HTMLButtonElement
    act(() => deleteRedlineBtn.click())
    expect(view.container.textContent).not.toContain("禁止跳过单测直接合并")

    const redlineInput = view.container.querySelector('input[aria-label="新增全局红线规则"]') as HTMLInputElement
    setInputValue(redlineInput, "涉及数据库迁移必须人工审批")
    clickButtonByText(view.container, "添加红线")
    expect(view.container.textContent).toContain("涉及数据库迁移必须人工审批")

    // 5. Switch repoScope to include, check fleet domain "platform", add custom domain "infra", add repoKey
    clickButtonByText(view.container, "仅限指定（include）")
    const platformLabel = Array.from(view.container.querySelectorAll("label")).find((l) =>
      l.textContent?.includes("platform"),
    )
    const platformCheckbox = platformLabel?.querySelector('input[type="checkbox"]') as HTMLInputElement
    act(() => platformCheckbox.click())

    setInputValue(view.container.querySelector('input[aria-label="手动输入业务域"]') as HTMLInputElement, "infra")
    clickButtonByText(view.container, "添加业务域")

    setInputValue(
      view.container.querySelector('input[aria-label="手动输入仓库键"]') as HTMLInputElement,
      "github.com/acme/extra-svc",
    )
    clickButtonByText(view.container, "添加仓库键")

    // Unsaved changes banner visible
    expect(view.container.textContent).toContain("策略配置有未保存更改")

    // 6. Save config
    clickButtonByText(view.container, "保存配置")
    await flushPromises()

    expect(savedPayloads.length).toBe(1)
    expect(savedPayloads[0].url).toBe("/api/commander/config?id=system-commander")
    expect(savedPayloads[0].body).toEqual({
      routingPolicy: {
        byRiskLevel: {
          L0: "antigravity",
          L1: "codex",
          L2: null,
          L3: null,
        },
        fallbackOrder: ["claude-code", "antigravity", "opencode", "codex"],
        maxConcurrencyPerNode: 6,
      },
      governancePolicy: {
        defaultMaxRounds: 5,
        requirePlanApprovalForL3: false,
        globalRedlines: ["禁止直接向 main 分支 force push", "涉及数据库迁移必须人工审批"],
      },
      repoScope: {
        mode: "include",
        domains: ["platform", "infra"],
        repoKeys: ["github.com/acme/extra-svc"],
      },
    })
    expect(onSaved).toHaveBeenCalledTimes(1)
    expect(view.container.textContent).not.toContain("策略配置有未保存更改")
    expect(useToastStore.getState().toasts.some((t) => t.message.includes("已保存指挥官策略配置"))).toBe(true)
  })

  test("edits bound Commander agent fields including expandable systemPrompt and saves via PUT /api/custom-agents/:id", async () => {
    const initialConfig = makeConfig()
    const initialAgent = makeCommanderAgent({ isSystem: 0, id: "custom-commander" })
    const customConfig = makeConfig({ agentId: "custom-commander" })
    const agentUpdates: Array<{ url: string; body: unknown }> = []
    const onSaved = mock(() => {})

    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = (init?.method ?? "GET").toUpperCase()
      if (url.startsWith("/api/commander/config")) {
        return new Response(JSON.stringify(customConfig), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      if (url === "/api/custom-agents" && method === "GET") {
        return new Response(JSON.stringify([initialAgent]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      if (url === "/api/custom-agents/custom-commander" && method === "PUT") {
        const body = JSON.parse(String(init?.body ?? "{}"))
        agentUpdates.push({ url, body })
        return new Response(
          JSON.stringify({
            ...initialAgent,
            ...body,
            updatedAt: Date.now(),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }
      if (url.startsWith("/api/commander/profiles")) {
        return new Response(JSON.stringify({ items: [], total: 0 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      if (url.startsWith("/api/runtimes")) {
        return new Response(JSON.stringify({ runtimes: [], defaultRuntime: "opencode" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      return new Response(JSON.stringify(initialConfig), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    }) as unknown as typeof fetch

    const view = render(<CommanderSettingsPanel onSaved={onSaved} />)
    await flushPromises()

    setInputValue(view.container.querySelector('input[aria-label="指挥官名称"]') as HTMLInputElement, "架构总指挥官")
    setInputValue(
      view.container.querySelector('input[aria-label="指挥官描述"]') as HTMLInputElement,
      "专注跨仓库重构与发布把关",
    )
    setSelectValue(
      view.container.querySelector('select[aria-label="指挥官自身默认 Runtime"]') as HTMLSelectElement,
      "claude-code",
    )
    setInputValue(
      view.container.querySelector('input[aria-label="指挥官默认模型"]') as HTMLInputElement,
      "claude-opus-4-6",
    )

    // Expand collapsible systemPrompt editor
    expect(view.container.querySelector('textarea[aria-label="职责 Prompt"]')).toBeNull()
    clickButtonByText(view.container, "展开职责 Prompt")
    const promptTextarea = view.container.querySelector('textarea[aria-label="职责 Prompt"]') as HTMLTextAreaElement
    expect(promptTextarea).toBeTruthy()
    setInputValue(promptTextarea, "严格执行 Maker-Checker 与四个人工审批闸门。")

    clickButtonByText(view.container, "保存本体设定")
    await flushPromises()

    expect(agentUpdates.length).toBe(1)
    expect(agentUpdates[0].url).toBe("/api/custom-agents/custom-commander")
    expect(agentUpdates[0].body).toEqual({
      name: "架构总指挥官",
      description: "专注跨仓库重构与发布把关",
      runtimeType: "claude-code",
      model: "claude-opus-4-6",
      systemPrompt: "严格执行 Maker-Checker 与四个人工审批闸门。",
    })
    expect(onSaved).toHaveBeenCalledTimes(1)
    expect(useToastStore.getState().toasts.some((t) => t.message.includes("已保存指挥官本体设定"))).toBe(true)
  })

  test("resets unsaved policy edits and recovers gracefully from config load errors", async () => {
    let shouldFail = true
    const initialConfig = makeConfig()
    const initialAgent = makeCommanderAgent()

    globalThis.fetch = mock(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.startsWith("/api/commander/config")) {
        if (shouldFail) {
          return new Response(JSON.stringify({ error: "database unavailable" }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          })
        }
        return new Response(JSON.stringify(initialConfig), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      if (url.startsWith("/api/custom-agents")) {
        return new Response(JSON.stringify([initialAgent]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      if (url.startsWith("/api/commander/profiles")) {
        return new Response(JSON.stringify({ items: [], total: 0 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      if (url.startsWith("/api/runtimes")) {
        return new Response(JSON.stringify({ runtimes: [], defaultRuntime: "opencode" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } })
    }) as unknown as typeof fetch

    const view = render(<CommanderSettingsPanel />)
    await flushPromises()

    expect(view.container.textContent).toContain("加载指挥官配置失败")

    // Retry and recover
    shouldFail = false
    clickButtonByText(view.container, "重新加载")
    await flushPromises()

    const maxConcurrency = view.container.querySelector('input[aria-label="单节点最大并发数"]') as HTMLInputElement
    expect(maxConcurrency.value).toBe("4")

    setInputValue(maxConcurrency, "8")
    expect(view.container.textContent).toContain("策略配置有未保存更改")

    // Reset restores original value
    clickButtonByText(view.container, "重置")
    expect((view.container.querySelector('input[aria-label="单节点最大并发数"]') as HTMLInputElement).value).toBe("4")
    expect(view.container.textContent).not.toContain("策略配置有未保存更改")
  })

  test("marks name, description, and systemPrompt read-only for isSystem === 1 commander and saves only whitelisted fields", async () => {
    const initialConfig = makeConfig()
    const systemAgent = makeCommanderAgent({ isSystem: 1, id: "system-commander" })
    const agentUpdates: Array<{ url: string; body: Record<string, unknown> }> = []
    const onSaved = mock(() => {})

    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = (init?.method ?? "GET").toUpperCase()
      if (url.startsWith("/api/commander/config")) {
        return new Response(JSON.stringify(initialConfig), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      if (url === "/api/custom-agents" && method === "GET") {
        return new Response(JSON.stringify([systemAgent]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      if (url === "/api/custom-agents/system-commander" && method === "PUT") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
        agentUpdates.push({ url, body })
        return new Response(
          JSON.stringify({
            ...systemAgent,
            runtimeType: (body.runtimeType as string | null | undefined) ?? systemAgent.runtimeType,
            model: (body.model as string | null | undefined) ?? systemAgent.model,
            updatedAt: Date.now(),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }
      if (url.startsWith("/api/commander/profiles")) {
        return new Response(JSON.stringify({ items: [], total: 0 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      if (url.startsWith("/api/runtimes")) {
        return new Response(JSON.stringify({ runtimes: [], defaultRuntime: "opencode" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } })
    }) as unknown as typeof fetch

    const view = render(<CommanderSettingsPanel onSaved={onSaved} />)
    await flushPromises()

    // Clear notice explaining read-only contract
    expect(view.container.textContent).toContain("名称、描述与基础职责由系统维护，可自由调整运行时与模型")

    const nameInput = view.container.querySelector('input[aria-label="指挥官名称"]') as HTMLInputElement
    const descInput = view.container.querySelector('input[aria-label="指挥官描述"]') as HTMLInputElement
    const runtimeSelect = view.container.querySelector(
      'select[aria-label="指挥官自身默认 Runtime"]',
    ) as HTMLSelectElement
    const modelInput = view.container.querySelector('input[aria-label="指挥官默认模型"]') as HTMLInputElement

    expect(nameInput.disabled).toBe(true)
    expect(nameInput.readOnly).toBe(true)
    expect(descInput.disabled).toBe(true)
    expect(descInput.readOnly).toBe(true)
    expect(runtimeSelect.disabled).toBe(false)
    expect(modelInput.disabled).toBe(false)

    // Expand systemPrompt and verify it is also read-only
    clickButtonByText(view.container, "展开职责 Prompt")
    const promptTextarea = view.container.querySelector('textarea[aria-label="职责 Prompt"]') as HTMLTextAreaElement
    expect(promptTextarea).toBeTruthy()
    expect(promptTextarea.disabled).toBe(true)
    expect(promptTextarea.readOnly).toBe(true)

    // Modify only allowed fields (runtimeType + model) and save
    setSelectValue(runtimeSelect, "antigravity")
    setInputValue(modelInput, "gemini-3-pro")

    clickButtonByText(view.container, "保存本体设定")
    await flushPromises()

    expect(agentUpdates).toHaveLength(1)
    expect(agentUpdates[0].url).toBe("/api/custom-agents/system-commander")
    expect(agentUpdates[0].body).toEqual({
      runtimeType: "antigravity",
      model: "gemini-3-pro",
    })
    expect("name" in agentUpdates[0].body).toBe(false)
    expect("description" in agentUpdates[0].body).toBe(false)
    expect("systemPrompt" in agentUpdates[0].body).toBe(false)
    expect(onSaved).toHaveBeenCalledTimes(1)
  })

  test("silently reloads config when commanderConfigSyncVersion increments without unsaved local edits", async () => {
    let fetchCount = 0
    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? "GET"
      if (url.startsWith("/api/commander/config") && method === "GET") {
        fetchCount += 1
        const cfg =
          fetchCount === 1
            ? makeConfig({
                governancePolicy: {
                  defaultMaxRounds: 3,
                  requirePlanApprovalForL3: true,
                  globalRedlines: ["初始红线"],
                },
              })
            : makeConfig({
                governancePolicy: {
                  defaultMaxRounds: 6,
                  requirePlanApprovalForL3: true,
                  globalRedlines: ["来自对端设备的新红线"],
                },
              })
        return new Response(JSON.stringify(cfg), { status: 200, headers: { "Content-Type": "application/json" } })
      }
      if (url === "/api/custom-agents" && method === "GET") {
        return new Response(JSON.stringify([makeCommanderAgent()]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      if (url === "/api/commander/profiles" && method === "GET") {
        return new Response(JSON.stringify({ items: [], total: 0 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      if (url === "/api/runtimes" && method === "GET") {
        return new Response(JSON.stringify({ runtimes: [], defaultRuntime: "claude-code" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { "Content-Type": "application/json" } })
    }) as unknown as typeof fetch

    const view = render(<CommanderSettingsPanel />)
    await flushPromises()
    expect(view.container.textContent).toContain("初始红线")

    act(() => {
      usePeerStore.setState((s) => ({ commanderConfigSyncVersion: s.commanderConfigSyncVersion + 1 }))
    })
    await flushPromises()

    expect(fetchCount).toBe(2)
    expect(view.container.textContent).toContain("来自对端设备的新红线")
  })
})
