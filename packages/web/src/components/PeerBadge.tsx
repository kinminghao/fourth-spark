import clsx from "clsx"
import { Laptop, Monitor } from "lucide-react"
import { usePeerStore } from "../stores/peer-store"

/**
 * Compact device badge for multi-device federation views.
 * Automatically hides for local items when no remote peers are configured so
 * single-machine users experience zero visual clutter.
 */
export function PeerBadge({
  peerName,
  isLocal,
  forceShow = false,
  className,
}: {
  peerName?: string | null
  isLocal?: boolean
  forceShow?: boolean
  className?: string
}) {
  const peerCount = usePeerStore((s) => s.peers.length)
  if (!peerName) return null
  if (!forceShow && isLocal !== false && peerCount === 0) return null

  const remote = isLocal === false
  const Icon = remote ? Monitor : Laptop

  return (
    <span
      title={remote ? `远端设备：${peerName}` : `本机设备：${peerName}`}
      className={clsx(
        "inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium leading-none",
        remote
          ? "bg-status-running-bg text-status-running-fg ring-1 ring-inset ring-status-running-border/35"
          : "bg-elevated text-fg-4",
        className,
      )}
    >
      <Icon className="h-2.5 w-2.5 shrink-0" />
      <span className="max-w-[96px] truncate">{peerName}</span>
    </span>
  )
}
