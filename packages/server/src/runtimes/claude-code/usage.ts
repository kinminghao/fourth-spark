import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { homedir, userInfo } from "node:os"
import { join } from "node:path"
import type { Subprocess } from "bun"
import { childEnv } from "../../lib/child-env"
import { logger } from "../../middleware/logger"

export interface ClaudeCodeQuotaBucket {
  id: string
  name: string
  window: string
  remainingFraction: number
  remainingPercent: number
  usedPercent: number
  resetTime?: string
}

export interface ClaudeCodeQuotaGroup {
  name: string
  description?: string
  buckets: ClaudeCodeQuotaBucket[]
}

export interface ClaudeCodeExtraUsage {
  isEnabled: boolean
  monthlyLimit?: number
  usedCredits?: number
  utilization?: number
  currency?: string
}

export type ClaudeCodeUsageErrorCode =
  | "not_installed"
  | "not_authenticated"
  | "unsupported_auth"
  | "token_expired"
  | "rate_limited"
  | "timeout"
  | "command_failed"
  | "parse_failed"

export interface ClaudeCodeUsageResult {
  available: boolean
  fetchedAt: number
  email?: string
  orgName?: string
  subscriptionType?: string
  authMethod?: string
  groups: ClaudeCodeQuotaGroup[]
  extraUsage?: ClaudeCodeExtraUsage
  error?: string
  errorCode?: ClaudeCodeUsageErrorCode
}

export interface ClaudeStatusCommandOutput {
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut?: boolean
  spawnErrorCode?: string
  spawnErrorMessage?: string
}

export type ClaudeStatusRunner = (timeoutMs: number) => Promise<ClaudeStatusCommandOutput>

export interface ClaudeStoredCredential {
  accessToken?: string
  expiresAt?: number
  subscriptionType?: string
}

export type ClaudeCredentialReader = () => Promise<ClaudeStoredCredential | null>

export interface ClaudeKeychainQueryResult {
  exitCode: number | null
  stdout: string
  timedOut?: boolean
}

export type ClaudeKeychainRunner = (args: string[], timeoutMs: number) => Promise<ClaudeKeychainQueryResult>

export interface ClaudeUsageFetchOutput {
  ok: boolean
  status: number
  body?: unknown
  timedOut?: boolean
  networkError?: string
}

export type ClaudeUsageFetcher = (accessToken: string, timeoutMs: number) => Promise<ClaudeUsageFetchOutput>

export interface CollectClaudeCodeUsageOptions {
  forceRefresh?: boolean
  ttlMs?: number
  timeoutMs?: number
  statusRunner?: ClaudeStatusRunner
  credentialReader?: ClaudeCredentialReader
  usageFetcher?: ClaudeUsageFetcher
  now?: () => number
}

interface ClaudeAccountMeta {
  email?: string
  orgName?: string
  subscriptionType?: string
  authMethod?: string
}

const USAGE_CACHE_TTL_MS = 30_000
const DEFAULT_TIMEOUT_MS = 10_000
const KEYCHAIN_TIMEOUT_MS = 4_000
const USAGE_ENDPOINT = "https://api.anthropic.com/api/oauth/usage"
const OAUTH_BETA_HEADER = "oauth-2025-04-20"
const KEYCHAIN_SERVICE_BASE = "Claude Code-credentials"
const UNIX_MS_THRESHOLD = 1e12
const CACHE_INVALIDATING_ERRORS = new Set<ClaudeCodeUsageErrorCode>([
  "not_installed",
  "not_authenticated",
  "unsupported_auth",
  "token_expired",
])
const AUTH_ERROR_RE =
  /authentication required|not signed in|unauthenticated|please sign in|login required|not logged in|unauthorized/i

let cachedUsage: ClaudeCodeUsageResult | null = null
let inflightRequest: Promise<ClaudeCodeUsageResult> | null = null
let latestRequestSeq = 0

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

export function normalizeExpiresAtMs(raw: unknown): number | undefined {
  const num = asFiniteNumber(raw)
  if (num === undefined || num <= 0) return undefined
  return num < UNIX_MS_THRESHOLD ? num * 1000 : num
}

function normalizeResetTime(raw: unknown): string | undefined {
  const value = asString(raw)
  if (!value) return undefined
  const ms = Date.parse(value)
  if (!Number.isFinite(ms) || ms <= 0) return undefined
  return new Date(ms).toISOString()
}

function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  try {
    return JSON.parse(trimmed)
  } catch {
    const lines = trimmed.split(/\r?\n/)
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]?.trim()
      if (!line?.startsWith("{")) continue
      try {
        return JSON.parse(line)
      } catch {}
    }
    const firstBrace = trimmed.indexOf("{")
    const lastBrace = trimmed.lastIndexOf("}")
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1))
      } catch {}
    }
    return undefined
  }
}

/**
 * Resolve the effective Claude Code secure-storage config directory aligned
 * with Claude CLI 2.1.x semantics:
 * - If `CLAUDE_SECURESTORAGE_CONFIG_DIR` is explicitly set (including `""`),
 *   it takes precedence over `CLAUDE_CONFIG_DIR`; an explicit `""` means
 *   default storage (`undefined`).
 * - Non-empty paths are NFC-normalized verbatim (no `trim()` or `resolve()`,
 *   preserving trailing slash semantics).
 */
export function resolveClaudeSecureConfigDir(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  if (Object.hasOwn(env, "CLAUDE_SECURESTORAGE_CONFIG_DIR")) {
    const override = env.CLAUDE_SECURESTORAGE_CONFIG_DIR
    if (override !== undefined) {
      return override.length > 0 ? override.normalize("NFC") : undefined
    }
  }
  const configDir = env.CLAUDE_CONFIG_DIR
  if (typeof configDir === "string" && configDir.length > 0) {
    return configDir.normalize("NFC")
  }
  return undefined
}

export function getClaudeKeychainServiceName(env: Record<string, string | undefined> = process.env): string {
  const effectiveDir = resolveClaudeSecureConfigDir(env)
  if (!effectiveDir) return KEYCHAIN_SERVICE_BASE
  const suffix = createHash("sha256").update(effectiveDir).digest("hex").slice(0, 8)
  return `${KEYCHAIN_SERVICE_BASE}-${suffix}`
}

export function getClaudeKeychainAccountName(
  env: Record<string, string | undefined> = process.env,
  fallbackUsername?: string,
): string | undefined {
  if (typeof env.USER === "string" && env.USER.length > 0) return env.USER
  if (typeof fallbackUsername === "string" && fallbackUsername.length > 0) return fallbackUsername
  try {
    const name = userInfo().username
    return name || undefined
  } catch {
    return undefined
  }
}

export function getClaudeCredentialsFilePath(
  env: Record<string, string | undefined> = process.env,
  homeDir = homedir(),
): string {
  const effectiveDir = resolveClaudeSecureConfigDir(env)
  const baseDir = effectiveDir ?? join(homeDir, ".claude")
  return join(baseDir, ".credentials.json")
}

export function parseClaudeStoredCredential(raw: string): ClaudeStoredCredential | null {
  const parsed = extractJsonObject(raw)
  if (!isRecord(parsed)) return null
  const oauth = isRecord(parsed.claudeAiOauth) ? parsed.claudeAiOauth : undefined
  if (!oauth) return null
  const accessToken = asString(oauth.accessToken)
  const expiresAt = normalizeExpiresAtMs(oauth.expiresAt)
  const subscriptionType = asString(oauth.subscriptionType)
  return {
    ...(accessToken ? { accessToken } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(subscriptionType ? { subscriptionType } : {}),
  }
}

function parseWindowBucket(raw: unknown, id: string, name: string, window: string): ClaudeCodeQuotaBucket | null {
  if (!isRecord(raw)) return null
  const utilRaw = asFiniteNumber(raw.utilization)
  if (utilRaw === undefined) return null
  const usedPercent = Math.min(100, Math.max(0, Math.round(utilRaw)))
  const remainingPercent = Math.min(100, Math.max(0, 100 - usedPercent))
  const resetTime = normalizeResetTime(raw.resets_at)
  return {
    id,
    name,
    window,
    remainingFraction: remainingPercent / 100,
    remainingPercent,
    usedPercent,
    ...(resetTime ? { resetTime } : {}),
  }
}

function parseScopedBuckets(rawLimits: unknown): ClaudeCodeQuotaBucket[] {
  if (!Array.isArray(rawLimits)) return []
  const buckets: ClaudeCodeQuotaBucket[] = []
  for (let i = 0; i < rawLimits.length; i++) {
    const item = rawLimits[i]
    if (!isRecord(item) || item.kind !== "weekly_scoped") continue
    const percent = asFiniteNumber(item.percent)
    if (percent === undefined) continue
    const scope = isRecord(item.scope) ? item.scope : undefined
    const model = scope && isRecord(scope.model) ? scope.model : undefined
    const displayName = asString(model?.display_name)
    if (!displayName) continue
    const usedPercent = Math.min(100, Math.max(0, Math.round(percent)))
    const remainingPercent = Math.min(100, Math.max(0, 100 - usedPercent))
    const resetTime = normalizeResetTime(item.resets_at)
    buckets.push({
      id: `weekly_scoped_${i}_${displayName.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`,
      name: `${displayName}（7 天）`,
      window: `scoped:${displayName}`,
      remainingFraction: remainingPercent / 100,
      remainingPercent,
      usedPercent,
      ...(resetTime ? { resetTime } : {}),
    })
  }
  return buckets
}

function parseExtraUsage(raw: unknown): ClaudeCodeExtraUsage | undefined {
  if (!isRecord(raw) || typeof raw.is_enabled !== "boolean") return undefined
  const monthlyLimit = asFiniteNumber(raw.monthly_limit)
  const usedCredits = asFiniteNumber(raw.used_credits)
  const utilization = asFiniteNumber(raw.utilization)
  const currency = asString(raw.currency)
  return {
    isEnabled: raw.is_enabled,
    ...(monthlyLimit !== undefined ? { monthlyLimit } : {}),
    ...(usedCredits !== undefined ? { usedCredits } : {}),
    ...(utilization !== undefined ? { utilization } : {}),
    ...(currency ? { currency } : {}),
  }
}

export function parseClaudeCodeUsageResponse(
  raw: unknown,
  meta: ClaudeAccountMeta = {},
  fetchedAt = Date.now(),
): ClaudeCodeUsageResult {
  if (!isRecord(raw)) {
    return {
      available: false,
      fetchedAt,
      ...meta,
      groups: [],
      errorCode: "parse_failed",
      error: "无法解析 Claude Code 额度返回数据。",
    }
  }

  const primaryBuckets: ClaudeCodeQuotaBucket[] = []
  const fiveHour = parseWindowBucket(raw.five_hour, "five_hour", "5 小时窗口", "5h")
  if (fiveHour) primaryBuckets.push(fiveHour)
  const sevenDay = parseWindowBucket(raw.seven_day, "seven_day", "每周窗口", "7d")
  if (sevenDay) primaryBuckets.push(sevenDay)
  const oauthApps = parseWindowBucket(
    raw.seven_day_oauth_apps,
    "seven_day_oauth_apps",
    "OAuth 应用（7 天）",
    "seven_day_oauth_apps",
  )
  if (oauthApps) primaryBuckets.push(oauthApps)

  const modelBuckets: ClaudeCodeQuotaBucket[] = []
  const sonnet = parseWindowBucket(raw.seven_day_sonnet, "seven_day_sonnet", "Sonnet（7 天）", "seven_day_sonnet")
  if (sonnet) modelBuckets.push(sonnet)
  const opus = parseWindowBucket(raw.seven_day_opus, "seven_day_opus", "Opus（7 天）", "seven_day_opus")
  if (opus) modelBuckets.push(opus)
  modelBuckets.push(...parseScopedBuckets(raw.limits))

  const groups: ClaudeCodeQuotaGroup[] = []
  if (primaryBuckets.length > 0) {
    groups.push({
      name: "Claude 订阅额度",
      buckets: primaryBuckets,
    })
  }
  if (modelBuckets.length > 0) {
    groups.push({
      name: "模型专属窗口",
      buckets: modelBuckets,
    })
  }

  const extraUsage = parseExtraUsage(raw.extra_usage)

  if (groups.length === 0 && !extraUsage) {
    return {
      available: false,
      fetchedAt,
      ...meta,
      groups: [],
      errorCode: "parse_failed",
      error: "Claude 额度接口未返回可用的额度窗口数据。",
    }
  }

  return {
    available: true,
    fetchedAt,
    ...meta,
    groups,
    ...(extraUsage ? { extraUsage } : {}),
  }
}

async function awaitProcessWithHardTimeout(
  proc: Subprocess<"ignore", "pipe", "pipe">,
  timeoutMs: number,
): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  const stdoutPromise = (proc.stdout ? new Response(proc.stdout).text() : Promise.resolve("")).catch(() => "")
  const stderrPromise = (proc.stderr ? new Response(proc.stderr).text() : Promise.resolve("")).catch(() => "")
  const exitedPromise = proc.exited.catch(() => null)
  const completedPromise = Promise.all([exitedPromise, stdoutPromise, stderrPromise]).then(
    ([exitCode, stdout, stderr]) => ({ exitCode, stdout, stderr, timedOut: false }),
  )
  // Swallow late rejections if timeout wins the race.
  completedPromise.catch(() => {})

  let timer: ReturnType<typeof setTimeout> | undefined
  const timeoutPromise = new Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }>(
    (resolve) => {
      timer = setTimeout(() => {
        try {
          proc.kill("SIGKILL")
        } catch {}
        resolve({ exitCode: null, stdout: "", stderr: "", timedOut: true })
      }, timeoutMs)
    },
  )

  try {
    return await Promise.race([completedPromise, timeoutPromise])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function runClaudeAuthStatusCommand(timeoutMs: number): Promise<ClaudeStatusCommandOutput> {
  const binary = process.env.FOURTH_SPARK_CLAUDE_BIN ?? "claude"
  let proc: Subprocess<"ignore", "pipe", "pipe">
  try {
    proc = Bun.spawn([binary, "auth", "status", "--json"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: childEnv(),
    }) as Subprocess<"ignore", "pipe", "pipe">
  } catch (err) {
    const code = isRecord(err) && typeof err.code === "string" ? err.code : undefined
    return {
      exitCode: null,
      stdout: "",
      stderr: "",
      spawnErrorCode: code,
      spawnErrorMessage: err instanceof Error ? err.message : String(err),
    }
  }

  return awaitProcessWithHardTimeout(proc, timeoutMs)
}

async function defaultKeychainRunner(args: string[], timeoutMs: number): Promise<ClaudeKeychainQueryResult> {
  let proc: Subprocess<"ignore", "pipe", "pipe">
  try {
    proc = Bun.spawn(["security", ...args], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: childEnv(),
    }) as Subprocess<"ignore", "pipe", "pipe">
  } catch {
    return { exitCode: null, stdout: "" }
  }

  const { exitCode, stdout, timedOut } = await awaitProcessWithHardTimeout(proc, timeoutMs)
  return { exitCode, stdout, timedOut }
}

export async function readKeychainCredential(
  serviceName: string,
  accountName: string | undefined,
  runner: ClaudeKeychainRunner = defaultKeychainRunner,
): Promise<ClaudeStoredCredential | null> {
  if (!accountName) return null
  const output = await runner(
    ["find-generic-password", "-a", accountName, "-s", serviceName, "-w"],
    KEYCHAIN_TIMEOUT_MS,
  )
  if (output.timedOut || output.exitCode !== 0 || !output.stdout.trim()) return null
  const parsed = parseClaudeStoredCredential(output.stdout)
  return parsed?.accessToken ? parsed : null
}

async function readFileCredential(filePath: string): Promise<ClaudeStoredCredential | null> {
  try {
    const content = await readFile(filePath, "utf8")
    return parseClaudeStoredCredential(content)
  } catch {
    return null
  }
}

async function defaultCredentialReader(): Promise<ClaudeStoredCredential | null> {
  if (process.platform === "darwin") {
    const serviceName = getClaudeKeychainServiceName()
    const accountName = getClaudeKeychainAccountName()
    const fromKeychain = await readKeychainCredential(serviceName, accountName)
    if (fromKeychain?.accessToken) return fromKeychain
  }
  return readFileCredential(getClaudeCredentialsFilePath())
}

async function defaultUsageFetcher(accessToken: string, timeoutMs: number): Promise<ClaudeUsageFetchOutput> {
  try {
    const res = await fetch(USAGE_ENDPOINT, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "anthropic-beta": OAUTH_BETA_HEADER,
        "Content-Type": "application/json",
      },
      signal: AbortSignal.timeout(timeoutMs),
    })

    if (!res.ok) {
      return { ok: false, status: res.status }
    }

    try {
      const body = await res.json()
      return { ok: true, status: res.status, body }
    } catch {
      return { ok: true, status: res.status, body: undefined }
    }
  } catch (err) {
    const name = err instanceof Error ? err.name : ""
    const message = err instanceof Error ? err.message : String(err)
    if (name === "TimeoutError" || name === "AbortError" || /timed out|timeout|aborted/i.test(message)) {
      return { ok: false, status: 0, timedOut: true }
    }
    return { ok: false, status: 0, networkError: "network_error" }
  }
}

function failResult(
  fetchedAt: number,
  errorCode: ClaudeCodeUsageErrorCode,
  error: string,
  meta: ClaudeAccountMeta = {},
): ClaudeCodeUsageResult {
  return {
    available: false,
    fetchedAt,
    ...meta,
    groups: [],
    errorCode,
    error,
  }
}

function evaluateAuthStatus(
  output: ClaudeStatusCommandOutput,
  fetchedAt: number,
): { ok: true; meta: ClaudeAccountMeta } | { ok: false; result: ClaudeCodeUsageResult } {
  if (output.spawnErrorCode === "ENOENT" || /not found|no such file/i.test(output.spawnErrorMessage ?? "")) {
    return {
      ok: false,
      result: failResult(fetchedAt, "not_installed", "未检测到 claude CLI，请先安装并登录官方 Claude Code CLI。"),
    }
  }
  if (output.spawnErrorMessage) {
    return {
      ok: false,
      result: failResult(fetchedAt, "command_failed", "无法启动 claude CLI，请检查安装状态。"),
    }
  }
  if (output.timedOut) {
    return {
      ok: false,
      result: failResult(fetchedAt, "timeout", "检测 Claude Code 登录状态超时，请稍后重试。"),
    }
  }

  // `claude auth status --json` may exit with code 1 when logged out while still writing JSON to stdout.
  const parsed = output.stdout.trim() ? extractJsonObject(output.stdout) : undefined
  if (isRecord(parsed)) {
    const loggedIn = parsed.loggedIn === true
    const authMethod = asString(parsed.authMethod)
    const email = asString(parsed.email)
    const orgName = asString(parsed.orgName)
    const subscriptionType = asString(parsed.subscriptionType)
    const meta: ClaudeAccountMeta = {
      ...(email ? { email } : {}),
      ...(orgName ? { orgName } : {}),
      ...(subscriptionType ? { subscriptionType } : {}),
      ...(authMethod ? { authMethod } : {}),
    }

    if (!loggedIn || authMethod === "none") {
      return {
        ok: false,
        result: failResult(
          fetchedAt,
          "not_authenticated",
          "Claude Code CLI 尚未登录，请先在终端运行 `claude auth login` 后刷新。",
          meta,
        ),
      }
    }

    if (authMethod !== "claude.ai") {
      const label = authMethod ?? "非订阅方式"
      return {
        ok: false,
        result: failResult(
          fetchedAt,
          "unsupported_auth",
          `当前 Claude Code 使用 ${label} 认证，仅 Claude 订阅账号支持窗口额度查询。`,
          meta,
        ),
      }
    }

    return { ok: true, meta }
  }

  if (output.exitCode !== 0) {
    const combined = `${output.stderr}\n${output.stdout}`
    if (AUTH_ERROR_RE.test(combined)) {
      return {
        ok: false,
        result: failResult(
          fetchedAt,
          "not_authenticated",
          "Claude Code CLI 尚未登录，请先在终端运行 `claude auth login` 后刷新。",
        ),
      }
    }
    return {
      ok: false,
      result: failResult(
        fetchedAt,
        "command_failed",
        `检测 Claude Code 登录状态失败（退出码 ${output.exitCode ?? "unknown"}）。`,
      ),
    }
  }

  return {
    ok: false,
    result: failResult(fetchedAt, "parse_failed", "无法解析 claude auth status 返回的数据。"),
  }
}

export async function collectClaudeCodeUsage(
  options: CollectClaudeCodeUsageOptions = {},
): Promise<ClaudeCodeUsageResult> {
  const nowFn = options.now ?? Date.now
  const ttlMs = options.ttlMs ?? USAGE_CACHE_TTL_MS
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS

  if (!options.forceRefresh && cachedUsage && nowFn() - cachedUsage.fetchedAt < ttlMs) {
    return cachedUsage
  }

  if (!options.forceRefresh && inflightRequest) {
    return inflightRequest
  }

  const requestSeq = ++latestRequestSeq

  const maybeInvalidateCache = (result: ClaudeCodeUsageResult): ClaudeCodeUsageResult => {
    if (requestSeq === latestRequestSeq && result.errorCode && CACHE_INVALIDATING_ERRORS.has(result.errorCode)) {
      cachedUsage = null
    }
    return result
  }

  const execute = async (): Promise<ClaudeCodeUsageResult> => {
    const statusRunner = options.statusRunner ?? runClaudeAuthStatusCommand
    const statusOutput = await statusRunner(timeoutMs)
    const statusCheckedAt = nowFn()

    const statusEval = evaluateAuthStatus(statusOutput, statusCheckedAt)
    if (!statusEval.ok) {
      logger.debug({ errorCode: statusEval.result.errorCode }, "claude-code-usage: auth status unavailable")
      return maybeInvalidateCache(statusEval.result)
    }

    const meta: ClaudeAccountMeta = { ...statusEval.meta }

    const credentialReader = options.credentialReader ?? defaultCredentialReader
    const credential = await credentialReader()
    const credCheckedAt = nowFn()

    if (credential?.subscriptionType && !meta.subscriptionType) {
      meta.subscriptionType = credential.subscriptionType
    }

    if (!credential?.accessToken) {
      logger.debug({ errorCode: "not_authenticated" }, "claude-code-usage: local credential missing")
      return maybeInvalidateCache(
        failResult(
          credCheckedAt,
          "not_authenticated",
          "未读取到本机 Claude Code 登录凭证，请先在终端运行 `claude auth login` 后刷新。",
          meta,
        ),
      )
    }

    const expiresAtMs = normalizeExpiresAtMs(credential.expiresAt)
    if (expiresAtMs !== undefined && expiresAtMs <= credCheckedAt) {
      logger.debug({ errorCode: "token_expired" }, "claude-code-usage: local access token expired")
      return maybeInvalidateCache(
        failResult(
          credCheckedAt,
          "token_expired",
          "Claude Code 登录凭证已过期，请在终端运行 `claude` 或 `claude auth login` 刷新后重试。",
          meta,
        ),
      )
    }

    const usageFetcher = options.usageFetcher ?? defaultUsageFetcher
    const fetchOutput = await usageFetcher(credential.accessToken, timeoutMs)
    const fetchedAt = nowFn()

    if (fetchOutput.timedOut) {
      logger.warn({ errorCode: "timeout" }, "claude-code-usage: usage API timed out")
      return failResult(fetchedAt, "timeout", "查询 Claude Code 额度超时，请稍后重试。", meta)
    }

    if (fetchOutput.networkError) {
      logger.warn({ errorCode: "command_failed" }, "claude-code-usage: usage API network error")
      return failResult(fetchedAt, "command_failed", "无法连接 Anthropic 额度接口，请检查网络后重试。", meta)
    }

    if (fetchOutput.status === 401 || fetchOutput.status === 403) {
      logger.warn({ errorCode: "not_authenticated", status: fetchOutput.status }, "claude-code-usage: auth rejected")
      return maybeInvalidateCache(
        failResult(
          fetchedAt,
          "not_authenticated",
          "Claude Code 登录凭证已失效，请在终端运行 `claude auth login` 重新登录后刷新。",
          meta,
        ),
      )
    }

    if (fetchOutput.status === 429) {
      logger.warn({ errorCode: "rate_limited" }, "claude-code-usage: usage API rate limited")
      return failResult(fetchedAt, "rate_limited", "Claude 额度查询触发频率限制，请稍后重试。", meta)
    }

    if (!fetchOutput.ok) {
      logger.warn({ errorCode: "command_failed", status: fetchOutput.status }, "claude-code-usage: usage API error")
      return failResult(fetchedAt, "command_failed", `获取 Claude Code 额度失败（HTTP ${fetchOutput.status}）。`, meta)
    }

    const parsed = parseClaudeCodeUsageResponse(fetchOutput.body, meta, fetchedAt)
    if (parsed.available && requestSeq === latestRequestSeq) {
      cachedUsage = parsed
    }
    return parsed
  }

  const promise = execute().finally(() => {
    if (inflightRequest === promise) {
      inflightRequest = null
    }
  })
  inflightRequest = promise
  return promise
}

export function clearClaudeCodeUsageCache(): void {
  cachedUsage = null
  inflightRequest = null
  latestRequestSeq += 1
}
