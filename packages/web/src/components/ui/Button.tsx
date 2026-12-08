import clsx from "clsx"
import type { ButtonHTMLAttributes, ReactNode } from "react"

export type ButtonVariant = "primary" | "secondary" | "ghost" | "tint" | "danger" | "dangerGhost"
export type ButtonSize = "xs" | "sm" | "md"

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary:
    "bg-blue-600 text-white shadow-xs hover:bg-blue-500 active:scale-[0.98] disabled:opacity-40 disabled:active:scale-100",
  secondary:
    "border border-line bg-base/90 text-fg-2 shadow-2xs hover:border-line-hard hover:bg-elevated/70 hover:text-fg active:scale-[0.98] disabled:opacity-40 disabled:active:scale-100",
  ghost:
    "text-fg-4 hover:bg-elevated/80 hover:text-fg active:scale-[0.98] disabled:opacity-40 disabled:active:scale-100",
  tint: "border border-blue-500/25 bg-blue-500/10 text-accent hover:border-blue-500/40 hover:bg-blue-500/15 active:scale-[0.98] disabled:opacity-40 disabled:active:scale-100",
  danger:
    "border border-red-500/30 bg-red-500/10 text-danger hover:border-red-500/50 hover:bg-red-500/15 active:scale-[0.98] disabled:opacity-40 disabled:active:scale-100",
  dangerGhost:
    "text-fg-4 hover:bg-red-500/10 hover:text-danger active:scale-[0.98] disabled:opacity-40 disabled:active:scale-100",
}

const SIZE_CLASSES: Record<ButtonSize, string> = {
  xs: "h-6 gap-1 rounded-md px-2 text-[11px]",
  sm: "h-7 gap-1.5 rounded-lg px-2.5 text-xs",
  md: "h-8 gap-1.5 rounded-lg px-3.5 text-xs",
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
        "inline-flex shrink-0 items-center justify-center font-medium transition-all duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none disabled:cursor-not-allowed",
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
  sm: "h-7 w-7 rounded-lg",
  md: "h-8 w-8 rounded-lg",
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
        "inline-flex shrink-0 items-center justify-center transition-all duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none disabled:cursor-not-allowed disabled:opacity-40",
        ICON_SIZE_CLASSES[size],
        active ? "bg-blue-500/12 text-accent ring-1 ring-inset ring-blue-500/25" : VARIANT_CLASSES[variant],
        className,
      )}
      {...props}
    />
  )
}
