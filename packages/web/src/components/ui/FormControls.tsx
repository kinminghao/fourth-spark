import clsx from "clsx"
import { Search, X } from "lucide-react"
import type { InputHTMLAttributes, SelectHTMLAttributes, TextareaHTMLAttributes } from "react"
import { forwardRef } from "react"

export interface SearchInputProps {
  value: string
  onChange: (value: string) => void
  placeholder?: string
  ariaLabel?: string
  className?: string
  inputClassName?: string
  autoFocus?: boolean
}

export const SearchInput = forwardRef<HTMLInputElement, SearchInputProps>(function SearchInput(
  { value, onChange, placeholder = "搜索…", ariaLabel, className, inputClassName, autoFocus },
  ref,
) {
  return (
    <div className={clsx("fs-input flex items-center gap-2 px-2.5 py-1.5", className)}>
      <Search className="h-3.5 w-3.5 shrink-0 text-fg-4" aria-hidden="true" />
      <input
        ref={ref}
        type="text"
        value={value}
        autoFocus={autoFocus}
        aria-label={ariaLabel ?? placeholder}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className={clsx(
          "min-w-0 flex-1 bg-transparent text-xs text-fg placeholder:text-fg-4 focus:outline-none",
          inputClassName,
        )}
      />
      {value && (
        <button
          type="button"
          onClick={() => onChange("")}
          aria-label="清空搜索"
          className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-fg-4 transition-colors hover:bg-surface-hover hover:text-fg"
        >
          <X className="h-3 w-3" />
        </button>
      )}
    </div>
  )
})

export const TextInput = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function TextInput(
  { className, ...props },
  ref,
) {
  return (
    <input
      ref={ref}
      className={clsx(
        "fs-input w-full px-3 py-1.5 text-sm placeholder:text-fg-4 disabled:border-default disabled:bg-action-disabled disabled:text-text-disabled",
        className,
      )}
      {...props}
    />
  )
})

export const SelectInput = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement>>(function SelectInput(
  { className, ...props },
  ref,
) {
  return (
    <select
      ref={ref}
      className={clsx(
        "fs-input w-full px-2.5 py-1.5 text-xs disabled:border-default disabled:bg-action-disabled disabled:text-text-disabled",
        className,
      )}
      {...props}
    />
  )
})

export const TextAreaInput = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(
  function TextAreaInput({ className, ...props }, ref) {
    return (
      <textarea
        ref={ref}
        className={clsx(
          "fs-input w-full resize-y px-3 py-2 text-sm leading-relaxed placeholder:text-fg-4 disabled:border-default disabled:bg-action-disabled disabled:text-text-disabled",
          className,
        )}
        {...props}
      />
    )
  },
)
