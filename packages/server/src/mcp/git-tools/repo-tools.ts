import { type McpServer, ResourceTemplate } from "@modelcontextprotocol/server"
import { and, count, eq } from "drizzle-orm"
import { z } from "zod"
import { db } from "../../db/index"
import { issues, pullRequests, workspaces } from "../../db/schema"
import { parseGitUrl } from "../../lib/git-url"
import { buildRepoCatalog, extractRepoOverview, type RepoCatalogEntry, type RepoRecord } from "../../lib/repo-discovery"
import { listRepoFiles, readRepoFile, searchRepoCode } from "../../lib/repo-fs"
import { runGlobalSearch } from "../../lib/search-service"
import { errorResult, listAllRepoRecords, resolveRepoRecord, textResult } from "./helpers"

// ---------------------------------------------------------------------------
// Dependency injection hook (defaults to live DB; overridable in unit tests)
// ---------------------------------------------------------------------------

export interface RepoToolDeps {
  listRepos: () => Promise<RepoRecord[]>
  getActivityCounts: (repoId: string) => Promise<{
    openIssuesCount: number
    openPrsCount: number
    activeWorkspacesCount: number
  }>
  globalSearch: typeof runGlobalSearch
}

async function defaultGetActivityCounts(repoId: string) {
  const [issueRows, prRows, wsRows] = await Promise.all([
    db
      .select({ total: count() })
      .from(issues)
      .where(and(eq(issues.repoId, repoId), eq(issues.state, "open"))),
    db
      .select({ total: count() })
      .from(pullRequests)
      .where(and(eq(pullRequests.repoId, repoId), eq(pullRequests.state, "open"))),
    db
      .select({ total: count() })
      .from(workspaces)
      .where(and(eq(workspaces.repoId, repoId), eq(workspaces.status, "active"))),
  ])
  return {
    openIssuesCount: Number(issueRows[0]?.total ?? 0),
    openPrsCount: Number(prRows[0]?.total ?? 0),
    activeWorkspacesCount: Number(wsRows[0]?.total ?? 0),
  }
}

const DEFAULT_DEPS: RepoToolDeps = {
  listRepos: listAllRepoRecords,
  getActivityCounts: defaultGetActivityCounts,
  globalSearch: runGlobalSearch,
}

async function buildRepoOverviewPayload(target: RepoRecord, currentRepoId: string, deps: RepoToolDeps) {
  const remote = parseGitUrl(target.gitUrl)
  const overview = extractRepoOverview(target.localPath)
  const activity = await deps.getActivityCounts(target.id).catch(() => ({
    openIssuesCount: 0,
    openPrsCount: 0,
    activeWorkspacesCount: 0,
  }))

  return {
    id: target.id,
    name: target.name,
    isCurrent: target.id === currentRepoId,
    localPath: target.localPath,
    gitUrl: target.gitUrl,
    host: remote?.host ?? null,
    owner: remote?.owner ?? null,
    repo: remote?.repo ?? null,
    status: target.status,
    runtimeType: target.runtimeType,
    exists: overview.exists,
    branch: overview.branch,
    techStack: overview.techStack,
    summary: overview.summary,
    topLevelEntries: overview.topLevelEntries,
    packages: overview.packages,
    recentCommits: overview.recentCommits,
    hasReadme: overview.hasReadme,
    readmeFile: overview.readmeFile,
    readmeExcerpt: overview.readmeExcerpt,
    hasAgentsMd: overview.hasAgentsMd,
    agentsMdFile: overview.agentsMdFile,
    agentsMdExcerpt: overview.agentsMdExcerpt,
    ...activity,
  }
}

export async function loadRepoCatalog(
  currentRepoId: string,
  deps: Pick<RepoToolDeps, "listRepos"> = DEFAULT_DEPS,
): Promise<RepoCatalogEntry[]> {
  const records = await deps.listRepos()
  return buildRepoCatalog(records, currentRepoId)
}

// ---------------------------------------------------------------------------
// Registration — Cross-repo Discovery, Read-only Inspection & Resources
// ---------------------------------------------------------------------------

export function registerRepoTools(
  server: McpServer,
  currentRepoId: string,
  _sessionId?: string,
  deps: RepoToolDeps = DEFAULT_DEPS,
): void {
  // ── MCP Resource: spark://repos ──────────────────────────────────────────
  server.registerResource(
    "repos_catalog",
    "spark://repos",
    {
      title: "Fourth Spark Registered Repositories",
      description:
        "Catalog of all repositories registered in Fourth Spark, with local paths, Git URLs, branches, tech stacks, and auto-extracted summaries.",
      mimeType: "application/json",
    },
    async (uri) => {
      const catalog = await loadRepoCatalog(currentRepoId, deps)
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify({ currentRepoId, total: catalog.length, repos: catalog }, null, 2),
          },
        ],
      }
    },
  )

  // ── MCP Resource Template: spark://repos/{repo}/overview ─────────────────
  server.registerResource(
    "repo_overview",
    new ResourceTemplate("spark://repos/{repo}/overview", {
      list: async () => {
        const catalog = await loadRepoCatalog(currentRepoId, deps)
        return {
          resources: catalog.map((r) => ({
            uri: `spark://repos/${encodeURIComponent(r.id)}/overview`,
            name: r.isCurrent ? `${r.name} (current)` : r.name,
            title: `${r.name} — Repository Overview`,
            description: r.summary ? `${r.summary} (${r.localPath})` : r.localPath,
            mimeType: "application/json",
          })),
        }
      },
    }),
    {
      title: "Repository Overview",
      description:
        "Detailed profile of a registered repository: tech stack, directory layout, README/AGENTS.md excerpts, recent commits, and open issue/PR counts.",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      const rawRepo = Array.isArray(variables.repo) ? variables.repo[0] : variables.repo
      const decoded = rawRepo ? decodeURIComponent(rawRepo) : undefined
      const records = await deps.listRepos()
      const target = await resolveRepoRecord(decoded, currentRepoId, records)
      const payload = await buildRepoOverviewPayload(target, currentRepoId, deps)
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(payload, null, 2),
          },
        ],
      }
    },
  )

  // ── list_repos ───────────────────────────────────────────────────────────
  server.registerTool(
    "list_repos",
    {
      description:
        "List all repositories registered in Fourth Spark with their local paths, git URLs, active branches, detected tech stacks, and auto-extracted summaries. Use this to discover sibling projects and locate other repositories in the system without asking the user.",
      inputSchema: z.object({}),
    },
    async () => {
      try {
        const catalog = await loadRepoCatalog(currentRepoId, deps)
        return textResult({
          currentRepoId,
          total: catalog.length,
          repos: catalog,
        })
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err))
      }
    },
  )

  // ── get_repo_overview ────────────────────────────────────────────────────
  server.registerTool(
    "get_repo_overview",
    {
      description:
        "Get a comprehensive overview of any registered repository: git info, local path, current branch, detected tech stack, top-level directory layout, monorepo subpackages, recent commits, README/AGENTS.md excerpts, and open issue/PR counts. Defaults to the current repository if 'repo' is omitted.",
      inputSchema: z.object({
        repo: z
          .string()
          .optional()
          .describe("Target repository ID, full name, owner/repo, or short name (defaults to current repository)"),
      }),
    },
    async ({ repo }) => {
      try {
        const records = await deps.listRepos()
        const target = await resolveRepoRecord(repo, currentRepoId, records)
        const payload = await buildRepoOverviewPayload(target, currentRepoId, deps)
        return textResult(payload)
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err))
      }
    },
  )

  // ── list_repo_files ──────────────────────────────────────────────────────
  server.registerTool(
    "list_repo_files",
    {
      description:
        "Browse directories or filter file paths inside any registered repository (read-only). Use this to explore sibling repositories even when your runtime is sandboxed to the current workspace.",
      inputSchema: z.object({
        repo: z
          .string()
          .optional()
          .describe("Target repository ID or name (defaults to current repository; call list_repos to discover)"),
        path: z.string().optional().describe("Optional relative subdirectory path within the repository"),
        query: z
          .string()
          .optional()
          .describe("Optional case-insensitive path substring filter (searches tracked files across the repo)"),
        max_depth: z
          .number()
          .int()
          .min(1)
          .max(5)
          .optional()
          .describe("Max directory depth when browsing without 'query' (default 2, max 5)"),
        limit: z.number().int().min(1).max(500).optional().describe("Max entries to return (default 100, max 500)"),
      }),
    },
    async ({ repo, path, query, max_depth, limit }) => {
      try {
        const records = await deps.listRepos()
        const target = await resolveRepoRecord(repo, currentRepoId, records)
        const result = listRepoFiles(target.localPath, {
          path,
          query,
          maxDepth: max_depth,
          limit,
        })
        return textResult({
          repoId: target.id,
          repoName: target.name,
          localPath: target.localPath,
          ...result,
        })
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err))
      }
    },
  )

  // ── read_repo_file ───────────────────────────────────────────────────────
  server.registerTool(
    "read_repo_file",
    {
      description:
        "Read a text file from any registered repository (read-only, paginated by lines, with path-traversal and sensitive-file protection). Use this to inspect API contracts, schemas, docs, AGENTS.md, or source code in sibling repositories.",
      inputSchema: z.object({
        repo: z
          .string()
          .optional()
          .describe("Target repository ID or name (defaults to current repository; call list_repos to discover)"),
        path: z.string().min(1).describe("Relative file path inside the repository (e.g. 'README.md', 'src/index.ts')"),
        start_line: z.number().int().positive().optional().describe("1-based start line number (default 1)"),
        max_lines: z
          .number()
          .int()
          .min(1)
          .max(500)
          .optional()
          .describe("Max lines to return per call (default 250, max 500)"),
      }),
    },
    async ({ repo, path, start_line, max_lines }) => {
      try {
        const records = await deps.listRepos()
        const target = await resolveRepoRecord(repo, currentRepoId, records)
        const result = readRepoFile(target.localPath, path, {
          startLine: start_line,
          maxLines: max_lines,
        })
        return textResult({
          repoId: target.id,
          repoName: target.name,
          ...result,
        })
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err))
      }
    },
  )

  // ── search_repo_code ─────────────────────────────────────────────────────
  server.registerTool(
    "search_repo_code",
    {
      description:
        "Search source code content (via git grep) inside a specific registered repository or across ALL registered repositories when 'repo' is omitted. Respects .gitignore and skips binary and sensitive files.",
      inputSchema: z.object({
        query: z.string().min(1).describe("Text or regex pattern to search for in code"),
        repo: z
          .string()
          .optional()
          .describe("Optional repository ID or name to restrict search; omit to search across ALL registered repos"),
        file_glob: z.string().optional().describe("Optional git pathspec filter (e.g. '*.ts', 'packages/server/**')"),
        regex: z
          .boolean()
          .optional()
          .describe("Treat 'query' as an extended regular expression instead of fixed string (default false)"),
        case_sensitive: z.boolean().optional().describe("Case-sensitive match (default false)"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .describe("Max total matches to return (default 50, max 200)"),
      }),
    },
    async ({ query, repo, file_glob, regex, case_sensitive, limit }) => {
      try {
        const records = await deps.listRepos()
        const targets = repo ? [await resolveRepoRecord(repo, currentRepoId, records)] : records
        const result = searchRepoCode(targets, query, {
          fileGlob: file_glob,
          regex,
          caseSensitive: case_sensitive,
          limit,
        })
        return textResult(result)
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err))
      }
    },
  )

  // ── search_workspace ─────────────────────────────────────────────────────
  server.registerTool(
    "search_workspace",
    {
      description:
        "Search across Fourth Spark workspace entities (issues, pull requests, sessions, messages, file paths, scheduled tasks, memories, prompt fragments) in one repository or across ALL registered repositories.",
      inputSchema: z.object({
        query: z.string().min(1).describe("Search keywords (supports issue/PR numbers like '#42')"),
        scope: z
          .string()
          .optional()
          .describe(
            "Comma-separated categories to search: 'all' (default), or any of 'issues', 'pulls', 'sessions', 'messages', 'files', 'schedules', 'memories', 'fragments'",
          ),
        repo: z
          .string()
          .optional()
          .describe("Optional repository ID or name to restrict search; omit to search across ALL registered repos"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("Max items per category (default 8 for 'all', 20 for specific scopes, max 50)"),
      }),
    },
    async ({ query, scope, repo, limit }) => {
      try {
        let targetRepoId: string | undefined
        if (repo?.trim()) {
          const records = await deps.listRepos()
          const target = await resolveRepoRecord(repo, currentRepoId, records)
          targetRepoId = target.id
        }
        const res = await deps.globalSearch({ q: query, scope, repoId: targetRepoId, limit })
        // Keep only non-empty groups so the response stays concise for LLMs
        const nonEmptyGroups: Record<string, unknown> = {}
        for (const [key, group] of Object.entries(res.groups)) {
          if (group.total > 0 || group.items.length > 0) {
            nonEmptyGroups[key] = group
          }
        }
        return textResult({
          query: res.query,
          tookMs: res.tookMs,
          repoFilter: targetRepoId ?? null,
          groups: nonEmptyGroups,
        })
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err))
      }
    },
  )
}
