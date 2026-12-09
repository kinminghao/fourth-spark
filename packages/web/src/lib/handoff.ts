/*
 * Pure helper for formatting cross-Agent handoff context (Phase 2).
 * Packs the previous collaborator's delivery summary, changed files, and
 * linked PRs/Issues into a concise structured prompt for the next Agent.
 */

import type { SessionLinks } from "./api-client"
import type { ChangedFileItem } from "./decision-summary"

export interface HandoffContextInput {
  sourceAgentName?: string | null
  sessionTitle?: string | null
  deliverySummary?: string | null
  changedFiles?: readonly Pick<ChangedFileItem, "displayPath" | "edits" | "lastAction">[]
  links?: SessionLinks
  instruction: string
}

const MAX_SUMMARY_CHARS = 1_500

export function buildHandoffPrompt(input: HandoffContextInput): string {
  const sections: string[] = []
  const userInstruction = input.instruction.trim()

  const headerParts: string[] = []
  if (input.sourceAgentName?.trim()) {
    headerParts.push(`上一协作者: ${input.sourceAgentName.trim()}`)
  }
  if (input.sessionTitle?.trim()) {
    headerParts.push(`原任务: ${input.sessionTitle.trim()}`)
  }

  const contextLines: string[] = []
  if (headerParts.length > 0) {
    contextLines.push(headerParts.join(" · "))
  }

  const prs = input.links?.pullRequests ?? []
  const issues = input.links?.issues ?? []
  if (prs.length > 0) {
    contextLines.push(`关联 PR: ${prs.map((p) => `#${p.number} ${p.title}`).join("；")}`)
  }
  if (issues.length > 0) {
    contextLines.push(`关联 Issue: ${issues.map((i) => `#${i.number} ${i.title}`).join("；")}`)
  }

  const files = input.changedFiles ?? []
  if (files.length > 0) {
    const fileList = files
      .slice(0, 15)
      .map((f) => `- ${f.displayPath}${f.edits > 1 ? ` (×${f.edits})` : ""}`)
      .join("\n")
    contextLines.push(`已修改文件 (${files.length}):\n${fileList}`)
  }

  const summary = input.deliverySummary?.trim()
  if (summary) {
    const clipped = summary.length > MAX_SUMMARY_CHARS ? `${summary.slice(0, MAX_SUMMARY_CHARS - 1)}…` : summary
    contextLines.push(`上一轮交付摘要:\n${clipped}`)
  }

  if (contextLines.length > 0) {
    sections.push(`[HANDOFF CONTEXT]\n${contextLines.join("\n\n")}\n[/HANDOFF CONTEXT]`)
  }

  if (userInstruction) {
    sections.push(userInstruction)
  }

  return sections.join("\n\n")
}
