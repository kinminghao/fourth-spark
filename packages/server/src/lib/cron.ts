// ---------------------------------------------------------------------------
// Zero-dependency 5-field Cron expression parser & timezone-aware scheduler.
//
// Format: "<minute> <hour> <day-of-month> <month> <day-of-week>"
// Supports: *, */n, a, a-b, a-b/n, comma-separated lists, 0 or 7 for Sunday,
// and standard month (JAN-DEC) / weekday (SUN-SAT) 3-letter names.
// ---------------------------------------------------------------------------

export interface ParsedCron {
  raw: string
  minutes: Set<number>
  hours: Set<number>
  daysOfMonth: Set<number>
  months: Set<number>
  daysOfWeek: Set<number>
  domRestricted: boolean
  dowRestricted: boolean
}

const MONTH_ALIASES: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
}

const DOW_ALIASES: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
}

const PRESET_MACROS: Record<string, string> = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *",
}

function parseAtom(token: string, min: number, max: number, aliases?: Record<string, number>, map7To0 = false): number {
  const lower = token.toLowerCase()
  if (aliases && lower in aliases) {
    return aliases[lower]
  }
  if (!/^\d+$/.test(token)) {
    throw new Error(`Invalid cron token: "${token}"`)
  }
  let value = Number(token)
  if (map7To0 && value === 7) value = 0
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Cron value ${token} out of range [${min}, ${max}]`)
  }
  return value
}

function parseField(
  field: string,
  min: number,
  max: number,
  aliases?: Record<string, number>,
  map7To0 = false,
): { values: Set<number>; restricted: boolean } {
  const trimmed = field.trim()
  if (!trimmed) throw new Error("Empty cron field")

  const values = new Set<number>()
  const parts = trimmed.split(",")
  const restricted = !(parts.length === 1 && parts[0] === "*")

  for (const part of parts) {
    if (!part) throw new Error(`Empty list item in cron field "${field}"`)
    const slashParts = part.split("/")
    if (slashParts.length > 2) throw new Error(`Invalid step syntax in "${part}"`)

    const rangeExpr = slashParts[0]
    let step = 1
    if (slashParts.length === 2) {
      if (!/^\d+$/.test(slashParts[1])) throw new Error(`Invalid step value in "${part}"`)
      step = Number(slashParts[1])
      if (step <= 0) throw new Error(`Cron step must be positive in "${part}"`)
    }

    if (rangeExpr === "*") {
      for (let v = min; v <= max; v += step) {
        values.add(map7To0 && v === 7 ? 0 : v)
      }
      continue
    }

    const dashIdx = rangeExpr.indexOf("-")
    if (dashIdx >= 0) {
      const startRaw = rangeExpr.slice(0, dashIdx)
      const endRaw = rangeExpr.slice(dashIdx + 1)
      if (!startRaw || !endRaw || endRaw.includes("-")) {
        throw new Error(`Invalid range syntax in "${part}"`)
      }
      const start = parseAtom(startRaw, min, map7To0 ? 7 : max, aliases, false)
      const end = parseAtom(endRaw, min, map7To0 ? 7 : max, aliases, false)
      if (start > end) {
        throw new Error(`Cron range start ${start} exceeds end ${end} in "${part}"`)
      }
      for (let v = start; v <= end; v += step) {
        values.add(map7To0 && v === 7 ? 0 : v)
      }
      continue
    }

    const single = parseAtom(rangeExpr, min, map7To0 ? 7 : max, aliases, map7To0)
    if (slashParts.length === 2) {
      for (let v = single; v <= max; v += step) {
        values.add(map7To0 && v === 7 ? 0 : v)
      }
    } else {
      values.add(single)
    }
  }

  if (values.size === 0) throw new Error(`Cron field "${field}" matched no values`)
  return { values, restricted }
}

export function normalizeCronExpr(expr: string): string {
  const trimmed = expr.trim()
  const lower = trimmed.toLowerCase()
  if (lower in PRESET_MACROS) return PRESET_MACROS[lower]
  return trimmed.replace(/\s+/g, " ")
}

export function parseCronExpr(expr: string): ParsedCron {
  const normalized = normalizeCronExpr(expr)
  const fields = normalized.split(" ")
  if (fields.length !== 5) {
    throw new Error(`Expected 5-field cron expression (minute hour dom month dow), got ${fields.length} fields`)
  }

  const minF = parseField(fields[0], 0, 59)
  const hourF = parseField(fields[1], 0, 23)
  const domF = parseField(fields[2], 1, 31)
  const monthF = parseField(fields[3], 1, 12, MONTH_ALIASES)
  const dowF = parseField(fields[4], 0, 6, DOW_ALIASES, true)

  return {
    raw: normalized,
    minutes: minF.values,
    hours: hourF.values,
    daysOfMonth: domF.values,
    months: monthF.values,
    daysOfWeek: dowF.values,
    domRestricted: domF.restricted,
    dowRestricted: dowF.restricted,
  }
}

export function validateCronExpr(expr: string): { valid: true; normalized: string } | { valid: false; error: string } {
  try {
    const parsed = parseCronExpr(expr)
    return { valid: true, normalized: parsed.raw }
  } catch (err) {
    return { valid: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export function getDefaultTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
  } catch {
    return "UTC"
  }
}

export function isValidTimezone(tz: string): boolean {
  if (!tz || typeof tz !== "string") return false
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz })
    return true
  } catch {
    return false
  }
}

interface ZonedParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  dayOfWeek: number
}

const formatterCache = new Map<string, Intl.DateTimeFormat>()

function getZonedFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timeZone)
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      weekday: "short",
      hourCycle: "h23",
    })
    formatterCache.set(timeZone, fmt)
  }
  return fmt
}

function getZonedParts(ms: number, timeZone: string): ZonedParts {
  const parts = getZonedFormatter(timeZone).formatToParts(new Date(ms))
  let year = 0
  let month = 0
  let day = 0
  let hour = 0
  let minute = 0
  let dayOfWeek = 0

  for (const p of parts) {
    if (p.type === "year") year = Number(p.value)
    else if (p.type === "month") month = Number(p.value)
    else if (p.type === "day") day = Number(p.value)
    else if (p.type === "hour") hour = Number(p.value) % 24
    else if (p.type === "minute") minute = Number(p.value)
    else if (p.type === "weekday") dayOfWeek = DOW_ALIASES[p.value.slice(0, 3).toLowerCase()] ?? 0
  }

  return { year, month, day, hour, minute, dayOfWeek }
}

function matchesDay(parsed: ParsedCron, dom: number, dow: number): boolean {
  if (parsed.domRestricted && parsed.dowRestricted) {
    return parsed.daysOfMonth.has(dom) || parsed.daysOfWeek.has(dow)
  }
  if (parsed.domRestricted) return parsed.daysOfMonth.has(dom)
  if (parsed.dowRestricted) return parsed.daysOfWeek.has(dow)
  return true
}

const ONE_MINUTE_MS = 60_000
const ONE_HOUR_MS = 60 * ONE_MINUTE_MS
const ONE_DAY_MS = 24 * ONE_HOUR_MS
// Search up to 4 years ahead (covers leap day Feb 29 schedules).
const MAX_SEARCH_DAYS = 366 * 4 + 2

/**
 * Compute the next UTC epoch timestamp (in ms) strictly after `afterMs` that
 * matches the given 5-field cron expression in `timeZone`.
 */
export function computeNextCronRun(expr: string, afterMs = Date.now(), timeZone = getDefaultTimezone()): number | null {
  const parsed = parseCronExpr(expr)
  if (!isValidTimezone(timeZone)) {
    throw new Error(`Invalid timezone: "${timeZone}"`)
  }

  // Start at the next whole minute strictly after `afterMs`.
  let candidate = Math.floor(afterMs / ONE_MINUTE_MS) * ONE_MINUTE_MS + ONE_MINUTE_MS
  const limit = candidate + MAX_SEARCH_DAYS * ONE_DAY_MS

  while (candidate <= limit) {
    const z = getZonedParts(candidate, timeZone)

    if (!parsed.months.has(z.month)) {
      // Skip ahead to approximately the next day (DST-safe).
      const minutesToNextDay = (24 - z.hour) * 60 - z.minute
      candidate += Math.max(1, minutesToNextDay) * ONE_MINUTE_MS
      continue
    }

    if (!matchesDay(parsed, z.day, z.dayOfWeek)) {
      const minutesToNextDay = (24 - z.hour) * 60 - z.minute
      candidate += Math.max(1, minutesToNextDay) * ONE_MINUTE_MS
      continue
    }

    if (!parsed.hours.has(z.hour)) {
      const minutesToNextHour = 60 - z.minute
      candidate += Math.max(1, minutesToNextHour) * ONE_MINUTE_MS
      continue
    }

    if (!parsed.minutes.has(z.minute)) {
      candidate += ONE_MINUTE_MS
      continue
    }

    return candidate
  }

  return null
}

/**
 * Preview the next `count` execution timestamps for a cron expression.
 */
export function previewNextCronRuns(
  expr: string,
  count = 3,
  afterMs = Date.now(),
  timeZone = getDefaultTimezone(),
): number[] {
  const results: number[] = []
  let cursor = afterMs
  const safeCount = Math.min(Math.max(1, count), 10)
  for (let i = 0; i < safeCount; i++) {
    const next = computeNextCronRun(expr, cursor, timeZone)
    if (next === null) break
    results.push(next)
    cursor = next
  }
  return results
}

const DOW_LABELS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"]

function pad2(n: number): string {
  return String(n).padStart(2, "0")
}

/**
 * Human-readable Chinese summary for common cron expressions, falling back to
 * the raw normalized expression for complex rules.
 */
export function describeCronExpr(expr: string): string {
  try {
    const normalized = normalizeCronExpr(expr)
    const [min, hour, dom, month, dow] = normalized.split(" ")

    if (hour === "*" && dom === "*" && month === "*" && dow === "*") {
      if (min === "*") return "每分钟执行"
      const mStep = min.match(/^\*\/(\d+)$/)
      if (mStep) return `每 ${mStep[1]} 分钟执行`
      if (/^\d+$/.test(min)) return `每小时第 ${pad2(Number(min))} 分执行`
    }

    const hStep = hour.match(/^\*\/(\d+)$/)
    if (hStep && /^\d+$/.test(min) && dom === "*" && month === "*" && dow === "*") {
      return `每 ${hStep[1]} 小时（:${pad2(Number(min))}）执行`
    }

    if (/^\d+$/.test(min) && /^\d+$/.test(hour) && month === "*") {
      const timeStr = `${pad2(Number(hour))}:${pad2(Number(min))}`
      if (dom === "*" && dow === "*") return `每天 ${timeStr}`
      if (dom === "*" && (dow === "1-5" || dow === "MON-FRI" || dow === "mon-fri")) return `工作日 ${timeStr}`
      if (dom === "*" && /^\d$/.test(dow)) {
        const idx = Number(dow) % 7
        return `每${DOW_LABELS[idx]} ${timeStr}`
      }
      if (/^\d+$/.test(dom) && dow === "*") return `每月 ${dom} 日 ${timeStr}`
    }

    return normalized
  } catch {
    return expr
  }
}
