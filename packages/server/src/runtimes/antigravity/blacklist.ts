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
  "git rebase",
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
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/

const GIT_GLOBAL_VALUE_OPTS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
  "--exec-path",
])

const GIT_GLOBAL_BOOL_OPTS = new Set([
  "-p",
  "-P",
  "--paginate",
  "--no-pager",
  "--bare",
  "--no-replace-objects",
  "--literal-pathspecs",
  "--glob-pathspecs",
  "--noglob-pathspecs",
  "--icase-pathspecs",
  "--no-optional-locks",
  "--no-lazy-fetch",
  "--html-path",
  "--man-path",
  "--info-path",
])

const GIT_PUSH_VALUE_OPTS = new Set(["-o", "--push-option", "--repo", "--receive-pack", "--exec"])
const GIT_REBASE_SAFE_ONLY_OPTS = new Set(["--abort", "--quit", "--show-current-patch", "-h", "--help"])

function normalizeWhitespace(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase()
}

/**
 * Split a shell command line into individual command segments along unquoted
 * separators (`&&`, `||`, `;`, `|`, newlines) so compound commands like
 * `cd /tmp/wt && git -C /tmp/wt push --force-with-lease origin feat/x`
 * are evaluated segment-by-segment.
 */
function splitShellCommandSegments(command: string): string[] {
  const segments: string[] = []
  let current = ""
  let quote: "'" | '"' | null = null
  let escaped = false

  for (let i = 0; i < command.length; i++) {
    const ch = command[i] ?? ""
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === "\\" && quote !== "'") {
      current += ch
      escaped = true
      continue
    }
    if (quote) {
      if (ch === quote) quote = null
      current += ch
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      current += ch
      continue
    }
    if (ch === ";" || ch === "\n" || ch === "\r") {
      if (current.trim()) segments.push(current.trim())
      current = ""
      continue
    }
    if (ch === "&" && command[i + 1] === "&") {
      if (current.trim()) segments.push(current.trim())
      current = ""
      i += 1
      continue
    }
    if (ch === "|") {
      if (current.trim()) segments.push(current.trim())
      current = ""
      if (command[i + 1] === "|") i += 1
      continue
    }
    current += ch
  }
  if (current.trim()) segments.push(current.trim())
  return segments
}

function tokenizeShellSegment(segment: string): string[] {
  const trimmed = segment.replace(/^\(+/, "").replace(/\)+$/, "").trim()
  const tokens: string[] = []
  let current = ""
  let quote: "'" | '"' | null = null
  let escaped = false

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i] ?? ""
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true
      continue
    }
    if (quote) {
      if (ch === quote) quote = null
      else current += ch
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current)
        current = ""
      }
      continue
    }
    current += ch
  }
  if (current.length > 0) tokens.push(current)
  return tokens
}

function stripLeadingCommandWrappers(tokens: string[]): string[] {
  let idx = 0
  while (idx < tokens.length) {
    const tok = tokens[idx] ?? ""
    if (ENV_ASSIGNMENT_RE.test(tok)) {
      idx += 1
      continue
    }
    if (tok === "env" || tok === "command" || tok === "nohup" || tok === "time") {
      idx += 1
      while (idx < tokens.length && (tokens[idx]?.startsWith("-") || ENV_ASSIGNMENT_RE.test(tokens[idx] ?? ""))) {
        idx += 1
      }
      continue
    }
    if (tok === "sudo") {
      idx += 1
      while (idx < tokens.length && tokens[idx]?.startsWith("-")) {
        const flag = tokens[idx] ?? ""
        idx += 1
        if ((flag === "-u" || flag === "-g" || flag === "-C") && idx < tokens.length) {
          idx += 1
        }
      }
      continue
    }
    break
  }
  return tokens.slice(idx)
}

interface ParsedGitInvocation {
  subcommand: string
  args: string[]
}

function parseGitInvocation(tokens: string[]): ParsedGitInvocation | null {
  const cleaned = stripLeadingCommandWrappers(tokens)
  const bin = cleaned[0]
  if (!bin) return null
  const binBase = (bin.includes("/") ? (bin.split("/").pop() ?? bin) : bin).toLowerCase()
  if (binBase !== "git") return null

  let idx = 1
  while (idx < cleaned.length) {
    const tok = cleaned[idx] ?? ""
    if (!tok.startsWith("-") || tok === "-") break

    if (GIT_GLOBAL_VALUE_OPTS.has(tok)) {
      idx += 2
      continue
    }
    // Compact forms like `-C/tmp/repo`, `-cfoo=bar`, `--git-dir=/path`, `--work-tree=/path`
    if (
      (tok.startsWith("-C") && tok.length > 2) ||
      (tok.startsWith("-c") && tok.length > 2) ||
      tok.startsWith("--git-dir=") ||
      tok.startsWith("--work-tree=") ||
      tok.startsWith("--namespace=") ||
      tok.startsWith("--super-prefix=") ||
      tok.startsWith("--config-env=") ||
      tok.startsWith("--exec-path=")
    ) {
      idx += 1
      continue
    }
    if (GIT_GLOBAL_BOOL_OPTS.has(tok)) {
      idx += 1
      continue
    }
    break
  }

  const subcommand = cleaned[idx]?.toLowerCase()
  if (!subcommand || subcommand.startsWith("-")) return null
  return {
    subcommand,
    args: cleaned.slice(idx + 1),
  }
}

function isGitForcePushArgs(args: readonly string[]): boolean {
  let pastDoubleDash = false
  for (let i = 0; i < args.length; i++) {
    const raw = args[i] ?? ""
    const lower = raw.toLowerCase()

    if (!pastDoubleDash && raw === "--") {
      pastDoubleDash = true
      continue
    }

    if (!pastDoubleDash) {
      if (GIT_PUSH_VALUE_OPTS.has(lower)) {
        i += 1
        continue
      }
      if (lower.startsWith("--no-force")) {
        continue
      }
      if (
        lower === "--force" ||
        lower === "--force-with-lease" ||
        lower.startsWith("--force-with-lease=") ||
        lower === "--force-if-includes"
      ) {
        return true
      }
      // Single-dash short option cluster containing `f` (e.g. `-f`, `-fu`, `-uf`, `-fv`)
      if (raw.startsWith("-") && !raw.startsWith("--") && raw.length >= 2 && raw.slice(1).includes("f")) {
        return true
      }
      if (raw.startsWith("-")) {
        continue
      }
    }

    // Force refspec: `git push origin +HEAD:main` or `git push origin +feat/branch`
    if (raw.startsWith("+") && raw.length > 1) {
      return true
    }
  }
  return false
}

function isGitForcePushRule(rule: ParsedGitInvocation): boolean {
  if (rule.subcommand !== "push") return false
  return rule.args.some((arg) => {
    const lower = arg.toLowerCase()
    return (
      lower === "--force" ||
      lower === "--force-with-lease" ||
      lower.startsWith("--force-with-lease=") ||
      lower === "--force-if-includes" ||
      (arg.startsWith("-") && !arg.startsWith("--") && arg.slice(1).includes("f"))
    )
  })
}

function gitArgsContainToken(cmdArgs: readonly string[], required: string): boolean {
  const beforeDashDash: string[] = []
  for (const arg of cmdArgs) {
    if (arg === "--") break
    beforeDashDash.push(arg)
  }

  const lowerReq = required.toLowerCase()
  if (required.startsWith("--")) {
    return beforeDashDash.some((a) => {
      const lowerA = a.toLowerCase()
      return lowerA === lowerReq || lowerA.startsWith(`${lowerReq}=`)
    })
  }
  if (required.startsWith("-") && required.length >= 2) {
    const neededChars = required.slice(1).split("")
    const presentChars = new Set<string>()
    for (const a of beforeDashDash) {
      if (a.startsWith("-") && !a.startsWith("--") && a.length >= 2) {
        for (const ch of a.slice(1)) presentChars.add(ch)
      }
    }
    return neededChars.every((ch) => presentChars.has(ch))
  }
  return cmdArgs.some((a) => a.toLowerCase() === lowerReq)
}

function matchesGitBlacklistRule(command: string, ruleStr: string): boolean {
  const ruleTokens = tokenizeShellSegment(ruleStr)
  const parsedRule = parseGitInvocation(ruleTokens)
  if (!parsedRule) return false

  const segments = splitShellCommandSegments(command)
  for (const segment of segments) {
    const cmdTokens = tokenizeShellSegment(segment)
    const parsedCmd = parseGitInvocation(cmdTokens)
    if (!parsedCmd || parsedCmd.subcommand !== parsedRule.subcommand) continue

    // Force-push rules (`git push --force`, `git push -f`, etc.) match ALL force-push variants
    // regardless of global flags (`git -C <dir> push`), flag order, `--force-with-lease`, or `+refspec`.
    if (isGitForcePushRule(parsedRule)) {
      if (isGitForcePushArgs(parsedCmd.args)) return true
      continue
    }

    // `git rebase` rule matches any history-rewriting rebase invocation while still allowing
    // safe read-only/recovery flags (`--abort`, `--quit`, `--show-current-patch`, `--help`).
    if (parsedRule.subcommand === "rebase" && parsedRule.args.length === 0) {
      const isSafeOnly =
        parsedCmd.args.length > 0 && parsedCmd.args.every((a) => GIT_REBASE_SAFE_ONLY_OPTS.has(a.toLowerCase()))
      if (!isSafeOnly) return true
      continue
    }

    if (parsedRule.args.every((req) => gitArgsContainToken(parsedCmd.args, req))) {
      return true
    }
  }
  return false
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

function isSafeOnlyGitRebaseCommand(command: string): boolean {
  const segments = splitShellCommandSegments(command)
  let sawRebase = false
  for (const segment of segments) {
    const parsedCmd = parseGitInvocation(tokenizeShellSegment(segment))
    if (parsedCmd?.subcommand !== "rebase") continue
    sawRebase = true
    const isSafeOnly =
      parsedCmd.args.length > 0 && parsedCmd.args.every((a) => GIT_REBASE_SAFE_ONLY_OPTS.has(a.toLowerCase()))
    if (!isSafeOnly) return false
  }
  return sawRebase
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

  const normalizedRule = normalizeWhitespace(trimmedRule)
  if (normalizedRule === "git rebase" && isSafeOnlyGitRebaseCommand(command)) {
    return false
  }

  if (normalizeWhitespace(command).includes(normalizedRule)) {
    return true
  }

  return matchesGitBlacklistRule(command, trimmedRule)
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
