import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { discoverWorktreeCachePaths, hydrateWorktreeCaches } from "../../../src/lib/workspace-manager"

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("workspace-manager CoW worktree cache hydration", () => {
  test("discoverWorktreeCachePaths finds top-level caches and depth<=2 monorepo node_modules while respecting gitignore", () => {
    const repoDir = makeTempDir("fs-ws-repo-")
    mkdirSync(join(repoDir, "node_modules", "pkg"), { recursive: true })
    mkdirSync(join(repoDir, "web", "app", "node_modules", "react"), { recursive: true })
    mkdirSync(join(repoDir, "gen", "go"), { recursive: true })
    mkdirSync(join(repoDir, "packages", "server", "node_modules"), { recursive: true })
    // Too deep (depth 3) should not be traversed
    mkdirSync(join(repoDir, "a", "b", "c", "node_modules"), { recursive: true })
    // Hidden/excluded dirs should be skipped
    mkdirSync(join(repoDir, ".omo", "worktrees", "node_modules"), { recursive: true })

    const ignored = new Set(["node_modules", "web/app/node_modules", "gen/go"])
    const found = discoverWorktreeCachePaths(repoDir, {
      isIgnored: (rel) => ignored.has(rel),
    })

    expect(found).toEqual(["gen/go", "node_modules", "web/app/node_modules"])
  })

  test("hydrateWorktreeCaches clones missing ignored dirs and skips existing targets or unsupported platforms", () => {
    const repoDir = makeTempDir("fs-ws-src-")
    const wtDir = makeTempDir("fs-ws-wt-")
    mkdirSync(join(repoDir, "node_modules"), { recursive: true })
    mkdirSync(join(repoDir, "web", "app", "node_modules"), { recursive: true })
    mkdirSync(join(wtDir, "node_modules"), { recursive: true }) // already present -> skip
    writeFileSync(join(repoDir, "web", "app", "node_modules", "marker.txt"), "ok")

    const clonedCalls: Array<{ src: string; dst: string; platform: NodeJS.Platform }> = []
    const hydrated = hydrateWorktreeCaches(repoDir, wtDir, {
      platform: "darwin",
      isIgnored: () => true,
      cloneDir: (src, dst, platform) => {
        clonedCalls.push({ src, dst, platform })
        return true
      },
    })

    expect(hydrated).toEqual(["web/app/node_modules"])
    expect(clonedCalls).toHaveLength(1)
    expect(clonedCalls[0].platform).toBe("darwin")
    expect(clonedCalls[0].dst).toBe(join(wtDir, "web", "app", "node_modules"))

    // Unsupported platform returns empty without invoking cloneDir
    const winResult = hydrateWorktreeCaches(repoDir, wtDir, {
      platform: "win32",
      isIgnored: () => true,
      cloneDir: () => {
        throw new Error("should not run on win32")
      },
    })
    expect(winResult).toEqual([])
  })
})
