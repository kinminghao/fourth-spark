import { describe, expect, test } from "bun:test"
import {
  computeNextCronRun,
  describeCronExpr,
  isValidTimezone,
  normalizeCronExpr,
  parseCronExpr,
  previewNextCronRuns,
  validateCronExpr,
} from "../../../src/lib/cron"

describe("cron parser & scheduler", () => {
  test("parses ranges, steps, lists, aliases, and Sunday 0/7", () => {
    const parsed = parseCronExpr("*/15 9-17 1,15 JAN,DEC MON-FRI")
    expect([...parsed.minutes]).toEqual([0, 15, 30, 45])
    expect([...parsed.hours]).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17])
    expect([...parsed.daysOfMonth]).toEqual([1, 15])
    expect([...parsed.months]).toEqual([1, 12])
    expect([...parsed.daysOfWeek]).toEqual([1, 2, 3, 4, 5])

    const sun7 = parseCronExpr("0 12 * * 7")
    expect([...sun7.daysOfWeek]).toEqual([0])

    expect(normalizeCronExpr("@daily")).toBe("0 0 * * *")
    expect(normalizeCronExpr("@hourly")).toBe("0 * * * *")
  })

  test("rejects malformed cron expressions", () => {
    expect(validateCronExpr("0 9 * *").valid).toBe(false)
    expect(validateCronExpr("60 9 * * *").valid).toBe(false)
    expect(validateCronExpr("0 24 * * *").valid).toBe(false)
    expect(validateCronExpr("*/0 * * * *").valid).toBe(false)
    expect(validateCronExpr("0 9 * 13 *").valid).toBe(false)
    expect(validateCronExpr("0 9 5-2 * *").valid).toBe(false)
  })

  test("computes next run accurately across timezones", () => {
    // 2026-06-01T00:30:00Z is 2026-06-01 08:30 in Asia/Shanghai (Monday)
    const base = Date.UTC(2026, 5, 1, 0, 30, 0)
    const nextShanghai = computeNextCronRun("0 9 * * 1-5", base, "Asia/Shanghai")
    // 09:00 Asia/Shanghai == 01:00 UTC
    expect(nextShanghai).toBe(Date.UTC(2026, 5, 1, 1, 0, 0))

    // After 09:00 on Friday 2026-06-05 (01:05Z = 09:05 Shanghai), next weekday is Monday 2026-06-08 09:00 Shanghai (01:00Z)
    const fridayAfter9 = Date.UTC(2026, 5, 5, 1, 5, 0)
    const nextMonday = computeNextCronRun("0 9 * * 1-5", fridayAfter9, "Asia/Shanghai")
    expect(nextMonday).toBe(Date.UTC(2026, 5, 8, 1, 0, 0))
  })

  test("previewNextCronRuns returns strictly increasing timestamps", () => {
    const base = Date.UTC(2026, 5, 1, 0, 0, 0)
    const runs = previewNextCronRuns("*/30 * * * *", 3, base, "UTC")
    expect(runs).toEqual([
      Date.UTC(2026, 5, 1, 0, 30, 0),
      Date.UTC(2026, 5, 1, 1, 0, 0),
      Date.UTC(2026, 5, 1, 1, 30, 0),
    ])
  })

  test("validates IANA timezones and describes common cron rules", () => {
    expect(isValidTimezone("Asia/Shanghai")).toBe(true)
    expect(isValidTimezone("UTC")).toBe(true)
    expect(isValidTimezone("Not/A_Timezone")).toBe(false)

    expect(describeCronExpr("0 9 * * *")).toBe("每天 09:00")
    expect(describeCronExpr("30 9 * * 1-5")).toBe("工作日 09:30")
    expect(describeCronExpr("*/15 * * * *")).toBe("每 15 分钟执行")
    expect(describeCronExpr("0 10 * * 1")).toBe("每周一 10:00")
  })
})
