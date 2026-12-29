import clsx from "clsx"
import type { ReactNode } from "react"

export type PillTone = "neutral" | "accent" | "success" | "warn" | "danger" | "purple"

const TONE_CLASSES: Record<PillTone, string> = {
  neutral: "bg-elevated/85 text-fg-3 ring-line/60",
  accent: "bg-blue-500/12 text-accent ring-blue-500/20",
  success: "bg-emerald-500/12 text-success ring-emerald-500/20",
  warn: "bg-amber-500/12 text-warn ring-amber-500/20",
  danger: "bg-red-500/12 text-danger ring-red-500/20",
  purple: "bg-purple-500/12 text-purple ring-purple-500/20",
}

export function StatusPill({
  tone = "neutral",
  icon,
  children,
  className,
  title,
}: {
  tone?: PillTone
  icon?: ReactNode
  children: ReactNode
  className?: string
  title?: string
}) {
  return (
    <span
      title={title}
      className={clsx(
        "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 font-mono text-[10px] font-medium leading-tight ring-1 ring-inset tabular-nums",
        TONE_CLASSES[tone],
        className,
      )}
    >
      {icon}
      {children}
    </span>
  )
}

export function RuntimeBadge({
  runtimeType,
  compact = false,
  className,
}: {
  runtimeType: string | null | undefined
  compact?: boolean
  className?: string
}) {
  if (!runtimeType) return null
  const tone: PillTone =
    runtimeType === "antigravity"
      ? "success"
      : runtimeType === "codex"
        ? "warn"
        : runtimeType === "claude-code"
          ? "purple"
          : "accent"
  const label = compact
    ? runtimeType === "antigravity"
      ? "AGY"
      : runtimeType === "codex"
        ? "CDX"
        : runtimeType === "claude-code"
          ? "CC"
          : "OC"
    : runtimeType === "antigravity"
      ? "Antigravity"
      : runtimeType === "codex"
        ? "Codex"
        : runtimeType === "claude-code"
          ? "Claude"
          : "OpenCode"

  return (
    <span
      className={clsx(
        "inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 font-mono font-medium leading-tight ring-1 ring-inset",
        compact ? "text-[9px]" : "text-[10px]",
        TONE_CLASSES[tone],
        className,
      )}
    >
      {label}
    </span>
  )
}

/**
 * Linear-style adaptive label pill: uses a crisp colored dot inside a neutral
 * theme-aware surface so arbitrary GitHub/Gitea hex colors stay readable in
 * both light and dark modes.
 */
export function TagPill({ name, color, className }: { name: string; color?: string | null; className?: string }) {
  const hex = color ? (color.startsWith("#") ? color : `#${color}`) : null
  return (
    <span
      className={clsx(
        "inline-flex shrink-0 items-center gap-1.5 rounded-full border border-line/80 bg-surface px-2 py-0.5 text-[10px] font-medium text-fg-2",
        className,
      )}
    >
      {hex && (
        <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ backgroundColor: hex }} aria-hidden="true" />
      )}
      <span className="truncate">{name}</span>
    </span>
  )
}

export function CountBadge({
  count,
  highlight = false,
  className,
}: {
  count: number | string
  highlight?: boolean
  className?: string
}) {
  return (
    <span
      className={clsx(
        "inline-flex shrink-0 items-center justify-center rounded-full px-1.5 py-0.5 font-mono text-[10px] font-medium leading-none tabular-nums",
        highlight ? "bg-blue-500/15 text-accent" : "bg-elevated text-fg-4",
        className,
      )}
    >
      {count}
    </span>
  )
}
