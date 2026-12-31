import { existsSync, mkdirSync, readdirSync, rmSync, symlinkSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { eq } from "drizzle-orm"
import { db } from "../db/index"
import { repos, workspaces } from "../db/schema"
import { logger } from "../middleware/logger"
import { runGit } from "./git-runner"

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const WORKTREE_DIR = join(homedir(), ".fourth-spark", "worktrees")
const SHORT_ID_LENGTH = 8

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type Workspace = typeof workspaces.$inferSelect
export type CreatedWorkspace = Workspace & { hydratedPaths: string[] }

const TOP_LEVEL_CACHE_CANDIDATES = ["node_modules", ".venv", "venv", "gen/go", ".next"] as const
const SKIP_SCAN_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  ".omo",
  "node_modules",
  "dist",
  "build",
  "out",
  "target",
  ".next",
  ".turbo",
  ".venv",
  "venv",
  "vendor",
])

/**
 * Discover untracked heavy dependency / generated-code directories in `repoLocalPath`
 * (top-level well-known caches + `node_modules` up to depth 2, e.g. `web/app/node_modules`)
 * that are safe to copy-on-write clone into a fresh git worktree.
 */
export function discoverWorktreeCachePaths(
  repoLocalPath: string,
  opts?: { isIgnored?: (relPath: string) => boolean },
): string[] {
  const candidates = new Set<string>()
  for (const rel of TOP_LEVEL_CACHE_CANDIDATES) {
    if (existsSync(join(repoLocalPath, rel))) {
      candidates.add(rel)
    }
  }

  // Scan depth 1 and depth 2 subdirectories for nested `node_modules` (monorepos like packages/web or web/app).
  const safeReadDir = (dir: string) => {
    try {
      return readdirSync(dir, { withFileTypes: true })
    } catch {
      return []
    }
  }
  for (const d1 of safeReadDir(repoLocalPath)) {
    if (!d1.isDirectory() || d1.isSymbolicLink() || SKIP_SCAN_DIRS.has(d1.name) || d1.name.startsWith(".")) continue
    const rel1 = join(d1.name, "node_modules")
    if (existsSync(join(repoLocalPath, rel1))) candidates.add(rel1)

    const p1 = join(repoLocalPath, d1.name)
    for (const d2 of safeReadDir(p1)) {
      if (!d2.isDirectory() || d2.isSymbolicLink() || SKIP_SCAN_DIRS.has(d2.name) || d2.name.startsWith(".")) continue
      const rel2 = join(d1.name, d2.name, "node_modules")
      if (existsSync(join(repoLocalPath, rel2))) candidates.add(rel2)
    }
  }

  const checkIgnored =
    opts?.isIgnored ??
    ((relPath: string) => {
      // Only hydrate directories that are git-ignored (never overwrite tracked source trees).
      const check = runGit(["check-ignore", "-q", relPath], repoLocalPath)
      return check.ok
    })

  return [...candidates].filter((rel) => checkIgnored(rel)).sort()
}

export interface HydrateWorktreeOptions {
  platform?: NodeJS.Platform
  isIgnored?: (relPath: string) => boolean
  cloneDir?: (src: string, dst: string, platform: NodeJS.Platform) => boolean
}

function defaultCowCloneDir(src: string, dst: string, platform: NodeJS.Platform): boolean {
  let args: string[] | null = null
  if (platform === "darwin") {
    // APFS copy-on-write clone: near-instant, zero extra disk space, fully write-isolated.
    args = ["cp", "-c", "-R", src, dst]
  } else if (platform === "linux") {
    // Btrfs/XFS reflink only; fail fast on non-reflink filesystems instead of doing a slow byte copy.
    args = ["cp", "--reflink=always", "-R", src, dst]
  }
  if (!args) return false
  const res = Bun.spawnSync(args, { stdout: "pipe", stderr: "pipe" })
  if (res.exitCode === 0) return true
  try {
    rmSync(dst, { recursive: true, force: true })
  } catch {
    // ignore cleanup failure
  }
  return false
}

/**
 * Pre-hydrate a newly created git worktree with copy-on-write clones of untracked
 * dependency/generated directories from the main repo. Never falls back to a slow
 * full byte copy and never mutates the main repository.
 */
export function hydrateWorktreeCaches(
  repoLocalPath: string,
  worktreePath: string,
  opts?: HydrateWorktreeOptions,
): string[] {
  const platform = opts?.platform ?? process.platform
  if (platform !== "darwin" && platform !== "linux") return []

  const candidates = discoverWorktreeCachePaths(repoLocalPath, { isIgnored: opts?.isIgnored })
  if (candidates.length === 0) return []

  const cloneFn = opts?.cloneDir ?? defaultCowCloneDir
  const hydrated: string[] = []
  for (const rel of candidates) {
    const src = join(repoLocalPath, rel)
    const dst = join(worktreePath, rel)
    if (!existsSync(src) || existsSync(dst)) continue
    try {
      mkdirSync(dirname(dst), { recursive: true })
      if (cloneFn(src, dst, platform)) {
        hydrated.push(rel)
      }
    } catch (err) {
      logger.debug({ err, rel }, "worktree CoW cache hydration skipped")
    }
  }
  if (hydrated.length > 0) {
    logger.info({ repoLocalPath, worktreePath, hydrated }, "pre-hydrated worktree caches via CoW clone")
  }
  return hydrated
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function shortId(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, SHORT_ID_LENGTH)
}

function symlinkInstructionFileIfMissing(repoLocalPath: string, worktreePath: string, fileName: string): void {
  const source = join(repoLocalPath, fileName)
  const target = join(worktreePath, fileName)
  if (!existsSync(source)) return
  if (existsSync(target)) return
  try {
    symlinkSync(source, target)
    logger.info({ source, target }, `symlinked ${fileName} into worktree`)
  } catch (err) {
    logger.warn({ err, source, target }, `failed to symlink ${fileName}`)
  }
}

async function detectBaseBranch(repoLocalPath: string): Promise<string> {
  const current = runGit(["rev-parse", "--abbrev-ref", "HEAD"], repoLocalPath)
  if (current.ok) {
    const branch = current.stdout.trim()
    if (branch && branch !== "HEAD") return branch
  }
  return "main"
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export const workspaceManager = {
  async create(
    repoId: string,
    repoLocalPath: string,
    baseBranch?: string,
    runtimeType?: string | null,
  ): Promise<CreatedWorkspace> {
    mkdirSync(WORKTREE_DIR, { recursive: true })

    const id = crypto.randomUUID()
    const sid = shortId()
    const branch = `ws/${sid}`
    const localPath = join(WORKTREE_DIR, `${repoId}-${sid}`)
    const resolvedBase = baseBranch ?? (await detectBaseBranch(repoLocalPath))

    const result = runGit(["worktree", "add", localPath, "-b", branch], repoLocalPath)
    if (!result.ok) {
      const msg = result.stderr.trim() || result.stdout.trim() || "git worktree add failed"
      logger.error({ repoId, repoLocalPath, localPath, branch, msg }, "worktree add failed")
      throw new Error(`Failed to create worktree: ${msg}`)
    }

    const { instructionFileName, instructionSymlinkEnabled } = await import("../routes/agents-md")
    if (instructionSymlinkEnabled(runtimeType)) {
      symlinkInstructionFileIfMissing(repoLocalPath, localPath, instructionFileName(runtimeType))
    }

    const hydratedPaths = hydrateWorktreeCaches(repoLocalPath, localPath)

    const now = Date.now()
    const [row] = await db
      .insert(workspaces)
      .values({
        id,
        repoId,
        branch,
        localPath,
        baseBranch: resolvedBase,
        status: "active",
        createdAt: now,
        updatedAt: now,
      })
      .returning()

    logger.info({ workspaceId: id, repoId, branch, localPath, hydratedPaths }, "workspace created")
    return { ...row, hydratedPaths }
  },

  async remove(workspaceId: string): Promise<void> {
    const [ws] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId))
    if (!ws) return

    // git worktree remove / branch delete must run from the main repo, not the worktree itself.
    const [repo] = await db.select({ localPath: repos.localPath }).from(repos).where(eq(repos.id, ws.repoId))
    const cwd = repo?.localPath ?? ws.localPath

    const removeResult = runGit(["worktree", "remove", "--force", ws.localPath], cwd)
    if (!removeResult.ok) {
      logger.warn({ workspaceId, stderr: removeResult.stderr.trim() }, "worktree remove failed, continuing")
    }

    const branchDelete = runGit(["branch", "-D", ws.branch], cwd)
    if (!branchDelete.ok) {
      logger.warn(
        { workspaceId, branch: ws.branch, stderr: branchDelete.stderr.trim() },
        "branch delete failed, continuing",
      )
    }

    await db.delete(workspaces).where(eq(workspaces.id, workspaceId))
    logger.info({ workspaceId, repoId: ws.repoId, branch: ws.branch }, "workspace removed")
  },

  async get(workspaceId: string): Promise<Workspace | null> {
    const [row] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId))
    return row ?? null
  },

  async listByRepo(repoId: string): Promise<Workspace[]> {
    return await db.select().from(workspaces).where(eq(workspaces.repoId, repoId))
  },

  async getDiskUsage(localPath: string): Promise<number> {
    if (!existsSync(localPath)) return 0
    try {
      const result = Bun.spawnSync(["du", "-sb", localPath])
      if (result.exitCode !== 0) return 0
      const output = result.stdout.toString().trim()
      const bytes = parseInt(output.split(/\s+/)[0] ?? "0", 10)
      return Number.isFinite(bytes) ? bytes : 0
    } catch {
      return 0
    }
  },

  async updateStatus(workspaceId: string, status: string): Promise<void> {
    await db.update(workspaces).set({ status, updatedAt: Date.now() }).where(eq(workspaces.id, workspaceId))
  },

  async checkMerged(workspaceId: string): Promise<boolean> {
    const [ws] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId))
    if (!ws) return false

    const [repo] = await db.select({ localPath: repos.localPath }).from(repos).where(eq(repos.id, ws.repoId))
    if (!repo) return false

    const result = runGit(["merge-base", "--is-ancestor", ws.branch, ws.baseBranch], repo.localPath)
    return result.ok
  },

  async getChangedFiles(workspaceId: string): Promise<string[]> {
    const [ws] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId))
    if (!ws) return []
    if (!existsSync(ws.localPath)) return []

    const result = runGit(["diff", "--diff-filter=ACMRT", "--name-only", `${ws.baseBranch}...HEAD`], ws.localPath)
    if (!result.ok) {
      const fallback = runGit(["diff", "--diff-filter=ACMRT", "--name-only", ws.baseBranch], ws.localPath)
      if (!fallback.ok) {
        logger.warn({ workspaceId, stderr: fallback.stderr }, "git diff --name-only failed")
        return []
      }
      return fallback.stdout.split("\n").filter(Boolean)
    }
    return result.stdout.split("\n").filter(Boolean)
  },
}

export { WORKTREE_DIR }
