import { afterEach, describe, expect, mock, test } from "bun:test"
import { act, type ReactElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { CommanderNodesPanel } from "../../src/components/commander/CommanderNodesPanel"
import type { CommanderNodeSummary } from "../../src/lib/api-client"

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
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
}

function setInputValue(el: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set
  setter?.call(el, value)
  el.dispatchEvent(new Event("input", { bubbles: true }))
  el.dispatchEvent(new Event("change", { bubbles: true }))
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

function makeNodes(): CommanderNodeSummary[] {
  const now = Date.now()
  return [
    {
      peerId: "local-mac",
      peerName: "MacBook-Pro",
      isLocal: true,
      platform: "darwin",
      tags: ["macos", "xcode"],
      description: "主力开发机",
      runningCount: 2,
      repoCount: 5,
      latencyMs: 0,
      runtimes: ["antigravity", "claude-code", "opencode"],
      runtimeHealth: {
        antigravity: {
          installed: true,
          enabled: true,
          version: "1.9.0",
          health: "healthy",
          authStatus: "authenticated",
          quotaStatus: "ok",
          quotaMinRemainingPercent: 85,
          quotaSummary: "最低余量 85%（3 个分组）",
          checkedAt: now,
        },
        "claude-code": {
          installed: true,
          enabled: true,
          version: "2.1.0",
          health: "degraded",
          authStatus: "authenticated",
          authMethod: "claude.ai",
          quotaStatus: "low",
          quotaMinRemainingPercent: 8,
          quotaResetAt: now + 95_000,
          quotaSummary: "5h 剩余 8% · 7d 剩余 62%",
          reason: "Claude Code 额度偏低（5h 剩余 8% · 7d 剩余 62%）",
          checkedAt: now,
        },
        codex: {
          installed: true,
          enabled: true,
          version: "0.180.0",
          health: "unavailable",
          authStatus: "unauthenticated",
          quotaStatus: "unknown",
          reason: "订阅/账单异常: subscription expired",
          checkedAt: now,
          cooldownUntil: now + 185_000,
        },
        opencode: {
          installed: false,
          enabled: false,
          health: "unavailable",
          reason: "OpenCode CLI 未安装",
          checkedAt: now,
        },
      },
    },
    {
      peerId: "peer-linux",
      peerName: "Linux-Worker",
      isLocal: false,
      platform: "linux",
      tags: ["docker", "gpu"],
      description: "远端构建节点",
      runningCount: 1,
      repoCount: 3,
      latencyMs: 24,
      runtimes: ["antigravity", "claude-code", "codex", "opencode"],
      runtimeHealth: {
        antigravity: { installed: true, enabled: true, version: "1.9.0", health: "healthy", checkedAt: now },
        "claude-code": { installed: true, enabled: true, version: "2.1.0", health: "healthy", checkedAt: now },
        codex: { installed: true, enabled: true, version: "0.180.0", health: "healthy", checkedAt: now },
        opencode: { installed: true, enabled: true, version: "1.4.2", health: "healthy", checkedAt: now },
      },
    },
  ]
}

describe("CommanderNodesPanel", () => {
  test("renders 3D runtime health matrix, probes to clear breaker, and edits local tags/description", async () => {
    const nodes = makeNodes()
    const requests: Array<{ url: string; method: string; body?: string }> = []

    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? "GET"
      const body = typeof init?.body === "string" ? init.body : undefined
      requests.push({ url, method, body })

      if (url === "/api/commander/nodes" && method === "GET") {
        return new Response(JSON.stringify({ nodes }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      if (url === "/api/commander/nodes/local-mac/probe" && method === "POST") {
        const recovered: CommanderNodeSummary = {
          ...nodes[0],
          runtimeHealth: {
            ...nodes[0].runtimeHealth,
            codex: {
              installed: true,
              enabled: true,
              version: "0.180.0",
              health: "healthy",
              checkedAt: Date.now(),
            },
          },
        }
        return new Response(JSON.stringify({ ok: true, online: true, node: recovered }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      if (url === "/api/commander/nodes/local-mac" && method === "PATCH") {
        const patch = JSON.parse(body ?? "{}") as { tags?: string[]; description?: string }
        const updated: CommanderNodeSummary = {
          ...nodes[0],
          tags: patch.tags ?? nodes[0].tags,
          description: patch.description ?? nodes[0].description,
        }
        return new Response(JSON.stringify(updated), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { "Content-Type": "application/json" } })
    }) as unknown as typeof fetch

    const view = render(<CommanderNodesPanel />)
    await flushPromises()

    const localCard = view.container.querySelector('[data-node-card="local-mac"]') as HTMLElement
    const peerCard = view.container.querySelector('[data-node-card="peer-linux"]') as HTMLElement
    expect(localCard).toBeTruthy()
    expect(peerCard).toBeTruthy()

    // Local & peer markers + metrics + 4-runtime health details (including auth & quota)
    expect(localCard.textContent).toContain("[LOCAL]")
    expect(localCard.textContent).toContain("MacBook-Pro")
    expect(localCard.textContent).toContain("已登录")
    expect(localCard.textContent).toContain("未登录")
    expect(localCard.textContent).toContain("剩余 8%")
    expect(localCard.textContent).toContain("额度重置：")
    expect(localCard.textContent).toContain("订阅/账单异常: subscription expired")
    expect(localCard.textContent).toContain("熔断冷却倒计时")
    expect(localCard.textContent).toContain("OpenCode CLI 未安装")
    expect(peerCard.textContent).toContain("[PEER]")
    expect(peerCard.textContent).toContain("24 ms")

    // Remote peer must NOT have local tags/description editor button
    const peerEditBtn = Array.from(peerCard.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("编辑标签与描述"),
    )
    expect(peerEditBtn).toBeUndefined()

    // Per-runtime breaker reset on codex
    const codexCell = localCard.querySelector('[data-runtime-health="local-mac:codex"]') as HTMLElement
    const resetCodexBtn = Array.from(codexCell.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("解除熔断并重探"),
    )
    expect(resetCodexBtn).toBeTruthy()
    await act(async () => {
      resetCodexBtn?.click()
      await new Promise((resolve) => setTimeout(resolve, 20))
    })

    const probeReq = requests.find((r) => r.method === "POST" && r.url === "/api/commander/nodes/local-mac/probe")
    expect(probeReq).toBeTruthy()
    expect(JSON.parse(probeReq?.body ?? "{}")).toEqual({ runtimeType: "codex" })
    expect(codexCell.textContent).toContain("健康")

    // Edit local node tags & description
    const editBtn = Array.from(localCard.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("编辑标签与描述"),
    )
    expect(editBtn).toBeTruthy()
    act(() => {
      editBtn?.click()
    })

    const tagsInput = localCard.querySelector("#node-tags-local-mac") as HTMLInputElement
    const descInput = localCard.querySelector("#node-desc-local-mac") as HTMLInputElement
    act(() => {
      setInputValue(tagsInput, "macos, xcode, m4-max")
      setInputValue(descInput, "升级后的主力机")
    })

    const saveBtn = Array.from(localCard.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("保存本机信息"),
    )
    await act(async () => {
      saveBtn?.click()
      await new Promise((resolve) => setTimeout(resolve, 20))
    })

    const patchReq = requests.find((r) => r.method === "PATCH" && r.url === "/api/commander/nodes/local-mac")
    expect(patchReq).toBeTruthy()
    expect(JSON.parse(patchReq?.body ?? "{}")).toEqual({
      tags: ["macos", "xcode", "m4-max"],
      description: "升级后的主力机",
    })
    expect(localCard.textContent).toContain("m4-max")
    expect(localCard.textContent).toContain("升级后的主力机")
  })
})
