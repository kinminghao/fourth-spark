import { describe, expect, test } from "bun:test"
import {
  computeFailureTransition,
  computeInitialNextRun,
  DEFAULT_INBOX_NOTIFY_POLICY,
  normalizeInboxNotifyPolicy,
  ScheduledTaskError,
  shouldNotifyInboxForScheduledTask,
} from "../../../src/lib/scheduled-task-logic"

describe("scheduled-task-service pure helpers", () => {
  test("computeInitialNextRun handles cron and one-shot tasks", () => {
    const now = Date.UTC(2026, 5, 1, 0, 0, 0)

    const cronRes = computeInitialNextRun({
      scheduleType: "cron",
      cronExpr: "0 9 * * *",
      timezone: "Asia/Shanghai",
      enabled: true,
      now,
    })
    expect(cronRes.normalizedCron).toBe("0 9 * * *")
    expect(cronRes.runAt).toBeNull()
    expect(cronRes.nextRunAt).toBe(Date.UTC(2026, 5, 1, 1, 0, 0))

    const pausedCron = computeInitialNextRun({
      scheduleType: "cron",
      cronExpr: "0 9 * * *",
      timezone: "UTC",
      enabled: false,
      now,
    })
    expect(pausedCron.nextRunAt).toBeNull()

    const onceAt = now + 3_600_000
    const onceRes = computeInitialNextRun({
      scheduleType: "once",
      runAt: onceAt,
      timezone: "UTC",
      enabled: true,
      now,
    })
    expect(onceRes.normalizedCron).toBeNull()
    expect(onceRes.runAt).toBe(onceAt)
    expect(onceRes.nextRunAt).toBe(onceAt)
  })

  test("computeInitialNextRun throws ScheduledTaskError on invalid input", () => {
    expect(() =>
      computeInitialNextRun({
        scheduleType: "cron",
        cronExpr: "bad cron",
        timezone: "UTC",
        enabled: true,
      }),
    ).toThrow(ScheduledTaskError)

    expect(() =>
      computeInitialNextRun({
        scheduleType: "cron",
        cronExpr: "0 9 * * *",
        timezone: "Invalid/Zone",
        enabled: true,
      }),
    ).toThrow(ScheduledTaskError)

    expect(() =>
      computeInitialNextRun({
        scheduleType: "once",
        runAt: null,
        timezone: "UTC",
        enabled: true,
      }),
    ).toThrow(ScheduledTaskError)
  })

  test("computeFailureTransition auto-pauses when reaching threshold", () => {
    const first = computeFailureTransition({
      consecutiveFailures: 0,
      maxConsecutiveFailures: 3,
      enabled: true,
    })
    expect(first).toEqual({ consecutiveFailures: 1, enabled: true, autoPaused: false })

    const second = computeFailureTransition({
      consecutiveFailures: 1,
      maxConsecutiveFailures: 3,
      enabled: true,
    })
    expect(second).toEqual({ consecutiveFailures: 2, enabled: true, autoPaused: false })

    const third = computeFailureTransition({
      consecutiveFailures: 2,
      maxConsecutiveFailures: 3,
      enabled: true,
    })
    expect(third).toEqual({ consecutiveFailures: 3, enabled: false, autoPaused: true })
  })

  test("normalizeInboxNotifyPolicy defaults to errors_only and validates known policies", () => {
    expect(DEFAULT_INBOX_NOTIFY_POLICY).toBe("errors_only")
    expect(normalizeInboxNotifyPolicy(undefined)).toBe("errors_only")
    expect(normalizeInboxNotifyPolicy(null)).toBe("errors_only")
    expect(normalizeInboxNotifyPolicy("unknown")).toBe("errors_only")
    expect(normalizeInboxNotifyPolicy("always")).toBe("always")
    expect(normalizeInboxNotifyPolicy("errors_only")).toBe("errors_only")
    expect(normalizeInboxNotifyPolicy("never")).toBe("never")
  })

  test("shouldNotifyInboxForScheduledTask gates events according to policy", () => {
    for (const evt of ["running", "completed", "error", "needs_input"]) {
      expect(shouldNotifyInboxForScheduledTask("always", evt)).toBe(true)
      expect(shouldNotifyInboxForScheduledTask("never", evt)).toBe(false)
    }
    expect(shouldNotifyInboxForScheduledTask("errors_only", "running")).toBe(false)
    expect(shouldNotifyInboxForScheduledTask("errors_only", "completed")).toBe(false)
    expect(shouldNotifyInboxForScheduledTask("errors_only", "error")).toBe(true)
    expect(shouldNotifyInboxForScheduledTask("errors_only", "needs_input")).toBe(true)
  })
})
