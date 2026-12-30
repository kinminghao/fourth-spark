import { basename } from "node:path"
import { asc, eq } from "drizzle-orm"
import { db } from "../../db/index"
import { repos, sessionLinks, sessions as sessionsTable, workspaces } from "../../db/schema"
import { parseGitUrl } from "../../lib/git-url"
import { getRepoGitClient } from "../../lib/git-utils"
import { parseQualifiedId } from "../../lib/peers/types"
import { runtimeManager } from "../../lib/process-manager"
import type { RepoRecord } from "../../lib/repo-discovery"
import { logger } from "../../middleware/logger"

// Re-export shared helpers so tool files import from one place
export { commentToDb, issueToDb, prToDb } from "../../lib/git-utils"

export interface RemotePeerRepoRecord {
  id: string
  qualifiedRepoId: string
  remoteRepoId: string
  peerId: string
  peerName: string
  name: string
  gitUrl: string
  localPath: string
  branch?: string | null
  status: string
  runtimeType: string | null
}

export type ResolvedInspectionTarget =
  | {
      kind: "local"
      repo: RepoRecord
    }
  | {
      kind: "remote"
      peerId: string
      peerName: string | null
      innerRepoId: string
      qualifiedRepoId: string
      repoName: string | null
      repo?: RemotePeerRepoRecord
    }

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

interface MatchableRepo {
  id: string
  name: string
  gitUrl: string
  localPath: string
}

function findMatchingRepos<T extends MatchableRepo>(all: readonly T[], rawInput: string): T[] {
  const input = rawInput.trim()
  const lower = input.toLowerCase()

  const byId = all.filter((r) => r.id === input)
  if (byId.length > 0) return byId

  const byExactName = all.filter((r) => r.name.toLowerCase() === lower)
  if (byExactName.length > 0) return byExactName

  const byOwnerRepo = all.filter((r) => {
    const remote = parseGitUrl(r.gitUrl)
    return remote ? `${remote.owner}/${remote.repo}`.toLowerCase() === lower : false
  })
  if (byOwnerRepo.length > 0) return byOwnerRepo

  const byShortName = all.filter((r) => {
    const idx = r.name.lastIndexOf("/")
    const shortName = (idx >= 0 ? r.name.slice(idx + 1) : r.name).toLowerCase()
    if (shortName === lower) return true
    const remote = parseGitUrl(r.gitUrl)
    if (remote && remote.repo.toLowerCase() === lower) return true
    const dirBase = basename(r.localPath.replace(/\/+$/, "")).toLowerCase()
    return dirBase === lower
  })
  return byShortName
}

/**
 * Pure matching helper for resolving a user/agent-supplied repository identifier
 * (repo ID, exact name, `owner/repo`, short name after `/`, or directory basename).
 */
export function matchRepoRecord(all: readonly RepoRecord[], rawInput: string): RepoRecord {
  const input = rawInput.trim()
  const matches = findMatchingRepos(all, input)
  if (matches.length === 1) return matches[0]
  if (matches.length > 1) {
    const candidates = matches.map((r) => `"${r.name}" (${r.id})`).join(", ")
    throw new Error(
      `Ambiguous repository "${input}" — matches multiple repositories: ${candidates}. Specify the full name or ID.`,
    )
  }
  throw new Error(`Repository not found: "${input}". Call list_repos to see available repositories.`)
}

/**
 * Resolve a repository target across local repositories and online remote peer repositories.
 * Supports explicit `peer~<peerId>~<innerRepoId>` qualified IDs (even when the peer is offline,
 * so callers can return a helpful offline fallback pointing to `get_repo_profile`), local repos,
 * and uniquely matched remote peer repo names.
 */
export function resolveInspectionTarget(
  repoIdOrName: string | undefined,
  defaultRepoId: string,
  localRecords: readonly RepoRecord[],
  remoteRepos: readonly RemotePeerRepoRecord[] = [],
): ResolvedInspectionTarget {
  const raw = repoIdOrName?.trim() || defaultRepoId.trim()
  if (!raw) {
    throw new Error("Repository identifier is required. Call list_repos or list_repo_profiles to see available repos.")
  }

  // 1. Explicit peer-qualified ID (`peer~<peerId>~<innerRepoId>`)
  const parsed = parseQualifiedId(raw)
  if (parsed) {
    const known = remoteRepos.find(
      (r) => r.qualifiedRepoId === raw || (r.peerId === parsed.peerId && r.remoteRepoId === parsed.innerId),
    )
    return {
      kind: "remote",
      peerId: parsed.peerId,
      peerName: known?.peerName ?? null,
      innerRepoId: parsed.innerId,
      qualifiedRepoId: raw,
      repoName: known?.name ?? null,
      repo: known,
    }
  }

  // 2. Implicit defaultRepoId (no explicit `repo` argument)
  if (!repoIdOrName?.trim()) {
    const current = localRecords.find((r) => r.id === defaultRepoId)
    if (!current) {
      throw new Error(
        `Current repository not found: "${defaultRepoId}". Specify the "repo" parameter (call list_repos or list_repo_profiles to see available repositories).`,
      )
    }
    return { kind: "local", repo: current }
  }

  // 3. Explicit non-qualified input: prefer local match first
  const localMatches = findMatchingRepos(localRecords, raw)
  if (localMatches.length === 1) {
    return { kind: "local", repo: localMatches[0] }
  }
  if (localMatches.length > 1) {
    const candidates = localMatches.map((r) => `"${r.name}" (${r.id})`).join(", ")
    throw new Error(
      `Ambiguous repository "${raw}" — matches multiple local repositories: ${candidates}. Specify the full name or ID.`,
    )
  }

  // 4. Fall back to uniquely matching an online remote peer repository
  const remoteMatches = findMatchingRepos(remoteRepos, raw)
  if (remoteMatches.length === 1) {
    const chosen = remoteMatches[0]
    return {
      kind: "remote",
      peerId: chosen.peerId,
      peerName: chosen.peerName,
      innerRepoId: chosen.remoteRepoId,
      qualifiedRepoId: chosen.qualifiedRepoId,
      repoName: chosen.name,
      repo: chosen,
    }
  }
  if (remoteMatches.length > 1) {
    const candidates = remoteMatches.map((r) => `"${r.name}" on ${r.peerName} (${r.qualifiedRepoId})`).join(", ")
    throw new Error(
      `Ambiguous remote repository "${raw}" — matches multiple peer repositories: ${candidates}. Specify the qualified ID (peer~<peerId>~<repoId>).`,
    )
  }

  throw new Error(
    `Repository not found: "${raw}". Call list_repos to see available local and online peer repositories, or call get_repo_profile to inspect persisted profiles (including offline peers).`,
  )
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
