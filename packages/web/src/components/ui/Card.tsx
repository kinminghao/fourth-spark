import clsx from "clsx"
import type { ReactNode } from "react"

export type TileTone = "accent" | "success" | "warn" | "danger" | "info" | "purple" | "running" | "neutral"

const TILE_TONE: Record<TileTone, string> = {
  accent: "bg-brand-tint text-selected ring-selected/35",
  success: "bg-status-success-bg text-status-success-fg ring-status-success-border/35",
  warn: "bg-status-warning-bg text-status-warning-fg ring-status-warning-border/35",
  danger: "bg-status-error-bg text-status-error-fg ring-status-error-border/35",
  info: "bg-status-info-bg text-status-info-fg ring-status-info-border/35",
  purple: "bg-status-running-bg text-status-running-fg ring-status-running-border/35",
  running: "bg-status-running-bg text-status-running-fg ring-status-running-border/35",
  neutral: "bg-elevated text-fg-3 ring-default",
}

export function IconTile({
  tone = "accent",
  size = "md",
  children,
  className,
}: {
  tone?: TileTone
  size?: "sm" | "md" | "lg"
  children: ReactNode
  className?: string
}) {
  return (
    <span
      className={clsx(
        "inline-flex shrink-0 items-center justify-center rounded-[7px] ring-1 ring-inset",
        size === "sm" ? "h-7 w-7" : size === "lg" ? "h-9 w-9" : "h-8 w-8",
        TILE_TONE[tone],
        className,
      )}
    >
      {children}
    </span>
  )
}

export function SectionCard({
  title,
  description,
  icon,
  iconTone = "accent",
  actions,
  children,
  className,
  padded = true,
}: {
  title?: ReactNode
  description?: ReactNode
  icon?: ReactNode
  iconTone?: TileTone
  actions?: ReactNode
  children: ReactNode
  className?: string
  padded?: boolean
}) {
  return (
    <section className={clsx("fs-card rounded-[11px]", padded && "p-5", className)}>
      {(title || icon || actions) && (
        <div
          className={clsx(
            "flex flex-wrap items-center justify-between gap-3",
            padded ? "mb-4" : "border-b border-default px-5 py-3.5",
          )}
        >
          <div className="flex min-w-0 items-center gap-2.5">
            {icon && <IconTile tone={iconTone}>{icon}</IconTile>}
            <div className="min-w-0">
              {title && <h2 className="font-display text-sm font-semibold text-fg">{title}</h2>}
              {description && <p className="mt-0.5 text-xs text-fg-4">{description}</p>}
            </div>
          </div>
          {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
        </div>
      )}
      {children}
    </section>
  )
}
