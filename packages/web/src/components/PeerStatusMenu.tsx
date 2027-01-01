import clsx from "clsx"
import { Check, GitFork, Laptop, Loader2, Monitor, Network, RefreshCw, Settings2 } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { useNavigate } from "react-router-dom"
import { usePeerStore } from "../stores/peer-store"
import { useToastStore } from "../stores/toast-store"
import { RailLabel, railIconBoxClass, railRowClass } from "./rail-ui"

function statusDotClass(status: string): string {
  switch (status) {
    case "online":
      return "bg-status-success-solid"
    case "connecting":
      return "bg-status-warning-solid animate-pulse"
    case "auth_error":
      return "bg-status-error-solid"
    default:
      return "bg-fg-5"
  }
}

export function PeerStatusMenu({
  expanded,
  dockIndex,
  hoveredIndex,
  onHover,
  onOpenChange,
}: {
  expanded: boolean
  dockIndex: number
  hoveredIndex: number | null
  onHover: (idx: number) => void
  onOpenChange?: (open: boolean) => void
}) {
  const navigate = useNavigate()
  const self = usePeerStore((s) => s.self)
  const peers = usePeerStore((s) => s.peers)
  const peerScope = usePeerStore((s) => s.peerScope)
  const syncing = usePeerStore((s) => s.syncing)
  const setPeerScope = usePeerStore((s) => s.setPeerScope)
  const syncAll = usePeerStore((s) => s.syncAll)
  const addToast = useToastStore((s) => s.addToast)

  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    onOpenChange?.(open)
  }, [open, onOpenChange])

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false)
    }
    document.addEventListener("mousedown", onDown)
    document.addEventListener("keydown", onKey)
    return () => {
      document.removeEventListener("mousedown", onDown)
      document.removeEventListener("keydown", onKey)
    }
  }, [open])

  const onlinePeers = peers.filter((p) => p.enabled && p.status === "online")
  const totalOnlineDevices = 1 + onlinePeers.length
  const hasPeers = peers.length > 0
  const isFiltered = peerScope !== "all"

  const scopeLabel =
    peerScope === "all"
      ? hasPeers
        ? `${totalOnlineDevices} 台设备在线`
        : "设备互联"
      : peerScope === "local"
        ? `仅本机`
        : (peers.find((p) => p.id === peerScope)?.name ?? "指定设备")

  const handleSyncAll = async () => {
    try {
      const results = await syncAll()
      const okCount = results.filter((r) => r.ok).length
      if (results.length === 0) {
        addToast("当前没有在线的互联设备", "info")
      } else if (okCount === results.length) {
        addToast(`已与 ${okCount} 台设备完成配置与记忆同步`, "success")
      } else {
        addToast(`已同步 ${okCount}/${results.length} 台设备，部分失败`, "warning")
      }
    } catch (err) {
      addToast(err instanceof Error ? err.message : "同步失败", "error")
    }
  }

  const focused = hoveredIndex === dockIndex || open
  const isActive = open || isFiltered
  const tone = isFiltered ? "violet" : "accent"
  const peerDescription = hasPeers
    ? `${totalOnlineDevices}/${1 + peers.length} 在线${isFiltered ? " · 已筛选" : ""}`
    : "多机协同与同步"

  return (
    <div ref={ref} className="relative w-full">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        onMouseEnter={() => onHover(dockIndex)}
        onFocus={() => onHover(dockIndex)}
        aria-label="设备互联"
        aria-expanded={open}
        aria-haspopup="menu"
        title={
          expanded ? undefined : hasPeers ? `互联设备 (${totalOnlineDevices} 台在线) · 点击切换范围` : "配置多设备互联"
        }
        className={railRowClass({ active: isActive, focused, tone })}
      >
        <span className={railIconBoxClass({ dockIndex, hoveredIndex, active: isActive, focused, tone })}>
          <Network className="h-4 w-4 shrink-0" />
          {hasPeers && (
            <span
              aria-hidden="true"
              className={clsx(
                "absolute right-1 top-1 h-2 w-2 rounded-full ring-2 ring-surface",
                onlinePeers.length > 0 ? "bg-status-success-solid" : "bg-fg-5",
              )}
            />
          )}
        </span>
        <RailLabel
          expanded={expanded}
          focused={focused}
          label={scopeLabel}
          description={peerDescription}
          highlight={isActive}
          tone={tone}
          alwaysShowDescription={hasPeers || isFiltered}
        />
      </button>

      {open && (
        <div className="fs-popover absolute bottom-0 left-full z-50 ml-2 w-72 overflow-hidden rounded-xl border border-line bg-surface shadow-xl">
          <div className="flex items-center justify-between border-b border-line px-3 py-2">
            <div>
              <p className="text-xs font-semibold text-fg">多设备视图范围</p>
              <p className="text-[10px] text-fg-4">切换查看全部设备或单台设备</p>
            </div>
            {onlinePeers.length > 0 && (
              <button
                type="button"
                disabled={syncing}
                onClick={() => void handleSyncAll()}
                title="立即同步 Agent、Fragment、记忆与配置"
                className="flex h-7 items-center gap-1 rounded-lg border border-line bg-base px-2 text-[11px] font-medium text-fg-2 transition-colors hover:bg-elevated hover:text-fg disabled:opacity-50"
              >
                {syncing ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
                同步
              </button>
            )}
          </div>

          <div className="max-h-72 space-y-0.5 overflow-y-auto p-1.5">
            {/* All devices */}
            <button
              type="button"
              onClick={() => {
                setPeerScope("all")
                setOpen(false)
              }}
              className={clsx(
                "flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition-colors",
                peerScope === "all" ? "bg-brand-tint text-selected" : "text-fg-2 hover:bg-elevated/70",
              )}
            >
              <Network className="h-3.5 w-3.5 shrink-0 text-link" />
              <div className="min-w-0 flex-1">
                <div className="font-medium">全部设备</div>
                <div className="text-[10px] text-fg-4">聚合本机与 {onlinePeers.length} 台在线对端</div>
              </div>
              {peerScope === "all" && <Check className="h-3.5 w-3.5 shrink-0 text-selected" />}
            </button>

            {/* Local device */}
            <button
              type="button"
              onClick={() => {
                setPeerScope("local")
                setOpen(false)
              }}
              className={clsx(
                "flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition-colors",
                peerScope === "local" ? "bg-brand-tint text-selected" : "text-fg-2 hover:bg-elevated/70",
              )}
            >
              <Laptop className="h-3.5 w-3.5 shrink-0 text-status-success-fg" />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="truncate font-medium">{self?.peerName ?? "本机"}</span>
                  <span className="rounded bg-status-success-bg px-1 py-0.5 text-[9px] font-medium text-status-success-fg">
                    本机
                  </span>
                </div>
                <div className="truncate text-[10px] text-fg-4">{self?.runtimes.join(" · ") || "在线"}</div>
              </div>
              {peerScope === "local" && <Check className="h-3.5 w-3.5 shrink-0 text-selected" />}
            </button>

            {/* Remote peers */}
            {peers.map((peer) => {
              const selected = peerScope === peer.id
              return (
                <button
                  key={peer.id}
                  type="button"
                  onClick={() => {
                    setPeerScope(peer.id)
                    setOpen(false)
                  }}
                  className={clsx(
                    "flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition-colors",
                    selected ? "bg-status-running-bg text-status-running-fg" : "text-fg-2 hover:bg-elevated/70",
                  )}
                >
                  <span className="relative flex h-3.5 w-3.5 shrink-0 items-center justify-center">
                    <Monitor className="h-3.5 w-3.5 text-status-running-fg" />
                    <span
                      className={clsx(
                        "absolute -bottom-0.5 -right-0.5 h-1.5 w-1.5 rounded-full ring-1 ring-surface",
                        statusDotClass(peer.status),
                      )}
                    />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-1">
                      <span className="truncate font-medium">{peer.name}</span>
                      {peer.status === "online" && peer.latencyMs != null ? (
                        <span className="shrink-0 font-mono text-[10px] text-fg-4">{peer.latencyMs}ms</span>
                      ) : (
                        <span className="shrink-0 text-[10px] text-fg-5">
                          {peer.status === "auth_error" ? "认证失败" : peer.enabled ? "离线" : "已停用"}
                        </span>
                      )}
                    </div>
                    <div className="truncate text-[10px] text-fg-4">
                      {peer.status === "online" ? `${peer.repoCount} 仓库 · ${peer.runningCount} 运行中` : peer.url}
                    </div>
                  </div>
                  {selected && <Check className="h-3.5 w-3.5 shrink-0 text-status-running-fg" />}
                </button>
              )
            })}
          </div>

          <div className="space-y-1 border-t border-line p-1.5">
            <button
              type="button"
              onClick={() => {
                setOpen(false)
                navigate("/delegations")
              }}
              className="flex w-full items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-status-running-fg transition-colors hover:bg-status-running-bg"
            >
              <GitFork className="h-3.5 w-3.5" />
              查看集群委派任务
            </button>
            <button
              type="button"
              onClick={() => {
                setOpen(false)
                navigate("/settings?tab=peers")
              }}
              className="flex w-full items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-fg-3 transition-colors hover:bg-elevated hover:text-fg"
            >
              <Settings2 className="h-3.5 w-3.5" />
              管理设备互联与同步
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
