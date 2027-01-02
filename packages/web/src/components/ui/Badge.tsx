import clsx from "clsx"
import type { ReactNode } from "react"

export type PillTone = "neutral" | "accent" | "success" | "warn" | "danger" | "info" | "purple" | "running"

const TONE_CLASSES: Record<PillTone, string> = {
  neutral: "bg-elevated/90 text-fg-2 ring-default",
  accent: "bg-brand-tint text-selected ring-selected/40",
  success: "bg-status-success-bg text-status-success-fg ring-status-success-border/40",
  warn: "bg-status-warning-bg text-status-warning-fg ring-status-warning-border/40",
  danger: "bg-status-error-bg text-status-error-fg ring-status-error-border/40",
  info: "bg-status-info-bg text-status-info-fg ring-status-info-border/40",
  purple: "bg-status-running-bg text-status-running-fg ring-status-running-border/40",
  running: "bg-status-running-bg text-status-running-fg ring-status-running-border/40",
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
          ? "running"
          : "info"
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
        "inline-flex shrink-0 items-center rounded-[5px] px-1.5 py-0.5 font-mono font-medium leading-tight ring-1 ring-inset",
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
 * Adaptive label pill: uses a crisp colored dot inside a neutral theme-aware
 * surface so arbitrary GitHub/Gitea hex colors stay readable in both light and
 * dark modes.
 */
export function TagPill({ name, color, className }: { name: string; color?: string | null; className?: string }) {
  const hex = color ? (color.startsWith("#") ? color : `#${color}`) : null
  return (
    <span
      className={clsx(
        "inline-flex shrink-0 items-center gap-1.5 rounded-full border border-default bg-surface-panel px-2 py-0.5 text-[10px] font-medium text-fg-2",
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
        "inline-flex shrink-0 items-center justify-center rounded-[5px] px-1.5 py-0.5 font-mono text-[10px] font-medium leading-none tabular-nums",
        highlight ? "bg-brand-tint text-selected ring-1 ring-inset ring-selected/35" : "bg-elevated text-fg-3",
        className,
      )}
    >
      {count}
    </span>
  )
}
