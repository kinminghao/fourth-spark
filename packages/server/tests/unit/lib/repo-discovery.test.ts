import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  buildMcpInstructions,
  buildRepoCatalog,
  clearRepoDiscoveryCache,
  extractFirstProseParagraph,
  extractRepoOverview,
  extractRepoSummary,
  type RepoRecord,
} from "../../../src/lib/repo-discovery"

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function initGitRepo(dir: string): void {
  Bun.spawnSync(["git", "init", "-b", "main"], { cwd: dir })
  Bun.spawnSync(["git", "config", "user.email", "test@example.com"], { cwd: dir })
  Bun.spawnSync(["git", "config", "user.name", "Test User"], { cwd: dir })
}

function gitCommitAll(dir: string, message: string): void {
  Bun.spawnSync(["git", "add", "."], { cwd: dir })
  Bun.spawnSync(["git", "commit", "-m", message], { cwd: dir })
}

afterEach(() => {
  clearRepoDiscoveryCache()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("extractFirstProseParagraph", () => {
  test("skips frontmatter, headings, badges, HTML, and code fences", () => {
    const md = `---
title: My App
---

# My Awesome Service

[![CI](https://img.shields.io/badge/ci-pass-green)](https://example.com)
<div align="center">
  <img src="logo.png" />
</div>

<!-- hidden comment -->

\`\`\`bash
echo hello
\`\`\`

A fast **backend API** for [order processing](https://example.com) and \`billing\`.
Supports multi-tenant workflows.

## Installation
`
    expect(extractFirstProseParagraph(md)).toBe(
      "A fast backend API for order processing and billing. Supports multi-tenant workflows.",
    )
  })

  test("falls back to blockquote tagline when no prose paragraph exists", () => {
    const md = `# Project X

> Lightweight event-driven sync engine

- feature 1
- feature 2
`
    expect(extractFirstProseParagraph(md)).toBe("Lightweight event-driven sync engine")
  })

  test("truncates overly long paragraphs with ellipsis", () => {
    const longText = "A".repeat(260)
    const result = extractFirstProseParagraph(`# Title\n\n${longText}`, 100)
    expect(result).not.toBeNull()
    expect(result?.length).toBeLessThanOrEqual(100)
    expect(result?.endsWith("…")).toBe(true)
  })
})

describe("extractRepoSummary & extractRepoOverview", () => {
  test("extracts branch, monorepo stack, packages, commits, README and AGENTS.md", () => {
    const dir = makeTempDir("fs-discovery-monorepo-")
    initGitRepo(dir)

    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        name: "acme-platform",
        workspaces: ["packages/*"],
      }),
    )
    writeFileSync(join(dir, "bun.lock"), "")
    writeFileSync(join(dir, "tsconfig.json"), "{}")
    writeFileSync(
      join(dir, "README.md"),
      "# Acme Platform\n\nUnified customer billing and analytics monorepo.\n\n## Usage\n",
    )
    writeFileSync(join(dir, "AGENTS.md"), "# Agent Guidelines\n\nAlways run tests before PR.\n")

    mkdirSync(join(dir, "packages", "api"), { recursive: true })
    writeFileSync(
      join(dir, "packages", "api", "package.json"),
      JSON.stringify({
        name: "@acme/api",
        description: "HTTP API service",
        dependencies: { hono: "^4.0.0", "drizzle-orm": "^0.45.0" },
      }),
    )

    mkdirSync(join(dir, "packages", "web"), { recursive: true })
    writeFileSync(
      join(dir, "packages", "web", "package.json"),
      JSON.stringify({
        name: "@acme/web",
        description: "React dashboard",
        dependencies: { react: "^19.0.0", vite: "^6.0.0" },
      }),
    )

    // Sensitive file should not appear in topLevelEntries
    writeFileSync(join(dir, ".env"), "SECRET=123\n")
    writeFileSync(join(dir, ".env.example"), "SECRET=\n")

    gitCommitAll(dir, "feat: initial monorepo setup")

    const summary = extractRepoSummary(dir)
    expect(summary.exists).toBe(true)
    expect(summary.branch).toBe("main")
    expect(summary.summary).toBe("Unified customer billing and analytics monorepo.")
    expect(summary.hasReadme).toBe(true)
    expect(summary.hasAgentsMd).toBe(true)
    expect(summary.techStack).toContain("Bun")
    expect(summary.techStack).toContain("Hono")
    expect(summary.techStack).toContain("React")
    expect(summary.techStack).toContain("TypeScript")

    const overview = extractRepoOverview(dir)
    expect(overview.packages).toEqual([
      { path: "packages/api", name: "@acme/api", description: "HTTP API service" },
      { path: "packages/web", name: "@acme/web", description: "React dashboard" },
    ])
    expect(overview.recentCommits.length).toBe(1)
    expect(overview.recentCommits[0]).toContain("feat: initial monorepo setup")
    expect(overview.readmeExcerpt).toContain("Unified customer billing")
    expect(overview.agentsMdExcerpt).toContain("Always run tests before PR.")
    expect(overview.topLevelEntries).toContain("packages/")
    expect(overview.topLevelEntries).toContain(".env.example")
    expect(overview.topLevelEntries).not.toContain(".env")
    expect(overview.topLevelEntries).not.toContain(".git/")
  })

  test("extracts Python and Rust manifest descriptions when README is absent", () => {
    const pyDir = makeTempDir("fs-discovery-py-")
    writeFileSync(
      join(pyDir, "pyproject.toml"),
      '[project]\nname = "ml-worker"\ndescription = "Background inference worker"\n',
    )
    const pySummary = extractRepoSummary(pyDir)
    expect(pySummary.techStack).toContain("Python")
    expect(pySummary.summary).toBe("Background inference worker")

    const rsDir = makeTempDir("fs-discovery-rs-")
    writeFileSync(join(rsDir, "Cargo.toml"), '[package]\nname = "indexer"\ndescription = "Fast code search daemon"\n')
    const rsSummary = extractRepoSummary(rsDir)
    expect(rsSummary.techStack).toContain("Rust")
    expect(rsSummary.summary).toBe("Fast code search daemon")
  })

  test("handles missing directory gracefully", () => {
    const missing = extractRepoSummary("/nonexistent/path/fourth-spark-test-9999")
    expect(missing.exists).toBe(false)
    expect(missing.branch).toBeNull()
    expect(missing.techStack).toEqual([])
    expect(missing.summary).toBeNull()
  })

  test("rejects symlinks escaping repository root while allowing intra-repo symlinks", () => {
    const outsideDir = makeTempDir("fs-discovery-outside-")
    const secretFile = join(outsideDir, "secret.txt")
    writeFileSync(secretFile, "TOP_SECRET_OUTSIDE_REPO_CONTENT\n")

    const repoDir = makeTempDir("fs-discovery-symlink-")
    symlinkSync(secretFile, join(repoDir, "README.md"))
    symlinkSync(secretFile, join(repoDir, "AGENTS.md"))
    symlinkSync(secretFile, join(repoDir, "package.json"))

    const summary = extractRepoSummary(repoDir, { bypassCache: true })
    expect(summary.exists).toBe(true)
    expect(summary.summary).toBeNull()

    const overview = extractRepoOverview(repoDir)
    expect(overview.readmeExcerpt).toBeNull()
    expect(overview.agentsMdExcerpt).toBeNull()
    expect(JSON.stringify(overview)).not.toContain("TOP_SECRET_OUTSIDE_REPO_CONTENT")

    // Intra-repo symlink remains readable
    const validRepoDir = makeTempDir("fs-discovery-symlink-ok-")
    mkdirSync(join(validRepoDir, "docs"), { recursive: true })
    writeFileSync(join(validRepoDir, "docs", "README.md"), "# Internal\n\nSafe intra-repo README target.\n")
    symlinkSync(join(validRepoDir, "docs", "README.md"), join(validRepoDir, "README.md"))

    const validOverview = extractRepoOverview(validRepoDir)
    expect(validOverview.summary).toBe("Safe intra-repo README target.")
    expect(validOverview.readmeExcerpt).toContain("Safe intra-repo README target.")
  })
})

describe("buildRepoCatalog & buildMcpInstructions", () => {
  test("marks current repo and renders concise instructions with sibling repos", () => {
    const apiDir = makeTempDir("fs-catalog-api-")
    const webDir = makeTempDir("fs-catalog-web-")
    writeFileSync(join(apiDir, "package.json"), JSON.stringify({ name: "backend", description: "Core backend API" }))
    writeFileSync(join(webDir, "package.json"), JSON.stringify({ name: "frontend", description: "Web portal UI" }))

    const records: RepoRecord[] = [
      {
        id: "repo-api",
        name: "org/backend",
        gitUrl: "https://github.com/org/backend.git",
        localPath: apiDir,
        runtimeType: "claude-code",
        status: "active",
      },
      {
        id: "repo-web",
        name: "org/frontend",
        gitUrl: "https://github.com/org/frontend.git",
        localPath: webDir,
        runtimeType: "opencode",
        status: "inactive",
      },
    ]

    const catalog = buildRepoCatalog(records, "repo-api")
    expect(catalog).toHaveLength(2)
    expect(catalog[0]?.isCurrent).toBe(true)
    expect(catalog[1]?.isCurrent).toBe(false)
    expect(catalog[1]?.host).toBe("github.com")
    expect(catalog[1]?.owner).toBe("org")
    expect(catalog[1]?.repo).toBe("frontend")

    const instructions = buildMcpInstructions("repo-api", catalog)
    expect(instructions).toContain("org/backend")
    expect(instructions).toContain("[CURRENT]")
    expect(instructions).toContain("org/frontend")
    expect(instructions).toContain(webDir)
    expect(instructions).toContain("Web portal UI")
    expect(instructions).toContain("get_repo_overview")
    expect(instructions).toContain("read_repo_file")
    expect(instructions).toContain("search_repo_code")
  })
})
