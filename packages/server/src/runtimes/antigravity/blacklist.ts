import { eq } from "drizzle-orm"
import { db } from "../../db/index"
import { settings } from "../../db/schema"
import { extractCommandLine, isCommandToolCall } from "./permissions"

export const ANTIGRAVITY_BLACKLIST_SETTING_KEY = "antigravity_command_blacklist"

export const DEFAULT_ANTIGRAVITY_COMMAND_BLACKLIST: readonly string[] = [
  "rm -rf /",
  "rm -rf ~",
  "rm -rf *",
  "git push --force",
  "git push -f",
  "git reset --hard",
  "drop database",
  "drop table",
  "truncate table",
  "kubectl delete",
  "helm uninstall",
  "terraform destroy",
  "mkfs",
  "dd if=",
  "shutdown",
  "reboot",
]

export interface CommandBlacklistMatch {
  rule: string
  command: string
}

const REGEX_RULE_RE = /^\/(.+)\/([a-z]*)$/

function normalizeWhitespace(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase()
}

export function parseCommandBlacklist(raw: string | undefined): string[] {
  if (raw === undefined) return [...DEFAULT_ANTIGRAVITY_COMMAND_BLACKLIST]
  const trimmed = raw.trim()
  if (!trimmed) return []
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (Array.isArray(parsed)) {
      return parsed
        .filter((entry): entry is string => typeof entry === "string")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0 && !entry.startsWith("#"))
    }
  } catch {
    // Fall back to newline-delimited rules if stored as plain text
  }
  return trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"))
}

export function matchesCommandBlacklistRule(command: string, rule: string): boolean {
  const trimmedRule = rule.trim()
  if (!trimmedRule || trimmedRule.startsWith("#")) return false

  const regexMatch = REGEX_RULE_RE.exec(trimmedRule)
  if (regexMatch) {
    const [, pattern, rawFlags] = regexMatch
    const safeFlags = rawFlags.replace(/[gy]/g, "")
    try {
      return new RegExp(pattern, safeFlags).test(command)
    } catch {
      // Invalid regex syntax falls back to literal substring matching
    }
  }

  return normalizeWhitespace(command).includes(normalizeWhitespace(trimmedRule))
}

export function matchCommandBlacklist(
  toolCall: Record<string, unknown> | undefined,
  rules: readonly string[],
): CommandBlacklistMatch | null {
  if (!toolCall || rules.length === 0) return null
  if (!isCommandToolCall(toolCall)) return null
  const command = extractCommandLine(toolCall)
  if (!command) return null

  for (const rule of rules) {
    const trimmed = rule.trim()
    if (!trimmed || trimmed.startsWith("#")) continue
    if (matchesCommandBlacklistRule(command, trimmed)) {
      return { rule: trimmed, command }
    }
  }
  return null
}

let cachedBlacklist: string[] | null = null

export function invalidateCommandBlacklistCache(): void {
  cachedBlacklist = null
}

export async function getGlobalCommandBlacklist(): Promise<string[]> {
  if (cachedBlacklist !== null) return cachedBlacklist
  try {
    const [row] = await db
      .select({ value: settings.value })
      .from(settings)
      .where(eq(settings.key, ANTIGRAVITY_BLACKLIST_SETTING_KEY))
      .limit(1)
    cachedBlacklist = parseCommandBlacklist(row?.value)
  } catch {
    return [...DEFAULT_ANTIGRAVITY_COMMAND_BLACKLIST]
  }
  return cachedBlacklist
}
