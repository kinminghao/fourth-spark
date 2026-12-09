import clsx from "clsx"
import type { ReactNode } from "react"

export type TileTone = "accent" | "success" | "warn" | "danger" | "purple" | "neutral"

const TILE_TONE: Record<TileTone, string> = {
  accent: "bg-blue-500/12 text-accent ring-blue-500/20",
  success: "bg-emerald-500/12 text-success ring-emerald-500/20",
  warn: "bg-amber-500/12 text-warn ring-amber-500/20",
  danger: "bg-red-500/12 text-danger ring-red-500/20",
  purple: "bg-purple-500/12 text-purple ring-purple-500/20",
  neutral: "bg-elevated text-fg-3 ring-line/60",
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
        "inline-flex shrink-0 items-center justify-center rounded-lg ring-1 ring-inset",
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
    <section className={clsx("fs-card rounded-xl", padded && "p-5", className)}>
      {(title || icon || actions) && (
        <div
          className={clsx(
            "flex flex-wrap items-center justify-between gap-3",
            padded ? "mb-4" : "border-b border-line/80 px-5 py-3.5",
          )}
        >
          <div className="flex min-w-0 items-center gap-2.5">
            {icon && <IconTile tone={iconTone}>{icon}</IconTile>}
            <div className="min-w-0">
              {title && <h2 className="text-sm font-semibold text-fg">{title}</h2>}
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
