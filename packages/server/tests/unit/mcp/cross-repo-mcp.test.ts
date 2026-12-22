import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createMcpHandler } from "@modelcontextprotocol/server"
import { clearRepoDiscoveryCache, type RepoRecord } from "../../../src/lib/repo-discovery"
import type { GlobalSearchResponse } from "../../../src/lib/search-service"
import { buildGitMcpServer } from "../../../src/mcp/git-tools"
import { matchRepoRecord } from "../../../src/mcp/git-tools/helpers"
import type { RepoToolDeps } from "../../../src/mcp/git-tools/repo-tools"

const tempDirs: string[] = []

function makeTempRepo(prefix: string, files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  Bun.spawnSync(["git", "init", "-b", "main"], { cwd: dir })
  Bun.spawnSync(["git", "config", "user.email", "test@example.com"], { cwd: dir })
  Bun.spawnSync(["git", "config", "user.name", "Test User"], { cwd: dir })
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(dir, relPath)
    mkdirSync(join(full, ".."), { recursive: true })
    writeFileSync(full, content)
  }
  Bun.spawnSync(["git", "add", "."], { cwd: dir })
  Bun.spawnSync(["git", "commit", "-m", "chore: seed test repo"], { cwd: dir })
  return dir
}

afterEach(() => {
  clearRepoDiscoveryCache()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

async function rpc(
  handler: ReturnType<typeof createMcpHandler>,
  method: string,
  params: Record<string, unknown> = {},
  id = 1,
): Promise<Record<string, unknown>> {
  const req = new Request("http://127.0.0.1:3000/api/repos/repo-api/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  })
  const res = await handler.fetch(req)
  const contentType = res.headers.get("content-type") ?? ""
  const text = await res.text()
  if (contentType.includes("text/event-stream")) {
    const dataLine = text
      .split("\n")
      .find((line) => line.startsWith("data:"))
      ?.slice(5)
      .trim()
    return JSON.parse(dataLine ?? "{}") as Record<string, unknown>
  }
  return JSON.parse(text) as Record<string, unknown>
}

describe("matchRepoRecord", () => {
  const repos: RepoRecord[] = [
    {
      id: "id-1",
      name: "CloudSystem/backend",
      gitUrl: "https://git.example.com/CloudSystem/backend.git",
      localPath: "/work/backend",
      runtimeType: "opencode",
      status: "active",
    },
    {
      id: "id-2",
      name: "CloudSystem/web",
      gitUrl: "https://git.example.com/CloudSystem/web.git",
      localPath: "/work/web-portal",
      runtimeType: "claude-code",
      status: "active",
    },
    {
      id: "id-3",
      name: "OtherOrg/web",
      gitUrl: "https://git.example.com/OtherOrg/web.git",
      localPath: "/work/other-web",
      runtimeType: "antigravity",
      status: "inactive",
    },
  ]

  test("resolves by id, exact name, owner/repo, short name, and basename", () => {
    expect(matchRepoRecord(repos, "id-1").id).toBe("id-1")
    expect(matchRepoRecord(repos, "cloudsystem/backend").id).toBe("id-1")
    expect(matchRepoRecord(repos, "backend").id).toBe("id-1")
    expect(matchRepoRecord(repos, "web-portal").id).toBe("id-2")
    expect(matchRepoRecord(repos, "OtherOrg/web").id).toBe("id-3")
  })

  test("throws helpful ambiguity error when multiple repos share short name", () => {
    expect(() => matchRepoRecord(repos, "web")).toThrow(/Ambiguous repository/)
  })

  test("throws helpful not-found error with list_repos hint", () => {
    expect(() => matchRepoRecord(repos, "nonexistent")).toThrow(/list_repos/)
  })
})

describe("Cross-repo MCP Server (instructions, tools, resources)", () => {
  test("exposes dynamic instructions, cross-repo tools, and resources end-to-end", async () => {
    const apiDir = makeTempRepo("fs-mcp-api-", {
      "package.json": JSON.stringify({
        name: "billing-api",
        description: "Core billing REST API",
        dependencies: { hono: "^4.0.0" },
      }),
      "README.md": "# Billing API\n\nHandles invoices and payments.\n",
      "src/routes/invoice.ts": "export const INVOICE_ENDPOINT = '/api/v1/invoices'\n",
    })

    const webDir = makeTempRepo("fs-mcp-web-", {
      "package.json": JSON.stringify({
        name: "billing-web",
        description: "Admin web dashboard",
        dependencies: { react: "^19.0.0" },
      }),
      "AGENTS.md": "# Web Agent Guide\n\nUse Tailwind utility classes.\n",
      "src/api/client.ts": "export const API_URL = '/api/v1/invoices'\n",
      ".env": "SECRET_KEY=supersecret\n",
    })

    const records: RepoRecord[] = [
      {
        id: "repo-api",
        name: "acme/billing-api",
        gitUrl: "https://github.com/acme/billing-api.git",
        localPath: apiDir,
        runtimeType: "opencode",
        status: "active",
      },
      {
        id: "repo-web",
        name: "acme/billing-web",
        gitUrl: "https://github.com/acme/billing-web.git",
        localPath: webDir,
        runtimeType: "claude-code",
        status: "active",
      },
    ]

    const searchCalls: Array<{ q?: string; repoId?: string; scope?: string }> = []
    const repoDeps: RepoToolDeps = {
      listRepos: async () => records,
      getActivityCounts: async (id) =>
        id === "repo-web"
          ? { openIssuesCount: 4, openPrsCount: 2, activeWorkspacesCount: 1 }
          : { openIssuesCount: 1, openPrsCount: 0, activeWorkspacesCount: 0 },
      globalSearch: async (params) => {
        searchCalls.push({ q: params.q, repoId: params.repoId, scope: params.scope })
        const empty = { items: [], total: 0 }
        return {
          query: params.q ?? "",
          tookMs: 3,
          groups: {
            sessions: empty,
            messages: empty,
            issues: {
              items: [
                {
                  id: "repo-web_12",
                  repoId: "repo-web",
                  repoName: "acme/billing-web",
                  number: 12,
                  title: "Invoice table layout",
                  state: "open",
                  htmlUrl: null,
                  labels: [],
                  authorLogin: "alice",
                  commentCount: 0,
                  updatedAt: Date.now(),
                  score: 90,
                },
              ],
              total: 1,
            },
            pulls: empty,
            schedules: empty,
            memories: empty,
            fragments: empty,
            files: empty,
          },
        } satisfies GlobalSearchResponse
      },
    }

    const handler = createMcpHandler(() => buildGitMcpServer("repo-api", "sess-1", { repoDeps }))

    // 1. initialize returns dynamic instructions listing sibling repos
    const initResp = await rpc(handler, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    })
    const initResult = initResp.result as { instructions?: string }
    expect(initResult.instructions).toContain("acme/billing-api")
    expect(initResult.instructions).toContain("[CURRENT]")
    expect(initResult.instructions).toContain("acme/billing-web")
    expect(initResult.instructions).toContain(webDir)
    expect(initResult.instructions).toContain("Admin web dashboard")

    // 2. tools/list exposes all cross-repo tools and cross-repo params on issue/PR tools
    const toolsResp = await rpc(handler, "tools/list", {}, 2)
    const tools = (
      toolsResp.result as { tools: Array<{ name: string; inputSchema: { properties?: Record<string, unknown> } }> }
    ).tools
    const toolNames = tools.map((t) => t.name)
    expect(toolNames).toContain("list_repos")
    expect(toolNames).toContain("get_repo_overview")
    expect(toolNames).toContain("list_repo_files")
    expect(toolNames).toContain("read_repo_file")
    expect(toolNames).toContain("search_repo_code")
    expect(toolNames).toContain("search_workspace")
    // Ensure no duplicate list_repos registration
    expect(toolNames.filter((n) => n === "list_repos")).toHaveLength(1)
    // Existing Git tools accept optional `repo`
    const listIssuesTool = tools.find((t) => t.name === "list_issues")
    expect(listIssuesTool?.inputSchema.properties).toHaveProperty("repo")
    const listPrsTool = tools.find((t) => t.name === "list_pull_requests")
    expect(listPrsTool?.inputSchema.properties).toHaveProperty("repo")

    // 3. list_repos returns enriched catalog
    const listReposResp = await rpc(handler, "tools/call", { name: "list_repos", arguments: {} }, 3)
    const listReposJson = JSON.parse(
      ((listReposResp.result as { content: Array<{ text: string }> }).content[0] as { text: string }).text,
    )
    expect(listReposJson.currentRepoId).toBe("repo-api")
    expect(listReposJson.total).toBe(2)
    expect(listReposJson.repos.find((r: { id: string }) => r.id === "repo-web").summary).toBe("Admin web dashboard")

    // 4. get_repo_overview works on a sibling repo by short name
    const overviewResp = await rpc(
      handler,
      "tools/call",
      { name: "get_repo_overview", arguments: { repo: "billing-web" } },
      4,
    )
    const overviewJson = JSON.parse(
      ((overviewResp.result as { content: Array<{ text: string }> }).content[0] as { text: string }).text,
    )
    expect(overviewJson.id).toBe("repo-web")
    expect(overviewJson.isCurrent).toBe(false)
    expect(overviewJson.agentsMdExcerpt).toContain("Use Tailwind utility classes.")
    expect(overviewJson.openIssuesCount).toBe(4)
    expect(overviewJson.openPrsCount).toBe(2)

    // 5. read_repo_file reads sibling repo file and blocks .env
    const readResp = await rpc(
      handler,
      "tools/call",
      { name: "read_repo_file", arguments: { repo: "billing-web", path: "src/api/client.ts" } },
      5,
    )
    const readJson = JSON.parse(
      ((readResp.result as { content: Array<{ text: string }> }).content[0] as { text: string }).text,
    )
    expect(readJson.repoName).toBe("acme/billing-web")
    expect(readJson.content).toContain("/api/v1/invoices")

    const blockedResp = await rpc(
      handler,
      "tools/call",
      { name: "read_repo_file", arguments: { repo: "billing-web", path: ".env" } },
      6,
    )
    expect((blockedResp.result as { isError?: boolean }).isError).toBe(true)

    // 6. search_repo_code finds matches across ALL registered repos
    const grepResp = await rpc(
      handler,
      "tools/call",
      { name: "search_repo_code", arguments: { query: "/api/v1/invoices" } },
      7,
    )
    const grepJson = JSON.parse(
      ((grepResp.result as { content: Array<{ text: string }> }).content[0] as { text: string }).text,
    )
    expect(grepJson.reposSearched).toBe(2)
    expect(grepJson.totalMatches).toBe(2)

    // 7. search_workspace resolves sibling repo name and compacts empty groups
    const wsResp = await rpc(
      handler,
      "tools/call",
      { name: "search_workspace", arguments: { query: "Invoice", repo: "billing-web", scope: "issues" } },
      8,
    )
    const wsJson = JSON.parse(
      ((wsResp.result as { content: Array<{ text: string }> }).content[0] as { text: string }).text,
    )
    expect(searchCalls[0]).toEqual({ q: "Invoice", repoId: "repo-web", scope: "issues" })
    expect(Object.keys(wsJson.groups)).toEqual(["issues"])
    expect(wsJson.groups.issues.total).toBe(1)

    // 8. MCP Resources: spark://repos and spark://repos/{repo}/overview
    const resListResp = await rpc(handler, "resources/list", {}, 9)
    const resources = (resListResp.result as { resources: Array<{ uri: string }> }).resources
    expect(resources.some((r) => r.uri === "spark://repos")).toBe(true)
    expect(resources.some((r) => r.uri === "spark://repos/repo-web/overview")).toBe(true)

    const readCatalogRes = await rpc(handler, "resources/read", { uri: "spark://repos" }, 10)
    const catalogText = (readCatalogRes.result as { contents: Array<{ text: string }> }).contents[0]?.text ?? ""
    expect(JSON.parse(catalogText).total).toBe(2)

    const readOverviewRes = await rpc(handler, "resources/read", { uri: "spark://repos/repo-web/overview" }, 11)
    const overviewResText = (readOverviewRes.result as { contents: Array<{ text: string }> }).contents[0]?.text ?? ""
    expect(JSON.parse(overviewResText).name).toBe("acme/billing-web")
  })
})
