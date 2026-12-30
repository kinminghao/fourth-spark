import { afterEach, describe, expect, mock, test } from "bun:test"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter, Route, Routes } from "react-router-dom"
import { CommanderPage } from "../../src/pages/CommanderPage"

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
})
