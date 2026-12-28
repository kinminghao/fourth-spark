import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { act, type ReactElement, useState } from "react"
import { createRoot, type Root } from "react-dom/client"
import { TargetRepoPicker } from "../../src/components/TargetRepoPicker"
import type { Repo } from "../../src/lib/api-client"
import {
  loadPinnedRepos,
  loadRepoDispatchUsage,
  rankReposForPicker,
  recordRepoDispatch,
  repoVisual,
  splitRepoDisplay,
  togglePinnedRepo,
} from "../../src/lib/repo-picker-prefs"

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

function makeRepo(id: string, name: string, branch = "main", localPath = `/code/${name}`): Repo {
  return {
    id,
    name,
    gitUrl: `git@github.com:${name}.git`,
    localPath,
    port: null,
    status: "stopped",
    running: false,
    branch,
    worktreeEnabled: false,
    capabilities: {
      supportsModelSelection: true,
      supportsVariantSelection: true,
      supportsAgentSelection: true,
      supportsModeSelection: false,
      supportsStreaming: true,
      supportsSessionRestore: true,
      supportsImages: true,
      supportsAbort: true,
      supportsPermissionApproval: true,
      supportsQuestionPrompt: true,
      supportsDiff: true,
    },
    createdAt: 0,
    updatedAt: 0,
  }
}

beforeEach(() => {
  localStorage.clear()
})

afterEach(() => {
  for (let view = mounted.pop(); view; view = mounted.pop()) {
    act(() => {
      view.root.unmount()
    })
    view.container.remove()
  }
})

describe("repo-picker-prefs", () => {
  test("splits repo display name and generates deterministic monogram + color", () => {
    expect(splitRepoDisplay({ name: "kinminghao/fourth-spark", localPath: "/code/fourth-spark" })).toEqual({
      shortName: "fourth-spark",
      namespace: "kinminghao",
    })
    expect(splitRepoDisplay({ name: "iam-svc", localPath: "/workshop/potentia/iam-svc" })).toEqual({
      shortName: "iam-svc",
      namespace: "potentia",
    })
    expect(repoVisual("kinminghao/fourth-spark").monogram).toBe("FS")
    expect(repoVisual("CloudSystem").monogram).toBe("CS")
    expect(repoVisual("potentia").monogram).toBe("PO")
  })

  test("persists pinned repos and dispatch usage and ranks pinned > frequent > custom order", () => {
    const now = 1_700_000_000_000
    const repos = [
      makeRepo("r1", "org/alpha"),
      makeRepo("r2", "org/beta"),
      makeRepo("r3", "org/gamma"),
      makeRepo("r4", "org/delta"),
      makeRepo("r5", "org/epsilon"),
    ]

    togglePinnedRepo("r4")
    expect(loadPinnedRepos()).toEqual(["r4"])

    recordRepoDispatch("r3", now)
    recordRepoDispatch("r3", now)
    recordRepoDispatch("r2", now - 10 * 24 * 60 * 60 * 1000)

    const ranked = rankReposForPicker(repos, {
      pinnedIds: loadPinnedRepos(),
      usage: loadRepoDispatchUsage(),
      projectOrder: ["r5", "r1"],
      now,
    })

    expect(ranked.map((r) => r.repo.id)).toEqual(["r4", "r3", "r2", "r5", "r1"])
    expect(ranked[0]?.pinned).toBe(true)
    expect(ranked[1]?.frequent).toBe(true)
    expect(ranked[2]?.frequent).toBe(true)
    expect(ranked[3]?.frequent).toBe(false)
  })
})

describe("TargetRepoPicker UI", () => {
  test("groups frequent/pinned repos at top, allows pinning, selecting, and filtering", () => {
    const repos = [
      makeRepo("r1", "kinminghao/fourth-spark", "main"),
      makeRepo("r2", "potentia/iam-svc", "feat/oidc"),
      makeRepo("r3", "potentia/octopus", "dev"),
      makeRepo("r4", "potentia/dophine", "main"),
      makeRepo("r5", "tools/release-bot", "main"),
    ]

    function Harness() {
      const [selected, setSelected] = useState("r1")
      const [pinned, setPinned] = useState<string[]>([])
      return (
        <TargetRepoPicker
          repos={repos}
          selectedRepoId={selected}
          onSelect={setSelected}
          pinnedIds={pinned}
          onTogglePin={(id) => setPinned(togglePinnedRepo(id))}
          usage={{ r2: { count: 5, lastUsedAt: Date.now() } }}
          runningCounts={{ r2: 2 }}
        />
      )
    }

    const { container } = render(<Harness />)

    // Shows top section "常用与置顶" and "其他项目"
    expect(container.textContent).toContain("常用与置顶")
    expect(container.textContent).toContain("其他项目")

    // Clicking pin button on octopus promotes it to pinned without breaking selection
    const pinOctopus = container.querySelector('button[aria-label="置顶 octopus"]') as HTMLButtonElement | null
    expect(pinOctopus).not.toBeNull()
    act(() => {
      pinOctopus?.click()
    })
    expect(loadPinnedRepos()).toEqual(["r3"])

    // Clicking card selects octopus
    const octopusCardBtn = container.querySelector('[data-repo-card="r3"] > button') as HTMLButtonElement | null
    expect(octopusCardBtn).not.toBeNull()
    act(() => {
      octopusCardBtn?.click()
    })
    expect(octopusCardBtn?.getAttribute("aria-pressed")).toBe("true")

    // Search filters visible cards
    const searchInput = container.querySelector('input[aria-label="筛选目标仓库"]') as HTMLInputElement | null
    expect(searchInput).not.toBeNull()
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set
      setter?.call(searchInput, "oidc")
      searchInput?.dispatchEvent(new Event("input", { bubbles: true }))
    })
    const visibleCards = Array.from(container.querySelectorAll("[data-repo-card]")).map((el) =>
      el.getAttribute("data-repo-card"),
    )
    expect(visibleCards).toEqual(["r2"])
  })
})
