import { mkdirSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { DelegationOutputSection } from "../db/schema"
import { logger } from "../middleware/logger"
import { TMP_BASE_DIR } from "./config"

export const WAKE_SUMMARY_MAX_CHARS = 3_000
export const DEFAULT_OUTPUT_SLICE_LIMIT = 24_000
export const MAX_OUTPUT_SLICE_LIMIT = 60_000
export const MAX_TOC_SECTIONS = 12
const HANDOFFS_SUBDIR = "handoffs"

export interface HandoffFilePayload {
  delegationId: string
  title: string
  repoName?: string
  markdown: string
}

export interface HandoffReference {
  delegationId: string
  title: string
  repoName?: string
  totalChars: number
  filePath: string | null
  sections: DelegationOutputSection[]
}

export interface SlimWakeSummaryResult {
  summary: string
  truncated: boolean
  totalChars: number
  sections: DelegationOutputSection[]
}

export interface OutputSliceResult {
  text: string
  totalChars: number
  offset: number
  limit: number
  hasMore: boolean
  nextOffset: number | null
  matchedSection?: string
  availableSections: DelegationOutputSection[]
}

const HEADING_RE = /^(#{1,3})\s+(.+?)\s*#*\s*$/
const FENCE_RE = /^(`{3,}|~{3,})/

/**
 * Parse Markdown headings (`#`, `##`, `###`) outside fenced code blocks into
 * character-offset ranges so Commander or downstream workers can inspect a
 * compact table of contents and fetch specific sections without guessing offsets.
 */
export function parseMarkdownSections(markdown: string): DelegationOutputSection[] {
  if (!markdown) return []

  const rawHeadings: Array<{ heading: string; level: number; startChar: number }> = []
  let offset = 0
  let inFence: string | null = null

  const lines = markdown.split("\n")
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ""
    const trimmed = line.trimStart()
    const fenceMatch = FENCE_RE.exec(trimmed)
    if (fenceMatch) {
      const marker = fenceMatch[1]
      if (!inFence) {
        inFence = marker[0]
      } else if (marker[0] === inFence) {
        inFence = null
      }
    } else if (!inFence) {
      const headingMatch = HEADING_RE.exec(trimmed)
      if (headingMatch) {
        const level = headingMatch[1].length
        const heading = headingMatch[2].replace(/\s+/g, " ").trim()
        if (heading) {
          rawHeadings.push({ heading, level, startChar: offset })
        }
      }
    }
    offset += line.length + 1 // +1 for '\n'
  }

  if (rawHeadings.length === 0) return []

  const totalLen = markdown.length
  const sections: DelegationOutputSection[] = rawHeadings.map((h, idx) => {
    let endChar = totalLen
    for (let j = idx + 1; j < rawHeadings.length; j++) {
      if (rawHeadings[j].level <= h.level) {
        endChar = rawHeadings[j].startChar
        break
      }
    }
    const clampedEnd = Math.min(endChar, totalLen)
    return {
      heading: h.heading,
      level: h.level,
      startChar: h.startChar,
      endChar: clampedEnd,
      chars: Math.max(0, clampedEnd - h.startChar),
    }
  })

  return sections
}

function selectTocSections(
  sections: readonly DelegationOutputSection[],
  maxItems = MAX_TOC_SECTIONS,
): DelegationOutputSection[] {
  if (sections.length <= maxItems) return [...sections]
  const topLevel = sections.filter((s) => s.level <= 2)
  if (topLevel.length > 0 && topLevel.length <= maxItems) {
    return topLevel
  }
  return (topLevel.length > 0 ? topLevel : sections).slice(0, maxItems)
}

function formatTocLines(sections: readonly DelegationOutputSection[]): string[] {
  const chosen = selectTocSections(sections)
  if (chosen.length === 0) return []
  return chosen.map((s) => {
    const prefix = "#".repeat(Math.min(Math.max(s.level, 1), 3))
    return `- ${prefix} ${s.heading} (${s.chars} 字)`
  })
}

/**
 * Build a slim wake-up digest for the parent/Commander session.
 * - If the full output fits within `maxChars` (default 3,000), returns it as-is.
 * - Otherwise keeps a clean head excerpt plus a Markdown section TOC and
 *   Pass-by-Reference instructions (`context_from` for downstream workers or
 *   `get_delegated_task(..., include_full_output=true, section=...)` for direct
 *   read-only inspection) — eliminating both Commander context bloat and
 *   redundant `followup_delegated_task` round-trips.
 */
export function buildSlimWakeSummary(params: {
  delegationId: string
  fullMarkdown: string
  maxChars?: number
  sections?: readonly DelegationOutputSection[]
}): SlimWakeSummaryResult {
  const text = params.fullMarkdown.trim()
  const totalChars = text.length
  const sections = params.sections ? [...params.sections] : parseMarkdownSections(text)
  const maxChars = Math.max(400, params.maxChars ?? WAKE_SUMMARY_MAX_CHARS)

  if (totalChars <= maxChars) {
    return { summary: text, truncated: false, totalChars, sections }
  }

  const tocLines = formatTocLines(sections)
  const footerLines = ["", `… [完整交接件已归档: ${params.delegationId}，共 ${totalChars} 字符] …`]
  if (tocLines.length > 0) {
    footerLines.push("章节目录：", ...tocLines)
  }
  footerLines.push(
    `下游子任务请直接传 \`context_from: ["${params.delegationId}"]\` 一手读取完整内容（勿转述）；若你本人需核对某节细节，请只读调用 \`get_delegated_task(id="${params.delegationId}", include_full_output=true${tocLines.length > 0 ? ', section="章节关键词"' : ""}) \`，严禁为此 followup 唤醒子任务重吐。`,
  )
  const footer = footerLines.join("\n")

  const headBudget = Math.max(300, maxChars - footer.length)
  let head = text.slice(0, headBudget)
  // Snap to a clean paragraph/line boundary when possible so headings/tables don't split mid-word.
  const lastDoubleNewline = head.lastIndexOf("\n\n")
  if (lastDoubleNewline >= Math.floor(headBudget * 0.65)) {
    head = head.slice(0, lastDoubleNewline)
  } else {
    const lastNewline = head.lastIndexOf("\n")
    if (lastNewline >= Math.floor(headBudget * 0.75)) {
      head = head.slice(0, lastNewline)
    }
  }

  return {
    summary: `${head.trimEnd()}\n${footer}`,
    truncated: true,
    totalChars,
    sections,
  }
}

function normalizeSectionQuery(q: string): string {
  return q
    .replace(/^#+\s*/, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
}

/**
 * Slice a stored delegation output either by Markdown section query (preferred)
 * or by `(offset, limit)` character window.
 */
export function sliceOutputText(
  markdown: string,
  opts?: {
    offset?: number
    limit?: number
    section?: string
    sections?: readonly DelegationOutputSection[]
  },
): OutputSliceResult {
  const sections = opts?.sections ? [...opts.sections] : parseMarkdownSections(markdown)
  const totalChars = markdown.length
  const requestedLimit =
    typeof opts?.limit === "number" && Number.isFinite(opts.limit) ? Math.trunc(opts.limit) : DEFAULT_OUTPUT_SLICE_LIMIT
  const limit = Math.min(Math.max(requestedLimit, 200), MAX_OUTPUT_SLICE_LIMIT)

  if (opts?.section?.trim()) {
    const normQuery = normalizeSectionQuery(opts.section)
    const exact = sections.find((s) => normalizeSectionQuery(s.heading) === normQuery)
    const partial = exact ?? sections.find((s) => normalizeSectionQuery(s.heading).includes(normQuery))
    if (partial) {
      const sectionBody = markdown.slice(partial.startChar, partial.endChar)
      const requestedOffset =
        typeof opts.offset === "number" && Number.isFinite(opts.offset) ? Math.max(0, Math.trunc(opts.offset)) : 0
      const clampedOffset = Math.min(requestedOffset, sectionBody.length)
      const slice = sectionBody.slice(clampedOffset, clampedOffset + limit)
      const end = clampedOffset + slice.length
      const hasMore = end < sectionBody.length
      return {
        text: slice,
        totalChars: sectionBody.length,
        offset: clampedOffset,
        limit,
        hasMore,
        nextOffset: hasMore ? end : null,
        matchedSection: partial.heading,
        availableSections: sections,
      }
    }
  }

  const requestedOffset =
    typeof opts?.offset === "number" && Number.isFinite(opts.offset) ? Math.max(0, Math.trunc(opts.offset)) : 0
  const offset = Math.min(requestedOffset, totalChars)
  const slice = markdown.slice(offset, offset + limit)
  const end = offset + slice.length
  const hasMore = end < totalChars
  return {
    text: slice,
    totalChars,
    offset,
    limit,
    hasMore,
    nextOffset: hasMore ? end : null,
    availableSections: sections,
  }
}

export function sanitizeHandoffFileName(delegationId: string): string {
  const safe = delegationId.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 80)
  return `${safe || "handoff"}.md`
}

export function getHandoffsDir(baseDir = TMP_BASE_DIR): string {
  return join(baseDir, HANDOFFS_SUBDIR)
}

/**
 * Materialize an upstream delegation's full output under `<TMP_BASE_DIR>/handoffs/<id>.md`
 * (readable inside standard agent sandboxes and completely outside repo git trees).
 */
export function materializeHandoffFile(
  delegationId: string,
  fullMarkdown: string,
  meta?: { title?: string; repoName?: string },
  baseDir = TMP_BASE_DIR,
): string | null {
  try {
    const dir = getHandoffsDir(baseDir)
    mkdirSync(dir, { recursive: true })
    const filePath = join(dir, sanitizeHandoffFileName(delegationId))
    const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`
    const headerLines = [
      `<!-- fourth-spark handoff: ${delegationId} -->`,
      ...(meta?.title ? [`<!-- title: ${meta.title.replace(/-->/g, "-- >")} -->`] : []),
      ...(meta?.repoName ? [`<!-- repo: ${meta.repoName.replace(/-->/g, "-- >")} -->`] : []),
      "",
    ]
    writeFileSync(tmpPath, `${headerLines.join("\n")}${fullMarkdown.trim()}\n`, "utf-8")
    renameSync(tmpPath, filePath)
    return filePath
  } catch (err) {
    logger.warn({ err, delegationId }, "Failed to materialize delegation handoff file")
    return null
  }
}

/**
 * Format `[UPSTREAM HANDOFFS]` header block injected into downstream child sessions
 * when `context_from` references upstream delegation IDs.
 */
export function formatUpstreamHandoffsBlock(refs: readonly HandoffReference[]): string {
  if (refs.length === 0) return ""
  const lines: string[] = [
    "[UPSTREAM HANDOFFS]",
    "The following completed upstream delegation report(s) contain first-hand technical details (file paths, line numbers, live snapshots, YAML/diffs, or review findings). Read them directly BEFORE re-auditing or guessing:",
  ]
  for (const ref of refs) {
    const repoTag = ref.repoName ? ` (${ref.repoName})` : ""
    lines.push("", `### ${ref.delegationId} — ${ref.title}${repoTag} (${ref.totalChars} chars)`)
    if (ref.filePath) {
      lines.push(`- File (use \`read_file\` directly): \`${ref.filePath}\``)
    }
    lines.push(
      `- MCP fallback: \`get_delegated_task(id="${ref.delegationId}", include_full_output=true, section="...")\``,
    )
    const toc = formatTocLines(ref.sections)
    if (toc.length > 0) {
      lines.push("- Sections:", ...toc.map((l) => `  ${l}`))
    }
  }
  lines.push("[/UPSTREAM HANDOFFS]")
  return lines.join("\n")
}
