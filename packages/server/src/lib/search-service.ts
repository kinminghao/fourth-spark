import { existsSync } from "node:fs"
import { and, count, desc, eq, inArray, isNull, not, or, type SQL, sql } from "drizzle-orm"
import { db } from "../db/index"
import { fillDerivedSessionTitles } from "../db/query"
import {
  agentMemories,
  customAgents,
  inboxStates,
  issueComments,
  issues,
  messages,
  parts,
  promptFragments,
  pullRequests,
  repos,
  scheduledTasks,
  sessions,
  todos,
} from "../db/schema"
import { runGit } from "./git-runner"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type SearchCategory =
  | "sessions"
  | "messages"
  | "issues"
  | "pulls"
  | "schedules"
  | "memories"
  | "fragments"
  | "files"

export const ALL_SEARCH_CATEGORIES: readonly SearchCategory[] = [
  "sessions",
  "messages",
  "issues",
  "pulls",
  "schedules",
  "memories",
  "fragments",
  "files",
] as const

const CATEGORY_SET = new Set<string>(ALL_SEARCH_CATEGORIES)

export interface SearchGroupResult<T> {
  items: T[]
  total: number
}

export interface SearchSessionItem {
  id: string
  repoId: string | null
  repoName: string | null
  title: string
  agent: string | null
  customAgentId: string | null
  customAgentName: string | null
  runtimeType: string
  triageStatus: string | null
  eventType: string | null
  readAt: number | null
  pinnedAt: number | null
  completedAt: number | null
  previewText: string
  updatedAt: number
  score: number
  matchSource?: string
  snippet?: string
}

export interface SearchIssueItem {
  id: string
  repoId: string
  repoName: string
  number: number
  title: string
  state: string
  htmlUrl: string | null
  labels: Array<{ id: number; name: string; color: string }>
  authorLogin: string | null
  commentCount: number
  updatedAt: number
  score: number
  matchSource?: string
  snippet?: string
}

export interface SearchPrItem {
  id: string
  repoId: string
  repoName: string
  number: number
  title: string
  state: string
  htmlUrl: string | null
  headBranch: string
  baseBranch: string
  draft: number
  authorLogin: string | null
  labels: Array<{ id: number; name: string; color: string }>
  updatedAt: number
  score: number
  matchSource?: string
  snippet?: string
}

export interface SearchScheduleItem {
  id: string
  name: string
  description: string
  repoId: string
  repoName: string
  customAgentId: string | null
  customAgentName: string | null
  scheduleType: string
  cronExpr: string | null
  enabled: boolean
  lastStatus: string | null
  nextRunAt: number | null
  updatedAt: number
  score: number
  matchSource?: string
  snippet?: string
}

export interface SearchMemoryItem {
  id: string
  customAgentId: string
  customAgentName: string
  content: string
  category: string
  importance: number
  updatedAt: number
  score: number
  matchSource?: string
  snippet?: string
}

export interface SearchFragmentItem {
  id: string
  name: string
  content: string
  repoId: string | null
  repoName: string | null
  updatedAt: number
  score: number
  matchSource?: string
  snippet?: string
}

export interface SearchMessageItem {
  id: string
  sessionId: string
  repoId: string | null
  repoName: string | null
  sessionTitle: string
  agentName: string | null
  role: string
  updatedAt: number
  score: number
  matchSource: "message" | "todo"
  snippet: string
}

export interface SearchFileItem {
  id: string
  repoId: string
  repoName: string
  path: string
  filename: string
  directory: string
  score: number
}

export interface GlobalSearchResponse {
  query: string
  tookMs: number
  groups: {
    sessions: SearchGroupResult<SearchSessionItem>
    messages: SearchGroupResult<SearchMessageItem>
    issues: SearchGroupResult<SearchIssueItem>
    pulls: SearchGroupResult<SearchPrItem>
    schedules: SearchGroupResult<SearchScheduleItem>
    memories: SearchGroupResult<SearchMemoryItem>
    fragments: SearchGroupResult<SearchFragmentItem>
    files: SearchGroupResult<SearchFileItem>
  }
}

export interface ParsedSearchQuery {
  raw: string
  tokens: string[]
  /** Positive integer extracted from a `#123` or `123` token, if any. */
  numberHint: number | null
}

export interface GlobalSearchParams {
  q?: string
  scope?: string
  repoId?: string
  limit?: number
}

// ---------------------------------------------------------------------------
// Pure helpers (exported for unit tests)
// ---------------------------------------------------------------------------

const MAX_TOKENS = 8

export function parseSearchTokens(rawQuery: string): ParsedSearchQuery {
  const raw = rawQuery.trim()
  if (!raw) return { raw: "", tokens: [], numberHint: null }

  const seen = new Set<string>()
  const tokens: string[] = []
  let numberHint: number | null = null

  for (const part of raw.toLowerCase().split(/\s+/)) {
    const clean = part.trim()
    if (!clean) continue

    const numMatch = clean.match(/^#?(\d{1,7})$/)
    if (numMatch && numberHint === null) {
      const parsed = Number.parseInt(numMatch[1], 10)
      if (Number.isSafeInteger(parsed) && parsed > 0) {
        numberHint = parsed
      }
    }

    if (!seen.has(clean)) {
      seen.add(clean)
      tokens.push(clean)
      if (tokens.length >= MAX_TOKENS) break
    }
  }

  return { raw, tokens, numberHint }
}

export function parseSearchScopes(rawScope?: string): Set<SearchCategory> {
  if (!rawScope || rawScope.trim().toLowerCase() === "all") {
    return new Set(ALL_SEARCH_CATEGORIES)
  }
  const selected = new Set<SearchCategory>()
  for (const part of rawScope.toLowerCase().split(",")) {
    const trimmed = part.trim()
    if (CATEGORY_SET.has(trimmed)) {
      selected.add(trimmed as SearchCategory)
    }
  }
  return selected.size > 0 ? selected : new Set(ALL_SEARCH_CATEGORIES)
}

export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`)
}

function toIlikePattern(token: string): string {
  return `%${escapeLikePattern(token)}%`
}

/**
 * Strips leading `#` from numeric tokens like `#42` -> `42` when matching
 * against plain text columns, while keeping the original token for `#42` checks.
 */
function numericTokenValue(token: string): number | null {
  const m = token.match(/^#?(\d{1,7})$/)
  if (!m) return null
  const n = Number.parseInt(m[1], 10)
  return Number.isSafeInteger(n) && n > 0 ? n : null
}

export function extractSnippet(
  text: string | null | undefined,
  tokens: readonly string[],
  maxLen = 110,
): string | undefined {
  if (!text) return undefined
  const normalized = text.replace(/\s+/g, " ").trim()
  if (!normalized) return undefined

  if (tokens.length === 0) {
    return normalized.length > maxLen ? `${normalized.slice(0, maxLen - 1)}…` : normalized
  }

  const lower = normalized.toLowerCase()
  let bestPos = -1
  for (const token of tokens) {
    const idx = lower.indexOf(token)
    if (idx !== -1 && (bestPos === -1 || idx < bestPos)) {
      bestPos = idx
    }
  }
  if (bestPos === -1) return undefined

  const half = Math.floor(maxLen * 0.35)
  let start = Math.max(0, bestPos - half)
  const end = Math.min(normalized.length, start + maxLen)
  if (end - start < maxLen && start > 0) {
    start = Math.max(0, end - maxLen)
  }

  const prefix = start > 0 ? "…" : ""
  const suffix = end < normalized.length ? "…" : ""
  return `${prefix}${normalized.slice(start, end).trim()}${suffix}`
}

export function computeRecencyBonus(updatedAtMs: number, nowMs = Date.now()): number {
  const ageMs = Math.max(0, nowMs - updatedAtMs)
  const dayMs = 86_400_000
  if (ageMs <= dayMs) return 10
  if (ageMs <= 7 * dayMs) return 6
  if (ageMs <= 30 * dayMs) return 3
  return 0
}

export function scoreTextMatch(
  primary: string,
  tokens: readonly string[],
  opts?: {
    number?: number
    numberHint?: number | null
    secondary?: string
    body?: string | null
    activeBonus?: boolean
    updatedAt?: number
    nowMs?: number
  },
): { score: number; matchSource?: string } {
  const nowMs = opts?.nowMs ?? Date.now()
  let score = opts?.updatedAt ? computeRecencyBonus(opts.updatedAt, nowMs) : 0
  if (opts?.activeBonus) score += 8

  if (tokens.length === 0) {
    return { score }
  }

  const lowerPrimary = primary.toLowerCase()
  const lowerSecondary = (opts?.secondary ?? "").toLowerCase()
  const lowerBody = (opts?.body ?? "").toLowerCase()
  const joined = tokens.join(" ")

  let matchSource: string | undefined

  if (opts?.number !== undefined && opts.numberHint !== null && opts.numberHint !== undefined) {
    if (opts.number === opts.numberHint) {
      score += 120
      matchSource = "number"
    }
  }

  if (lowerPrimary === joined) {
    score += 100
    matchSource ??= "title"
  } else if (lowerPrimary.startsWith(joined)) {
    score += 80
    matchSource ??= "title"
  } else if (lowerPrimary.includes(joined)) {
    score += 62
    matchSource ??= "title"
  } else {
    let primaryHits = 0
    for (const token of tokens) {
      if (lowerPrimary.includes(token)) primaryHits++
    }
    if (primaryHits === tokens.length) {
      score += 55
      matchSource ??= "title"
    } else if (primaryHits > 0) {
      score += Math.round((primaryHits / tokens.length) * 40)
      matchSource ??= "title"
    }
  }

  if (lowerSecondary) {
    let secondaryHits = 0
    for (const token of tokens) {
      if (lowerSecondary.includes(token)) secondaryHits++
    }
    if (secondaryHits > 0) {
      score += Math.round((secondaryHits / tokens.length) * 32)
      matchSource ??= "meta"
    }
  }

  if (lowerBody) {
    let bodyHits = 0
    for (const token of tokens) {
      if (lowerBody.includes(token)) bodyHits++
    }
    if (bodyHits > 0) {
      score += Math.round((bodyHits / tokens.length) * 20)
      matchSource ??= "body"
    }
  }

  return { score, matchSource }
}

// ---------------------------------------------------------------------------
// Category searchers
// ---------------------------------------------------------------------------

function emptyGroup<T>(): SearchGroupResult<T> {
  return { items: [], total: 0 }
}

async function searchIssues(
  parsed: ParsedSearchQuery,
  repoId: string | undefined,
  limit: number,
  nowMs: number,
): Promise<SearchGroupResult<SearchIssueItem>> {
  const conditions: SQL[] = []
  if (repoId) conditions.push(eq(issues.repoId, repoId))

  for (const token of parsed.tokens) {
    const pattern = toIlikePattern(token)
    const numVal = numericTokenValue(token)
    const tokenConds: SQL[] = [
      sql`${issues.title} ILIKE ${pattern} ESCAPE '\\'`,
      sql`COALESCE(${issues.body}, '') ILIKE ${pattern} ESCAPE '\\'`,
      sql`COALESCE(${issues.authorLogin}, '') ILIKE ${pattern} ESCAPE '\\'`,
      sql`${repos.name} ILIKE ${pattern} ESCAPE '\\'`,
      sql`COALESCE(${issues.labels}::text, '') ILIKE ${pattern} ESCAPE '\\'`,
      sql`EXISTS (SELECT 1 FROM ${issueComments} WHERE ${issueComments.issueId} = ${issues.id} AND ${issueComments.body} ILIKE ${pattern} ESCAPE '\\')`,
    ]
    if (numVal !== null) {
      tokenConds.push(eq(issues.number, numVal))
    }
    const combined = or(...tokenConds)
    if (combined) conditions.push(combined)
  }

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined
  const candidateLimit = Math.max(limit * 4, 40)

  const [countRows, rows] = await Promise.all([
    db.select({ total: count() }).from(issues).innerJoin(repos, eq(repos.id, issues.repoId)).where(whereClause),
    db
      .select({
        id: issues.id,
        repoId: issues.repoId,
        repoName: repos.name,
        number: issues.number,
        title: issues.title,
        body: issues.body,
        state: issues.state,
        htmlUrl: issues.htmlUrl,
        labels: issues.labels,
        authorLogin: issues.authorLogin,
        commentCount: issues.commentCount,
        updatedAt: issues.updatedAt,
      })
      .from(issues)
      .innerJoin(repos, eq(repos.id, issues.repoId))
      .where(whereClause)
      .orderBy(desc(issues.updatedAt))
      .limit(candidateLimit),
  ])

  const total = Number(countRows[0]?.total ?? 0)
  if (rows.length === 0) return { items: [], total }

  // Find rows that didn't directly match title/body/meta so we can fetch a matching comment snippet
  const commentLookupIds: string[] = []
  const scoredRows = rows.map((row) => {
    const labelText = (row.labels ?? []).map((l) => l.name).join(" ")
    const secondary = `${row.repoName} ${row.authorLogin ?? ""} ${labelText} ${row.state}`
    const { score, matchSource } = scoreTextMatch(row.title, parsed.tokens, {
      number: row.number,
      numberHint: parsed.numberHint,
      secondary,
      body: row.body,
      activeBonus: row.state === "open",
      updatedAt: row.updatedAt,
      nowMs,
    })

    const bodySnippet =
      parsed.tokens.length > 0 && matchSource !== "title" && matchSource !== "number"
        ? extractSnippet(row.body, parsed.tokens)
        : undefined

    const needsCommentSnippet = parsed.tokens.length > 0 && !matchSource && row.commentCount > 0

    if (needsCommentSnippet) {
      commentLookupIds.push(row.id)
    }

    return {
      row,
      score: needsCommentSnippet ? score + 18 : score,
      matchSource: needsCommentSnippet ? "comment" : matchSource,
      snippet: bodySnippet,
    }
  })

  if (commentLookupIds.length > 0) {
    const commentRows = await db
      .select({
        issueId: issueComments.issueId,
        body: issueComments.body,
      })
      .from(issueComments)
      .where(inArray(issueComments.issueId, commentLookupIds))
      .orderBy(desc(issueComments.updatedAt))

    const snippetByIssue = new Map<string, string>()
    for (const c of commentRows) {
      if (snippetByIssue.has(c.issueId)) continue
      const snip = extractSnippet(c.body, parsed.tokens)
      if (snip) snippetByIssue.set(c.issueId, snip)
    }

    for (const entry of scoredRows) {
      if (entry.matchSource === "comment" && !entry.snippet) {
        const snip = snippetByIssue.get(entry.row.id)
        if (snip) entry.snippet = snip
      }
    }
  }

  scoredRows.sort((a, b) => b.score - a.score || b.row.updatedAt - a.row.updatedAt)

  const items: SearchIssueItem[] = scoredRows.slice(0, limit).map(({ row, score, matchSource, snippet }) => ({
    id: row.id,
    repoId: row.repoId,
    repoName: row.repoName,
    number: row.number,
    title: row.title,
    state: row.state,
    htmlUrl: row.htmlUrl,
    labels: row.labels ?? [],
    authorLogin: row.authorLogin,
    commentCount: row.commentCount,
    updatedAt: row.updatedAt,
    score,
    matchSource,
    snippet,
  }))

  return { items, total }
}

async function searchPulls(
  parsed: ParsedSearchQuery,
  repoId: string | undefined,
  limit: number,
  nowMs: number,
): Promise<SearchGroupResult<SearchPrItem>> {
  const conditions: SQL[] = []
  if (repoId) conditions.push(eq(pullRequests.repoId, repoId))

  for (const token of parsed.tokens) {
    const pattern = toIlikePattern(token)
    const numVal = numericTokenValue(token)
    const tokenConds: SQL[] = [
      sql`${pullRequests.title} ILIKE ${pattern} ESCAPE '\\'`,
      sql`COALESCE(${pullRequests.body}, '') ILIKE ${pattern} ESCAPE '\\'`,
      sql`${pullRequests.headBranch} ILIKE ${pattern} ESCAPE '\\'`,
      sql`${pullRequests.baseBranch} ILIKE ${pattern} ESCAPE '\\'`,
      sql`COALESCE(${pullRequests.authorLogin}, '') ILIKE ${pattern} ESCAPE '\\'`,
      sql`${repos.name} ILIKE ${pattern} ESCAPE '\\'`,
      sql`COALESCE(${pullRequests.labels}::text, '') ILIKE ${pattern} ESCAPE '\\'`,
      sql`COALESCE(${pullRequests.diffStats}::text, '') ILIKE ${pattern} ESCAPE '\\'`,
    ]
    if (numVal !== null) {
      tokenConds.push(eq(pullRequests.number, numVal))
    }
    const combined = or(...tokenConds)
    if (combined) conditions.push(combined)
  }

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined
  const candidateLimit = Math.max(limit * 4, 40)

  const [countRows, rows] = await Promise.all([
    db
      .select({ total: count() })
      .from(pullRequests)
      .innerJoin(repos, eq(repos.id, pullRequests.repoId))
      .where(whereClause),
    db
      .select({
        id: pullRequests.id,
        repoId: pullRequests.repoId,
        repoName: repos.name,
        number: pullRequests.number,
        title: pullRequests.title,
        body: pullRequests.body,
        state: pullRequests.state,
        htmlUrl: pullRequests.htmlUrl,
        headBranch: pullRequests.headBranch,
        baseBranch: pullRequests.baseBranch,
        draft: pullRequests.draft,
        authorLogin: pullRequests.authorLogin,
        labels: pullRequests.labels,
        diffStats: pullRequests.diffStats,
        updatedAt: pullRequests.updatedAt,
      })
      .from(pullRequests)
      .innerJoin(repos, eq(repos.id, pullRequests.repoId))
      .where(whereClause)
      .orderBy(desc(pullRequests.updatedAt))
      .limit(candidateLimit),
  ])

  const total = Number(countRows[0]?.total ?? 0)
  if (rows.length === 0) return { items: [], total }

  const scoredRows = rows.map((row) => {
    const labelText = (row.labels ?? []).map((l) => l.name).join(" ")
    const secondary = `${row.repoName} ${row.headBranch} ${row.baseBranch} ${row.authorLogin ?? ""} ${labelText} ${row.state}`
    const matchedFiles =
      parsed.tokens.length > 0
        ? (row.diffStats ?? [])
            .map((d) => d.filename)
            .filter((fname) => {
              const lower = fname.toLowerCase()
              return parsed.tokens.some((t) => lower.includes(t))
            })
        : []

    const { score, matchSource: baseMatch } = scoreTextMatch(row.title, parsed.tokens, {
      number: row.number,
      numberHint: parsed.numberHint,
      secondary,
      body: row.body,
      activeBonus: row.state === "open",
      updatedAt: row.updatedAt,
      nowMs,
    })

    let finalScore = score
    let matchSource = baseMatch
    let snippet: string | undefined

    if (matchedFiles.length > 0 && matchSource !== "title" && matchSource !== "number") {
      matchSource ??= "file"
      finalScore += baseMatch ? 6 : 24
      snippet = `改动文件：${matchedFiles.slice(0, 2).join(", ")}${matchedFiles.length > 2 ? ` 等 ${matchedFiles.length} 个` : ""}`
    } else if (parsed.tokens.length > 0 && matchSource === "body") {
      snippet = extractSnippet(row.body, parsed.tokens)
    }

    return { row, score: finalScore, matchSource, snippet }
  })

  scoredRows.sort((a, b) => b.score - a.score || b.row.updatedAt - a.row.updatedAt)

  const items: SearchPrItem[] = scoredRows.slice(0, limit).map(({ row, score, matchSource, snippet }) => ({
    id: row.id,
    repoId: row.repoId,
    repoName: row.repoName,
    number: row.number,
    title: row.title,
    state: row.state,
    htmlUrl: row.htmlUrl,
    headBranch: row.headBranch,
    baseBranch: row.baseBranch,
    draft: row.draft,
    authorLogin: row.authorLogin,
    labels: row.labels ?? [],
    updatedAt: row.updatedAt,
    score,
    matchSource,
    snippet,
  }))

  return { items, total }
}

async function searchSessions(
  parsed: ParsedSearchQuery,
  repoId: string | undefined,
  limit: number,
  nowMs: number,
): Promise<SearchGroupResult<SearchSessionItem>> {
  const conditions: SQL[] = [isNull(sessions.parentId), not(sql`${sessions.title} LIKE '[internal]%'`)]
  if (repoId) conditions.push(eq(sessions.repoId, repoId))

  for (const token of parsed.tokens) {
    const pattern = toIlikePattern(token)
    const combined = or(
      sql`${sessions.title} ILIKE ${pattern} ESCAPE '\\'`,
      sql`COALESCE(${inboxStates.previewText}, '') ILIKE ${pattern} ESCAPE '\\'`,
      sql`COALESCE(${repos.name}, '') ILIKE ${pattern} ESCAPE '\\'`,
      sql`COALESCE(${customAgents.name}, '') ILIKE ${pattern} ESCAPE '\\'`,
      sql`COALESCE(${sessions.agent}, '') ILIKE ${pattern} ESCAPE '\\'`,
      sql`COALESCE(${sessions.directory}, '') ILIKE ${pattern} ESCAPE '\\'`,
    )
    if (combined) conditions.push(combined)
  }

  const whereClause = and(...conditions)
  const candidateLimit = Math.max(limit * 4, 40)

  const [countRows, rows] = await Promise.all([
    db
      .select({ total: count() })
      .from(sessions)
      .leftJoin(repos, eq(repos.id, sessions.repoId))
      .leftJoin(customAgents, eq(customAgents.id, sessions.customAgentId))
      .leftJoin(inboxStates, and(eq(inboxStates.sessionId, sessions.id), eq(inboxStates.itemType, "session")))
      .where(whereClause),
    db
      .select({
        id: sessions.id,
        repoId: sessions.repoId,
        repoName: repos.name,
        title: sessions.title,
        agent: sessions.agent,
        customAgentId: sessions.customAgentId,
        customAgentName: customAgents.name,
        runtimeType: sessions.runtimeType,
        triageStatus: inboxStates.triageStatus,
        eventType: inboxStates.eventType,
        readAt: inboxStates.readAt,
        pinnedAt: sessions.pinnedAt,
        completedAt: sessions.completedAt,
        previewText: inboxStates.previewText,
        timeUpdated: sessions.timeUpdated,
      })
      .from(sessions)
      .leftJoin(repos, eq(repos.id, sessions.repoId))
      .leftJoin(customAgents, eq(customAgents.id, sessions.customAgentId))
      .leftJoin(inboxStates, and(eq(inboxStates.sessionId, sessions.id), eq(inboxStates.itemType, "session")))
      .where(whereClause)
      .orderBy(desc(sessions.timeUpdated))
      .limit(candidateLimit),
  ])

  const total = Number(countRows[0]?.total ?? 0)
  if (rows.length === 0) return { items: [], total }

  const mutableRows = rows.map((r) => ({ ...r }))
  await fillDerivedSessionTitles(mutableRows)

  const scoredRows = mutableRows.map((row) => {
    const displayTitle = row.title?.trim() || "未命名会话"
    const secondary = `${row.repoName ?? ""} ${row.customAgentName ?? ""} ${row.agent ?? ""} ${row.triageStatus ?? ""}`
    const { score, matchSource } = scoreTextMatch(displayTitle, parsed.tokens, {
      secondary,
      body: row.previewText,
      activeBonus: row.eventType === "running" || row.eventType === "needs_input" || Boolean(row.pinnedAt),
      updatedAt: row.timeUpdated,
      nowMs,
    })

    const snippet =
      parsed.tokens.length > 0 && matchSource === "body" ? extractSnippet(row.previewText, parsed.tokens) : undefined

    return { row, displayTitle, score, matchSource: matchSource === "body" ? "preview" : matchSource, snippet }
  })

  scoredRows.sort((a, b) => b.score - a.score || b.row.timeUpdated - a.row.timeUpdated)

  const items: SearchSessionItem[] = scoredRows
    .slice(0, limit)
    .map(({ row, displayTitle, score, matchSource, snippet }) => ({
      id: row.id,
      repoId: row.repoId,
      repoName: row.repoName,
      title: displayTitle,
      agent: row.agent,
      customAgentId: row.customAgentId,
      customAgentName: row.customAgentName,
      runtimeType: row.runtimeType,
      triageStatus: row.triageStatus,
      eventType: row.eventType,
      readAt: row.readAt,
      pinnedAt: row.pinnedAt,
      completedAt: row.completedAt,
      previewText: row.previewText ?? "",
      updatedAt: row.timeUpdated,
      score,
      matchSource,
      snippet,
    }))

  return { items, total }
}

async function searchSchedules(
  parsed: ParsedSearchQuery,
  repoId: string | undefined,
  limit: number,
  nowMs: number,
): Promise<SearchGroupResult<SearchScheduleItem>> {
  const conditions: SQL[] = []
  if (repoId) conditions.push(eq(scheduledTasks.repoId, repoId))

  for (const token of parsed.tokens) {
    const pattern = toIlikePattern(token)
    const combined = or(
      sql`${scheduledTasks.name} ILIKE ${pattern} ESCAPE '\\'`,
      sql`${scheduledTasks.description} ILIKE ${pattern} ESCAPE '\\'`,
      sql`${scheduledTasks.prompt} ILIKE ${pattern} ESCAPE '\\'`,
      sql`COALESCE(${scheduledTasks.cronExpr}, '') ILIKE ${pattern} ESCAPE '\\'`,
      sql`COALESCE(${scheduledTasks.lastStatus}, '') ILIKE ${pattern} ESCAPE '\\'`,
      sql`${repos.name} ILIKE ${pattern} ESCAPE '\\'`,
      sql`COALESCE(${customAgents.name}, '') ILIKE ${pattern} ESCAPE '\\'`,
      sql`COALESCE(${scheduledTasks.agent}, '') ILIKE ${pattern} ESCAPE '\\'`,
    )
    if (combined) conditions.push(combined)
  }

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined
  const candidateLimit = Math.max(limit * 4, 40)

  const [countRows, rows] = await Promise.all([
    db
      .select({ total: count() })
      .from(scheduledTasks)
      .innerJoin(repos, eq(repos.id, scheduledTasks.repoId))
      .leftJoin(customAgents, eq(customAgents.id, scheduledTasks.customAgentId))
      .where(whereClause),
    db
      .select({
        id: scheduledTasks.id,
        name: scheduledTasks.name,
        description: scheduledTasks.description,
        prompt: scheduledTasks.prompt,
        repoId: scheduledTasks.repoId,
        repoName: repos.name,
        customAgentId: scheduledTasks.customAgentId,
        customAgentName: customAgents.name,
        scheduleType: scheduledTasks.scheduleType,
        cronExpr: scheduledTasks.cronExpr,
        enabled: scheduledTasks.enabled,
        lastStatus: scheduledTasks.lastStatus,
        nextRunAt: scheduledTasks.nextRunAt,
        updatedAt: scheduledTasks.updatedAt,
      })
      .from(scheduledTasks)
      .innerJoin(repos, eq(repos.id, scheduledTasks.repoId))
      .leftJoin(customAgents, eq(customAgents.id, scheduledTasks.customAgentId))
      .where(whereClause)
      .orderBy(desc(scheduledTasks.updatedAt))
      .limit(candidateLimit),
  ])

  const total = Number(countRows[0]?.total ?? 0)
  if (rows.length === 0) return { items: [], total }

  const scoredRows = rows.map((row) => {
    const secondary = `${row.description} ${row.repoName} ${row.customAgentName ?? ""} ${row.cronExpr ?? ""} ${row.lastStatus ?? ""}`
    const { score, matchSource } = scoreTextMatch(row.name, parsed.tokens, {
      secondary,
      body: row.prompt,
      activeBonus: row.enabled === 1,
      updatedAt: row.updatedAt,
      nowMs,
    })

    const snippet =
      parsed.tokens.length > 0 && matchSource === "body" ? extractSnippet(row.prompt, parsed.tokens) : undefined

    return { row, score, matchSource: matchSource === "body" ? "prompt" : matchSource, snippet }
  })

  scoredRows.sort((a, b) => b.score - a.score || b.row.updatedAt - a.row.updatedAt)

  const items: SearchScheduleItem[] = scoredRows.slice(0, limit).map(({ row, score, matchSource, snippet }) => ({
    id: row.id,
    name: row.name,
    description: row.description,
    repoId: row.repoId,
    repoName: row.repoName,
    customAgentId: row.customAgentId,
    customAgentName: row.customAgentName,
    scheduleType: row.scheduleType,
    cronExpr: row.cronExpr,
    enabled: row.enabled === 1,
    lastStatus: row.lastStatus,
    nextRunAt: row.nextRunAt,
    updatedAt: row.updatedAt,
    score,
    matchSource,
    snippet,
  }))

  return { items, total }
}

async function searchMemories(
  parsed: ParsedSearchQuery,
  limit: number,
  nowMs: number,
): Promise<SearchGroupResult<SearchMemoryItem>> {
  const conditions: SQL[] = [isNull(agentMemories.supersededBy), sql`${customAgents.isSystem} < 2`]

  for (const token of parsed.tokens) {
    const pattern = toIlikePattern(token)
    const combined = or(
      sql`${agentMemories.content} ILIKE ${pattern} ESCAPE '\\'`,
      sql`${agentMemories.category} ILIKE ${pattern} ESCAPE '\\'`,
      sql`${customAgents.name} ILIKE ${pattern} ESCAPE '\\'`,
    )
    if (combined) conditions.push(combined)
  }

  const whereClause = and(...conditions)
  const candidateLimit = Math.max(limit * 4, 40)

  const [countRows, rows] = await Promise.all([
    db
      .select({ total: count() })
      .from(agentMemories)
      .innerJoin(customAgents, eq(customAgents.id, agentMemories.customAgentId))
      .where(whereClause),
    db
      .select({
        id: agentMemories.id,
        customAgentId: agentMemories.customAgentId,
        customAgentName: customAgents.name,
        content: agentMemories.content,
        category: agentMemories.category,
        importance: agentMemories.importance,
        updatedAt: agentMemories.updatedAt,
      })
      .from(agentMemories)
      .innerJoin(customAgents, eq(customAgents.id, agentMemories.customAgentId))
      .where(whereClause)
      .orderBy(desc(agentMemories.importance), desc(agentMemories.updatedAt))
      .limit(candidateLimit),
  ])

  const total = Number(countRows[0]?.total ?? 0)
  if (rows.length === 0) return { items: [], total }

  const scoredRows = rows.map((row) => {
    const secondary = `${row.customAgentName} ${row.category}`
    const { score, matchSource } = scoreTextMatch(row.content, parsed.tokens, {
      secondary,
      activeBonus: row.importance >= 0.75,
      updatedAt: row.updatedAt,
      nowMs,
    })
    const snippet = extractSnippet(row.content, parsed.tokens, 110)
    return {
      row,
      score: score + Math.round(row.importance * 10),
      matchSource: matchSource === "title" ? "content" : matchSource,
      snippet,
    }
  })

  scoredRows.sort((a, b) => b.score - a.score || b.row.updatedAt - a.row.updatedAt)

  const items: SearchMemoryItem[] = scoredRows.slice(0, limit).map(({ row, score, matchSource, snippet }) => ({
    id: row.id,
    customAgentId: row.customAgentId,
    customAgentName: row.customAgentName,
    content: row.content,
    category: row.category,
    importance: row.importance,
    updatedAt: row.updatedAt,
    score,
    matchSource,
    snippet,
  }))

  return { items, total }
}

async function searchFragments(
  parsed: ParsedSearchQuery,
  repoId: string | undefined,
  limit: number,
  nowMs: number,
): Promise<SearchGroupResult<SearchFragmentItem>> {
  const conditions: SQL[] = []
  if (repoId) {
    const scopeCond = or(eq(promptFragments.repoId, repoId), isNull(promptFragments.repoId))
    if (scopeCond) conditions.push(scopeCond)
  }

  for (const token of parsed.tokens) {
    const pattern = toIlikePattern(token)
    const combined = or(
      sql`${promptFragments.name} ILIKE ${pattern} ESCAPE '\\'`,
      sql`${promptFragments.content} ILIKE ${pattern} ESCAPE '\\'`,
      sql`COALESCE(${repos.name}, '') ILIKE ${pattern} ESCAPE '\\'`,
    )
    if (combined) conditions.push(combined)
  }

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined
  const candidateLimit = Math.max(limit * 4, 40)

  const [countRows, rows] = await Promise.all([
    db
      .select({ total: count() })
      .from(promptFragments)
      .leftJoin(repos, eq(repos.id, promptFragments.repoId))
      .where(whereClause),
    db
      .select({
        id: promptFragments.id,
        name: promptFragments.name,
        content: promptFragments.content,
        repoId: promptFragments.repoId,
        repoName: repos.name,
        updatedAt: promptFragments.updatedAt,
      })
      .from(promptFragments)
      .leftJoin(repos, eq(repos.id, promptFragments.repoId))
      .where(whereClause)
      .orderBy(desc(promptFragments.updatedAt))
      .limit(candidateLimit),
  ])

  const total = Number(countRows[0]?.total ?? 0)
  if (rows.length === 0) return { items: [], total }

  const scoredRows = rows.map((row) => {
    const { score, matchSource } = scoreTextMatch(row.name, parsed.tokens, {
      secondary: row.repoName ?? "全局",
      body: row.content,
      updatedAt: row.updatedAt,
      nowMs,
    })
    const snippet =
      parsed.tokens.length > 0 && matchSource === "body"
        ? extractSnippet(row.content, parsed.tokens)
        : extractSnippet(row.content, [], 90)
    return { row, score, matchSource: matchSource === "body" ? "content" : matchSource, snippet }
  })

  scoredRows.sort((a, b) => b.score - a.score || b.row.updatedAt - a.row.updatedAt)

  const items: SearchFragmentItem[] = scoredRows.slice(0, limit).map(({ row, score, matchSource, snippet }) => ({
    id: row.id,
    name: row.name,
    content: row.content,
    repoId: row.repoId,
    repoName: row.repoName,
    updatedAt: row.updatedAt,
    score,
    matchSource,
    snippet,
  }))

  return { items, total }
}

// ---------------------------------------------------------------------------
// Conversation full-text (parts + todos) & local repo file search
// ---------------------------------------------------------------------------

export function shouldSearchFullText(parsed: ParsedSearchQuery, explicitScope: boolean): boolean {
  if (parsed.tokens.length === 0) return false
  if (explicitScope) return true
  return parsed.raw.length >= 2 || /[\u4e00-\u9fff]/.test(parsed.raw)
}

function extractPathInitials(text: string): string {
  const partsList = text
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .split(/[\s/_.-]+/)
    .filter(Boolean)
  return partsList
    .map((p) => p[0] ?? "")
    .join("")
    .toLowerCase()
}

export function scoreFilePath(filePath: string, repoName: string, tokens: readonly string[]): number | null {
  if (tokens.length === 0) return 10

  const slashIdx = filePath.lastIndexOf("/")
  const filename = slashIdx >= 0 ? filePath.slice(slashIdx + 1) : filePath
  const lowerFilename = filename.toLowerCase()
  const lowerPath = filePath.toLowerCase()
  const lowerCombined = `${repoName.toLowerCase()}/${lowerPath}`
  const initials = extractPathInitials(filename)

  for (const token of tokens) {
    const directHit = lowerCombined.includes(token)
    const initialsHit = token.length >= 2 && /^[a-z0-9]+$/.test(token) && initials.includes(token)
    if (!directHit && !initialsHit) return null
  }

  const joined = tokens.join(" ")
  let score = 0

  if (lowerFilename === joined) {
    score += 105
  } else if (lowerFilename.startsWith(joined)) {
    score += 85
  } else if (lowerFilename.includes(joined)) {
    score += 65
  } else {
    let nameHits = 0
    for (const token of tokens) {
      if (lowerFilename.includes(token)) nameHits += 1
      else if (token.length >= 2 && initials.includes(token)) nameHits += 0.75
    }
    if (nameHits > 0) {
      score += Math.round((nameHits / tokens.length) * 55)
    } else if (tokens.every((t) => lowerPath.includes(t))) {
      score += 40
    } else {
      score += 25
    }
  }

  // Prefer shallower paths slightly on ties
  const depth = filePath.split("/").length
  score += Math.max(0, 8 - depth)
  return score
}

async function searchMessages(
  parsed: ParsedSearchQuery,
  repoId: string | undefined,
  limit: number,
  nowMs: number,
  explicitScope: boolean,
): Promise<SearchGroupResult<SearchMessageItem>> {
  if (!shouldSearchFullText(parsed, explicitScope)) {
    return emptyGroup<SearchMessageItem>()
  }

  const partConditions: SQL[] = [
    eq(parts.type, "text"),
    isNull(sessions.parentId),
    not(sql`${sessions.title} LIKE '[internal]%'`),
  ]
  const todoConditions: SQL[] = [isNull(sessions.parentId), not(sql`${sessions.title} LIKE '[internal]%'`)]

  if (repoId) {
    partConditions.push(eq(sessions.repoId, repoId))
    todoConditions.push(eq(sessions.repoId, repoId))
  }

  const partTextExpr = sql`COALESCE(${parts.data}->>'text', ${parts.data}->>'content', '')`
  for (const token of parsed.tokens) {
    const pattern = toIlikePattern(token)
    partConditions.push(sql`${partTextExpr} ILIKE ${pattern} ESCAPE '\\'`)
    todoConditions.push(sql`${todos.content} ILIKE ${pattern} ESCAPE '\\'`)
  }

  const partWhere = and(...partConditions)
  const todoWhere = and(...todoConditions)
  const candidateLimit = Math.max(limit * 4, 40)

  const [partCountRows, partRows, todoCountRows, todoRows] = await Promise.all([
    db
      .select({ total: sql<number>`COUNT(DISTINCT ${parts.sessionId})` })
      .from(parts)
      .innerJoin(sessions, eq(sessions.id, parts.sessionId))
      .where(partWhere),
    db
      .select({
        id: parts.id,
        sessionId: parts.sessionId,
        repoId: sessions.repoId,
        repoName: repos.name,
        sessionTitle: sessions.title,
        agent: sessions.agent,
        customAgentName: customAgents.name,
        role: messages.role,
        text: sql<string>`COALESCE(${parts.data}->>'text', ${parts.data}->>'content', '')`,
        timeUpdated: parts.timeUpdated,
      })
      .from(parts)
      .innerJoin(messages, eq(messages.id, parts.messageId))
      .innerJoin(sessions, eq(sessions.id, parts.sessionId))
      .leftJoin(repos, eq(repos.id, sessions.repoId))
      .leftJoin(customAgents, eq(customAgents.id, sessions.customAgentId))
      .where(partWhere)
      .orderBy(desc(parts.timeUpdated))
      .limit(candidateLimit),
    db
      .select({ total: sql<number>`COUNT(DISTINCT ${todos.sessionId})` })
      .from(todos)
      .innerJoin(sessions, eq(sessions.id, todos.sessionId))
      .where(todoWhere),
    db
      .select({
        sessionId: todos.sessionId,
        position: todos.position,
        content: todos.content,
        status: todos.status,
        repoId: sessions.repoId,
        repoName: repos.name,
        sessionTitle: sessions.title,
        agent: sessions.agent,
        customAgentName: customAgents.name,
        timeUpdated: todos.timeUpdated,
      })
      .from(todos)
      .innerJoin(sessions, eq(sessions.id, todos.sessionId))
      .leftJoin(repos, eq(repos.id, sessions.repoId))
      .leftJoin(customAgents, eq(customAgents.id, sessions.customAgentId))
      .where(todoWhere)
      .orderBy(desc(todos.timeUpdated))
      .limit(Math.max(limit * 2, 20)),
  ])

  const bySession = new Map<string, SearchMessageItem & { idForTitle: string; title: string }>()

  for (const row of partRows) {
    const snippet = extractSnippet(row.text, parsed.tokens, 115) ?? extractSnippet(row.text, [], 115) ?? ""
    const { score } = scoreTextMatch(row.sessionTitle || "", parsed.tokens, {
      body: row.text,
      updatedAt: row.timeUpdated,
      nowMs,
    })
    const finalScore = score + 22
    const existing = bySession.get(row.sessionId)
    if (!existing || finalScore > existing.score) {
      bySession.set(row.sessionId, {
        id: `part:${row.id}`,
        idForTitle: row.sessionId,
        title: row.sessionTitle,
        sessionId: row.sessionId,
        repoId: row.repoId,
        repoName: row.repoName,
        sessionTitle: row.sessionTitle,
        agentName: row.customAgentName ?? row.agent,
        role: row.role,
        updatedAt: row.timeUpdated,
        score: finalScore,
        matchSource: "message",
        snippet,
      })
    }
  }

  for (const row of todoRows) {
    const snippet = extractSnippet(row.content, parsed.tokens, 115) ?? row.content
    const { score } = scoreTextMatch(row.content, parsed.tokens, {
      activeBonus: row.status !== "completed" && row.status !== "cancelled",
      updatedAt: row.timeUpdated,
      nowMs,
    })
    const finalScore = score + 16
    const existing = bySession.get(row.sessionId)
    if (!existing || finalScore > existing.score) {
      bySession.set(row.sessionId, {
        id: `todo:${row.sessionId}:${row.position}`,
        idForTitle: row.sessionId,
        title: row.sessionTitle,
        sessionId: row.sessionId,
        repoId: row.repoId,
        repoName: row.repoName,
        sessionTitle: row.sessionTitle,
        agentName: row.customAgentName ?? row.agent,
        role: "todo",
        updatedAt: row.timeUpdated,
        score: finalScore,
        matchSource: "todo",
        snippet,
      })
    }
  }

  const deduped = Array.from(bySession.values())
  if (deduped.length === 0) {
    return emptyGroup<SearchMessageItem>()
  }

  // Fill derived titles for untitled sessions
  const titleTargets = deduped.map((d) => ({ id: d.sessionId, title: d.sessionTitle }))
  await fillDerivedSessionTitles(titleTargets)
  const titleMap = new Map(titleTargets.map((t) => [t.id, t.title]))

  deduped.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt)

  const approxTotal = Math.max(
    deduped.length,
    Number(partCountRows[0]?.total ?? 0),
    Number(todoCountRows[0]?.total ?? 0),
  )

  const items: SearchMessageItem[] = deduped.slice(0, limit).map((item) => ({
    id: item.id,
    sessionId: item.sessionId,
    repoId: item.repoId,
    repoName: item.repoName,
    sessionTitle: titleMap.get(item.sessionId)?.trim() || "未命名会话",
    agentName: item.agentName,
    role: item.role,
    updatedAt: item.updatedAt,
    score: item.score,
    matchSource: item.matchSource,
    snippet: item.snippet,
  }))

  return { items, total: approxTotal }
}

interface RepoFileCacheEntry {
  files: string[]
  cachedAt: number
}

const FILE_CACHE_TTL_MS = 20_000
const MAX_FILES_PER_REPO = 10_000
const MAX_REPOS_FOR_FILE_SEARCH = 8
const repoFileCache = new Map<string, RepoFileCacheEntry>()

function listRepoFilesCached(repoId: string, localPath: string, nowMs: number): string[] {
  const cached = repoFileCache.get(repoId)
  if (cached && nowMs - cached.cachedAt < FILE_CACHE_TTL_MS) {
    return cached.files
  }

  if (!existsSync(localPath)) {
    repoFileCache.set(repoId, { files: [], cachedAt: nowMs })
    return []
  }

  const res = runGit(["ls-files", "--cached", "--others", "--exclude-standard"], localPath, { timeout: 3_000 })
  if (!res.ok) {
    return cached?.files ?? []
  }

  const files = res.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, MAX_FILES_PER_REPO)

  repoFileCache.set(repoId, { files, cachedAt: nowMs })
  return files
}

async function searchFiles(
  parsed: ParsedSearchQuery,
  repoId: string | undefined,
  limit: number,
  nowMs: number,
  explicitScope: boolean,
): Promise<SearchGroupResult<SearchFileItem>> {
  if (!explicitScope && parsed.raw.length < 2) {
    return emptyGroup<SearchFileItem>()
  }

  const repoRows = repoId
    ? await db
        .select({ id: repos.id, name: repos.name, localPath: repos.localPath })
        .from(repos)
        .where(eq(repos.id, repoId))
    : await db
        .select({ id: repos.id, name: repos.name, localPath: repos.localPath })
        .from(repos)
        .where(eq(repos.kind, "repo"))
        .orderBy(desc(repos.updatedAt))
        .limit(MAX_REPOS_FOR_FILE_SEARCH)

  if (repoRows.length === 0) return emptyGroup<SearchFileItem>()

  const matches: SearchFileItem[] = []
  let total = 0

  for (const repo of repoRows) {
    const filePaths = listRepoFilesCached(repo.id, repo.localPath, nowMs)
    for (const filePath of filePaths) {
      const score = scoreFilePath(filePath, repo.name, parsed.tokens)
      if (score === null) continue
      total++
      const slashIdx = filePath.lastIndexOf("/")
      const filename = slashIdx >= 0 ? filePath.slice(slashIdx + 1) : filePath
      const directory = slashIdx >= 0 ? filePath.slice(0, slashIdx) : ""
      matches.push({
        id: `${repo.id}:${filePath}`,
        repoId: repo.id,
        repoName: repo.name,
        path: filePath,
        filename,
        directory,
        score,
      })
    }
  }

  matches.sort((a, b) => b.score - a.score || a.path.length - b.path.length || a.path.localeCompare(b.path))
  return { items: matches.slice(0, limit), total }
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

export async function runGlobalSearch(params: GlobalSearchParams): Promise<GlobalSearchResponse> {
  const startedAt = Date.now()
  const parsed = parseSearchTokens(params.q ?? "")
  const scopes = parseSearchScopes(params.scope)
  const isAllScopes = scopes.size === ALL_SEARCH_CATEGORIES.length
  const repoId = params.repoId?.trim() || undefined

  const defaultLimit = isAllScopes ? 8 : 25
  const rawLimit = params.limit ?? defaultLimit
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.floor(rawLimit), 1), 50) : defaultLimit

  const [sessionsRes, messagesRes, issuesRes, pullsRes, schedulesRes, memoriesRes, fragmentsRes, filesRes] =
    await Promise.all([
      scopes.has("sessions")
        ? searchSessions(parsed, repoId, limit, startedAt)
        : Promise.resolve(emptyGroup<SearchSessionItem>()),
      scopes.has("messages")
        ? searchMessages(parsed, repoId, limit, startedAt, !isAllScopes)
        : Promise.resolve(emptyGroup<SearchMessageItem>()),
      scopes.has("issues")
        ? searchIssues(parsed, repoId, limit, startedAt)
        : Promise.resolve(emptyGroup<SearchIssueItem>()),
      scopes.has("pulls") ? searchPulls(parsed, repoId, limit, startedAt) : Promise.resolve(emptyGroup<SearchPrItem>()),
      scopes.has("schedules")
        ? searchSchedules(parsed, repoId, limit, startedAt)
        : Promise.resolve(emptyGroup<SearchScheduleItem>()),
      scopes.has("memories")
        ? searchMemories(parsed, limit, startedAt)
        : Promise.resolve(emptyGroup<SearchMemoryItem>()),
      scopes.has("fragments")
        ? searchFragments(parsed, repoId, limit, startedAt)
        : Promise.resolve(emptyGroup<SearchFragmentItem>()),
      scopes.has("files")
        ? searchFiles(parsed, repoId, limit, startedAt, !isAllScopes)
        : Promise.resolve(emptyGroup<SearchFileItem>()),
    ])

  return {
    query: parsed.raw,
    tookMs: Math.max(0, Date.now() - startedAt),
    groups: {
      sessions: sessionsRes,
      messages: messagesRes,
      issues: issuesRes,
      pulls: pullsRes,
      schedules: schedulesRes,
      memories: memoriesRes,
      fragments: fragmentsRes,
      files: filesRes,
    },
  }
}
