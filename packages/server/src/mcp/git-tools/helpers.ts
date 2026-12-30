import { basename } from "node:path"
import { asc, eq } from "drizzle-orm"
import { db } from "../../db/index"
import { repos, sessionLinks, sessions as sessionsTable, workspaces } from "../../db/schema"
import { parseGitUrl } from "../../lib/git-url"
import { getRepoGitClient } from "../../lib/git-utils"
import { runtimeManager } from "../../lib/process-manager"
import type { RepoRecord } from "../../lib/repo-discovery"
import { logger } from "../../middleware/logger"

// Re-export shared helpers so tool files import from one place
export { commentToDb, issueToDb, prToDb } from "../../lib/git-utils"

// ---------------------------------------------------------------------------
// Repository lookup & cross-repo resolution
// ---------------------------------------------------------------------------

export async function listAllRepoRecords(): Promise<RepoRecord[]> {
  return db
    .select({
      id: repos.id,
      name: repos.name,
      gitUrl: repos.gitUrl,
      localPath: repos.localPath,
      runtimeType: repos.runtimeType,
      status: repos.status,
    })
    .from(repos)
    .where(eq(repos.kind, "repo"))
    .orderBy(asc(repos.name))
}

/**
 * Pure matching helper for resolving a user/agent-supplied repository identifier
 * (repo ID, exact name, `owner/repo`, short name after `/`, or directory basename).
 */
export function matchRepoRecord(all: readonly RepoRecord[], rawInput: string): RepoRecord {
  const input = rawInput.trim()
  const lower = input.toLowerCase()

  const byId = all.find((r) => r.id === input)
  if (byId) return byId

  const byExactName = all.find((r) => r.name.toLowerCase() === lower)
  if (byExactName) return byExactName

  const byOwnerRepo = all.filter((r) => {
    const remote = parseGitUrl(r.gitUrl)
    return remote ? `${remote.owner}/${remote.repo}`.toLowerCase() === lower : false
  })
  if (byOwnerRepo.length === 1) return byOwnerRepo[0]

  const byShortName = all.filter((r) => {
    const idx = r.name.lastIndexOf("/")
    const shortName = (idx >= 0 ? r.name.slice(idx + 1) : r.name).toLowerCase()
    if (shortName === lower) return true
    const remote = parseGitUrl(r.gitUrl)
    if (remote && remote.repo.toLowerCase() === lower) return true
    const dirBase = basename(r.localPath.replace(/\/+$/, "")).toLowerCase()
    return dirBase === lower
  })

  if (byShortName.length === 1) return byShortName[0]
  if (byShortName.length > 1) {
    const candidates = byShortName.map((r) => `"${r.name}" (${r.id})`).join(", ")
    throw new Error(
      `Ambiguous repository "${input}" — matches multiple repositories: ${candidates}. Specify the full name or ID.`,
    )
  }

  throw new Error(`Repository not found: "${input}". Call list_repos to see available repositories.`)
}

export async function resolveRepoRecord(
  repoIdOrName: string | undefined,
  defaultRepoId: string,
  preloadedRepos?: readonly RepoRecord[],
): Promise<RepoRecord> {
  const all = preloadedRepos ?? (await listAllRepoRecords())
  const input = repoIdOrName?.trim()
  if (!input) {
    const current = all.find((r) => r.id === defaultRepoId)
    if (!current) {
      throw new Error(
        `Current repository not found: "${defaultRepoId}". Call list_repos to see available repositories.`,
      )
    }
    return current
  }
  return matchRepoRecord(all, input)
}

export async function resolveRepoId(repoIdOrName: string | undefined, defaultRepoId: string): Promise<string> {
  const input = repoIdOrName?.trim()
  if (!input) return defaultRepoId
  const record = await resolveRepoRecord(input, defaultRepoId)
  return record.id
}

// ---------------------------------------------------------------------------
// Git platform client & session helpers
// ---------------------------------------------------------------------------

export async function getClientForRepo(repoId: string) {
  const result = await getRepoGitClient(repoId)
  if (!result) throw new Error(`Failed to resolve git client for repo ${repoId}`)
  return result
}

export function textResult(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] }
}

export function errorResult(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true }
}

/**
 * Resolve the session that initiated the MCP call. When `knownSessionId` is
 * provided (session-specific MCP endpoint), return it directly. Otherwise fall
 * back to runtime heuristic: return the session only when exactly ONE is busy.
 * Multiple busy sessions → return null to avoid mis-association (#539).
 */
export async function resolveSessionId(repoId: string, knownSessionId?: string): Promise<string | null> {
  if (knownSessionId) return knownSessionId

  try {
    const clients = runtimeManager.listClients(repoId)
    const fallback = runtimeManager.getClient(repoId)
    if (fallback && !clients.includes(fallback)) clients.push(fallback)
    if (clients.length === 0) return null

    const busyIds = new Set<string>()
    for (const client of clients) {
      try {
        const statuses = await client.getSessionStatus()
        for (const [sid, status] of Object.entries(statuses)) {
          if (status.type === "busy" || status.type === "retry") {
            busyIds.add(sid)
          }
        }
      } catch (err) {
        logger.debug({ err, repoId }, "failed to inspect runtime client during resolveSessionId")
      }
    }

    if (busyIds.size === 1) return [...busyIds][0]

    if (busyIds.size > 1) {
      logger.warn(
        { repoId, count: busyIds.size },
        "multiple busy sessions — skipping auto-link to avoid mis-association",
      )
    }
  } catch (err) {
    logger.warn({ err, repoId }, "failed to resolve session for auto-link")
  }
  return null
}

export async function renameWorkspaceBranch(repoId: string, head: string, knownSessionId?: string): Promise<void> {
  const sessionId = await resolveSessionId(repoId, knownSessionId)
  if (!sessionId) return

  const [session] = await db
    .select({ workspaceId: sessionsTable.workspaceId })
    .from(sessionsTable)
    .where(eq(sessionsTable.id, sessionId))
  if (!session?.workspaceId) return

  const [workspace] = await db.select().from(workspaces).where(eq(workspaces.id, session.workspaceId))
  if (!workspace?.branch.startsWith("ws/")) return
  if (workspace.branch === head) return

  const cwd = workspace.localPath

  const renameResult = Bun.spawnSync(["git", "branch", "-m", workspace.branch, head], { cwd })
  if (renameResult.exitCode !== 0) {
    const stderr = renameResult.stderr.toString().trim()
    logger.warn(
      { repoId, from: workspace.branch, to: head, stderr },
      "MCP: branch rename failed, continuing with original name",
    )
    return
  }

  const pushResult = Bun.spawnSync(["git", "push", "-u", "origin", head], { cwd })
  if (pushResult.exitCode !== 0) {
    const stderr = pushResult.stderr.toString().trim()
    logger.warn({ repoId, branch: head, stderr }, "MCP: push after rename failed")
  }

  await db.update(workspaces).set({ branch: head, updatedAt: Date.now() }).where(eq(workspaces.id, workspace.id))
  logger.info({ repoId, from: workspace.branch, to: head }, "MCP: renamed workspace branch for PR")
}

export async function linkSessionTarget(
  repoId: string,
  type: "issue" | "pr",
  targetId: string,
  knownSessionId?: string,
): Promise<void> {
  const sessionId = await resolveSessionId(repoId, knownSessionId)
  if (!sessionId) return
  try {
    await db
      .insert(sessionLinks)
      .values({
        sessionId,
        type,
        targetId,
        createdAt: Date.now(),
      })
      .onConflictDoNothing()
    logger.info({ sessionId, type, targetId }, "auto-linked session to target")
  } catch (err) {
    logger.warn({ err, sessionId, type, targetId }, "failed to auto-link session")
  }
}
