import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

export const ALLOW_AND_PERSIST_OPTION_ID = "__fs_allow_and_persist__"
export const ALLOW_AND_PERSIST_OPTION_LABEL = "允许并加入 settings.json"

export interface DerivedPermissionRules {
  action: "command" | "read_file" | "write_file" | "read_url"
  target: string
  rules: string[]
}

const COMMAND_TOOL_NAMES = new Set(["run_command", "bash", "shell", "execute_command", "terminal"])
const READ_FILE_TOOL_NAMES = new Set(["read_file", "view_file", "view_file_outline", "view_code_item"])
const WRITE_FILE_TOOL_NAMES = new Set([
  "write_file",
  "write_to_file",
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
])
const READ_URL_TOOL_NAMES = new Set(["read_url", "read_url_content", "fetch_url", "web_fetch"])

/**
 * CLIs where `<binary> <subcommand>` is the standard safe prefix unit
 * (e.g. `git push origin main` -> `git push`, `bun test foo` -> `bun test`).
 */
const SUBCOMMAND_CLIS = new Set([
  "git",
  "docker",
  "kubectl",
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "cargo",
  "go",
  "gh",
  "brew",
  "gcloud",
  "aws",
  "az",
  "terraform",
  "uv",
  "pip",
  "pip3",
  "poetry",
  "agy",
  "lark-cli",
  "blaze",
  "bazel",
  "helm",
  "podman",
  "fly",
  "vercel",
  "wrangler",
])

/** Subcommands that themselves take a named sub-action (e.g. `npm run build`, `docker compose up`). */
const TWO_LEVEL_SUBCOMMANDS = new Set(["run", "compose", "remote", "config", "container", "image", "volume", "network"])

const PLAIN_TOKEN_RE = /^[a-zA-Z0-9][a-zA-Z0-9:._-]*$/
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=[^\s]*$/
const UNSAFE_RULE_CHARS_RE = /[\r\n()`]|&&|\|\||[;|]/

let settingsWriteQueue: Promise<void> = Promise.resolve()

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

function readRawInput(toolCall: Record<string, unknown>): Record<string, unknown> | undefined {
  const candidate = toolCall.rawInput ?? toolCall.input ?? toolCall.args
  return isRecord(candidate) ? candidate : undefined
}

function stripLeadingEnvAssignments(tokens: string[]): string[] {
  let idx = 0
  while (idx < tokens.length && ENV_ASSIGNMENT_RE.test(tokens[idx] ?? "")) {
    idx += 1
  }
  return tokens.slice(idx)
}

export function deriveCommandRuleTarget(commandLine: string): string | undefined {
  const trimmed = commandLine.trim()
  if (!trimmed || UNSAFE_RULE_CHARS_RE.test(trimmed)) return undefined

  const collapsed = trimmed.replace(/\s+/g, " ")
  const rawTokens = collapsed.split(" ")
  const tokens = stripLeadingEnvAssignments(rawTokens)
  if (tokens.length === 0) return undefined

  const bin = tokens[0]
  if (!bin) return undefined
  const binBase = bin.includes("/") ? (bin.split("/").pop() ?? bin) : bin

  if (SUBCOMMAND_CLIS.has(binBase) && tokens.length >= 2) {
    const sub = tokens[1]
    if (sub && !sub.startsWith("-") && PLAIN_TOKEN_RE.test(sub)) {
      if (TWO_LEVEL_SUBCOMMANDS.has(sub) && tokens.length >= 3) {
        const third = tokens[2]
        if (third && !third.startsWith("-") && PLAIN_TOKEN_RE.test(third)) {
          return `${bin} ${sub} ${third}`
        }
      }
      return `${bin} ${sub}`
    }
  }

  return tokens.join(" ")
}

export function isCommandToolCall(toolCall: Record<string, unknown> | undefined): boolean {
  if (!toolCall) return false
  const name = (asNonEmptyString(toolCall.name) ?? "").toLowerCase()
  const kind = (asNonEmptyString(toolCall.kind) ?? "").toLowerCase()
  if (COMMAND_TOOL_NAMES.has(name) || kind === "execute") return true
  const rawInput = readRawInput(toolCall)
  return Boolean(
    asNonEmptyString(rawInput?.CommandLine) ??
      asNonEmptyString(rawInput?.commandLine) ??
      asNonEmptyString(rawInput?.command) ??
      asNonEmptyString(rawInput?.cmd),
  )
}

export function extractCommandLine(toolCall: Record<string, unknown>): string | undefined {
  const rawInput = readRawInput(toolCall)
  const fromInput =
    asNonEmptyString(rawInput?.CommandLine) ??
    asNonEmptyString(rawInput?.commandLine) ??
    asNonEmptyString(rawInput?.command) ??
    asNonEmptyString(rawInput?.cmd)
  return fromInput ?? asNonEmptyString(toolCall.title)
}

function extractPathTarget(toolCall: Record<string, unknown>): string | undefined {
  const rawInput = readRawInput(toolCall)
  const raw =
    asNonEmptyString(rawInput?.Path) ??
    asNonEmptyString(rawInput?.path) ??
    asNonEmptyString(rawInput?.TargetFile) ??
    asNonEmptyString(rawInput?.AbsolutePath) ??
    asNonEmptyString(toolCall.title)
  if (!raw || /[\r\n()]/.test(raw)) return undefined
  return raw
}

function extractUrlTarget(toolCall: Record<string, unknown>): string | undefined {
  const rawInput = readRawInput(toolCall)
  const raw = asNonEmptyString(rawInput?.Url) ?? asNonEmptyString(rawInput?.url) ?? asNonEmptyString(toolCall.title)
  if (!raw || /[\r\n()]/.test(raw)) return undefined
  return raw
}

/**
 * Derive official Antigravity CLI `permissions.allow` rule(s) for a tool call.
 * For terminal commands, emits both `command(<target>)` and `unsandboxed(<target>)`
 * so sandboxed and unsandboxed executions (e.g. `git push`) are both covered.
 */
export function deriveAntigravityPermissionRules(
  toolCall: Record<string, unknown> | undefined,
): DerivedPermissionRules | null {
  if (!toolCall) return null
  const name = (asNonEmptyString(toolCall.name) ?? "").toLowerCase()
  const kind = (asNonEmptyString(toolCall.kind) ?? "").toLowerCase()

  if (COMMAND_TOOL_NAMES.has(name) || kind === "execute") {
    const commandLine = extractCommandLine(toolCall)
    if (!commandLine) return null
    const target = deriveCommandRuleTarget(commandLine)
    if (!target) return null
    return {
      action: "command",
      target,
      rules: [`command(${target})`, `unsandboxed(${target})`],
    }
  }

  if (READ_FILE_TOOL_NAMES.has(name)) {
    const target = extractPathTarget(toolCall)
    if (!target) return null
    return { action: "read_file", target, rules: [`read_file(${target})`] }
  }

  if (WRITE_FILE_TOOL_NAMES.has(name)) {
    const target = extractPathTarget(toolCall)
    if (!target) return null
    return { action: "write_file", target, rules: [`write_file(${target})`] }
  }

  if (READ_URL_TOOL_NAMES.has(name)) {
    const target = extractUrlTarget(toolCall)
    if (!target) return null
    return { action: "read_url", target, rules: [`read_url(${target})`] }
  }

  return null
}

export function resolveAntigravitySettingsPath(overridePath?: string): string {
  const explicit = overridePath?.trim() || process.env.FOURTH_SPARK_AGY_SETTINGS_PATH?.trim()
  if (explicit) return explicit
  return join(homedir(), ".gemini", "antigravity-cli", "settings.json")
}

export interface PersistAllowRulesResult {
  settingsPath: string
  added: string[]
  allAllow: string[]
}

async function persistAllowRulesUnlocked(
  rules: readonly string[],
  settingsPath: string,
): Promise<PersistAllowRulesResult> {
  const normalized = rules.map((r) => r.trim()).filter(Boolean)
  if (normalized.length === 0) {
    throw new Error("No valid permission rules to persist")
  }

  let root: Record<string, unknown> = {}
  try {
    const raw = await readFile(settingsPath, "utf8")
    if (raw.trim()) {
      const parsed: unknown = JSON.parse(raw)
      if (!isRecord(parsed)) {
        throw new Error(`Antigravity settings file must contain a JSON object: ${settingsPath}`)
      }
      root = { ...parsed }
    }
  } catch (err) {
    const code = isRecord(err) && typeof err.code === "string" ? err.code : undefined
    if (code !== "ENOENT") {
      if (err instanceof SyntaxError) {
        throw new Error(`Cannot update Antigravity settings: invalid JSON in ${settingsPath}`)
      }
      throw err
    }
  }

  let permissions: Record<string, unknown>
  if (root.permissions === undefined) {
    permissions = {}
  } else if (isRecord(root.permissions)) {
    permissions = { ...root.permissions }
  } else {
    throw new Error(`Cannot update Antigravity settings: "permissions" is not an object in ${settingsPath}`)
  }

  let existingAllow: string[]
  if (permissions.allow === undefined) {
    existingAllow = []
  } else if (Array.isArray(permissions.allow)) {
    existingAllow = permissions.allow.filter((entry): entry is string => typeof entry === "string")
  } else {
    throw new Error(`Cannot update Antigravity settings: "permissions.allow" is not an array in ${settingsPath}`)
  }

  const seen = new Set(existingAllow)
  const added: string[] = []
  const nextAllow = [...existingAllow]
  for (const rule of normalized) {
    if (seen.has(rule)) continue
    seen.add(rule)
    nextAllow.push(rule)
    added.push(rule)
  }

  if (added.length > 0 || root.permissions === undefined || permissions.allow === undefined) {
    permissions.allow = nextAllow
    root.permissions = permissions

    await mkdir(dirname(settingsPath), { recursive: true })
    const tmpPath = `${settingsPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`
    const content = `${JSON.stringify(root, null, 2)}\n`
    try {
      await writeFile(tmpPath, content, "utf8")
      await rename(tmpPath, settingsPath)
    } catch (err) {
      await unlink(tmpPath).catch(() => {})
      throw err
    }
  }

  return { settingsPath, added, allAllow: nextAllow }
}

/**
 * Atomically append permission rule(s) to `permissions.allow` in
 * `~/.gemini/antigravity-cli/settings.json` (preserving all other keys).
 * Concurrent writes are serialized to prevent lost updates.
 */
export function persistAntigravityAllowRules(
  rules: readonly string[],
  options: { settingsPath?: string } = {},
): Promise<PersistAllowRulesResult> {
  const settingsPath = resolveAntigravitySettingsPath(options.settingsPath)
  const run = settingsWriteQueue.then(() => persistAllowRulesUnlocked(rules, settingsPath))
  settingsWriteQueue = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}
