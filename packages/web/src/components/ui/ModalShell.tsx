import clsx from "clsx"
import { AlertTriangle, X } from "lucide-react"
import type { ReactNode } from "react"
import { useEffect } from "react"
import { Button, IconButton } from "./Button"

export interface ModalShellProps {
  open: boolean
  onClose: () => void
  title?: ReactNode
  subtitle?: ReactNode
  icon?: ReactNode
  footer?: ReactNode
  children: ReactNode
  size?: "sm" | "md" | "lg" | "xl"
  closeDisabled?: boolean
  ariaLabel?: string
  className?: string
  bodyClassName?: string
}

const MAX_WIDTH: Record<NonNullable<ModalShellProps["size"]>, string> = {
  sm: "max-w-sm",
  md: "max-w-md",
  lg: "max-w-xl",
  xl: "max-w-2xl",
}

export function ModalShell({
  open,
  onClose,
  title,
  subtitle,
  icon,
  footer,
  children,
  size = "md",
  closeDisabled = false,
  ariaLabel,
  className,
  bodyClassName,
}: ModalShellProps) {
  useEffect(() => {
    if (!open) return
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !closeDisabled) onClose()
    }
    document.addEventListener("keydown", handler)
    return () => document.removeEventListener("keydown", handler)
  }, [open, closeDisabled, onClose])

  if (!open) return null

  return (
    <div
      className="fs-backdrop fixed inset-0 z-50 flex items-end justify-center bg-black/50 p-0 backdrop-blur-sm sm:items-center sm:p-4"
      onClick={() => {
        if (!closeDisabled) onClose()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel ?? (typeof title === "string" ? title : undefined)}
        onClick={(e) => e.stopPropagation()}
        className={clsx(
          "fs-modal flex max-h-[90dvh] w-full flex-col overflow-hidden rounded-t-2xl sm:rounded-2xl",
          MAX_WIDTH[size],
          className,
        )}
      >
        {(title || icon) && (
          <div className="flex shrink-0 items-center justify-between gap-3 border-b border-line/80 px-5 py-3.5">
            <div className="flex min-w-0 items-center gap-2.5">
              {icon && (
                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-blue-500/12 text-accent">
                  {icon}
                </div>
              )}
              <div className="min-w-0">
                {title && <h2 className="truncate text-sm font-semibold text-fg">{title}</h2>}
                {subtitle && <p className="mt-0.5 truncate text-xs text-fg-4">{subtitle}</p>}
              </div>
            </div>
            <IconButton aria-label="关闭" disabled={closeDisabled} onClick={onClose} className="-mr-1">
              <X className="h-4 w-4" />
            </IconButton>
          </div>
        )}

        <div className={clsx("min-h-0 flex-1 overflow-y-auto px-5 py-4", bodyClassName)}>{children}</div>

        {footer && (
          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-line/80 bg-base/40 px-5 py-3">
            {footer}
          </div>
        )}
      </div>
    </div>
  )
}

export interface ConfirmDialogProps {
  open: boolean
  title: string
  description: string
  confirmLabel?: string
  cancelLabel?: string
  danger?: boolean
  loading?: boolean
  onConfirm: () => void | Promise<void>
  onCancel: () => void
}

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel = "确认",
  cancelLabel = "取消",
  danger = false,
  loading = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  return (
    <ModalShell
      open={open}
      onClose={onCancel}
      closeDisabled={loading}
      size="sm"
      title={title}
      icon={<AlertTriangle className={clsx("h-4 w-4", danger ? "text-danger" : "text-warn")} />}
      footer={
        <>
          <Button variant="ghost" size="md" disabled={loading} onClick={onCancel}>
            {cancelLabel}
          </Button>
          <Button variant={danger ? "danger" : "primary"} size="md" disabled={loading} onClick={() => void onConfirm()}>
            {loading ? "处理中…" : confirmLabel}
          </Button>
        </>
      }
    >
      <p className="text-xs leading-relaxed text-fg-3">{description}</p>
    </ModalShell>
  )
}
