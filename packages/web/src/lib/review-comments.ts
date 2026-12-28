export type AnnotatableBlockType = "p" | "heading" | "li" | "blockquote" | "code" | "table"

export type ReviewCommentStatus = "draft" | "sent"

export interface ReviewComment {
  id: string
  sessionId: string
  messageId: string
  partIndex: number
  blockKey: string
  blockType: AnnotatableBlockType
  blockOrder: number
  sectionHeading?: string
  quoteMarkdown: string
  quotePreview: string
  comment: string
  status: ReviewCommentStatus
  resolved?: boolean
  batchId?: string
  createdAt: number
  updatedAt: number
  sentAt?: number
}

export interface MarkdownHeading {
  level: number
  text: string
  offset: number
}

export interface HastPositionPoint {
  line?: number
  column?: number
  offset?: number
}

export interface HastPosition {
  start?: HastPositionPoint
  end?: HastPositionPoint
}

const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/
const FENCE_RE = /^(\s*)(`{3,}|~{3,})/

/**
 * Scan raw markdown for ATX headings outside fenced code blocks,
 * returning each heading's level, plain title, and character offset.
 */
export function extractMarkdownHeadings(markdown: string): MarkdownHeading[] {
  const headings: MarkdownHeading[] = []
  const lines = markdown.split("\n")
  let offset = 0
  let activeFence: { char: string; len: number } | null = null

  for (const line of lines) {
    const fenceMatch = FENCE_RE.exec(line)
    if (fenceMatch) {
      const marker = fenceMatch[2]
      const char = marker[0]
      if (!activeFence) {
        activeFence = { char, len: marker.length }
      } else if (
        activeFence.char === char &&
        marker.length >= activeFence.len &&
        line.trim().length === marker.length
      ) {
        activeFence = null
      }
    } else if (!activeFence) {
      const match = HEADING_RE.exec(line)
      if (match) {
        const text = stripInlineMarkdown(match[2]).trim()
        if (text) {
          headings.push({ level: match[1].length, text, offset })
        }
      }
    }
    offset += line.length + 1
  }

  return headings
}

/** Find the closest heading strictly before `blockOffset`. */
export function findSectionHeading(headings: readonly MarkdownHeading[], blockOffset: number): string | undefined {
  let result: string | undefined
  for (const heading of headings) {
    if (heading.offset < blockOffset) {
      result = heading.text
    } else {
      break
    }
  }
  return result
}

export function stripInlineMarkdown(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/_([^_]+)_/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
}

/** Create a single-line compact preview for tray list display. */
export function buildQuotePreview(rawMarkdown: string, maxChars = 72): string {
  const cleaned = rawMarkdown
    .replace(/^```[^\n]*\n?/, "")
    .replace(/\n?```$/, "")
    .replace(/^#{1,6}\s+/, "")
    .replace(/^>\s?/gm, "")
    .replace(/^[-*+]\s+/, "")
    .replace(/^\d+\.\s+/, "")
    .split("\n")
    .map((line) => stripInlineMarkdown(line).trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim()

  if (!cleaned) return "（空段落）"
  if (cleaned.length <= maxChars) return cleaned
  return `${cleaned.slice(0, maxChars - 1).trimEnd()}…`
}

/**
 * Truncate very long block quotes so prompts stay compact while keeping
 * enough head/tail context for the AI to locate the exact paragraph.
 */
export function truncateQuoteForPrompt(rawMarkdown: string, maxChars = 320): string {
  const trimmed = rawMarkdown.trim()
  if (trimmed.length <= maxChars) return trimmed

  const lines = trimmed.split("\n")
  // Preserve code fence wrapping if it's a fenced code block
  const startsFence = /^(`{3,}|~{3,})/.test(lines[0] ?? "")
  const endsFence = /^(`{3,}|~{3,})\s*$/.test(lines[lines.length - 1] ?? "")
  if (startsFence && endsFence && lines.length > 8) {
    const head = lines.slice(0, 5).join("\n")
    const tail = lines.slice(-3).join("\n")
    return `${head}\n// ...（已省略中间 ${lines.length - 8} 行）...\n${tail}`
  }

  const headLen = Math.floor(maxChars * 0.72)
  const tailLen = maxChars - headLen - 5
  return `${trimmed.slice(0, headLen).trimEnd()}\n…\n${trimmed.slice(trimmed.length - tailLen).trimStart()}`
}

/** Slice raw markdown using hast position offsets, with line-based fallback. */
export function sliceMarkdownByPosition(markdown: string, position?: HastPosition): string {
  if (!position?.start || !position?.end) return ""
  const startOffset = position.start.offset
  const endOffset = position.end.offset
  if (
    typeof startOffset === "number" &&
    typeof endOffset === "number" &&
    startOffset >= 0 &&
    endOffset > startOffset &&
    endOffset <= markdown.length
  ) {
    return markdown.slice(startOffset, endOffset).trim()
  }

  const startLine = position.start.line
  const endLine = position.end.line
  if (typeof startLine === "number" && typeof endLine === "number" && startLine >= 1 && endLine >= startLine) {
    const lines = markdown.split("\n")
    return lines
      .slice(startLine - 1, endLine)
      .join("\n")
      .trim()
  }

  return ""
}

/** Deterministic key for an annotatable block within a message. */
export function makeBlockKey(
  messageId: string,
  partIndex: number,
  blockType: AnnotatableBlockType,
  position?: HastPosition,
  fallbackText?: string,
): string {
  const start = position?.start?.offset ?? position?.start?.line ?? -1
  const end = position?.end?.offset ?? position?.end?.line ?? -1
  if (start >= 0 && end >= start) {
    return `${messageId}:p${partIndex}:${blockType}:${start}-${end}`
  }
  const hash = simpleHash(fallbackText ?? "")
  return `${messageId}:p${partIndex}:${blockType}:h${hash}`
}

function simpleHash(input: string): string {
  let h = 2166136261
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(36)
}

const BLOCK_TYPE_LABEL: Record<AnnotatableBlockType, string> = {
  p: "段落",
  heading: "标题",
  li: "条目",
  blockquote: "引用",
  code: "代码块",
  table: "表格",
}

export function getBlockTypeLabel(blockType: AnnotatableBlockType): string {
  return BLOCK_TYPE_LABEL[blockType] ?? "段落"
}

function formatAsBlockquote(text: string): string {
  return text
    .split("\n")
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
    .join("\n")
}

/**
 * Compile pending paragraph comments (sorted by document order) plus an optional
 * overall note from InputBar into a single structured Markdown prompt for the AI.
 */
export function formatReviewCommentsPrompt(comments: readonly ReviewComment[], overallNote?: string): string {
  const ordered = [...comments].sort((a, b) => {
    if (a.partIndex !== b.partIndex) return a.partIndex - b.partIndex
    if (a.blockOrder !== b.blockOrder) return a.blockOrder - b.blockOrder
    return a.createdAt - b.createdAt
  })

  const sections: string[] = []
  if (ordered.length > 0) {
    sections.push("请针对以下各处内容逐条处理：")
    ordered.forEach((item, index) => {
      const typeLabel = getBlockTypeLabel(item.blockType)
      const headingSuffix = item.sectionHeading ? ` · ${item.sectionHeading}` : ""
      const header = `### ${index + 1}. ${typeLabel}${headingSuffix}`
      const quote = truncateQuoteForPrompt(item.quoteMarkdown)
      const quotedBlock = quote ? `${formatAsBlockquote(quote)}\n\n` : ""
      sections.push(`${header}\n${quotedBlock}**批注**：${item.comment.trim()}`)
    })
  }

  const trimmedNote = overallNote?.trim()
  if (trimmedNote) {
    if (sections.length > 0) {
      sections.push(`---\n**补充说明**：\n${trimmedNote}`)
    } else {
      sections.push(trimmedNote)
    }
  }

  return sections.join("\n\n")
}
