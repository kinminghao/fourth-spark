import { existsSync, mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { basename, join, resolve } from "node:path"
import { and, count, eq } from "drizzle-orm"
import { Hono } from "hono"
import { z } from "zod"
import { capabilitiesFor } from "../core/runtime-capabilities"
import { runtimeDiscovery } from "../core/runtime-discovery"
import { db } from "../db/index"
import { issues, pullRequests, repos, workspaces } from "../db/schema"
import {
  classifyGitError,
  cleanupStaleLock,
  isValidGitBranchName,
  pruneRemoteRefs,
  runGit,
  runGitWithRetry,
  withRepoLock,
} from "../lib/git-runner"
import { normalizeGitUrl, parseGitUrl } from "../lib/git-url"
import { getLocalPeerIdentity } from "../lib/peers/identity"
import { extractPeerScopeParam, isPeerForwardedRequest, peerManager } from "../lib/peers/peer-manager"
import { qualifyId } from "../lib/peers/types"
import { runtimeManager } from "../lib/process-manager"
import { extractRepoOverview, type RepoRecord } from "../lib/repo-discovery"
import { listRepoFiles, readRepoFile, searchRepoCode } from "../lib/repo-fs"
import { parseBody } from "../lib/validation"

const ResolveRepoBody = z.object({
  localPath: z.string().min(1),
})
const CloneRepoBody = z.object({
  gitUrl: z.string().min(1),
  targetDir: z.string().optional(),
})
const CreateRepoBody = z.object({
  name: z.string().min(1),
  gitUrl: z.string().min(1),
  localPath: z.string().min(1),
  runtimeType: z.string().optional(),
})
const CheckoutBody = z.object({
  branch: z.string().min(1),
})
const UpdateRuntimeBody = z.object({
  runtimeType: z.string().min(1),
})
const UpdateWorktreeBody = z.object({
  enabled: z.boolean(),
})

export const repoRoutes = new Hono()

function getBranch(localPath: string): string | null {
  const result = runGit(["rev-parse", "--abbrev-ref", "HEAD"], localPath, { timeout: 5_000 })
  return result.ok ? result.stdout || null : null
}

// POST /api/repos/resolve — read .git directory to extract repo name and remote URL.
repoRoutes.post("/resolve", async (c) => {
  const [body, err] = await parseBody(c, ResolveRepoBody)
  if (err) return err

  const localPath = body.localPath.replace(/\/+$/, "")

  if (!existsSync(localPath)) {
    return c.json({ error: "路径不存在" }, 400)
  }

  if (!existsSync(`${localPath}/.git`)) {
    return c.json({ error: "该目录不是 Git 仓库" }, 400)
  }

  const name = basename(localPath)

  let gitUrl = ""
  const result = runGit(["config", "--get", "remote.origin.url"], localPath, { timeout: 5_000 })
  if (result.ok) gitUrl = normalizeGitUrl(result.stdout)

  return c.json({ name, gitUrl, localPath })
})

// POST /api/repos/clone — clone a git repo to a local directory.
repoRoutes.post("/clone", async (c) => {
  const [body, err] = await parseBody(c, CloneRepoBody)
  if (err) return err

  const gitUrl = body.gitUrl.trim()

  const parsed = parseGitUrl(gitUrl)
  const repoName = parsed?.repo ?? (basename(gitUrl).replace(/\.git$/, "") || "repo")

  const defaultBase = join(homedir(), ".fourth-spark", "repos")
  const targetDir = body.targetDir?.trim() ? resolve(body.targetDir.trim()) : join(defaultBase, repoName)

  if (body.targetDir?.includes("..")) {
    return c.json({ error: "目标路径不允许包含 '..'" }, 400)
  }

  if (existsSync(targetDir)) {
    return c.json({ error: `目标目录已存在: ${targetDir}` }, 409)
  }

  const parentDir = resolve(targetDir, "..")
  try {
    mkdirSync(parentDir, { recursive: true })
  } catch {
    return c.json({ error: `无法创建父目录: ${parentDir}` }, 500)
  }

  const result = await runGitWithRetry(["clone", "--", gitUrl, targetDir], parentDir, { timeout: 300_000 })

  if (!result.ok) {
    const errorInfo = classifyGitError(result.stdout, result.stderr)
    return c.json({ error: errorInfo.message, code: errorInfo.code }, 500)
  }

  let clonedGitUrl = normalizeGitUrl(gitUrl)
  const remoteResult = runGit(["config", "--get", "remote.origin.url"], targetDir, { timeout: 5_000 })
  if (remoteResult.ok && remoteResult.stdout) clonedGitUrl = normalizeGitUrl(remoteResult.stdout)

  return c.json({ localPath: targetDir, name: repoName, gitUrl: clonedGitUrl })
})

// POST /api/repos — register a new repo and start its runtime.
repoRoutes.post("/", async (c) => {
  const [body, err] = await parseBody(c, CreateRepoBody)
  if (err) return err

  if (!existsSync(body.localPath)) {
    return c.json({ error: `Local path does not exist: ${body.localPath}` }, 400)
  }

  const catalog = await runtimeDiscovery.getCatalog()
  const runtimeType = body.runtimeType ?? catalog.defaultRuntime ?? "opencode"
  const requestedRuntime = catalog.runtimes.find((r) => r.id === runtimeType)
  if (body.runtimeType && requestedRuntime && !requestedRuntime.available) {
    return c.json(
      {
        error: requestedRuntime.installed
          ? `${requestedRuntime.name} 当前已停用或版本不满足要求，请先在「系统设置 → 执行引擎」中启用`
          : `${requestedRuntime.name} 尚未安装，请先安装后在「系统设置 → 执行引擎」中重新检测`,
      },
      400,
    )
  }

  const [existing] = await db
    .select({ id: repos.id, name: repos.name })
    .from(repos)
    .where(eq(repos.localPath, body.localPath))
  if (existing) {
    return c.json(
      { error: `Local path already registered as repo "${existing.name}". Delete it first before re-adding.` },
      409,
    )
  }

  const id = crypto.randomUUID()
  const now = Date.now()

  await db.insert(repos).values({
    id,
    name: body.name,
    gitUrl: body.gitUrl,
    localPath: body.localPath,
    runtimeType,
    status: "inactive",
    createdAt: now,
    updatedAt: now,
  })

  if (requestedRuntime && !requestedRuntime.available) {
    const [repo] = await db.select().from(repos).where(eq(repos.id, id))
    return c.json({ ...repo, capabilities: capabilitiesFor(repo.runtimeType) }, 201)
  }

  try {
    await runtimeManager.start(id, body.localPath, runtimeType)
    await runtimeManager.startCompanionRuntimes(id, body.localPath, runtimeType)
    await db.update(repos).set({ status: "active", updatedAt: Date.now() }).where(eq(repos.id, id))
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to start runtime"
    return c.json({ id, name: body.name, status: "error", error: msg }, 201)
  }

  const [repo] = await db.select().from(repos).where(eq(repos.id, id))
  return c.json({ ...repo, capabilities: capabilitiesFor(repo.runtimeType) }, 201)
})

// GET /api/repos — list local + online peer repos.
repoRoutes.get("/", async (c) => {
  const self = await getLocalPeerIdentity()
  const forwarded = isPeerForwardedRequest(c.req.raw)
  const peerScope = forwarded ? "local" : extractPeerScopeParam(c.req.raw)
  const includeLocal = !peerScope || peerScope === "all" || peerScope === "local" || peerScope === self.peerId

  const localResult = includeLocal
    ? (await db.select().from(repos).where(eq(repos.kind, "repo"))).map((r) => ({
        ...r,
        worktreeEnabled: Boolean(r.worktreeEnabled),
        running: runtimeManager.isRunning(r.id),
        runningRuntimes: runtimeManager.listRunningRuntimes(r.id),
        branch: getBranch(r.localPath),
        capabilities: capabilitiesFor(r.runtimeType),
        peerId: self.peerId,
        peerName: self.peerName,
        isLocal: true,
        remoteRepoId: r.id,
      }))
    : []

  if (forwarded || peerScope === "local" || peerScope === self.peerId) {
    return c.json(localResult)
  }

  const remoteBatches = await peerManager.fanOutToPeers(peerScope, async (peer) => {
    const res = await peerManager.fetchPeerJson<Array<Record<string, unknown>>>(peer, "/api/repos")
    if (!res.ok || !Array.isArray(res.data)) return null
    return res.data.map((r) => {
      const innerId = String(r.id ?? "")
      return {
        ...r,
        id: qualifyId(peer.id, innerId),
        remoteRepoId: innerId,
        peerId: peer.id,
        peerName: peer.name,
        isLocal: false,
      }
    })
  })

  const combined = [...localResult]
  for (const batch of remoteBatches) {
    combined.push(...(batch.result as typeof localResult))
  }
  return c.json(combined)
})

// GET /api/repos/:id — get a single repo.
repoRoutes.get("/:id", async (c) => {
  const [repo] = await db
    .select()
    .from(repos)
    .where(eq(repos.id, c.req.param("id")))
  if (!repo) return c.json({ error: "Repo not found" }, 404)
  return c.json({
    ...repo,
    worktreeEnabled: Boolean(repo.worktreeEnabled),
    running: runtimeManager.isRunning(repo.id),
    runningRuntimes: runtimeManager.listRunningRuntimes(repo.id),
    branch: getBranch(repo.localPath),
    capabilities: capabilitiesFor(repo.runtimeType),
  })
})

// DELETE /api/repos/:id — stop the opencode process and remove the repo.
repoRoutes.delete("/:id", async (c) => {
  const id = c.req.param("id")
  if (id === "__commander__") {
    return c.json({ error: "系统指挥官控制室不可删除" }, 403)
  }
  await runtimeManager.stop(id)
  await db.delete(repos).where(eq(repos.id, id))
  return c.json({ ok: true })
})

// POST /api/repos/:id/start — manually start a stopped repo.
repoRoutes.post("/:id/start", async (c) => {
  const [repo] = await db
    .select()
    .from(repos)
    .where(eq(repos.id, c.req.param("id")))
  if (!repo) return c.json({ error: "Repo not found" }, 404)
  const catalog = await runtimeDiscovery.getCatalog()
  const primaryRuntime = repo.runtimeType ?? catalog.defaultRuntime ?? undefined
  const primaryStatus = primaryRuntime ? catalog.runtimes.find((r) => r.id === primaryRuntime) : undefined
  if (!primaryRuntime || (primaryStatus && !primaryStatus.available)) {
    const label = primaryStatus?.name ?? primaryRuntime ?? "默认引擎"
    return c.json(
      {
        error: primaryStatus?.installed
          ? `${label} 当前已停用或版本不满足要求，请在「系统设置 → 执行引擎」中启用或切换仓库引擎`
          : `${label} 尚未安装，请在「系统设置 → 执行引擎」查看安装指引或切换仓库引擎`,
      },
      400,
    )
  }
  try {
    await runtimeManager.start(repo.id, repo.localPath, primaryRuntime)
    const companions = await runtimeManager.startCompanionRuntimes(repo.id, repo.localPath, primaryRuntime)
    await db.update(repos).set({ status: "active", updatedAt: Date.now() }).where(eq(repos.id, repo.id))
    return c.json({
      status: "active",
      runningRuntimes: runtimeManager.listRunningRuntimes(repo.id),
      companions,
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to start"
    return c.json({ error: msg }, 500)
  }
})

// POST /api/repos/:id/stop — manually stop a running repo.
repoRoutes.post("/:id/stop", async (c) => {
  const id = c.req.param("id")
  await runtimeManager.stop(id)
  await db.update(repos).set({ status: "inactive", updatedAt: Date.now() }).where(eq(repos.id, id))
  return c.json({ status: "inactive" })
})

// GET /api/repos/:id/branches — list all branches.
repoRoutes.get("/:id/branches", async (c) => {
  const [repo] = await db
    .select()
    .from(repos)
    .where(eq(repos.id, c.req.param("id")))
  if (!repo) return c.json({ error: "Repo not found" }, 404)

  const current = getBranch(repo.localPath)

  const result = runGit(["branch", "--format=%(refname:short)"], repo.localPath)
  const local =
    result.ok && result.stdout
      ? result.stdout
          .split("\n")
          .map((b) => b.trim())
          .filter(Boolean)
      : current
        ? [current]
        : []

  const remoteResult = runGit(["branch", "-r", "--format=%(refname:short)"], repo.localPath)
  const remote =
    remoteResult.ok && remoteResult.stdout
      ? remoteResult.stdout
          .split("\n")
          .map((b) => b.trim())
          .filter((b) => b && !b.includes("->"))
          .map((b) => b.replace(/^origin\//, ""))
          .filter((b) => !local.includes(b))
      : []

  return c.json({ current, local, remote })
})

// POST /api/repos/:id/checkout — switch branch.
repoRoutes.post("/:id/checkout", async (c) => {
  const [repo] = await db
    .select()
    .from(repos)
    .where(eq(repos.id, c.req.param("id")))
  if (!repo) return c.json({ error: "Repo not found" }, 404)

  const [body, err] = await parseBody(c, CheckoutBody)
  if (err) return err
  const targetBranch = body.branch
  if (!isValidGitBranchName(targetBranch)) {
    return c.json({ error: "Invalid branch name" }, 400)
  }

  return await withRepoLock(repo.localPath, () => {
    // Stash uncommitted changes before checkout (matching pull's --autostash behavior)
    const stashResult = runGit(["stash", "--include-untracked"], repo.localPath)
    const didStash = stashResult.ok && !stashResult.stdout.includes("No local changes")

    const result = runGit(["checkout", "--", targetBranch], repo.localPath)

    if (!result.ok) {
      // Restore stash if checkout failed
      if (didStash) runGit(["stash", "pop"], repo.localPath)
      const errorInfo = classifyGitError(result.stdout, result.stderr)
      return c.json({ error: errorInfo.message, code: errorInfo.code }, 400)
    }

    // Pop stash after successful checkout
    if (didStash) {
      const popResult = runGit(["stash", "pop"], repo.localPath)
      if (!popResult.ok) {
        // Stash pop conflict — leave stash, warn user
        return c.json({
          branch: getBranch(repo.localPath),
          warning: "分支切换成功，但暂存的修改恢复时有冲突，请手动执行 git stash pop 解决",
        })
      }
    }

    return c.json({ branch: getBranch(repo.localPath) })
  })
})

// POST /api/repos/:id/pull — pull latest code from remote.
repoRoutes.post("/:id/pull", async (c) => {
  const [repo] = await db
    .select()
    .from(repos)
    .where(eq(repos.id, c.req.param("id")))
  if (!repo) return c.json({ error: "Repo not found" }, 404)

  return await withRepoLock(repo.localPath, async () => {
    // Pre-pull cleanup: remove stale lock files and prune remote refs
    cleanupStaleLock(repo.localPath)
    pruneRemoteRefs(repo.localPath)

    const result = await runGitWithRetry(["pull", "--ff-only", "--autostash"], repo.localPath)

    if (!result.ok) {
      const errorInfo = classifyGitError(result.stdout, result.stderr)
      return c.json({ error: errorInfo.message, code: errorInfo.code }, 500)
    }

    const alreadyUpToDate = /already up.to.date/i.test(result.stdout)
    const autostashed = /autostash/i.test(result.stderr)
    const filesChangedMatch = result.stdout.match(/(\d+)\s+files?\s+changed/)
    const filesChanged = filesChangedMatch ? Number(filesChangedMatch[1]) : 0

    let summary: string
    if (alreadyUpToDate) {
      summary = "已是最新，无需更新"
    } else if (filesChanged > 0) {
      summary = `已更新 ${filesChanged} 个文件`
    } else {
      summary = "拉取完成"
    }
    if (autostashed) {
      summary += "（已自动暂存并恢复本地修改）"
    }

    return c.json({
      output: result.stdout,
      branch: getBranch(repo.localPath),
      summary,
      alreadyUpToDate,
      autostashed,
      filesChanged,
    })
  })
})

repoRoutes.patch("/:id/runtime", async (c) => {
  const id = c.req.param("id")
  const [body, err] = await parseBody(c, UpdateRuntimeBody)
  if (err) return err
  const [repo] = await db.select().from(repos).where(eq(repos.id, id))
  if (!repo) return c.json({ error: "Repo not found" }, 404)

  if (repo.runtimeType === body.runtimeType) {
    return c.json({ runtimeType: body.runtimeType })
  }

  const catalog = await runtimeDiscovery.getCatalog()
  const targetStatus = catalog.runtimes.find((r) => r.id === body.runtimeType)
  if (targetStatus && !targetStatus.available) {
    return c.json(
      {
        error: targetStatus.installed
          ? `${targetStatus.name} 当前已停用或版本不满足要求，请先在「系统设置 → 执行引擎」中启用`
          : `${targetStatus.name} 尚未安装，请先安装后在「系统设置 → 执行引擎」中重新检测`,
      },
      400,
    )
  }

  const wasRunning = runtimeManager.isRunning(id) || repo.status === "active"
  await db.update(repos).set({ runtimeType: body.runtimeType, updatedAt: Date.now() }).where(eq(repos.id, id))
  if (wasRunning) {
    try {
      // Switch the repo's default runtime without tearing down previously
      // active runtime instances so existing sessions keep running undisturbed.
      await runtimeManager.start(id, repo.localPath, body.runtimeType)
    } catch (err) {
      await db.update(repos).set({ runtimeType: repo.runtimeType, updatedAt: Date.now() }).where(eq(repos.id, id))
      throw err
    }
  }
  return c.json({ runtimeType: body.runtimeType })
})

repoRoutes.patch("/:id/worktree", async (c) => {
  const id = c.req.param("id")
  const [body, err] = await parseBody(c, UpdateWorktreeBody)
  if (err) return err
  await db
    .update(repos)
    .set({ worktreeEnabled: body.enabled ? 1 : 0, updatedAt: Date.now() })
    .where(eq(repos.id, id))
  return c.json({ worktreeEnabled: body.enabled })
})

// ---------------------------------------------------------------------------
// Read-only Repository Inspection Routes (also used by cross-peer MCP proxy)
// ---------------------------------------------------------------------------

export interface RepoInspectRouteDeps {
  getRepoById: (id: string) => Promise<RepoRecord | null>
  getActivityCounts?: (repoId: string) => Promise<{
    openIssuesCount: number
    openPrsCount: number
    activeWorkspacesCount: number
  }>
}

function parseOptionalInt(raw: string | undefined): number | undefined {
  if (!raw?.trim()) return undefined
  const n = Number.parseInt(raw.trim(), 10)
  return Number.isFinite(n) ? n : undefined
}

function parseOptionalBool(raw: string | undefined): boolean | undefined {
  if (!raw?.trim()) return undefined
  const lower = raw.trim().toLowerCase()
  if (lower === "true" || lower === "1") return true
  if (lower === "false" || lower === "0") return false
  return undefined
}

function classifyRepoFsErrorStatus(message: string): 400 | 403 | 404 {
  if (message.startsWith("Access denied:")) return 403
  if (
    message.startsWith("Path not found in repository:") ||
    message.startsWith("Repository directory does not exist")
  ) {
    return 404
  }
  return 400
}

async function defaultGetRepoRecordById(id: string): Promise<RepoRecord | null> {
  const [repo] = await db
    .select({
      id: repos.id,
      name: repos.name,
      gitUrl: repos.gitUrl,
      localPath: repos.localPath,
      runtimeType: repos.runtimeType,
      status: repos.status,
    })
    .from(repos)
    .where(and(eq(repos.id, id), eq(repos.kind, "repo")))
    .limit(1)
  return repo ?? null
}

async function defaultGetRepoActivityCounts(repoId: string) {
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

export function registerRepoInspectRoutes(router: Hono, deps: RepoInspectRouteDeps): void {
  const getActivityCounts =
    deps.getActivityCounts ?? (async () => ({ openIssuesCount: 0, openPrsCount: 0, activeWorkspacesCount: 0 }))

  // GET /api/repos/:id/overview — read-only repository overview
  router.get("/:id/overview", async (c) => {
    const repo = await deps.getRepoById(c.req.param("id"))
    if (!repo) return c.json({ error: "Repo not found" }, 404)

    const remote = parseGitUrl(repo.gitUrl)
    const overview = extractRepoOverview(repo.localPath)
    const activity = await getActivityCounts(repo.id).catch(() => ({
      openIssuesCount: 0,
      openPrsCount: 0,
      activeWorkspacesCount: 0,
    }))

    return c.json({
      id: repo.id,
      name: repo.name,
      localPath: repo.localPath,
      gitUrl: repo.gitUrl,
      host: remote?.host ?? null,
      owner: remote?.owner ?? null,
      repo: remote?.repo ?? null,
      status: repo.status,
      runtimeType: repo.runtimeType,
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
    })
  })

  // GET /api/repos/:id/inspect/files — read-only directory listing / path search
  router.get("/:id/inspect/files", async (c) => {
    const repo = await deps.getRepoById(c.req.param("id"))
    if (!repo) return c.json({ error: "Repo not found" }, 404)

    try {
      const result = listRepoFiles(repo.localPath, {
        path: c.req.query("path") || undefined,
        query: c.req.query("query") || undefined,
        maxDepth: parseOptionalInt(c.req.query("maxDepth") ?? c.req.query("max_depth")),
        limit: parseOptionalInt(c.req.query("limit")),
      })
      return c.json({
        repoId: repo.id,
        repoName: repo.name,
        localPath: repo.localPath,
        ...result,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return c.json({ error: msg }, classifyRepoFsErrorStatus(msg))
    }
  })

  // GET /api/repos/:id/inspect/read — read-only text file reader
  router.get("/:id/inspect/read", async (c) => {
    const repo = await deps.getRepoById(c.req.param("id"))
    if (!repo) return c.json({ error: "Repo not found" }, 404)

    const filePath = c.req.query("path")?.trim()
    if (!filePath) {
      return c.json({ error: "Missing required query parameter: path" }, 400)
    }

    try {
      const result = readRepoFile(repo.localPath, filePath, {
        startLine: parseOptionalInt(c.req.query("startLine") ?? c.req.query("start_line")),
        maxLines: parseOptionalInt(c.req.query("maxLines") ?? c.req.query("max_lines")),
      })
      return c.json({
        repoId: repo.id,
        repoName: repo.name,
        ...result,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return c.json({ error: msg }, classifyRepoFsErrorStatus(msg))
    }
  })

  // GET /api/repos/:id/inspect/search — read-only code grep
  router.get("/:id/inspect/search", async (c) => {
    const repo = await deps.getRepoById(c.req.param("id"))
    if (!repo) return c.json({ error: "Repo not found" }, 404)

    const query = c.req.query("query")?.trim()
    if (!query) {
      return c.json({ error: "Missing required query parameter: query" }, 400)
    }

    try {
      const result = searchRepoCode([{ id: repo.id, name: repo.name, localPath: repo.localPath }], query, {
        fileGlob: c.req.query("fileGlob") ?? c.req.query("file_glob") ?? undefined,
        regex: parseOptionalBool(c.req.query("regex")),
        caseSensitive: parseOptionalBool(c.req.query("caseSensitive") ?? c.req.query("case_sensitive")),
        limit: parseOptionalInt(c.req.query("limit")),
        maxPerRepo: parseOptionalInt(c.req.query("maxPerRepo") ?? c.req.query("max_per_repo")),
      })
      return c.json(result)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return c.json({ error: msg }, classifyRepoFsErrorStatus(msg))
    }
  })
}

export function createRepoInspectRoutes(deps: RepoInspectRouteDeps): Hono {
  const router = new Hono()
  registerRepoInspectRoutes(router, deps)
  return router
}

registerRepoInspectRoutes(repoRoutes, {
  getRepoById: defaultGetRepoRecordById,
  getActivityCounts: defaultGetRepoActivityCounts,
})
