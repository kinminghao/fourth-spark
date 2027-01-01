import clsx from "clsx"

export type RailTone = "accent" | "violet"

export function dockIconScale(index: number, hoveredIndex: number | null): string {
  if (hoveredIndex === null) return "scale-100"
  const dist = Math.abs(hoveredIndex - index)
  if (dist === 0) return "scale-[1.22]"
  if (dist === 1) return "scale-[1.08]"
  return "scale-100"
}

export function railRowClass({
  active = false,
  focused = false,
  tone = "accent",
}: {
  active?: boolean
  focused?: boolean
  tone?: RailTone
}): string {
  return clsx(
    "relative flex h-10 w-full items-center rounded-[7px] px-1 transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-action-focus-ring",
    active
      ? tone === "violet"
        ? "bg-status-running-bg text-status-running-fg"
        : "bg-brand-tint text-selected"
      : focused
        ? "bg-surface-hover text-fg"
        : "text-fg-4 hover:bg-surface-hover/80 hover:text-fg-2",
  )
}

export function railIconBoxClass({
  dockIndex,
  hoveredIndex,
  active = false,
  focused = false,
  tone = "accent",
}: {
  dockIndex: number
  hoveredIndex: number | null
  active?: boolean
  focused?: boolean
  tone?: RailTone
}): string {
  return clsx(
    "relative flex h-8 w-8 shrink-0 items-center justify-center rounded-[7px] transition-[transform,background-color] duration-200 ease-[cubic-bezier(0.34,1.56,0.64,1)] motion-reduce:transition-none",
    dockIconScale(dockIndex, active ? dockIndex : hoveredIndex),
    focused &&
      (active
        ? tone === "violet"
          ? "bg-status-running-bg ring-1 ring-inset ring-status-running-border/35"
          : "bg-brand-tint ring-1 ring-inset ring-selected/35"
        : "bg-surface-canvas/80 shadow-xs"),
  )
}

export function RailLabel({
  expanded,
  focused,
  label,
  description,
  descriptionClassName,
  highlight,
  tone = "accent",
  alwaysShowDescription = false,
}: {
  expanded: boolean
  focused: boolean
  label: string
  description?: string
  descriptionClassName?: string
  highlight?: boolean
  tone?: RailTone
  alwaysShowDescription?: boolean
}) {
  const showDesc = expanded && Boolean(description) && (focused || alwaysShowDescription)
  return (
    <span
      className={clsx(
        "ml-2.5 flex min-w-0 flex-1 flex-col overflow-hidden text-left transition-[opacity,transform] duration-200 ease-out motion-reduce:transition-none",
        expanded ? "translate-x-0 opacity-100" : "pointer-events-none -translate-x-1.5 opacity-0",
      )}
    >
      <span
        className={clsx(
          "truncate text-xs leading-tight transition-colors duration-150",
          highlight
            ? tone === "violet"
              ? "font-semibold text-status-running-fg"
              : "font-semibold text-selected"
            : focused
              ? "font-semibold text-fg"
              : "font-medium text-fg-2",
        )}
      >
        {label}
      </span>
      {description && (
        <span
          className={clsx(
            "truncate text-[10px] leading-tight transition-[max-height,opacity,margin] duration-200 ease-out motion-reduce:transition-none",
            descriptionClassName ?? "text-fg-4",
            showDesc ? "mt-0.5 max-h-3.5 opacity-100" : "mt-0 max-h-0 opacity-0",
          )}
        >
          {description}
        </span>
      )}
    </span>
  )
}
