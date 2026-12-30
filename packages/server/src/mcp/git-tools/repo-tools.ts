import { type McpServer, ResourceTemplate } from "@modelcontextprotocol/server"
import { and, count, eq } from "drizzle-orm"
import { z } from "zod"
import { db } from "../../db/index"
import { issues, pullRequests, workspaces } from "../../db/schema"
import { parseGitUrl } from "../../lib/git-url"
import { getLocalPeerIdentity } from "../../lib/peers/identity"
import { type PeerRow, peerManager } from "../../lib/peers/peer-manager"
import { qualifyId } from "../../lib/peers/types"
import { buildRepoCatalog, extractRepoOverview, type RepoCatalogEntry, type RepoRecord } from "../../lib/repo-discovery"
import { listRepoFiles, readRepoFile, type SearchRepoCodeResult, searchRepoCode } from "../../lib/repo-fs"
import { runGlobalSearch } from "../../lib/search-service"
import {
  errorResult,
  listAllRepoRecords,
  type RemotePeerRepoRecord,
  type ResolvedInspectionTarget,
  resolveInspectionTarget,
  resolveRepoRecord,
  textResult,
} from "./helpers"

// ---------------------------------------------------------------------------
// Dependency injection hook (defaults to live DB; overridable in unit tests)
// ---------------------------------------------------------------------------

export interface PeerReadProxyDeps {
  getLocalPeerMeta?: () => Promise<{ peerId: string; peerName: string } | null>
  listRemoteRepos: () => Promise<RemotePeerRepoRecord[]>
  resolvePeer: (peerId: string) => Promise<{ peer: PeerRow; online: boolean } | null>
  fetchPeerJson: <T>(
    peer: PeerRow,
    path: string,
    init?: RequestInit & { timeoutMs?: number },
  ) => Promise<{ ok: true; data: T; status: number } | { ok: false; error: string; status?: number }>
}

export interface RepoToolDeps {
  listRepos: () => Promise<RepoRecord[]>
  getActivityCounts?: (repoId: string) => Promise<{
    openIssuesCount: number
    openPrsCount: number
    activeWorkspacesCount: number
  }>
  globalSearch?: typeof runGlobalSearch
  peerProxy?: PeerReadProxyDeps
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

const REMOTE_INSPECT_TIMEOUT_MS = 15_000

const DEFAULT_PEER_PROXY_DEPS: PeerReadProxyDeps = {
  getLocalPeerMeta: async () => {
    try {
      const self = await getLocalPeerIdentity()
      return { peerId: self.peerId, peerName: self.peerName }
    } catch {
      return null
    }
  },
  listRemoteRepos: async () => {
    const batches = await peerManager.fanOutToPeers("all", async (peer) => {
      const res = await peerManager.fetchPeerJson<Array<Record<string, unknown>>>(peer, "/api/repos")
      if (!res.ok || !Array.isArray(res.data)) return null
      return res.data
        .map((r): RemotePeerRepoRecord | null => {
          const innerId = String(r.remoteRepoId ?? r.id ?? "").trim()
          if (!innerId) return null
          const qualifiedRepoId = qualifyId(peer.id, innerId)
          return {
            id: qualifiedRepoId,
            qualifiedRepoId,
            remoteRepoId: innerId,
            peerId: peer.id,
            peerName: peer.name,
            name: String(r.name ?? innerId),
            gitUrl: String(r.gitUrl ?? ""),
            localPath: String(r.localPath ?? ""),
            branch: typeof r.branch === "string" ? r.branch : null,
            status: String(r.status ?? "inactive"),
            runtimeType: typeof r.runtimeType === "string" ? r.runtimeType : null,
          }
        })
        .filter((item): item is RemotePeerRepoRecord => item !== null)
    })
    return batches.flatMap((b) => b.result)
  },
  resolvePeer: async (peerId) => {
    const peer = await peerManager.getPeerRow(peerId)
    if (!peer) return null
    const info = peerManager.toPeerInfo(peer)
    return {
      peer,
      online: peer.enabled === 1 && info.status === "online",
    }
  },
  fetchPeerJson: (peer, path, init) =>
    peerManager.fetchPeerJson(peer, path, {
      timeoutMs: REMOTE_INSPECT_TIMEOUT_MS,
      ...init,
    }),
}

const NOOP_PEER_PROXY_DEPS: PeerReadProxyDeps = {
  getLocalPeerMeta: async () => null,
  listRemoteRepos: async () => [],
  resolvePeer: async () => null,
  fetchPeerJson: async () => ({ ok: false, error: "Peer proxy not configured" }),
}

const DEFAULT_DEPS: RepoToolDeps = {
  listRepos: listAllRepoRecords,
  getActivityCounts: defaultGetActivityCounts,
  globalSearch: runGlobalSearch,
  peerProxy: DEFAULT_PEER_PROXY_DEPS,
}

function getPeerProxy(deps: RepoToolDeps): PeerReadProxyDeps {
  if (deps.peerProxy) return deps.peerProxy
  return deps === DEFAULT_DEPS ? DEFAULT_PEER_PROXY_DEPS : NOOP_PEER_PROXY_DEPS
}

function extractRemoteErrorMessage(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return "Remote request failed"
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as { error?: unknown }
      if (typeof parsed.error === "string" && parsed.error.trim()) {
        return parsed.error.trim()
      }
    } catch {
      // fall through to raw string
    }
  }
  return trimmed
}

function formatOfflinePeerFallbackError(params: {
  peerId: string
  peerName: string | null
  repoRef: string
  reason: string
}): string {
  const nodeLabel = params.peerName ? `"${params.peerName}" (${params.peerId})` : `(${params.peerId})`
  return `目标 Peer 节点 ${nodeLabel} ${params.reason}，无法实时读取仓库 "${params.repoRef}"。可调用 get_repo_profile(repo="${params.repoRef}") 读取已同步的持久化仓库画像。`
}

async function fetchRemotePeerInspect<T>(
  target: Extract<ResolvedInspectionTarget, { kind: "remote" }>,
  path: string,
  peerProxy: PeerReadProxyDeps,
): Promise<{ data: T; peerName: string }> {
  const resolved = await peerProxy.resolvePeer(target.peerId)
  if (!resolved) {
    throw new Error(
      formatOfflinePeerFallbackError({
        peerId: target.peerId,
        peerName: target.peerName,
        repoRef: target.qualifiedRepoId,
        reason: "未找到或已断开配对",
      }),
    )
  }

  const peerName = resolved.peer.name || target.peerName || target.peerId
  if (!resolved.online) {
    throw new Error(
      formatOfflinePeerFallbackError({
        peerId: target.peerId,
        peerName,
        repoRef: target.qualifiedRepoId,
        reason: "当前离线",
      }),
    )
  }

  const res = await peerProxy.fetchPeerJson<T>(resolved.peer, path, {
    method: "GET",
    timeoutMs: REMOTE_INSPECT_TIMEOUT_MS,
  })
  if (!res.ok) {
    const detail = extractRemoteErrorMessage(res.error)
    // Preserve clear 4xx repo-fs/validation errors (e.g. .env access denied, path traversal, file not found)
    if (res.status && res.status >= 400 && res.status < 500 && res.status !== 401 && res.status !== 408) {
      if (res.status === 404 && detail === "Repo not found") {
        throw new Error(
          `远端节点 "${peerName}" 上未找到仓库 "${target.innerRepoId}"。可调用 list_repos 刷新集群仓库列表，或调用 get_repo_profile(repo="${target.qualifiedRepoId}") 查看已同步画像。`,
        )
      }
      throw new Error(detail)
    }
    throw new Error(
      formatOfflinePeerFallbackError({
        peerId: target.peerId,
        peerName,
        repoRef: target.qualifiedRepoId,
        reason: `请求失败（${detail}）`,
      }),
    )
  }

  return { data: res.data, peerName }
}

async function resolveLocalOrRemoteTarget(
  repo: string | undefined,
  currentRepoId: string,
  deps: RepoToolDeps,
): Promise<{ target: ResolvedInspectionTarget; peerProxy: PeerReadProxyDeps }> {
  const peerProxy = getPeerProxy(deps)
  const localRecords = await deps.listRepos()
  const remoteRepos = await peerProxy.listRemoteRepos().catch(() => [] as RemotePeerRepoRecord[])
  const target = resolveInspectionTarget(repo, currentRepoId, localRecords, remoteRepos)
  return { target, peerProxy }
}

async function buildRepoOverviewPayload(target: RepoRecord, currentRepoId: string, deps: RepoToolDeps) {
  const remote = parseGitUrl(target.gitUrl)
  const overview = extractRepoOverview(target.localPath)
  const getActivityCounts =
    deps.getActivityCounts ?? (async () => ({ openIssuesCount: 0, openPrsCount: 0, activeWorkspacesCount: 0 }))
  const activity = await getActivityCounts(target.id).catch(() => ({
    openIssuesCount: 0,
    openPrsCount: 0,
    activeWorkspacesCount: 0,
  }))

  return {
    id: target.id,
    name: target.name,
    isCurrent: target.id === currentRepoId,
    isRemote: false,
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

async function buildResolvedOverviewPayload(
  target: ResolvedInspectionTarget,
  currentRepoId: string,
  deps: RepoToolDeps,
  peerProxy: PeerReadProxyDeps,
) {
  if (target.kind === "local") {
    return buildRepoOverviewPayload(target.repo, currentRepoId, deps)
  }

  const { data, peerName } = await fetchRemotePeerInspect<Record<string, unknown>>(
    target,
    `/api/repos/${encodeURIComponent(target.innerRepoId)}/overview`,
    peerProxy,
  )

  return {
    ...data,
    id: target.qualifiedRepoId,
    qualifiedRepoId: target.qualifiedRepoId,
    remoteRepoId: target.innerRepoId,
    isCurrent: target.qualifiedRepoId === currentRepoId,
    isRemote: true,
    peerId: target.peerId,
    peerName,
  }
}

export async function loadRepoCatalog(
  currentRepoId: string,
  deps: Pick<RepoToolDeps, "listRepos"> = DEFAULT_DEPS,
): Promise<RepoCatalogEntry[]> {
  const records = await deps.listRepos()
  return buildRepoCatalog(records, currentRepoId)
}

async function loadClusterRepoCatalog(currentRepoId: string, deps: RepoToolDeps) {
  const peerProxy = getPeerProxy(deps)
  const [localCatalog, remoteRepos, localMeta] = await Promise.all([
    loadRepoCatalog(currentRepoId, deps),
    peerProxy.listRemoteRepos().catch(() => [] as RemotePeerRepoRecord[]),
    peerProxy.getLocalPeerMeta ? peerProxy.getLocalPeerMeta().catch(() => null) : Promise.resolve(null),
  ])

  const localEntries = localCatalog.map((entry) => ({
    ...entry,
    isRemote: false,
    peerId: localMeta?.peerId ?? null,
    peerName: localMeta?.peerName ?? null,
    qualifiedRepoId: entry.id,
  }))

  const remoteEntries = remoteRepos.map((r) => {
    const remote = parseGitUrl(r.gitUrl)
    return {
      id: r.qualifiedRepoId,
      qualifiedRepoId: r.qualifiedRepoId,
      remoteRepoId: r.remoteRepoId,
      name: r.name,
      isCurrent: r.qualifiedRepoId === currentRepoId,
      isRemote: true,
      peerId: r.peerId,
      peerName: r.peerName,
      localPath: r.localPath,
      gitUrl: r.gitUrl,
      host: remote?.host ?? null,
      owner: remote?.owner ?? null,
      repo: remote?.repo ?? null,
      branch: r.branch ?? null,
      status: r.status,
      runtimeType: r.runtimeType,
      techStack: [] as string[],
      summary: null as string | null,
      hasReadme: false,
      hasAgentsMd: false,
    }
  })

  return {
    localCount: localEntries.length,
    remoteCount: remoteEntries.length,
    repos: [...localEntries, ...remoteEntries],
  }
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
        "Catalog of all repositories registered in Fourth Spark (local and online peers), with paths, Git URLs, branches, tech stacks, and summaries.",
      mimeType: "application/json",
    },
    async (uri) => {
      const cluster = await loadClusterRepoCatalog(currentRepoId, deps)
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(
              {
                currentRepoId,
                total: cluster.repos.length,
                localCount: cluster.localCount,
                remoteCount: cluster.remoteCount,
                repos: cluster.repos,
              },
              null,
              2,
            ),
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
        "Detailed profile of a registered repository (local or remote peer): tech stack, directory layout, README/AGENTS.md excerpts, recent commits, and open issue/PR counts.",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      const rawRepo = Array.isArray(variables.repo) ? variables.repo[0] : variables.repo
      const decoded = rawRepo ? decodeURIComponent(rawRepo) : undefined
      const { target, peerProxy } = await resolveLocalOrRemoteTarget(decoded, currentRepoId, deps)
      const payload = await buildResolvedOverviewPayload(target, currentRepoId, deps, peerProxy)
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
        "List all repositories registered in Fourth Spark across this local machine and all online Peer nodes, including peer metadata (isRemote, peerId, peerName, qualifiedRepoId), paths, git URLs, branches, tech stacks, and summaries.",
      inputSchema: z.object({}),
    },
    async () => {
      try {
        const cluster = await loadClusterRepoCatalog(currentRepoId, deps)
        return textResult({
          currentRepoId,
          total: cluster.repos.length,
          localCount: cluster.localCount,
          remoteCount: cluster.remoteCount,
          repos: cluster.repos,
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
        "Get a comprehensive overview of any registered repository (local or remote peer via peer~<peerId>~<repoId> or unique name): git info, local path, current branch, detected tech stack, top-level directory layout, monorepo subpackages, recent commits, README/AGENTS.md excerpts, and open issue/PR counts. Defaults to the current repository if 'repo' is omitted.",
      inputSchema: z.object({
        repo: z
          .string()
          .optional()
          .describe(
            "Target repository ID, peer-qualified ID (peer~<peerId>~<repoId>), full name, owner/repo, or short name (defaults to current repository)",
          ),
      }),
    },
    async ({ repo }) => {
      try {
        const { target, peerProxy } = await resolveLocalOrRemoteTarget(repo, currentRepoId, deps)
        const payload = await buildResolvedOverviewPayload(target, currentRepoId, deps, peerProxy)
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
        "Browse directories or filter file paths inside any registered repository (read-only; supports local repos and online remote peer repos via peer~<peerId>~<repoId> or unique name).",
      inputSchema: z.object({
        repo: z
          .string()
          .optional()
          .describe(
            "Target repository ID, peer-qualified ID (peer~<peerId>~<repoId>), or name (defaults to current repository; call list_repos to discover)",
          ),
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
        const { target, peerProxy } = await resolveLocalOrRemoteTarget(repo, currentRepoId, deps)
        if (target.kind === "remote") {
          const qs = new URLSearchParams()
          if (path !== undefined) qs.set("path", path)
          if (query !== undefined) qs.set("query", query)
          if (max_depth !== undefined) qs.set("maxDepth", String(max_depth))
          if (limit !== undefined) qs.set("limit", String(limit))
          const suffix = qs.toString() ? `?${qs.toString()}` : ""
          const { data, peerName } = await fetchRemotePeerInspect<Record<string, unknown>>(
            target,
            `/api/repos/${encodeURIComponent(target.innerRepoId)}/inspect/files${suffix}`,
            peerProxy,
          )
          return textResult({
            ...data,
            repoId: target.qualifiedRepoId,
            qualifiedRepoId: target.qualifiedRepoId,
            remoteRepoId: target.innerRepoId,
            isRemote: true,
            peerId: target.peerId,
            peerName,
          })
        }

        const result = listRepoFiles(target.repo.localPath, {
          path,
          query,
          maxDepth: max_depth,
          limit,
        })
        return textResult({
          repoId: target.repo.id,
          repoName: target.repo.name,
          localPath: target.repo.localPath,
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
        "Read a text file from any registered repository (read-only, paginated by lines, with path-traversal and sensitive-file protection; supports local repos and online remote peer repos via peer~<peerId>~<repoId> or unique name).",
      inputSchema: z.object({
        repo: z
          .string()
          .optional()
          .describe(
            "Target repository ID, peer-qualified ID (peer~<peerId>~<repoId>), or name (defaults to current repository; call list_repos to discover)",
          ),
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
        const { target, peerProxy } = await resolveLocalOrRemoteTarget(repo, currentRepoId, deps)
        if (target.kind === "remote") {
          const qs = new URLSearchParams()
          qs.set("path", path)
          if (start_line !== undefined) qs.set("startLine", String(start_line))
          if (max_lines !== undefined) qs.set("maxLines", String(max_lines))
          const { data, peerName } = await fetchRemotePeerInspect<Record<string, unknown>>(
            target,
            `/api/repos/${encodeURIComponent(target.innerRepoId)}/inspect/read?${qs.toString()}`,
            peerProxy,
          )
          return textResult({
            ...data,
            repoId: target.qualifiedRepoId,
            qualifiedRepoId: target.qualifiedRepoId,
            remoteRepoId: target.innerRepoId,
            isRemote: true,
            peerId: target.peerId,
            peerName,
          })
        }

        const result = readRepoFile(target.repo.localPath, path, {
          startLine: start_line,
          maxLines: max_lines,
        })
        return textResult({
          repoId: target.repo.id,
          repoName: target.repo.name,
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
        "Search source code content (via git grep) inside a specific registered repository (local or remote peer via peer~<peerId>~<repoId> or unique name) or across ALL local registered repositories when 'repo' is omitted. Respects .gitignore and skips binary and sensitive files.",
      inputSchema: z.object({
        query: z.string().min(1).describe("Text or regex pattern to search for in code"),
        repo: z
          .string()
          .optional()
          .describe(
            "Optional repository ID, peer-qualified ID (peer~<peerId>~<repoId>), or name to restrict search; omit to search across ALL local registered repos",
          ),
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
        if (repo?.trim()) {
          const { target, peerProxy } = await resolveLocalOrRemoteTarget(repo, currentRepoId, deps)
          if (target.kind === "remote") {
            const qs = new URLSearchParams()
            qs.set("query", query)
            if (file_glob !== undefined) qs.set("fileGlob", file_glob)
            if (regex !== undefined) qs.set("regex", String(regex))
            if (case_sensitive !== undefined) qs.set("caseSensitive", String(case_sensitive))
            if (limit !== undefined) qs.set("limit", String(limit))
            const { data, peerName } = await fetchRemotePeerInspect<SearchRepoCodeResult>(
              target,
              `/api/repos/${encodeURIComponent(target.innerRepoId)}/inspect/search?${qs.toString()}`,
              peerProxy,
            )
            return textResult({
              ...data,
              isRemote: true,
              peerId: target.peerId,
              peerName,
              qualifiedRepoId: target.qualifiedRepoId,
              matches: Array.isArray(data.matches)
                ? data.matches.map((m) => ({
                    ...m,
                    repoId: target.qualifiedRepoId,
                  }))
                : [],
            })
          }

          const result = searchRepoCode([target.repo], query, {
            fileGlob: file_glob,
            regex,
            caseSensitive: case_sensitive,
            limit,
          })
          return textResult(result)
        }

        const records = await deps.listRepos()
        const result = searchRepoCode(records, query, {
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
        const globalSearch = deps.globalSearch ?? runGlobalSearch
        const res = await globalSearch({ q: query, scope, repoId: targetRepoId, limit })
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
