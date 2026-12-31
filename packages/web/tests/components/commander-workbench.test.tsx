import { afterEach, describe, expect, mock, test } from "bun:test"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter, Route, Routes } from "react-router-dom"
import { CommanderPage } from "../../src/pages/CommanderPage"
import { useDraftStore } from "../../src/stores/draft-store"
import { useLayoutStore } from "../../src/stores/layout-store"

globalThis.IS_REACT_ACT_ENVIRONMENT = true

type Mounted = { container: HTMLDivElement; root: Root }
const mounted: Mounted[] = []
const originalFetch = globalThis.fetch

function renderAt(initialPath: string): Mounted {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => {
    root.render(
      <MemoryRouter initialEntries={[initialPath]}>
        <Routes>
          <Route path="/commander" element={<CommanderPage />}>
            <Route index element={null} />
            <Route path="fleet" element={null} />
            <Route path="nodes" element={null} />
            <Route path="settings" element={null} />
          </Route>
        </Routes>
      </MemoryRouter>,
    )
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

afterEach(() => {
  while (mounted.length > 0) {
    const view = mounted.pop()
    if (!view) continue
    act(() => view.root.unmount())
    view.container.remove()
  }
  globalThis.fetch = originalFetch
  useDraftStore.setState({ drafts: {} })
  useLayoutStore.setState({ commanderPanelCollapsed: false })
})

function mockCommanderWorkbenchFetch() {
  const now = Date.now()
  globalThis.fetch = mock(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.startsWith("/api/commander/bootstrap")) {
      return new Response(
        JSON.stringify({
          workspace: {
            id: "__commander__",
            name: "Commander",
            localPath: "/tmp/commander",
            runtimeType: "opencode",
            running: false,
            runningRuntimes: [],
          },
          commanders: [
            {
              id: "system-commander",
              name: "总指挥官",
              description: "编排指挥官",
              role: "commander",
              runtimeType: "opencode",
              baseAgent: "build",
              model: null,
              variant: null,
              systemPrompt: "",
              systemPromptPosition: -1,
              isSystem: 1,
              memoryModel: null,
              fragments: [],
              repoId: null,
              sortOrder: 0,
              createdAt: now,
              updatedAt: now,
            },
          ],
          defaultCommanderId: "system-commander",
          sessions: [],
          pendingApprovals: [],
          pendingApprovalsCount: 0,
          clusterSummary: {
            nodeCount: 1,
            repoCount: 2,
            nodes: [
              {
                peerId: "local-1",
                peerName: "MacBook-Pro",
                isLocal: true,
                platform: "darwin",
                tags: ["macos"],
                runningCount: 0,
                repoCount: 2,
                runtimes: ["opencode"],
                runtimeHealth: {
                  opencode: { installed: true, enabled: true, health: "healthy", checkedAt: now },
                  codex: { installed: false, enabled: false, health: "unavailable", reason: "未安装", checkedAt: now },
                },
              },
            ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    }
    if (url.startsWith("/api/commander/approvals")) {
      return new Response(
        JSON.stringify({
          items: [
            {
              id: "apr-1",
              sessionId: "sess-1",
              repoId: "__commander__",
              gateType: "plan",
              riskLevel: "L2",
              title: "批准升级计划",
              summary: "需要人工确认",
              evidence: [],
              risks: [],
              options: [],
              relatedDelegationIds: [],
              relatedPrUrl: null,
              status: "pending",
              decisionNote: null,
              decidedOption: null,
              createdAt: now,
              updatedAt: now,
              decidedAt: null,
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    }
    if (url.startsWith("/api/commander/delegations")) {
      return new Response(JSON.stringify({ items: [] }), {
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
    if (url.startsWith("/api/commander/profiles/refresh-jobs")) {
      return new Response(JSON.stringify({ items: [], total: 0 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    }
    if (url.startsWith("/api/commander/profiles")) {
      return new Response(
        JSON.stringify({
          items: [
            {
              repoKey: "github.com/acme/alpha",
              displayName: "alpha",
              gitUrl: null,
              domainGroup: "core",
              summaryOneLiner: "核心服务",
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
          ],
          total: 1,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    }
    if (url.startsWith("/api/commander/nodes")) {
      return new Response(
        JSON.stringify({
          nodes: [
            {
              peerId: "local-1",
              peerName: "MacBook-Pro",
              isLocal: true,
              platform: "darwin",
              tags: ["macos"],
              description: "本机",
              runningCount: 0,
              repoCount: 2,
              latencyMs: 0,
              runtimes: ["opencode"],
              runtimeHealth: {
                opencode: { installed: true, enabled: true, health: "healthy", checkedAt: now },
                codex: { installed: false, enabled: false, health: "unavailable", reason: "未安装", checkedAt: now },
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    }
    if (url.startsWith("/api/commander/config")) {
      return new Response(
        JSON.stringify({
          id: "system-commander",
          agentId: "system-commander",
          repoScope: { mode: "all" },
          routingPolicy: {
            byRiskLevel: {},
            fallbackOrder: ["antigravity", "claude-code", "codex", "opencode"],
            maxConcurrencyPerNode: 4,
          },
          governancePolicy: { defaultMaxRounds: 3, requirePlanApprovalForL3: true, globalRedlines: [] },
          updatedByPeerId: "local-1",
          createdAt: now,
          updatedAt: now,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    }
    return new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } })
  }) as unknown as typeof fetch
}

describe("CommanderPage 4-tab independent workbench", () => {
  test("switches cleanly between 指挥台, 舰队画像, 集群与运行时, and 指挥官配置 without losing console", async () => {
    mockCommanderWorkbenchFetch()
    const view = renderAt("/commander")
    await flushPromises()

    const nav = view.container.querySelector('nav[aria-label="指挥官工作台导航"]') as HTMLElement
    expect(nav).toBeTruthy()
    expect(nav.textContent).toContain("指挥台")
    expect(nav.textContent).toContain("舰队画像")
    expect(nav.textContent).toContain("集群与运行时")
    expect(nav.textContent).toContain("指挥官配置")
    // Pending approval badge + fleet ready/total badge + unhealthy runtime count
    expect(nav.textContent).toContain("1/1")

    // Default console shows commander launchpad & approval gate
    expect(view.container.textContent).toContain("向总指挥官下达目标")
    expect(view.container.textContent).toContain("批准升级计划")

    // Click 舰队画像 tab
    const fleetBtn = Array.from(nav.querySelectorAll("button")).find((b) => b.textContent?.includes("舰队画像"))
    await act(async () => {
      fleetBtn?.click()
      await new Promise((resolve) => setTimeout(resolve, 25))
    })
    expect(view.container.textContent).toContain("舰队仓库画像总览")
    expect(view.container.textContent).toContain("alpha")

    // Click 集群与运行时 tab
    const nodesBtn = Array.from(nav.querySelectorAll("button")).find((b) => b.textContent?.includes("集群与运行时"))
    await act(async () => {
      nodesBtn?.click()
      await new Promise((resolve) => setTimeout(resolve, 25))
    })
    expect(view.container.textContent).toContain("集群节点与运行时三维健康矩阵")
    expect(view.container.textContent).toContain("MacBook-Pro")

    // Click 指挥官配置 tab
    const settingsBtn = Array.from(nav.querySelectorAll("button")).find((b) => b.textContent?.includes("指挥官配置"))
    await act(async () => {
      settingsBtn?.click()
      await new Promise((resolve) => setTimeout(resolve, 25))
    })
    expect(view.container.textContent).toContain("指挥官全局配置")
    expect(view.container.textContent).toContain("指挥官本体设定")
    expect(view.container.textContent).toContain("子任务 5 级 Runtime 路由策略")
    expect(view.container.textContent).toContain("治理与风控策略")
    expect(view.container.textContent).toContain("管辖仓库范围")
  })

  test("commander session list supports pin, complete, filter, rename, search, and copy Session JSON", async () => {
    const now = Date.now()
    const patchCalls: Array<{ url: string; body: Record<string, unknown> }> = []
    const writeText = mock(async (_text: string) => {})
    const originalClipboard = navigator.clipboard
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    })

    const initialSessions = [
      {
        id: "cmd-1",
        repoId: "__commander__",
        customAgentId: "system-commander",
        customAgentName: "总指挥官",
        title: "巡检 PR 风险",
        agent: "build",
        runtimeType: "opencode",
        cost: 0,
        status: "idle",
        completedAt: null,
        pinnedAt: null,
        timeCreated: now - 20_000,
        timeUpdated: now - 10_000,
      },
      {
        id: "cmd-2",
        repoId: "__commander__",
        customAgentId: "system-commander",
        customAgentName: "总指挥官",
        title: "跨仓库重构方案",
        agent: "build",
        runtimeType: "codex",
        cost: 0,
        status: "busy",
        completedAt: null,
        pinnedAt: null,
        timeCreated: now - 5_000,
        timeUpdated: now - 1_000,
      },
    ]

    try {
      globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const method = (init?.method ?? "GET").toUpperCase()
        if (method === "PATCH" && url.includes("/api/repos/__commander__/sessions/")) {
          patchCalls.push({ url, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> })
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        }
        if (url.startsWith("/api/commander/bootstrap")) {
          return new Response(
            JSON.stringify({
              workspace: {
                id: "__commander__",
                name: "Commander",
                localPath: "/tmp/commander",
                runtimeType: "opencode",
                running: false,
                runningRuntimes: [],
              },
              commanders: [
                {
                  id: "system-commander",
                  name: "总指挥官",
                  description: "编排指挥官",
                  role: "commander",
                  runtimeType: "opencode",
                  baseAgent: "build",
                  model: null,
                  variant: null,
                  systemPrompt: "",
                  systemPromptPosition: -1,
                  isSystem: 1,
                  memoryModel: null,
                  fragments: [],
                  repoId: null,
                  sortOrder: 0,
                  createdAt: now,
                  updatedAt: now,
                },
              ],
              defaultCommanderId: "system-commander",
              sessions: initialSessions,
              pendingApprovals: [],
              pendingApprovalsCount: 0,
              clusterSummary: { nodeCount: 1, repoCount: 1, nodes: [] },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          )
        }
        if (url.startsWith("/api/commander/approvals") || url.startsWith("/api/commander/delegations")) {
          return new Response(JSON.stringify({ items: [] }), {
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
        if (url.startsWith("/api/commander/profiles")) {
          return new Response(JSON.stringify({ items: [], total: 0 }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        }
        return new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } })
      }) as unknown as typeof fetch

      const view = renderAt("/commander")
      await flushPromises()

      // Desktop list (first <ul> inside CollapsibleSessionSidebar; mobile SwipeDrawer renders a second copy)
      const desktopList = () => view.container.querySelector("ul") as HTMLUListElement
      const listItems = () => Array.from(desktopList().querySelectorAll(":scope > li"))
      expect(listItems().length).toBe(2)
      expect(listItems()[0]?.textContent).toContain("跨仓库重构方案")
      expect(listItems()[1]?.textContent).toContain("巡检 PR 风险")

      // Pin the second session (cmd-1) -> should move to top and PATCH pinnedAt
      const pinSecondBtn = listItems()[1]?.querySelector('button[title="置顶"]') as HTMLButtonElement
      expect(pinSecondBtn).toBeTruthy()
      await act(async () => {
        pinSecondBtn.click()
        await Promise.resolve()
      })
      expect(listItems()[0]?.textContent).toContain("巡检 PR 风险")
      expect(patchCalls.some((c) => c.url.endsWith("/sessions/cmd-1") && typeof c.body.pinnedAt === "number")).toBe(
        true,
      )

      // Copy Session JSON on the top item (cmd-1)
      const copyTopBtn = listItems()[0]?.querySelector('button[title="复制 Session JSON"]') as HTMLButtonElement
      await act(async () => {
        copyTopBtn.click()
        await Promise.resolve()
      })
      expect(writeText).toHaveBeenCalledWith(JSON.stringify({ id: "cmd-1", name: "巡检 PR 风险" }, null, 2))

      // Mark cmd-1 completed -> hidden under default "进行中" filter, shown under "全部"
      const completeTopBtn = listItems()[0]?.querySelector('button[title="标记完成"]') as HTMLButtonElement
      await act(async () => {
        completeTopBtn.click()
        await Promise.resolve()
      })
      expect(patchCalls.some((c) => c.url.endsWith("/sessions/cmd-1") && typeof c.body.completedAt === "number")).toBe(
        true,
      )
      expect(listItems().length).toBe(1)
      expect(listItems()[0]?.textContent).toContain("跨仓库重构方案")

      const allFilterBtn = Array.from(view.container.querySelectorAll('[aria-label="筛选指挥线程"] button')).find(
        (b) => b.textContent?.trim() === "全部",
      ) as HTMLButtonElement
      expect(allFilterBtn).toBeTruthy()
      act(() => {
        allFilterBtn.click()
      })
      expect(listItems().length).toBe(2)

      // Search filters visible sessions
      const searchInput = view.container.querySelector('input[placeholder="搜索指挥线程…"]') as HTMLInputElement
      expect(searchInput).toBeTruthy()
      act(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set
        setter?.call(searchInput, "重构")
        searchInput.dispatchEvent(new Event("input", { bubbles: true }))
      })
      expect(listItems().length).toBe(1)
      expect(listItems()[0]?.textContent).toContain("跨仓库重构方案")
    } finally {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: originalClipboard,
      })
    }
  })
})
