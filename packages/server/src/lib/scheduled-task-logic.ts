import { computeNextCronRun, isValidTimezone, validateCronExpr } from "./cron"

export type ScheduleType = "cron" | "once"
export type OverlapPolicy = "skip" | "allow"
export type InboxNotifyPolicy = "always" | "errors_only" | "never"
export type TaskRunStatus = "running" | "succeeded" | "failed" | "skipped"
export type TaskCreator = "user" | "ai"

export const DEFAULT_INBOX_NOTIFY_POLICY: InboxNotifyPolicy = "errors_only"

export function normalizeInboxNotifyPolicy(raw: string | null | undefined): InboxNotifyPolicy {
  if (raw === "always" || raw === "errors_only" || raw === "never") return raw
  return DEFAULT_INBOX_NOTIFY_POLICY
}

export function shouldNotifyInboxForScheduledTask(policy: InboxNotifyPolicy, eventType: string): boolean {
  if (policy === "always") return true
  if (policy === "never") return false
  return eventType === "error" || eventType === "needs_input"
}

export class ScheduledTaskError extends Error {
  readonly status: number

  constructor(message: string, status = 400) {
    super(message)
    this.name = "ScheduledTaskError"
    this.status = status
  }
}

export function computeInitialNextRun(params: {
  scheduleType: ScheduleType
  cronExpr?: string | null
  runAt?: number | null
  timezone: string
  enabled: boolean
  now?: number
}): { normalizedCron: string | null; runAt: number | null; nextRunAt: number | null } {
  const now = params.now ?? Date.now()
  if (!isValidTimezone(params.timezone)) {
    throw new ScheduledTaskError(`无效时区: ${params.timezone}`, 400)
  }

  if (params.scheduleType === "cron") {
    const expr = params.cronExpr?.trim() ?? ""
    if (!expr) throw new ScheduledTaskError("Cron 周期任务必须提供 cronExpr", 400)
    const check = validateCronExpr(expr)
    if (!check.valid) throw new ScheduledTaskError(`Cron 表达式无效: ${check.error}`, 400)
    const next = params.enabled ? computeNextCronRun(check.normalized, now, params.timezone) : null
    if (params.enabled && next === null) {
      throw new ScheduledTaskError("Cron 表达式在未来 4 年内无可执行时间点", 400)
    }
    return { normalizedCron: check.normalized, runAt: null, nextRunAt: next }
  }

  const runAt = typeof params.runAt === "number" && Number.isFinite(params.runAt) ? Math.floor(params.runAt) : null
  if (!runAt || runAt <= 0) {
    throw new ScheduledTaskError("单次定时任务必须提供有效的执行时间戳 runAt", 400)
  }
  return {
    normalizedCron: null,
    runAt,
    nextRunAt: params.enabled ? runAt : null,
  }
}

export function computeFailureTransition(params: {
  consecutiveFailures: number
  maxConsecutiveFailures: number
  enabled: boolean
}): { consecutiveFailures: number; enabled: boolean; autoPaused: boolean } {
  const nextFailures = params.consecutiveFailures + 1
  const threshold = Math.max(1, params.maxConsecutiveFailures)
  if (params.enabled && nextFailures >= threshold) {
    return { consecutiveFailures: nextFailures, enabled: false, autoPaused: true }
  }
  return { consecutiveFailures: nextFailures, enabled: params.enabled, autoPaused: false }
}
