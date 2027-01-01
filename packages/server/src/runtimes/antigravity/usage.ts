import { existsSync } from "node:fs"
import { tmpdir } from "node:os"
import type { Subprocess } from "bun"
import { getDataDir } from "../../cli/log-path"
import { childEnv } from "../../lib/child-env"
import { logger } from "../../middleware/logger"

export interface AntigravityQuotaBucket {
  id: string
  name: string
  window: string
  remainingFraction: number
  remainingPercent: number
  usedPercent: number
  resetTime?: string
  description?: string
}

export interface AntigravityQuotaGroup {
  name: string
  description?: string
  buckets: AntigravityQuotaBucket[]
}

export type AntigravityUsageErrorCode =
  | "not_installed"
  | "not_authenticated"
  | "timeout"
  | "command_failed"
  | "parse_failed"

export interface AntigravityUsageResult {
  available: boolean
  fetchedAt: number
  description?: string
  groups: AntigravityQuotaGroup[]
  error?: string
  errorCode?: AntigravityUsageErrorCode
}

export interface AgyUsageCommandOutput {
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut?: boolean
  spawnErrorCode?: string
  spawnErrorMessage?: string
}

export type AgyUsageRunner = (timeoutMs: number) => Promise<AgyUsageCommandOutput>

const USAGE_CACHE_TTL_MS = 30_000
const DEFAULT_TIMEOUT_MS = 20_000
const DEFAULT_SIGKILL_GRACE_MS = 2_000
const AUTH_ERROR_RE =
  /authentication required|not signed in|unauthenticated|please sign in|login required|not logged in/i

let cachedUsage: AntigravityUsageResult | null = null
let inflightRequest: Promise<AntigravityUsageResult> | null = null

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

function normalizeResetTime(raw: unknown): string | undefined {
  const value = asString(raw)
  if (!value) return undefined
  const ms = Date.parse(value)
  // `agy usage` emits Unix epoch (1970-01-01T00:00:00Z) for untouched 100% buckets.
  if (!Number.isFinite(ms) || ms <= 0) return undefined
  return new Date(ms).toISOString()
}

function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  try {
    return JSON.parse(trimmed)
  } catch {
    // Fallback: scan lines from the end in case CLI emitted non-JSON log lines.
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

function parseBucket(raw: unknown, index: number): AntigravityQuotaBucket | null {
  if (!isRecord(raw)) return null
  const fractionRaw = raw.remaining_fraction
  if (typeof fractionRaw !== "number" || !Number.isFinite(fractionRaw)) return null
  const remainingFraction = Math.min(1, Math.max(0, fractionRaw))
  const remainingPercent = Math.round(remainingFraction * 100)
  const window = asString(raw.window) ?? "unknown"
  const name = asString(raw.name) ?? window
  const id = asString(raw.id) ?? `${window}-${index}`
  return {
    id,
    name,
    window,
    remainingFraction,
    remainingPercent,
    usedPercent: 100 - remainingPercent,
    resetTime: normalizeResetTime(raw.reset_time),
    description: asString(raw.description),
  }
}

function parseGroup(raw: unknown): AntigravityQuotaGroup | null {
  if (!isRecord(raw)) return null
  const name = asString(raw.name)
  if (!name) return null
  const rawBuckets = Array.isArray(raw.buckets) ? raw.buckets : []
  const buckets = rawBuckets
    .map((bucket, index) => parseBucket(bucket, index))
    .filter((bucket): bucket is AntigravityQuotaBucket => bucket !== null)
  return {
    name,
    description: asString(raw.description),
    buckets,
  }
}

export function parseAntigravityUsageOutput(raw: string, fetchedAt = Date.now()): AntigravityUsageResult {
  const parsed = extractJsonObject(raw)
  if (!isRecord(parsed)) {
    return {
      available: false,
      fetchedAt,
      groups: [],
      errorCode: "parse_failed",
      error: "无法解析 agy usage 返回的数据。",
    }
  }

  const status = asString(parsed.status)
  if (status && status.toUpperCase() !== "SUCCESS") {
    const detail = asString(parsed.error) ?? asString(parsed.response) ?? `status: ${status}`
    if (AUTH_ERROR_RE.test(detail)) {
      return {
        available: false,
        fetchedAt,
        groups: [],
        errorCode: "not_authenticated",
        error: "Antigravity CLI 尚未登录，请先在终端完成登录后刷新。",
      }
    }
    return {
      available: false,
      fetchedAt,
      groups: [],
      errorCode: "command_failed",
      error: `获取 Antigravity 用量失败：${detail}`,
    }
  }

  const command = isRecord(parsed.command) ? parsed.command : undefined
  const data = isRecord(command?.data) ? command.data : parsed
  if (!Array.isArray(data.groups)) {
    return {
      available: false,
      fetchedAt,
      groups: [],
      errorCode: "parse_failed",
      error: "agy usage 返回中缺少额度分组数据。",
    }
  }

  const groups = data.groups
    .map((group) => parseGroup(group))
    .filter((group): group is AntigravityQuotaGroup => group !== null)

  return {
    available: true,
    fetchedAt,
    description: asString(data.description),
    groups,
  }
}

function resolveUsageCwd(): string {
  const dataDir = getDataDir()
  return existsSync(dataDir) ? dataDir : tmpdir()
}

function signalUsageProcess(proc: Subprocess<"ignore", "pipe", "pipe">, signal: "SIGTERM" | "SIGKILL"): void {
  if (process.platform !== "win32" && typeof proc.pid === "number" && proc.pid > 0) {
    try {
      process.kill(-proc.pid, signal)
      return
    } catch {
      // Fall back to direct child signal if process group already exited
    }
  }
  try {
    proc.kill(signal)
  } catch {}
}

export interface RunAgyUsageCommandOptions {
  sigkillGraceMs?: number
  cwd?: string
}

export async function runAgyUsageCommand(
  timeoutMs: number,
  options: RunAgyUsageCommandOptions = {},
): Promise<AgyUsageCommandOutput> {
  const binary = process.env.FOURTH_SPARK_AGY_BIN ?? "agy"
  const cwd = options.cwd ?? resolveUsageCwd()
  const sigkillGraceMs = options.sigkillGraceMs ?? DEFAULT_SIGKILL_GRACE_MS
  let proc: Subprocess<"ignore", "pipe", "pipe">
  try {
    proc = Bun.spawn([binary, "usage", "--json"], {
      cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: childEnv(),
      detached: process.platform !== "win32",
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

  let timedOut = false
  let killTimer: ReturnType<typeof setTimeout> | undefined
  const timer = setTimeout(() => {
    timedOut = true
    signalUsageProcess(proc, "SIGTERM")
    killTimer = setTimeout(() => {
      signalUsageProcess(proc, "SIGKILL")
    }, sigkillGraceMs)
  }, timeoutMs)

  try {
    const stdoutPromise = proc.stdout ? new Response(proc.stdout).text() : Promise.resolve("")
    const stderrPromise = proc.stderr ? new Response(proc.stderr).text() : Promise.resolve("")
    const [exitCode, stdout, stderr] = await Promise.all([proc.exited, stdoutPromise, stderrPromise])
    return { exitCode, stdout, stderr, timedOut }
  } finally {
    clearTimeout(timer)
    if (killTimer) clearTimeout(killTimer)
  }
}

function summarizeCommandFailure(output: AgyUsageCommandOutput, fetchedAt: number): AntigravityUsageResult {
  if (output.spawnErrorCode === "ENOENT" || /not found|no such file/i.test(output.spawnErrorMessage ?? "")) {
    return {
      available: false,
      fetchedAt,
      groups: [],
      errorCode: "not_installed",
      error: "未检测到 agy CLI，请先安装并登录官方 Antigravity CLI。",
    }
  }
  if (output.spawnErrorMessage) {
    return {
      available: false,
      fetchedAt,
      groups: [],
      errorCode: "command_failed",
      error: `无法启动 agy CLI：${output.spawnErrorMessage}`,
    }
  }
  if (output.timedOut) {
    return {
      available: false,
      fetchedAt,
      groups: [],
      errorCode: "timeout",
      error: "获取 Antigravity 用量超时，请稍后重试。",
    }
  }
  const combined = `${output.stderr}\n${output.stdout}`.trim()
  if (AUTH_ERROR_RE.test(combined)) {
    return {
      available: false,
      fetchedAt,
      groups: [],
      errorCode: "not_authenticated",
      error: "Antigravity CLI 尚未登录，请先在终端完成登录后刷新。",
    }
  }
  const lastLine =
    combined
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .pop() ?? `exit code ${output.exitCode ?? "unknown"}`
  return {
    available: false,
    fetchedAt,
    groups: [],
    errorCode: "command_failed",
    error: `获取 Antigravity 用量失败：${lastLine}`,
  }
}

export interface CollectAntigravityUsageOptions {
  forceRefresh?: boolean
  ttlMs?: number
  timeoutMs?: number
  runner?: AgyUsageRunner
  now?: () => number
}

export async function collectAntigravityUsage(
  options: CollectAntigravityUsageOptions = {},
): Promise<AntigravityUsageResult> {
  const nowFn = options.now ?? Date.now
  const ttlMs = options.ttlMs ?? USAGE_CACHE_TTL_MS
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS

  if (!options.forceRefresh && cachedUsage && nowFn() - cachedUsage.fetchedAt < ttlMs) {
    return cachedUsage
  }

  if (!options.forceRefresh && inflightRequest) {
    return inflightRequest
  }

  const execute = async (): Promise<AntigravityUsageResult> => {
    const runner = options.runner ?? runAgyUsageCommand
    const output = await runner(timeoutMs)
    const fetchedAt = nowFn()

    if (output.spawnErrorMessage || output.timedOut || output.exitCode !== 0) {
      // Some CLIs still write structured JSON errors to stdout on non-zero exit.
      if (!output.timedOut && !output.spawnErrorMessage && output.stdout.trim()) {
        const parsed = parseAntigravityUsageOutput(output.stdout, fetchedAt)
        if (parsed.errorCode && parsed.errorCode !== "parse_failed") {
          return parsed
        }
      }
      const failed = summarizeCommandFailure(output, fetchedAt)
      logger.warn({ errorCode: failed.errorCode, exitCode: output.exitCode }, "antigravity-usage: fetch failed")
      return failed
    }

    const result = parseAntigravityUsageOutput(output.stdout, fetchedAt)
    if (result.available) {
      cachedUsage = result
    }
    return result
  }

  const promise = execute().finally(() => {
    if (inflightRequest === promise) {
      inflightRequest = null
    }
  })
  inflightRequest = promise
  return promise
}

export function invalidateAntigravityUsageCache(): void {
  cachedUsage = null
  inflightRequest = null
}
