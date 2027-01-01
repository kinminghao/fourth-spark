import clsx from "clsx"
import type { ButtonHTMLAttributes, ReactNode } from "react"

export type ButtonVariant = "primary" | "secondary" | "ghost" | "tint" | "danger" | "dangerGhost"
export type ButtonSize = "xs" | "sm" | "md"

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary:
    "bg-action-primary text-action-on-primary shadow-xs hover:bg-action-primary-hover active:bg-action-primary-pressed active:scale-[0.98] disabled:bg-action-disabled disabled:text-text-disabled disabled:shadow-none disabled:active:scale-100",
  secondary:
    "border border-strong bg-action-secondary text-action-on-secondary shadow-2xs hover:bg-action-secondary-hover active:bg-action-secondary-pressed active:scale-[0.98] disabled:border-default disabled:bg-action-disabled disabled:text-text-disabled disabled:active:scale-100",
  ghost:
    "text-fg-4 hover:bg-surface-hover hover:text-fg active:bg-surface-pressed active:scale-[0.98] disabled:text-text-disabled disabled:opacity-60 disabled:active:scale-100",
  tint: "border border-selected/45 bg-brand-tint text-selected hover:border-selected hover:bg-brand-tint/85 active:scale-[0.98] disabled:opacity-40 disabled:active:scale-100",
  danger:
    "border border-status-error-border/55 bg-status-error-bg text-status-error-fg hover:border-status-error-border active:scale-[0.98] disabled:opacity-40 disabled:active:scale-100",
  dangerGhost:
    "text-fg-4 hover:bg-status-error-bg hover:text-status-error-fg active:scale-[0.98] disabled:opacity-40 disabled:active:scale-100",
}

const SIZE_CLASSES: Record<ButtonSize, string> = {
  xs: "h-6 gap-1 rounded-md px-2 text-[11px]",
  sm: "h-7 gap-1.5 rounded-[7px] px-2.5 text-xs",
  md: "h-8 gap-1.5 rounded-[7px] px-3.5 text-xs",
}

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant
  size?: ButtonSize
}

export function Button({ variant = "secondary", size = "sm", className, type = "button", ...props }: ButtonProps) {
  return (
    <button
      type={type}
      className={clsx(
        "inline-flex shrink-0 items-center justify-center font-medium transition-all duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-action-focus-ring disabled:cursor-not-allowed",
        VARIANT_CLASSES[variant],
        SIZE_CLASSES[size],
        className,
      )}
      {...props}
    />
  )
}

export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: "ghost" | "secondary" | "primary" | "tint" | "dangerGhost"
  size?: "xs" | "sm" | "md"
  active?: boolean
  children: ReactNode
}

const ICON_SIZE_CLASSES: Record<"xs" | "sm" | "md", string> = {
  xs: "h-6 w-6 rounded-md",
  sm: "h-7 w-7 rounded-[7px]",
  md: "h-8 w-8 rounded-[7px]",
}

export function IconButton({
  variant = "ghost",
  size = "sm",
  active = false,
  className,
  type = "button",
  ...props
}: IconButtonProps) {
  return (
    <button
      type={type}
      className={clsx(
        "inline-flex shrink-0 items-center justify-center transition-all duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-action-focus-ring disabled:cursor-not-allowed disabled:opacity-40",
        ICON_SIZE_CLASSES[size],
        active ? "bg-brand-tint text-selected ring-1 ring-inset ring-selected/45" : VARIANT_CLASSES[variant],
        className,
      )}
      {...props}
    />
  )
}
