import clsx from "clsx"
import { Check, Trash2, X } from "lucide-react"
import { type MouseEvent, type ReactNode, useState } from "react"

interface InlineConfirmProps {
  /** Called when the user confirms the action */
  onConfirm: () => void
  /** Icon size: "sm" = h-3.5 w-3.5 p-1, "md" = h-4 w-4 p-1.5 */
  size?: "sm" | "md"
  /** "ghost" = no border (default), "outlined" = with border */
  variant?: "ghost" | "outlined"
  /** Color/opacity classes for the trigger button. Default: "text-fg-5 hover:text-status-error-fg" */
  triggerClassName?: string
  /** Prevent click event propagation (for use inside clickable containers) */
  stopPropagation?: boolean
  /** Title for the trigger button */
  title?: string
  disabled?: boolean
  /** Sibling elements shown alongside trigger when not confirming, hidden when confirming */
  children?: ReactNode
}

/**
 * Inline confirm-before-action control.
 *
 * Shows a trigger button (Trash2 icon by default). On click, swaps to
 * confirm (Check) + cancel (X) buttons. Manages its own confirming state.
 *
 * Pass `children` for sibling buttons (e.g. Edit) that should be visible
 * only when not confirming.
 */
export function InlineConfirm({
  onConfirm,
  size = "sm",
  variant = "ghost",
  triggerClassName,
  stopPropagation,
  title = "删除",
  disabled = false,
  children,
}: InlineConfirmProps) {
  const [confirming, setConfirming] = useState(false)

  const iconClass = size === "sm" ? "h-3.5 w-3.5" : "h-4 w-4"
  const padClass = size === "sm" ? "p-1" : "p-1.5"
  const roundClass = "rounded-lg"
  const gap = size === "sm" ? "gap-0.5" : "gap-1"

  const handleStop = stopPropagation ? (e: MouseEvent) => e.stopPropagation() : undefined

  if (confirming) {
    return (
      <div
        className={clsx(
          "flex items-center",
          gap,
          variant === "ghost" && "rounded-lg border border-line/70 bg-elevated/85 p-0.5",
        )}
        onClick={handleStop}
      >
        <button
          type="button"
          onClick={() => {
            onConfirm()
            setConfirming(false)
          }}
          disabled={disabled}
          aria-label="确认"
          className={clsx(
            roundClass,
            padClass,
            "text-status-error-fg transition-colors hover:bg-status-error-bg",
            variant === "outlined" && "border border-status-error-border/40",
          )}
        >
          <Check className={iconClass} />
        </button>
        <button
          type="button"
          onClick={() => setConfirming(false)}
          aria-label="取消"
          className={clsx(
            roundClass,
            padClass,
            "text-fg-4 transition-colors hover:bg-elevated hover:text-fg-2",
            variant === "outlined" && "border border-line",
          )}
        >
          <X className={iconClass} />
        </button>
      </div>
    )
  }

  return (
    <>
      {children}
      <button
        type="button"
        onClick={(e) => {
          handleStop?.(e)
          setConfirming(true)
        }}
        title={title}
        disabled={disabled}
        className={clsx(
          roundClass,
          padClass,
          "transition-colors",
          triggerClassName ?? "text-fg-5 hover:bg-status-error-bg hover:text-status-error-fg",
          variant === "outlined" && "border border-line hover:border-status-error-border/40",
        )}
      >
        <Trash2 className={iconClass} />
      </button>
    </>
  )
}
