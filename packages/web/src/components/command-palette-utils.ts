import type { ReactNode } from "react"

export type CommandScope =
  | "all"
  | "sessions"
  | "messages"
  | "issues"
  | "pulls"
  | "dev"
  | "agents"
  | "schedules"
  | "knowledge"
  | "files"
  | "commands"

export interface CommandSecondaryAction {
  label: string
  onRun: () => void
}

export interface CommandItem {
  id: string
  group: string
  /** Optional canonical category key used for grouping/expansion. */
  category?: Exclude<CommandScope, "all" | "dev"> | "repos" | "recent"
  label: string
  subtitle?: string
  /** Contextual matched excerpt (from body/comment/prompt/memory/changed file). */
  snippet?: string
  /** Subtle badge explaining where the match came from (e.g. "正文", "评论", "改动文件"). */
  matchLabel?: string
  keywords?: string
  badge?: string
  score?: number
  icon: ReactNode
  onSelect: () => void
  /** Optional secondary shortcut action triggered by Cmd/Ctrl+Enter or clicking the action pill. */
  secondaryAction?: CommandSecondaryAction
}

export interface ParsedPaletteInput {
  /** Scope inferred from prefix shortcut (`#`, `@`, `>`, `!`, `$`), or null if none. */
  prefixScope: CommandScope | null
  /** Human-readable label for the active prefix shortcut. */
  prefixLabel: string | null
  /** Query string with prefix stripped (for `#42`, keeps `#42` so number search works). */
  cleanQuery: string
  /** Lowercased search tokens used for matching & highlighting. */
  tokens: string[]
}

export interface HighlightSegment {
  text: string
  match: boolean
}

export type RecentVisitKind = "session" | "issue" | "pr" | "agent" | "repo" | "schedule" | "memory" | "fragment"

export interface RecentVisitRecord {
  id: string
  kind: RecentVisitKind
  label: string
  subtitle?: string
  badge?: string
  /** Target SPA route to navigate to. */
  path: string
  /** Optional repoId to activate when selecting a repo visit. */
  repoId?: string
  /** Optional inbox sessionId when opening in inbox. */
  inboxSessionId?: string
  ts: number
}

const RECENT_STORAGE_KEY = "fs:cmdk-recent:v1"
const MAX_RECENT_ITEMS = 8

// ---------------------------------------------------------------------------
// Prefix parsing
// ---------------------------------------------------------------------------

export function parsePaletteInput(rawInput: string): ParsedPaletteInput {
  const trimmedStart = rawInput.trimStart()
  if (!trimmedStart) {
    return { prefixScope: null, prefixLabel: null, cleanQuery: "", tokens: [] }
  }

  let prefixScope: CommandScope | null = null
  let prefixLabel: string | null = null
  let cleanQuery = trimmedStart.trim()

  const firstChar = trimmedStart[0]
  if (firstChar === ">") {
    prefixScope = "commands"
    prefixLabel = "命令"
    cleanQuery = trimmedStart.slice(1).trim()
  } else if (firstChar === "@") {
    prefixScope = "agents"
    prefixLabel = "协作者"
    cleanQuery = trimmedStart.slice(1).trim()
  } else if (firstChar === "!") {
    prefixScope = "schedules"
    prefixLabel = "定时任务"
    cleanQuery = trimmedStart.slice(1).trim()
  } else if (firstChar === "$") {
    prefixScope = "sessions"
    prefixLabel = "会话"
    cleanQuery = trimmedStart.slice(1).trim()
  } else if (firstChar === "?") {
    prefixScope = "messages"
    prefixLabel = "对话全文"
    cleanQuery = trimmedStart.slice(1).trim()
  } else if (firstChar === "/") {
    prefixScope = "files"
    prefixLabel = "文件"
    cleanQuery = trimmedStart.slice(1).trim()
  } else if (firstChar === "#") {
    prefixScope = "dev"
    prefixLabel = "Issues · PRs"
    const rest = trimmedStart.slice(1)
    // `#42` or `#42 sidebar` -> keep `#42` as token; `# sidebar` -> strip `# `
    cleanQuery = /^\d/.test(rest) ? trimmedStart.trim() : rest.trim()
  }

  const tokens = cleanQuery
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean)

  return { prefixScope, prefixLabel, cleanQuery, tokens }
}

// ---------------------------------------------------------------------------
// Local matching & scoring
// ---------------------------------------------------------------------------

/**
 * Extracts word-boundary initials from an ASCII/mixed label:
 * e.g. "fourth-spark" -> "fs", "Code Reviewer" -> "cr", "PullRequests" -> "pr".
 */
export function extractInitials(text: string): string {
  const parts = text
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .split(/[\s/_.:-]+/)
    .filter(Boolean)
  return parts
    .map((p) => p[0] ?? "")
    .join("")
    .toLowerCase()
}

function matchesToken(haystack: string, initials: string, token: string): boolean {
  if (haystack.includes(token)) return true
  if (token.length >= 2 && /^[a-z0-9]+$/.test(token) && initials.includes(token)) {
    return true
  }
  return false
}

export function scoreCommandItem(item: CommandItem, tokens: readonly string[]): number | null {
  if (tokens.length === 0) return item.score ?? 0

  const labelLower = item.label.toLowerCase()
  const subtitleLower = (item.subtitle ?? "").toLowerCase()
  const keywordsLower = (item.keywords ?? "").toLowerCase()
  const groupLower = item.group.toLowerCase()
  const haystack = `${labelLower} ${subtitleLower} ${keywordsLower} ${groupLower}`
  const labelInitials = extractInitials(item.label)
  const keywordInitials = extractInitials(`${item.label} ${item.keywords ?? ""}`)

  for (const token of tokens) {
    if (!matchesToken(haystack, keywordInitials, token)) return null
  }

  const joined = tokens.join(" ")
  let score = item.score ?? 0

  if (labelLower === joined) {
    score += 100
  } else if (labelLower.startsWith(joined)) {
    score += 80
  } else if (labelLower.includes(joined)) {
    score += 62
  } else {
    let labelHits = 0
    for (const token of tokens) {
      if (labelLower.includes(token)) labelHits++
      else if (token.length >= 2 && labelInitials.includes(token)) labelHits += 0.8
    }
    if (labelHits > 0) {
      score += Math.round((labelHits / tokens.length) * 52)
    }
  }

  let metaHits = 0
  for (const token of tokens) {
    if (subtitleLower.includes(token) || keywordsLower.includes(token)) metaHits++
  }
  if (metaHits > 0) {
    score += Math.round((metaHits / tokens.length) * 30)
  }

  if (tokens.some((t) => groupLower.includes(t))) {
    score += 10
  }

  return score
}

export function filterCommandItems(items: readonly CommandItem[], rawQuery: string): CommandItem[] {
  const tokens = rawQuery.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return [...items]

  const scored: Array<{ item: CommandItem; score: number; index: number }> = []
  items.forEach((item, index) => {
    const score = scoreCommandItem(item, tokens)
    if (score !== null) {
      scored.push({ item: { ...item, score }, score, index })
    }
  })

  scored.sort((a, b) => b.score - a.score || a.index - b.index)
  return scored.map((entry) => entry.item)
}

// ---------------------------------------------------------------------------
// Highlighting
// ---------------------------------------------------------------------------

export function splitHighlightSegments(text: string, tokens: readonly string[]): HighlightSegment[] {
  if (!text || tokens.length === 0) {
    return [{ text, match: false }]
  }

  // Strip leading `#` from `#123` so highlighting also highlights `123` inside `#123`
  const terms = Array.from(
    new Set(
      tokens
        .flatMap((t) => {
          const stripped = t.startsWith("#") && /^#\d+$/.test(t) ? [t, t.slice(1)] : [t]
          return stripped
        })
        .filter((t) => t.length > 0),
    ),
  ).sort((a, b) => b.length - a.length)

  if (terms.length === 0) {
    return [{ text, match: false }]
  }

  const escaped = terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
  const regex = new RegExp(`(${escaped.join("|")})`, "gi")

  const parts = text.split(regex)
  const segments: HighlightSegment[] = []
  for (const part of parts) {
    if (!part) continue
    const lower = part.toLowerCase()
    const isMatch = terms.some((t) => lower === t)
    segments.push({ text: part, match: isMatch })
  }
  return segments.length > 0 ? segments : [{ text, match: false }]
}

// ---------------------------------------------------------------------------
// Match source labels
// ---------------------------------------------------------------------------

export function formatMatchSourceLabel(matchSource?: string): string | undefined {
  switch (matchSource) {
    case "number":
      return "编号命中"
    case "body":
      return "正文命中"
    case "comment":
      return "评论命中"
    case "file":
      return "改动文件"
    case "prompt":
      return "Prompt 命中"
    case "content":
      return "内容命中"
    case "preview":
      return "摘要命中"
    case "message":
      return "对话命中"
    case "todo":
      return "待办命中"
    default:
      return undefined
  }
}

// ---------------------------------------------------------------------------
// Recent visits (MRU in localStorage)
// ---------------------------------------------------------------------------

function canUseStorage(): boolean {
  return typeof window !== "undefined" && typeof window.localStorage !== "undefined"
}

export function loadRecentVisits(): RecentVisitRecord[] {
  if (!canUseStorage()) return []
  try {
    const raw = window.localStorage.getItem(RECENT_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter(
        (item): item is RecentVisitRecord =>
          Boolean(item) &&
          typeof item.id === "string" &&
          typeof item.kind === "string" &&
          typeof item.label === "string" &&
          typeof item.path === "string" &&
          typeof item.ts === "number",
      )
      .slice(0, MAX_RECENT_ITEMS)
  } catch {
    return []
  }
}

export function recordRecentVisit(record: Omit<RecentVisitRecord, "ts">): RecentVisitRecord[] {
  const existing = loadRecentVisits().filter((item) => item.id !== record.id)
  const next: RecentVisitRecord[] = [{ ...record, ts: Date.now() }, ...existing].slice(0, MAX_RECENT_ITEMS)
  if (canUseStorage()) {
    try {
      window.localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(next))
    } catch {
      // Ignore storage quota / privacy mode errors
    }
  }
  return next
}

export function clearRecentVisits(): void {
  if (!canUseStorage()) return
  try {
    window.localStorage.removeItem(RECENT_STORAGE_KEY)
  } catch {
    // Ignore
  }
}

// ---------------------------------------------------------------------------
// Server scope helper
// ---------------------------------------------------------------------------

export function toServerSearchScope(scope: CommandScope): string | null {
  switch (scope) {
    case "all":
      return "all"
    case "sessions":
      return "sessions"
    case "messages":
      return "messages"
    case "issues":
      return "issues"
    case "pulls":
      return "pulls"
    case "dev":
      return "issues,pulls"
    case "schedules":
      return "schedules"
    case "knowledge":
      return "memories,fragments"
    case "agents":
      return "memories"
    case "files":
      return "files"
    case "commands":
      return null
  }
}
