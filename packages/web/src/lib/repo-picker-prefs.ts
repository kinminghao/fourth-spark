import type { Repo } from "./api-client"

const PINNED_REPOS_KEY = "fourth-spark:pinned-repos"
const DISPATCH_USAGE_KEY = "fourth-spark:repo-dispatch-usage"

export interface RepoUsageEntry {
  count: number
  lastUsedAt: number
}

export interface RepoVisualStyle {
  bg: string
  text: string
  ring: string
  dot: string
  monogram: string
}

// Static Tailwind class strings so Tailwind picks up every color token.
const REPO_VISUAL_PALETTE = [
  { bg: "bg-blue-500/15", text: "text-blue-500", ring: "ring-blue-500/30", dot: "bg-blue-500" },
  { bg: "bg-emerald-500/15", text: "text-emerald-500", ring: "ring-emerald-500/30", dot: "bg-emerald-500" },
  { bg: "bg-purple-500/15", text: "text-purple-500", ring: "ring-purple-500/30", dot: "bg-purple-500" },
  { bg: "bg-amber-500/15", text: "text-amber-500", ring: "ring-amber-500/30", dot: "bg-amber-500" },
  { bg: "bg-rose-500/15", text: "text-rose-500", ring: "ring-rose-500/30", dot: "bg-rose-500" },
  { bg: "bg-cyan-500/15", text: "text-cyan-500", ring: "ring-cyan-500/30", dot: "bg-cyan-500" },
  { bg: "bg-indigo-500/15", text: "text-indigo-500", ring: "ring-indigo-500/30", dot: "bg-indigo-500" },
  { bg: "bg-orange-500/15", text: "text-orange-500", ring: "ring-orange-500/30", dot: "bg-orange-500" },
] as const

export function splitRepoDisplay(repo: Pick<Repo, "name" | "localPath">): {
  shortName: string
  namespace: string | null
} {
  const name = repo.name.trim()
  const slash = name.lastIndexOf("/")
  if (slash > 0) {
    return {
      shortName: name.slice(slash + 1),
      namespace: name.slice(0, slash),
    }
  }
  const cleanPath = (repo.localPath ?? "").replace(/\\/g, "/").replace(/\/+$/, "")
  const parts = cleanPath.split("/").filter(Boolean)
  const parent = parts.length >= 2 ? parts[parts.length - 2] : null
  return {
    shortName: name || parts[parts.length - 1] || "repo",
    namespace: parent,
  }
}

function hashString(input: string): number {
  let hash = 2166136261
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

function makeMonogram(shortName: string): string {
  const trimmed = shortName.trim()
  if (!trimmed) return "?"

  const tokens = trimmed.split(/[-_.\s/]+/).filter(Boolean)
  if (tokens.length >= 2) {
    return `${tokens[0].charAt(0)}${tokens[1].charAt(0)}`.toUpperCase()
  }

  const camelParts = trimmed.match(/[A-Z][a-z0-9]*/g)
  if (camelParts && camelParts.length >= 2) {
    return `${camelParts[0].charAt(0)}${camelParts[1].charAt(0)}`.toUpperCase()
  }

  return Array.from(trimmed).slice(0, 2).join("").toUpperCase()
}

export function repoVisual(repoNameOrShort: string): RepoVisualStyle {
  const trimmed = repoNameOrShort.trim()
  const idx = trimmed.lastIndexOf("/")
  const shortName = idx >= 0 ? trimmed.slice(idx + 1) : trimmed
  const palette = REPO_VISUAL_PALETTE[hashString(shortName.toLowerCase()) % REPO_VISUAL_PALETTE.length]
  return {
    ...palette,
    monogram: makeMonogram(shortName),
  }
}

export function loadPinnedRepos(): string[] {
  try {
    const raw = localStorage.getItem(PINNED_REPOS_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return Array.from(new Set(parsed.filter((v): v is string => typeof v === "string" && v.trim().length > 0)))
  } catch {
    return []
  }
}

export function savePinnedRepos(ids: readonly string[]): void {
  try {
    localStorage.setItem(PINNED_REPOS_KEY, JSON.stringify(ids))
  } catch {
    // ignore storage errors
  }
}

export function togglePinnedRepo(repoId: string): string[] {
  const current = loadPinnedRepos()
  const exists = current.includes(repoId)
  const next = exists ? current.filter((id) => id !== repoId) : [repoId, ...current]
  savePinnedRepos(next)
  return next
}

export function loadRepoDispatchUsage(): Record<string, RepoUsageEntry> {
  try {
    const raw = localStorage.getItem(DISPATCH_USAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
    const result: Record<string, RepoUsageEntry> = {}
    for (const [id, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (!entry || typeof entry !== "object") continue
      const count = Number((entry as { count?: unknown }).count)
      const lastUsedAt = Number((entry as { lastUsedAt?: unknown }).lastUsedAt)
      if (Number.isFinite(count) && count > 0) {
        result[id] = { count: Math.floor(count), lastUsedAt: Number.isFinite(lastUsedAt) ? lastUsedAt : 0 }
      }
    }
    return result
  } catch {
    return {}
  }
}

export function recordRepoDispatch(repoId: string, now = Date.now()): Record<string, RepoUsageEntry> {
  const usage = loadRepoDispatchUsage()
  const prev = usage[repoId]
  const next: Record<string, RepoUsageEntry> = {
    ...usage,
    [repoId]: {
      count: (prev?.count ?? 0) + 1,
      lastUsedAt: now,
    },
  }
  try {
    localStorage.setItem(DISPATCH_USAGE_KEY, JSON.stringify(next))
  } catch {
    // ignore storage errors
  }
  return next
}

export interface RankedRepoItem {
  repo: Repo
  shortName: string
  namespace: string | null
  visual: RepoVisualStyle
  pinned: boolean
  frequent: boolean
  usageCount: number
  runningCount: number
  score: number
}

export interface RankReposOptions {
  pinnedIds?: readonly string[]
  usage?: Readonly<Record<string, RepoUsageEntry>>
  projectOrder?: readonly string[]
  activityCounts?: Readonly<Record<string, number>>
  runningCounts?: Readonly<Record<string, number>>
  query?: string
  now?: number
}

const DAY_MS = 24 * 60 * 60 * 1000
const MAX_FREQUENT_HIGHLIGHTS = 4

function computeFrecency(entry: RepoUsageEntry | undefined, activityCount: number, now: number): number {
  let score = 0
  if (entry && entry.count > 0) {
    const ageDays = Math.max(0, (now - entry.lastUsedAt) / DAY_MS)
    const recencyWeight = ageDays <= 1 ? 3 : ageDays <= 7 ? 2 : ageDays <= 30 ? 1.2 : 0.6
    score += entry.count * 10 * recencyWeight
  }
  if (activityCount > 0) {
    score += Math.min(activityCount, 20) * 3
  }
  return score
}

function matchSearchScore(
  queryLower: string,
  shortName: string,
  fullName: string,
  namespace: string | null,
  branch: string | null,
  localPath: string,
): number {
  const shortLower = shortName.toLowerCase()
  if (shortLower === queryLower) return 100
  if (shortLower.startsWith(queryLower)) return 80
  if (shortLower.includes(queryLower)) return 60
  if (fullName.toLowerCase().includes(queryLower)) return 45
  if (namespace?.toLowerCase().includes(queryLower)) return 35
  if (branch?.toLowerCase().includes(queryLower)) return 25
  if (localPath.toLowerCase().includes(queryLower)) return 15
  return 0
}

export function rankReposForPicker(repos: readonly Repo[], opts: RankReposOptions = {}): RankedRepoItem[] {
  const pinnedIds = opts.pinnedIds ?? []
  const usage = opts.usage ?? {}
  const projectOrder = opts.projectOrder ?? []
  const activityCounts = opts.activityCounts ?? {}
  const runningCounts = opts.runningCounts ?? {}
  const queryLower = (opts.query ?? "").trim().toLowerCase()
  const now = opts.now ?? Date.now()

  const pinnedRank = new Map<string, number>()
  pinnedIds.forEach((id, idx) => {
    if (!pinnedRank.has(id)) pinnedRank.set(id, idx)
  })

  const orderRank = new Map<string, number>()
  projectOrder.forEach((id, idx) => {
    if (!orderRank.has(id)) orderRank.set(id, idx)
  })

  const items: Array<RankedRepoItem & { searchScore: number; pinnedIndex: number; orderIndex: number }> = []

  for (const repo of repos) {
    const { shortName, namespace } = splitRepoDisplay(repo)
    const searchScore = queryLower
      ? matchSearchScore(queryLower, shortName, repo.name, namespace, repo.branch, repo.localPath)
      : 1
    if (queryLower && searchScore === 0) continue

    const entry = usage[repo.id]
    const activity = activityCounts[repo.id] ?? 0
    const score = computeFrecency(entry, activity, now)
    const pinnedIndex = pinnedRank.get(repo.id) ?? Number.POSITIVE_INFINITY
    const orderIndex = orderRank.get(repo.id) ?? Number.POSITIVE_INFINITY

    items.push({
      repo,
      shortName,
      namespace,
      visual: repoVisual(shortName),
      pinned: Number.isFinite(pinnedIndex),
      frequent: false,
      usageCount: entry?.count ?? 0,
      runningCount: runningCounts[repo.id] ?? 0,
      score,
      searchScore,
      pinnedIndex,
      orderIndex,
    })
  }

  items.sort((a, b) => {
    if (queryLower && a.searchScore !== b.searchScore) {
      return b.searchScore - a.searchScore
    }
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    if (a.pinned && b.pinned && a.pinnedIndex !== b.pinnedIndex) {
      return a.pinnedIndex - b.pinnedIndex
    }
    if (a.score !== b.score) return b.score - a.score
    if (a.orderIndex !== b.orderIndex) return a.orderIndex - b.orderIndex
    return a.shortName.localeCompare(b.shortName)
  })

  let frequentMarked = 0
  for (const item of items) {
    if (!item.pinned && item.score > 0 && frequentMarked < MAX_FREQUENT_HIGHLIGHTS) {
      item.frequent = true
      frequentMarked += 1
    }
  }

  return items.map(({ searchScore: _s, pinnedIndex: _p, orderIndex: _o, ...rest }) => rest)
}
