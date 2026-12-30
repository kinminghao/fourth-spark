import { afterEach, describe, expect, mock, test } from "bun:test"
import { act, type ReactElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { CommanderTopologyView } from "../../src/components/commander/CommanderTopologyView"
import {
  buildFleetTopologyGraph,
  buildFleetTopologyMermaid,
  sanitizeMermaidLabel,
} from "../../src/components/commander/commander-topology"
import { setMermaidRendererForTest } from "../../src/components/MermaidBlock"
import type { CommanderRepoProfile } from "../../src/lib/api-client"

globalThis.IS_REACT_ACT_ENVIRONMENT = true

type Mounted = { container: HTMLDivElement; root: Root }
const mounted: Mounted[] = []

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

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 10))
  })
}

afterEach(() => {
  setMermaidRendererForTest(null)
  while (mounted.length > 0) {
    const view = mounted.pop()
    if (!view) continue
    act(() => view.root.unmount())
    view.container.remove()
  }
})

function makeProfile(
  overrides: Partial<CommanderRepoProfile> & { repoKey: string; displayName: string },
): CommanderRepoProfile {
  return {
    gitUrl: `https://${overrides.repoKey}.git`,
    domainGroup: "platform",
    summaryOneLiner: null,
    structuredData: null,
    profileMarkdown: null,
    humanNotes: "",
    pinnedFields: [],
    status: "ready",
    analyzedCommitSha: "abc1234",
    analyzedBranch: "main",
    analyzedPeerId: "local-peer",
    analyzedAt: Date.now(),
    lastDelegationId: null,
    lastError: null,
    updatedByPeerId: "local-peer",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    persisted: true,
    instances: [],
    ...overrides,
  }
}

function makeStructuredRelations(upstream: string[], downstream: string[]) {
  return {
    positioning: { summary: "summary" },
    capabilities: [],
    nonGoals: [],
    techStack: [],
    envConstraints: [],
    relations: { upstream, downstream, protocols: [] },
    verifyCommands: {},
    redlines: { highRiskPaths: [], collaborationRules: [] },
  }
}

describe("buildFleetTopologyGraph", () => {
  test("resolves upstream/downstream direction, deduplicates bidirectional edges, matches case-insensitively, prevents self-loops, and classifies externals", () => {
    const profiles: CommanderRepoProfile[] = [
      makeProfile({
        repoKey: "github.com/acme/spark-core",
        displayName: "Spark-Core",
        domainGroup: "platform",
        status: "ready",
        structuredData: makeStructuredRelations(
          ["PostgreSQL", "spark-core", "GITHUB.COM/ACME/AUTH-SVC"],
          ["spark-web", "github.com/acme/spark-core"],
        ),
      }),
      makeProfile({
        repoKey: "github.com/acme/spark-web",
        displayName: "spark-web",
        domainGroup: "frontend",
        status: "stale",
        structuredData: makeStructuredRelations(
          ["SPARK-CORE", "postgresql"], // duplicates Spark-Core -> spark-web and shares PostgreSQL external
          ["Browser-CDN"],
        ),
      }),
      makeProfile({
        repoKey: "github.com/acme/auth-svc",
        displayName: "Auth Service",
        domainGroup: "security",
        status: "empty",
        structuredData: makeStructuredRelations([], ["auth-svc"]), // self-loop by basename
      }),
    ]

    const graph = buildFleetTopologyGraph(profiles)

    const repoNodes = graph.nodes.filter((n) => n.kind === "repo")
    const extNodes = graph.nodes.filter((n) => n.kind === "external")

    expect(repoNodes).toHaveLength(3)
    expect(extNodes).toHaveLength(2) // PostgreSQL (deduplicated) + Browser-CDN
    expect(graph.externalNodeCount).toBe(2)

    const coreId = repoNodes.find((n) => n.repoKey === "github.com/acme/spark-core")?.id
    const webId = repoNodes.find((n) => n.repoKey === "github.com/acme/spark-web")?.id
    const authId = repoNodes.find((n) => n.repoKey === "github.com/acme/auth-svc")?.id
    const pgId = extNodes.find((n) => n.displayName === "PostgreSQL")?.id
    const cdnId = extNodes.find((n) => n.displayName === "Browser-CDN")?.id

    expect(coreId).toBe("r0")
    expect(webId).toBe("r1")
    expect(authId).toBe("r2")
    expect(pgId).toBe("ext0")
    expect(cdnId).toBe("ext1")

    // Verify self-loops were prevented
    expect(graph.edges.some((e) => e.from === e.to)).toBe(false)

    // Verify internal edges: auth-svc --> spark-core, spark-core --> spark-web (deduplicated!)
    expect(graph.internalEdgeCount).toBe(2)
    expect(graph.edges.filter((e) => e.from === coreId && e.to === webId)).toHaveLength(1)
    expect(graph.edges.filter((e) => e.from === authId && e.to === coreId)).toHaveLength(1)

    // Verify external edges: PostgreSQL --> spark-core, PostgreSQL --> spark-web, spark-web --> Browser-CDN
    expect(graph.edges.filter((e) => e.from === pgId && e.to === coreId)).toHaveLength(1)
    expect(graph.edges.filter((e) => e.from === pgId && e.to === webId)).toHaveLength(1)
    expect(graph.edges.filter((e) => e.from === webId && e.to === cdnId)).toHaveLength(1)
    expect(graph.edges).toHaveLength(5)
  })

  test("handles mutual dependencies without infinite loops", () => {
    const profiles: CommanderRepoProfile[] = [
      makeProfile({
        repoKey: "github.com/acme/svc-a",
        displayName: "svc-a",
        structuredData: makeStructuredRelations(["svc-b"], ["svc-b"]),
      }),
      makeProfile({
        repoKey: "github.com/acme/svc-b",
        displayName: "svc-b",
        structuredData: makeStructuredRelations(["svc-a"], ["svc-a"]),
      }),
    ]

    const graph = buildFleetTopologyGraph(profiles)
    expect(graph.internalEdgeCount).toBe(2)
    expect(graph.edges).toHaveLength(2)
  })
})

describe("buildFleetTopologyMermaid", () => {
  test("escapes quotes, angle brackets, newlines, parentheses, and Chinese names into valid flowchart LR", () => {
    const profiles: CommanderRepoProfile[] = [
      makeProfile({
        repoKey: "github.com/acme/core",
        displayName: '核心服务 "主控" (v2)\n<script>',
        domainGroup: '核心域 "Platform"',
        status: "ready",
        structuredData: makeStructuredRelations(['外部 <Gitea> "API"'], ["web-ui"]),
      }),
      makeProfile({
        repoKey: "github.com/acme/web-ui",
        displayName: "前端控制台 (Web)",
        domainGroup: "uncategorized",
        status: "failed",
        structuredData: makeStructuredRelations([], []),
      }),
    ]

    const graph = buildFleetTopologyGraph(profiles)
    const code = buildFleetTopologyMermaid(graph, { includeExternal: true })

    expect(code.startsWith("flowchart LR\n")).toBe(true)
    expect(code).toContain("r0[\"核心服务 '主控' (v2) ‹script›\"]")
    expect(code).toContain('r1["前端控制台 (Web)"]')
    expect(code).toContain("ext0([\"外部 ‹Gitea› 'API'\"])")
    expect(code).toContain("subgraph sg0[\"核心域 'Platform'\"]")
    expect(code).toContain('subgraph sg1["未分组"]')
    expect(code).toContain('subgraph sgExt["外部依赖"]')
    expect(code).toContain("ext0 --> r0")
    expect(code).toContain("r0 --> r1")
    expect(code).toContain("classDef ready")
    expect(code).toContain("classDef stale")
    expect(code).toContain("classDef empty")
    expect(code).toContain("classDef failed")
    expect(code).toContain("classDef external")
    expect(code).toContain("class r0 ready")
    expect(code).toContain("class r1 failed")
    expect(code).toContain("class ext0 external")
    // Ensure no raw unescaped angle brackets remain in labels
    expect(code).not.toContain("<script>")
    expect(code).not.toContain("<Gitea>")
  })

  test("excludes external nodes when includeExternal is false and returns empty string when no edges remain", () => {
    const withInternalAndExternal = buildFleetTopologyGraph([
      makeProfile({
        repoKey: "github.com/acme/api",
        displayName: "api",
        structuredData: makeStructuredRelations(["Redis"], ["web"]),
      }),
      makeProfile({
        repoKey: "github.com/acme/web",
        displayName: "web",
        structuredData: makeStructuredRelations([], []),
      }),
    ])

    const internalOnly = buildFleetTopologyMermaid(withInternalAndExternal, { includeExternal: false })
    expect(internalOnly).toContain("flowchart LR")
    expect(internalOnly).toContain("r0 --> r1")
    expect(internalOnly).not.toContain("Redis")
    expect(internalOnly).not.toContain("sgExt")

    const externalOnlyGraph = buildFleetTopologyGraph([
      makeProfile({
        repoKey: "github.com/acme/solo",
        displayName: "solo",
        structuredData: makeStructuredRelations(["PostgreSQL"], []),
      }),
    ])
    expect(buildFleetTopologyMermaid(externalOnlyGraph, { includeExternal: true })).toContain("ext0 --> r0")
    expect(buildFleetTopologyMermaid(externalOnlyGraph, { includeExternal: false })).toBe("")

    const emptyGraph = buildFleetTopologyGraph([
      makeProfile({
        repoKey: "github.com/acme/empty",
        displayName: "empty",
        structuredData: null,
      }),
    ])
    expect(buildFleetTopologyMermaid(emptyGraph)).toBe("")
  })

  test("sanitizeMermaidLabel strips dangerous characters cleanly", () => {
    expect(sanitizeMermaidLabel('a "b" <c>\nd|e\\f`g`')).toBe("a 'b' ‹c› d/e/f'g'")
  })
})

describe("CommanderTopologyView", () => {
  test("renders mermaid graph, toggles external deps, and triggers onSelectProfile on node click", async () => {
    const renderedCodes: string[] = []
    setMermaidRendererForTest(async (code) => {
      renderedCodes.push(code)
      return `<svg data-topology="ok"><title>topology</title></svg>`
    })

    const profiles: CommanderRepoProfile[] = [
      makeProfile({
        repoKey: "github.com/acme/spark-core",
        displayName: "spark-core",
        domainGroup: "platform",
        status: "ready",
        structuredData: makeStructuredRelations(["gitea"], ["spark-web"]),
      }),
      makeProfile({
        repoKey: "github.com/acme/spark-web",
        displayName: "spark-web",
        domainGroup: "frontend",
        status: "stale",
        structuredData: makeStructuredRelations(["spark-core"], []),
      }),
    ]

    const onSelect = mock((_profile: CommanderRepoProfile) => {})
    const view = render(<CommanderTopologyView profiles={profiles} onSelectProfile={onSelect} />)
    await flushMicrotasks()

    expect(view.container.querySelector('[data-testid="mermaid-block"] svg[data-topology="ok"]')).not.toBeNull()
    expect(renderedCodes).toHaveLength(1)
    expect(renderedCodes[0]).toContain("gitea")
    expect(renderedCodes[0]).toContain("r0 --> r1")

    // Toggle off external dependencies
    const checkbox = view.container.querySelector('input[type="checkbox"]') as HTMLInputElement
    expect(checkbox).not.toBeNull()
    expect(checkbox.checked).toBe(true)
    act(() => {
      checkbox.click()
    })
    await flushMicrotasks()

    expect(checkbox.checked).toBe(false)
    expect(renderedCodes).toHaveLength(2)
    expect(renderedCodes[1]).not.toContain("gitea")
    expect(renderedCodes[1]).toContain("r0 --> r1")

    // Click repo node in quick-select list
    const nodeBtn = view.container.querySelector(
      '[data-topology-node="github.com/acme/spark-web"]',
    ) as HTMLButtonElement | null
    expect(nodeBtn).not.toBeNull()
    act(() => {
      nodeBtn?.click()
    })
    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(onSelect.mock.calls[0]?.[0]?.repoKey).toBe("github.com/acme/spark-web")

    // Click repo button in edge breakdown list
    const edgePanel = view.container.querySelector('[data-testid="topology-edges-panel"]')
    const edgeRepoBtn = Array.from(edgePanel?.querySelectorAll("button") ?? []).find((b) =>
      b.textContent?.includes("spark-core"),
    )
    expect(edgeRepoBtn).toBeDefined()
    act(() => {
      edgeRepoBtn?.click()
    })
    expect(onSelect).toHaveBeenCalledTimes(2)
    expect(onSelect.mock.calls[1]?.[0]?.repoKey).toBe("github.com/acme/spark-core")
  })

  test("renders clear empty state when no dependency relations exist", async () => {
    const onRefresh = mock(() => {})
    const profiles: CommanderRepoProfile[] = [
      makeProfile({
        repoKey: "github.com/acme/no-deps",
        displayName: "no-deps",
        status: "empty",
        structuredData: null,
      }),
    ]

    const view = render(
      <CommanderTopologyView profiles={profiles} onSelectProfile={() => {}} onTriggerRefreshMissing={onRefresh} />,
    )
    await flushMicrotasks()

    const empty = view.container.querySelector('[data-testid="topology-empty-state"]')
    expect(empty).not.toBeNull()
    expect(empty?.textContent).toContain("暂未提取到仓库间依赖关系")
    expect(view.container.querySelector('[data-testid="mermaid-block"]')).toBeNull()

    const refreshBtn = Array.from(empty?.querySelectorAll("button") ?? []).find((b) =>
      b.textContent?.includes("探索缺失仓"),
    )
    expect(refreshBtn).toBeDefined()
    act(() => {
      refreshBtn?.click()
    })
    expect(onRefresh).toHaveBeenCalledTimes(1)
  })
})
