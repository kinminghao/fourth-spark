import { and, eq } from "drizzle-orm"
import { db } from "../db/index"
import { commanderRepoProfiles, repos } from "../db/schema"
import { logger } from "../middleware/logger"
import { computeCanonicalRepoKey } from "./commander-repo-profile-service"
import { type GitResult, runGit } from "./git-runner"
import { getLocalPeerIdentity } from "./peers/identity"
import { notifyAssetChanged } from "./peers/sync-engine"

export const DEFAULT_STALE_COMMIT_THRESHOLD = 15
const DEFAULT_GIT_TIMEOUT_MS = 5_000
const COMMIT_SHA_RE = /^[0-9a-f]{4,64}$/i

export const STRUCTURAL_MANIFEST_FILES = new Set<string>([
  "README.md",
  "AGENTS.md",
  "CLAUDE.md",
  "package.json",
  "pyproject.toml",
  "go.mod",
  "go.work",
  "Cargo.toml",
  "Makefile",
  "Dockerfile",
  "project.yml",
])

const STRUCTURAL_MANIFEST_FILES_LOWER = new Set<string>(
  Array.from(STRUCTURAL_MANIFEST_FILES, (name) => name.toLowerCase()),
)

export const STRUCTURAL_MANIFEST_PATH_PREFIXES: readonly string[] = [
  ".gitea/workflows/",
  ".github/workflows/",
  "drizzle/",
]

export interface EvaluateProfileStalenessInput {
  analyzedCommitSha: string | null | undefined
  currentHeadSha: string | null | undefined
  commitsAhead: number
  changedFiles: readonly string[]
  commitThreshold?: number
}

export interface ProfileStalenessEvaluation {
  stale: boolean
  reason?: string
}

export interface StaleRepoEntry {
  repoKey: string
  displayName: string
  reason: string
}

export interface CheckStaleProfilesResult {
  checked: number
  markedStale: number
  staleRepos: StaleRepoEntry[]
}

export interface LocalRepoForStaleCheck {
  id: string
  name: string
  gitUrl: string
  localPath: string
}

export interface ProfileForStaleCheck {
  repoKey: string
  displayName: string
  status: string
  analyzedCommitSha: string | null
}

export interface StaleDetectorDeps {
  listLocalRepos?: () => Promise<LocalRepoForStaleCheck[]>
  listProfiles?: () => Promise<ProfileForStaleCheck[]>
  getLocalPeerId?: () => Promise<string | null>
  runGit?: (args: string[], cwd: string, opts?: { timeout?: number }) => Pick<GitResult, "ok" | "stdout" | "stderr">
  markProfileStale?: (repoKey: string, reason: string) => Promise<boolean | undefined>
  commitThreshold?: number
  gitTimeoutMs?: number
}

function normalizeRepoRelPath(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.?\//, "")
}

export function isStructuralManifestFile(filePath: string): boolean {
  const normalized = normalizeRepoRelPath(filePath)
  if (!normalized) return false

  const lowerPath = normalized.toLowerCase()
  for (const prefix of STRUCTURAL_MANIFEST_PATH_PREFIXES) {
    if (lowerPath.startsWith(prefix) || lowerPath.includes(`/${prefix}`)) {
      return true
    }
  }

  const baseName = normalized.split("/").pop() ?? ""
  if (!baseName) return false
  if (STRUCTURAL_MANIFEST_FILES.has(baseName)) return true
  if (STRUCTURAL_MANIFEST_FILES_LOWER.has(baseName.toLowerCase())) return true
  if (/^dockerfile\..+/i.test(baseName)) return true
  return false
}

function isSameCommitSha(analyzedSha: string, currentHeadSha: string): boolean {
  const a = analyzedSha.toLowerCase()
  const b = currentHeadSha.toLowerCase()
  if (a === b) return true
  if (a.length >= 7 && b.length >= 7) {
    return a.startsWith(b) || b.startsWith(a)
  }
  return false
}

/**
 * Pure zero-token staleness evaluator for a repository profile.
 */
export function evaluateProfileStaleness(input: EvaluateProfileStalenessInput): ProfileStalenessEvaluation {
  const analyzedSha = input.analyzedCommitSha?.trim() ?? ""
  const currentHeadSha = input.currentHeadSha?.trim() ?? ""
  if (!analyzedSha || !currentHeadSha) {
    return { stale: false }
  }
  if (isSameCommitSha(analyzedSha, currentHeadSha)) {
    return { stale: false }
  }

  const threshold =
    typeof input.commitThreshold === "number" && Number.isFinite(input.commitThreshold) && input.commitThreshold > 0
      ? Math.trunc(input.commitThreshold)
      : DEFAULT_STALE_COMMIT_THRESHOLD

  const commitsAhead = Number.isFinite(input.commitsAhead) ? Math.max(0, Math.trunc(input.commitsAhead)) : 0
  if (commitsAhead >= threshold) {
    return {
      stale: true,
      reason: `距上次分析已推进 ${commitsAhead} 个提交`,
    }
  }

  const matchedManifests: string[] = []
  const seen = new Set<string>()
  for (const file of input.changedFiles ?? []) {
    const normalized = normalizeRepoRelPath(file)
    if (!normalized || seen.has(normalized)) continue
    if (isStructuralManifestFile(normalized)) {
      seen.add(normalized)
      matchedManifests.push(normalized)
    }
  }

  if (matchedManifests.length > 0) {
    const preview = matchedManifests.slice(0, 5).join(", ")
    const suffix = matchedManifests.length > 5 ? ` 等 ${matchedManifests.length} 个文件` : ""
    return {
      stale: true,
      reason: `关键结构/配置文件变更: ${preview}${suffix}`,
    }
  }

  return { stale: false }
}

async function defaultMarkProfileStale(repoKey: string): Promise<boolean> {
  const now = Date.now()
  const updated = await db
    .update(commanderRepoProfiles)
    .set({
      status: "stale",
      updatedAt: now,
    })
    .where(and(eq(commanderRepoProfiles.repoKey, repoKey), eq(commanderRepoProfiles.status, "ready")))
    .returning({ repoKey: commanderRepoProfiles.repoKey })

  if (updated.length > 0) {
    notifyAssetChanged("commander_repo_profile")
    return true
  }
  return false
}

/**
 * Lightweight zero-token staleness scanner for locally checked-out repositories.
 * - Only inspects profiles with `status === "ready"` and a valid `analyzedCommitSha`.
 * - Never modifies `empty`, `refreshing`, `failed`, or already-`stale` profiles.
 * - Skips individual repositories silently on git failure without aborting the batch.
 */
export async function checkLocalRepoProfilesStaleness(deps: StaleDetectorDeps = {}): Promise<CheckStaleProfilesResult> {
  const listLocalRepos =
    deps.listLocalRepos ??
    (() =>
      db
        .select({
          id: repos.id,
          name: repos.name,
          gitUrl: repos.gitUrl,
          localPath: repos.localPath,
        })
        .from(repos)
        .where(eq(repos.kind, "repo")))

  const listProfiles =
    deps.listProfiles ??
    (() =>
      db
        .select({
          repoKey: commanderRepoProfiles.repoKey,
          displayName: commanderRepoProfiles.displayName,
          status: commanderRepoProfiles.status,
          analyzedCommitSha: commanderRepoProfiles.analyzedCommitSha,
        })
        .from(commanderRepoProfiles))

  const getLocalPeerId =
    deps.getLocalPeerId ??
    (async () => {
      try {
        const self = await getLocalPeerIdentity()
        return self.peerId
      } catch {
        return null
      }
    })

  const execGit = deps.runGit ?? runGit
  const markProfileStale = deps.markProfileStale ?? ((repoKey: string) => defaultMarkProfileStale(repoKey))
  const commitThreshold = deps.commitThreshold ?? DEFAULT_STALE_COMMIT_THRESHOLD
  const gitTimeoutMs = deps.gitTimeoutMs ?? DEFAULT_GIT_TIMEOUT_MS

  const [localRepos, profiles, localPeerId] = await Promise.all([listLocalRepos(), listProfiles(), getLocalPeerId()])

  const localRepoByKey = new Map<string, LocalRepoForStaleCheck>()
  for (const repo of localRepos) {
    if (!repo.localPath?.trim()) continue
    const repoKey = computeCanonicalRepoKey({
      gitUrl: repo.gitUrl,
      peerId: localPeerId,
      repoId: repo.id,
    })
    if (!localRepoByKey.has(repoKey)) {
      localRepoByKey.set(repoKey, repo)
    }
  }

  let checked = 0
  let markedStale = 0
  const staleRepos: StaleRepoEntry[] = []

  for (const profile of profiles) {
    if (profile.status !== "ready") continue
    const analyzedSha = profile.analyzedCommitSha?.trim() ?? ""
    if (!analyzedSha || !COMMIT_SHA_RE.test(analyzedSha)) continue

    const localRepo = localRepoByKey.get(profile.repoKey)
    if (!localRepo) continue

    try {
      const headRes = execGit(["rev-parse", "HEAD"], localRepo.localPath, { timeout: gitTimeoutMs })
      if (!headRes.ok) continue
      const currentHeadSha = headRes.stdout.trim()
      if (!currentHeadSha) continue

      if (isSameCommitSha(analyzedSha, currentHeadSha)) {
        checked += 1
        continue
      }

      const range = `${analyzedSha}..HEAD`
      const countRes = execGit(["rev-list", "--count", range], localRepo.localPath, { timeout: gitTimeoutMs })
      if (!countRes.ok) continue
      const commitsAhead = Number.parseInt(countRes.stdout.trim(), 10)
      if (!Number.isFinite(commitsAhead)) continue

      const diffRes = execGit(["diff", "--name-only", range], localRepo.localPath, { timeout: gitTimeoutMs })
      if (!diffRes.ok) continue
      const changedFiles = diffRes.stdout
        ? diffRes.stdout
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean)
        : []

      checked += 1
      const evaluation = evaluateProfileStaleness({
        analyzedCommitSha: analyzedSha,
        currentHeadSha,
        commitsAhead,
        changedFiles,
        commitThreshold,
      })

      if (evaluation.stale) {
        const reason = evaluation.reason ?? "仓库已更新"
        const transitioned = await markProfileStale(profile.repoKey, reason)
        if (transitioned !== false) {
          markedStale += 1
          staleRepos.push({
            repoKey: profile.repoKey,
            displayName: profile.displayName,
            reason,
          })
        }
      }
    } catch (err) {
      logger.debug({ err, repoKey: profile.repoKey, localPath: localRepo.localPath }, "stale check skipped for repo")
    }
  }

  return { checked, markedStale, staleRepos }
}
