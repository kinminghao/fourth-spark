import clsx from "clsx"
import { useNavigate } from "react-router-dom"
import { agentAvatar } from "../lib/constants"

export function AgentBadge({
  name,
  agentId,
  size = "sm",
  running = false,
  clickable = true,
  className,
}: {
  name: string
  agentId?: string | null
  size?: "xs" | "sm" | "md"
  running?: boolean
  clickable?: boolean
  className?: string
}) {
  const navigate = useNavigate()
  const avatar = agentAvatar(name)
  const canNavigate = clickable && Boolean(agentId)

  const avatarSize =
    size === "xs"
      ? "h-4 w-4 text-[9px] rounded"
      : size === "md"
        ? "h-6 w-6 text-xs rounded-md"
        : "h-5 w-5 text-[10px] rounded-md"

  const textSize = size === "xs" ? "text-[10px]" : size === "md" ? "text-xs font-semibold" : "text-[11px] font-medium"

  const content = (
    <>
      <span
        className={clsx(
          "relative inline-flex shrink-0 items-center justify-center font-mono font-semibold leading-none",
          avatarSize,
          avatar.bg,
          avatar.text,
        )}
      >
        {avatar.initial}
        {running && (
          <span
            aria-hidden="true"
            className="absolute -bottom-0.5 -right-0.5 h-2 w-2 animate-pulse rounded-full bg-status-running-solid ring-1 ring-surface"
          />
        )}
      </span>
      <span className={clsx("truncate text-fg-2", textSize)}>{name}</span>
    </>
  )

  if (canNavigate && agentId) {
    return (
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation()
          navigate(`/agents/${encodeURIComponent(agentId)}`)
        }}
        title={`查看协作者 ${name}`}
        className={clsx(
          "inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-md px-1 py-0.5 transition-colors hover:bg-elevated",
          className,
        )}
      >
        {content}
      </button>
    )
  }

  return <span className={clsx("inline-flex min-w-0 max-w-full items-center gap-1.5", className)}>{content}</span>
}
