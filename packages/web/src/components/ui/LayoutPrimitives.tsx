import clsx from "clsx"
import { Loader2 } from "lucide-react"
import type { ReactNode } from "react"
import { IconTile, type TileTone } from "./Card"

export function PageHeader({
  title,
  description,
  icon,
  iconTone = "accent",
  actions,
  className,
}: {
  title: ReactNode
  description?: ReactNode
  icon?: ReactNode
  iconTone?: TileTone
  actions?: ReactNode
  className?: string
}) {
  return (
    <div className={clsx("flex flex-wrap items-center justify-between gap-3", className)}>
      <div className="flex min-w-0 items-center gap-3">
        {icon && (
          <IconTile tone={iconTone} size="lg">
            {icon}
          </IconTile>
        )}
        <div className="min-w-0">
          <h1 className="font-display text-lg font-semibold tracking-tight text-fg">{title}</h1>
          {description && <p className="mt-0.5 text-xs text-fg-4">{description}</p>}
        </div>
      </div>
      {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
    </div>
  )
}

export function PanelHeader({
  title,
  icon,
  badge,
  actions,
  className,
}: {
  title: ReactNode
  icon?: ReactNode
  badge?: ReactNode
  actions?: ReactNode
  className?: string
}) {
  return (
    <div
      className={clsx("flex h-11 shrink-0 items-center justify-between gap-2 border-b border-default px-3", className)}
    >
      <div className="flex min-w-0 items-center gap-2">
        {icon && <span className="shrink-0 text-link">{icon}</span>}
        <span className="truncate font-display text-xs font-semibold tracking-tight text-fg">{title}</span>
        {badge}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-1">{actions}</div>}
    </div>
  )
}

export function EmptyState({
  icon,
  title,
  description,
  action,
  compact = false,
  className,
}: {
  icon?: ReactNode
  title: ReactNode
  description?: ReactNode
  action?: ReactNode
  compact?: boolean
  className?: string
}) {
  return (
    <div
      className={clsx(
        "flex flex-col items-center justify-center text-center",
        compact ? "gap-2 px-4 py-10" : "gap-2.5 px-6 py-16",
        className,
      )}
    >
      {icon && (
        <div className="flex h-11 w-11 items-center justify-center rounded-xl border border-default bg-surface-panel text-fg-4 shadow-2xs">
          {icon}
        </div>
      )}
      <p className={clsx("font-medium text-fg-2", compact ? "text-xs" : "text-sm")}>{title}</p>
      {description && <p className="max-w-xs text-xs leading-relaxed text-fg-4">{description}</p>}
      {action && <div className="mt-1">{action}</div>}
    </div>
  )
}

export function Spinner({ size = "sm", className }: { size?: "xs" | "sm" | "md"; className?: string }) {
  return (
    <Loader2
      aria-hidden="true"
      className={clsx(
        "shrink-0 animate-spin",
        size === "xs" ? "h-3 w-3" : size === "md" ? "h-5 w-5" : "h-3.5 w-3.5",
        className,
      )}
    />
  )
}

/**
 * Matches DesktopIconRail's crisp floating left indicator bar without
 * conflicting with rounded list-row corners.
 */
export function ActiveIndicator({ active, className }: { active: boolean; className?: string }) {
  if (!active) return null
  return (
    <span
      aria-hidden="true"
      className={clsx(
        "pointer-events-none absolute left-0 top-2 bottom-2 w-[3px] rounded-r bg-action-primary",
        className,
      )}
    />
  )
}
