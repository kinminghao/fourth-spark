/* ------------------------------------------------------------------ */
/*  Shared date/time formatting helpers                                */
/* ------------------------------------------------------------------ */

/** Normalize an epoch timestamp given in seconds or milliseconds. */
export function epochToDate(ts: number): Date {
  return new Date(ts < 1_000_000_000_000 ? ts * 1000 : ts)
}

export function relativeTime(ts: number): string {
  const diff = Date.now() - epochToDate(ts).getTime()
  if (diff < 60_000) return "刚刚"
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}小时前`
  if (diff < 2_592_000_000) return `${Math.floor(diff / 86_400_000)}天前`
  return epochToDate(ts).toLocaleDateString("zh-CN", { month: "short", day: "numeric" })
}

export function fmtDate(iso: string): string {
  const d = new Date(iso)
  return (
    d.toLocaleDateString("zh-CN", { month: "short", day: "numeric" }) +
    " " +
    d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })
  )
}

export function prStateColor(state: string): string {
  if (state === "merged") return "bg-status-running-bg text-status-running-fg"
  if (state === "closed") return "bg-status-error-bg text-status-error-fg"
  return "bg-status-success-bg text-status-success-fg"
}

export function issueStateColor(state: string): string {
  return state === "open"
    ? "bg-status-success-bg text-status-success-fg"
    : "bg-status-running-bg text-status-running-fg"
}
