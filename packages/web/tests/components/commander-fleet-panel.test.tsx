import { afterEach, describe, expect, mock, test } from "bun:test"
import { act, type ReactElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter } from "react-router-dom"
import { CommanderFleetPanel } from "../../src/components/commander/CommanderFleetPanel"
import { setMermaidRendererForTest } from "../../src/components/MermaidBlock"
import type { CommanderRefreshJobSnapshot, CommanderRepoProfile } from "../../src/lib/api-client"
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
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
}

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set
  setter?.call(el, value)
  el.dispatchEvent(new Event("input", { bubbles: true }))
  el.dispatchEvent(new Event("change", { bubbles: true }))
}

afterEach(() => {
  setMermaidRendererForTest(null)
  useToastStore.setState({ toasts: [] })
  while (mounted.length > 0) {
    const view = mounted.pop()
    if (!view) continue
    act(() => view.root.unmount())
    view.container.remove()
  }
  globalThis.fetch = originalFetch
})

function makeProfiles(): CommanderRepoProfile[] {
  const now = Date.now()
  return [
    {
      repoKey: "github.com/acme/spark-core",
      displayName: "spark-core",
      gitUrl: "https://github.com/acme/spark-core.git",
      domainGroup: "platform",
      summaryOneLiner: "核心编排与集群控制面",
      structuredData: {
        positioning: { summary: "核心编排与集群控制面", ownership: "Platform Team", stage: "production" },
        capabilities: ["多节点任务派发", "人工审批闸门"],
        nonGoals: ["不负责移动端 UI 打包"],
        techStack: ["TypeScript", "Bun", "Hono"],
        envConstraints: ["PostgreSQL 16", "macOS / Linux"],
        relations: { upstream: ["gitea"], downstream: ["spark-web"], protocols: ["HTTP", "MCP"] },
        verifyCommands: {
          build: "bun run build",
          test: "bun run test",
          lint: "bun run lint",
          sources: ["package.json"],
        },
        redlines: {
          highRiskPaths: ["packages/server/drizzle/"],
          collaborationRules: ["禁止直接推送到 main"],
        },
      },
      profileMarkdown: "## 1. 一句话定位与归属\n- 核心编排与集群控制面\n\n## 2. 核心能力与职责边界\n- 多节点派发",
      humanNotes: "周五 18:00 后禁止发版",
      pinnedFields: ["domainGroup"],
      status: "ready",
      analyzedCommitSha: "abcdef1234567890",
      analyzedBranch: "main",
      analyzedPeerId: "local-peer",
      analyzedAt: now - 300_000,
      lastDelegationId: "del-123",
      lastError: null,
      updatedByPeerId: "local-peer",
      createdAt: now - 600_000,
      updatedAt: now - 300_000,
      persisted: true,
      instances: [
        {
          peerId: "local-peer",
          peerName: "MacBook-Pro",
          isLocal: true,
          repoId: "repo-1",
          qualifiedRepoId: "repo-1",
          name: "spark-core",
          gitUrl: "https://github.com/acme/spark-core.git",
          localPath: "/work/spark-core",
          status: "active",
          runtimeType: "opencode",
          platform: "darwin",
          tags: ["macos"],
        },
      ],
    },
    {
      repoKey: "github.com/acme/ios-shell",
      displayName: "ios-shell",
      gitUrl: "https://github.com/acme/ios-shell.git",
      domainGroup: "mobile",
      summaryOneLiner: null,
      structuredData: null,
      profileMarkdown: null,
      humanNotes: "",
      pinnedFields: [],
      status: "failed",
      analyzedCommitSha: null,
      analyzedBranch: null,
      analyzedPeerId: null,
      analyzedAt: null,
      lastDelegationId: null,
      lastError: "L0 探索超时",
      updatedByPeerId: null,
      createdAt: now - 100_000,
      updatedAt: now - 100_000,
      persisted: true,
      instances: [
        {
          peerId: "peer-mini",
          peerName: "Mac-Mini-CI",
          isLocal: false,
          repoId: "repo-2",
          qualifiedRepoId: "peer~peer-mini~repo-2",
          name: "ios-shell",
          gitUrl: "https://github.com/acme/ios-shell.git",
          localPath: "/srv/ios-shell",
          status: "active",
          runtimeType: "claude-code",
          platform: "darwin",
          tags: ["xcode"],
        },
      ],
    },
  ]
}

describe("CommanderFleetPanel & CommanderProfileDrawer", () => {
  test("renders grouped profiles, filters, triggers batch/single refresh, and saves human governance in drawer", async () => {
    let profiles = makeProfiles()
    const requests: Array<{ url: string; method: string; body?: string }> = []

    const runningJob: CommanderRefreshJobSnapshot = {
      id: "job-1",
      mode: "missing",
      status: "running",
      total: 2,
      completed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
      items: [
        {
          repoKey: "github.com/acme/ios-shell",
          displayName: "ios-shell",
          targetPeerId: "peer-mini",
          targetPeerName: "Mac-Mini-CI",
          targetRepoId: "repo-2",
          status: "running",
          delegationId: "del-99",
          error: null,
          startedAt: Date.now(),
          finishedAt: null,
        },
      ],
      startedAt: Date.now(),
      finishedAt: null,
    }

    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? "GET"
      const body = typeof init?.body === "string" ? init.body : undefined
      requests.push({ url, method, body })

      if (url === "/api/commander/profiles" && method === "GET") {
        return new Response(JSON.stringify({ items: profiles, total: profiles.length }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      if (url === "/api/commander/profiles/refresh-jobs" && method === "GET") {
        return new Response(JSON.stringify({ items: [], total: 0 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      if (url === "/api/commander/profiles/refresh" && method === "POST") {
        return new Response(JSON.stringify(runningJob), {
          status: 202,
          headers: { "Content-Type": "application/json" },
        })
      }
      if (url === `/api/commander/profiles/refresh-jobs/${runningJob.id}` && method === "GET") {
        return new Response(JSON.stringify({ ...runningJob, status: "completed", completed: 2, succeeded: 2 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      if (url.startsWith("/api/commander/profiles/") && method === "PATCH") {
        const patch = JSON.parse(body ?? "{}") as {
          domainGroup?: string
          summaryOneLiner?: string | null
          humanNotes?: string
          pinnedFields?: string[]
        }
        const updated = {
          ...profiles[0],
          domainGroup: patch.domainGroup ?? profiles[0].domainGroup,
          summaryOneLiner: patch.summaryOneLiner !== undefined ? patch.summaryOneLiner : profiles[0].summaryOneLiner,
          humanNotes: patch.humanNotes ?? profiles[0].humanNotes,
          pinnedFields: patch.pinnedFields ?? profiles[0].pinnedFields,
        }
        profiles = [updated, profiles[1]]
        return new Response(JSON.stringify(updated), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }

      return new Response(JSON.stringify({}), { status: 200, headers: { "Content-Type": "application/json" } })
    }) as unknown as typeof fetch

    const view = render(<CommanderFleetPanel />)
    await flushPromises()

    // Overview counts and grouped cards
    expect(view.container.textContent).toContain("spark-core")
    expect(view.container.textContent).toContain("ios-shell")
    expect(view.container.textContent).toContain("核心编排与集群控制面")
    expect(view.container.textContent).toContain("L0 探索超时")
    expect(view.container.textContent).toContain("abcdef1")

    // Filter by keyword
    const searchInput = view.container.querySelector('input[aria-label="搜索舰队仓库"]') as HTMLInputElement
    act(() => {
      setInputValue(searchInput, "ios-shell")
    })
    expect(view.container.querySelector('[data-repo-profile="github.com/acme/ios-shell"]')).toBeTruthy()
    expect(view.container.querySelector('[data-repo-profile="github.com/acme/spark-core"]')).toBeNull()

    // Clear search
    act(() => {
      setInputValue(searchInput, "")
    })
    expect(view.container.querySelector('[data-repo-profile="github.com/acme/spark-core"]')).toBeTruthy()

    // Trigger batch refresh ("探索缺失仓")
    const missingBtn = Array.from(view.container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("探索缺失仓"),
    )
    expect(missingBtn).toBeTruthy()
    await act(async () => {
      missingBtn?.click()
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    const refreshCall = requests.find((r) => r.method === "POST" && r.url === "/api/commander/profiles/refresh")
    expect(refreshCall).toBeTruthy()
    expect(JSON.parse(refreshCall?.body ?? "{}")).toEqual({ mode: "missing", force: false })
    expect(view.container.querySelector('[data-testid="fleet-refresh-job-banner"]')).toBeTruthy()
    expect(view.container.textContent).toContain("进度 1/2")

    // Open detail drawer for spark-core
    const detailBtn = Array.from(
      view.container.querySelector('[data-repo-profile="github.com/acme/spark-core"]')?.querySelectorAll("button") ??
        [],
    ).find((b) => b.textContent?.includes("详情与治理"))
    expect(detailBtn).toBeTruthy()
    act(() => {
      detailBtn?.click()
    })

    const dialog = view.container.querySelector('[role="dialog"]') as HTMLElement
    expect(dialog).toBeTruthy()
    expect(dialog.textContent).toContain("查看来源调研会话")
    expect(dialog.textContent).toContain("bun run build")
    expect(dialog.textContent).toContain("packages/server/drizzle/")

    // Toggle to full 6-section Markdown view
    const mdTab = Array.from(dialog.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("完整 6 节 Markdown"),
    )
    act(() => {
      mdTab?.click()
    })
    expect(dialog.textContent).toContain("一句话定位与归属")

    // Edit humanNotes + lock summaryOneLiner + save
    const notesTextarea = dialog.querySelector("#profile-human-notes") as HTMLTextAreaElement
    act(() => {
      setInputValue(notesTextarea, "高优核心仓：合入前必须双人复核")
    })
    const lockButtons = Array.from(dialog.querySelectorAll("button")).filter(
      (b) => b.textContent?.includes("锁定字段") || b.textContent?.includes("已锁定"),
    )
    // Click second field lock button (summaryOneLiner)
    act(() => {
      lockButtons[1]?.click()
    })

    const saveBtn = Array.from(dialog.querySelectorAll("button")).find((b) => b.textContent?.includes("保存人工治理"))
    expect(saveBtn).toBeTruthy()
    await act(async () => {
      saveBtn?.click()
      await new Promise((resolve) => setTimeout(resolve, 20))
    })

    const patchCall = requests.find((r) => r.method === "PATCH")
    expect(patchCall?.url).toBe(`/api/commander/profiles/${encodeURIComponent("github.com/acme/spark-core")}`)
    const patchBody = JSON.parse(patchCall?.body ?? "{}") as { humanNotes: string; pinnedFields: string[] }
    expect(patchBody.humanNotes).toBe("高优核心仓：合入前必须双人复核")
    expect(patchBody.pinnedFields).toContain("domainGroup")
    expect(patchBody.pinnedFields).toContain("summaryOneLiner")
  })

  test("switches between card list and dependency topology view and opens profile drawer from topology node", async () => {
    setMermaidRendererForTest(async () => '<svg data-fleet-topology="ok"><rect width="10" height="10" /></svg>')
    const profiles = makeProfiles()

    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? "GET"
      if (url === "/api/commander/profiles" && method === "GET") {
        return new Response(JSON.stringify({ items: profiles, total: profiles.length }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      if (url === "/api/commander/profiles/refresh-jobs" && method === "GET") {
        return new Response(JSON.stringify({ items: [], total: 0 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { "Content-Type": "application/json" } })
    }) as unknown as typeof fetch

    const view = render(<CommanderFleetPanel />)
    await flushPromises()

    // Initially in card list mode
    expect(view.container.querySelector('[data-repo-profile="github.com/acme/spark-core"]')).toBeTruthy()
    expect(view.container.querySelector('[data-testid="commander-topology-view"]')).toBeNull()

    // Switch to dependency topology view
    const topologyBtn = Array.from(view.container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("依赖拓扑"),
    )
    expect(topologyBtn).toBeTruthy()
    act(() => {
      topologyBtn?.click()
    })
    await flushPromises()

    expect(view.container.querySelector('[data-testid="commander-topology-view"]')).toBeTruthy()
    expect(view.container.querySelector('[data-testid="mermaid-block"] svg[data-fleet-topology="ok"]')).toBeTruthy()

    // Click repo node in topology view to open profile drawer
    const nodeBtn = view.container.querySelector(
      '[data-topology-node="github.com/acme/spark-core"]',
    ) as HTMLButtonElement | null
    expect(nodeBtn).toBeTruthy()
    act(() => {
      nodeBtn?.click()
    })

    const dialog = view.container.querySelector('[role="dialog"]')
    expect(dialog).toBeTruthy()
    expect(dialog?.textContent).toContain("spark-core")

    // Switch back to card list
    const cardsBtn = Array.from(view.container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("卡片列表"),
    )
    expect(cardsBtn).toBeTruthy()
    act(() => {
      cardsBtn?.click()
    })
    expect(view.container.querySelector('[data-testid="commander-topology-view"]')).toBeNull()
    expect(view.container.querySelector('[data-repo-profile="github.com/acme/spark-core"]')).toBeTruthy()
  })

  test("triggers check-stale action, shows toast, and reloads profiles when stale repos are detected", async () => {
    let profiles = makeProfiles()
    let profileFetchCount = 0
    let staleResponse = {
      checked: 3,
      markedStale: 1,
      staleRepos: [{ repoKey: "github.com/acme/spark-core", displayName: "spark-core", reason: "commits_behind" }],
    }
    const requests: Array<{ url: string; method: string }> = []

    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? "GET"
      requests.push({ url, method })

      if (url === "/api/commander/profiles" && method === "GET") {
        profileFetchCount += 1
        return new Response(JSON.stringify({ items: profiles, total: profiles.length }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      if (url === "/api/commander/profiles/refresh-jobs" && method === "GET") {
        return new Response(JSON.stringify({ items: [], total: 0 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      if (url === "/api/commander/profiles/check-stale" && method === "POST") {
        if (staleResponse.markedStale > 0) {
          profiles = [{ ...profiles[0], status: "stale" }, profiles[1]]
        }
        return new Response(JSON.stringify(staleResponse), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { "Content-Type": "application/json" } })
    }) as unknown as typeof fetch

    const view = render(<CommanderFleetPanel />)
    await flushPromises()
    expect(profileFetchCount).toBe(1)

    // 1. Click "检测过期" when markedStale > 0 -> toast + auto reload
    const checkStaleBtn = Array.from(view.container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("检测过期"),
    )
    expect(checkStaleBtn).toBeTruthy()
    await act(async () => {
      checkStaleBtn?.click()
      await new Promise((resolve) => setTimeout(resolve, 25))
    })

    expect(requests.some((r) => r.method === "POST" && r.url === "/api/commander/profiles/check-stale")).toBe(true)
    expect(profileFetchCount).toBe(2)
    expect(useToastStore.getState().toasts.some((t) => t.message === "已检测 3 个本地仓，标记 1 个为过期")).toBe(true)

    // 2. Click "检测过期" when markedStale === 0 -> "全部本地仓画像均保持最新" toast, no unnecessary reload
    useToastStore.setState({ toasts: [] })
    staleResponse = { checked: 3, markedStale: 0, staleRepos: [] }
    await act(async () => {
      checkStaleBtn?.click()
      await new Promise((resolve) => setTimeout(resolve, 25))
    })

    expect(profileFetchCount).toBe(2)
    expect(useToastStore.getState().toasts.some((t) => t.message.includes("全部本地仓画像均保持最新"))).toBe(true)
  })

  test("refreshes and renders latest profiles and summary when polled job transitions from running to completed", async () => {
    let profiles = makeProfiles()
    let pollCount = 0
    const summaries: Array<{ total: number; ready: number; failed: number }> = []

    const runningJob: CommanderRefreshJobSnapshot = {
      id: "job-terminal-race",
      mode: "missing",
      status: "running",
      total: 1,
      completed: 0,
      succeeded: 0,
      failed: 0,
      skipped: 0,
      items: [
        {
          repoKey: "github.com/acme/ios-shell",
          displayName: "ios-shell",
          targetPeerId: "peer-mini",
          targetPeerName: "Mac-Mini-CI",
          targetRepoId: "repo-2",
          status: "running",
          delegationId: "del-race-1",
          error: null,
          startedAt: Date.now(),
          finishedAt: null,
        },
      ],
      startedAt: Date.now(),
      finishedAt: null,
    }

    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? "GET"

      if (url === "/api/commander/profiles" && method === "GET") {
        // Slight delay simulates real network round-trip during terminal job transition
        await new Promise((resolve) => setTimeout(resolve, 20))
        return new Response(JSON.stringify({ items: profiles, total: profiles.length }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      if (url === "/api/commander/profiles/refresh-jobs" && method === "GET") {
        return new Response(JSON.stringify({ items: [runningJob], total: 1 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      if (url === `/api/commander/profiles/refresh-jobs/${runningJob.id}` && method === "GET") {
        pollCount += 1
        // Update profiles on the server right as the refresh job enters terminal state
        profiles = [
          profiles[0],
          {
            ...profiles[1],
            status: "ready",
            summaryOneLiner: "iOS 移动客户端壳工程（最新探索画像）",
            lastError: null,
            analyzedCommitSha: "9988776655443322",
          },
        ]
        return new Response(
          JSON.stringify({
            ...runningJob,
            status: "completed",
            completed: 1,
            succeeded: 1,
            failed: 0,
            finishedAt: Date.now(),
            items: [{ ...runningJob.items[0], status: "succeeded", finishedAt: Date.now() }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { "Content-Type": "application/json" } })
    }) as unknown as typeof fetch

    const view = render(
      <CommanderFleetPanel
        pollIntervalMs={25}
        onSummaryChange={(s) => summaries.push({ total: s.total, ready: s.ready, failed: s.failed })}
      />,
    )
    await flushPromises()

    // Initial state: ios-shell is failed and active job banner is running
    expect(view.container.textContent).toContain("L0 探索超时")
    expect(view.container.textContent).toContain("执行中")

    // Wait for poll tick + async terminal profile reload
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 120))
    })

    expect(pollCount).toBeGreaterThanOrEqual(1)
    expect(view.container.textContent).toContain("已完成")
    expect(view.container.textContent).toContain("iOS 移动客户端壳工程（最新探索画像）")
    expect(view.container.textContent).not.toContain("L0 探索超时")
    expect(summaries[summaries.length - 1]).toEqual({ total: 2, ready: 2, failed: 0 })
    expect(useToastStore.getState().toasts.some((t) => t.message.includes("探索缺失仓完成：成功 1 个仓库"))).toBe(true)
  })
})
