import clsx from "clsx"
import type { ReactNode } from "react"

export interface SegmentedOption<T extends string> {
  value: T
  label: ReactNode
  badge?: ReactNode
  badgeHighlight?: boolean
  title?: string
}

export interface SegmentedControlProps<T extends string> {
  value: T
  onChange: (value: T) => void
  options: readonly SegmentedOption<T>[]
  ariaLabel?: string
  size?: "xs" | "sm"
  fullWidth?: boolean
  className?: string
}

export function SegmentedControl<T extends string>({
  value,
  onChange,
  options,
  ariaLabel,
  size = "sm",
  fullWidth = false,
  className,
}: SegmentedControlProps<T>) {
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className={clsx(
        "inline-flex shrink-0 items-center rounded-[7px] border border-default bg-elevated/80 p-0.5",
        fullWidth && "flex w-full",
        className,
      )}
    >
      {options.map((opt) => {
        const active = opt.value === value
        return (
          <button
            key={opt.value}
            type="button"
            aria-pressed={active}
            title={opt.title}
            onClick={() => onChange(opt.value)}
            className={clsx(
              "inline-flex items-center justify-center gap-1.5 rounded-[5px] font-medium transition-all duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-action-focus-ring",
              fullWidth && "min-w-0 flex-1",
              size === "xs" ? "px-2 py-0.5 text-[11px]" : "px-2.5 py-1 text-xs",
              active
                ? "bg-surface-canvas text-fg shadow-xs ring-1 ring-default"
                : "text-fg-4 hover:bg-surface-canvas/45 hover:text-fg-2",
            )}
          >
            <span className="inline-flex min-w-0 items-center gap-1 truncate">{opt.label}</span>
            {opt.badge !== undefined && opt.badge !== null && (
              <span
                className={clsx(
                  "rounded-[5px] px-1.5 py-px font-mono text-[10px] leading-tight tabular-nums",
                  opt.badgeHighlight || active ? "bg-brand-tint text-selected" : "text-fg-4",
                )}
              >
                {opt.badge}
              </span>
            )}
          </button>
        )
      })}
    </div>
  )
}
