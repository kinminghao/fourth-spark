import clsx from "clsx"
import type { ReactNode } from "react"

interface SwipeDrawerProps {
  /** Which side the drawer slides in from */
  side: "left" | "right"
  /** Whether the drawer is currently open */
  open: boolean
  /** Called when the user taps the backdrop or otherwise requests close */
  onClose: () => void
  /** Drawer content */
  children: ReactNode
  /** Tailwind width class for the drawer panel. Default "w-80" */
  width?: string
}

/**
 * Mobile-only slide-in drawer with backdrop.
 *
 * - Uses CSS `transform: translateX` for 60 fps animation.
 * - Respects safe-area insets via `--safe-top` / `--safe-bottom`.
 * - Hidden above `md` breakpoint — desktop layout handles sidebars natively.
 */
export function SwipeDrawer({ side, open, onClose, children, width = "w-80" }: SwipeDrawerProps) {
  const isLeft = side === "left"

  return (
    <div className="md:hidden">
      {/* Backdrop */}
      <div
        className={clsx(
          "fixed inset-0 z-40 bg-surface-scrim/45 backdrop-blur-[2px] transition-opacity duration-200",
          open ? "opacity-100" : "pointer-events-none opacity-0",
        )}
        onClick={onClose}
        aria-hidden="true"
      />

      {/* Drawer panel */}
      <div
        className={clsx(
          "fs-glass fixed top-0 bottom-0 z-50 flex flex-col pt-[var(--safe-top)] pb-[var(--safe-bottom)] shadow-2xl transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]",
          width,
          isLeft ? "left-0 border-r border-line" : "right-0 border-l border-line",
          open ? "translate-x-0" : isLeft ? "-translate-x-full" : "translate-x-full",
        )}
      >
        {children}
      </div>
    </div>
  )
}
