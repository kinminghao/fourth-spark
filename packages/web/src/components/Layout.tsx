import clsx from "clsx"
import type { LucideIcon } from "lucide-react"
import {
  ArrowDownToLine,
  BarChart3,
  Bot,
  Box,
  CalendarClock,
  Check,
  ChevronDown,
  Code2,
  Compass,
  GitBranch,
  GitFork,
  HelpCircle,
  Inbox,
  Kanban,
  Loader2,
  Monitor,
  Moon,
  MoreVertical,
  Play,
  Search,
  Settings,
  Sun,
} from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"
import { NavLink, Outlet, useLocation, useNavigate } from "react-router-dom"
import { usePullRepo } from "../hooks/use-pull-repo"
import { type BranchList, checkoutBranch, listBranches, listCommanderApprovals } from "../lib/api-client"
import { VERSION_CHECK_INTERVAL_MS } from "../lib/constants"
import { useInboxStore } from "../stores/inbox-store"
import { useLayoutStore } from "../stores/layout-store"
import { selectActiveRepoName, useRepoStore } from "../stores/repo-store"
import { useThemeStore } from "../stores/theme-store"
import { AssignTaskModal } from "./AssignTaskModal"
import { BrandLockup, BrandMark } from "./brand/BrandLogo"
import { CommandPalette } from "./CommandPalette"
import { GuideTour } from "./GuideTour"
import { sectionFromPath } from "./guide-steps"
import { PeerStatusMenu } from "./PeerStatusMenu"
import { QuotaUsagePopover } from "./QuotaUsagePopover"
import { dockIconScale, RailLabel, railIconBoxClass, railRowClass } from "./rail-ui"
import { SpeechPlayer } from "./SpeechPlayer"

interface NavItem {
  segment: string
  icon: LucideIcon
  label: string
  description: string
  global: boolean
  matchPrefix?: string
}

const MAIN_NAV_ITEMS: NavItem[] = [
  { segment: "inbox", icon: Inbox, label: "工作台", description: "收件箱 · 视图 · 项目", global: true },
  {
    segment: "commander",
    icon: Compass,
    label: "指挥官",
    description: "指挥台 · 舰队画像 · 集群健康",
    global: true,
    matchPrefix: "commander",
  },
  {
    segment: "run",
    icon: Play,
    label: "运行面板",
    description: "跨仓库 Agent 实时对话",
    global: true,
    matchPrefix: "run",
  },
  {
    segment: "dev/issues",
    icon: Code2,
    label: "研发",
    description: "跨仓库 Issue & PR",
    global: true,
    matchPrefix: "dev",
  },
  {
    segment: "board",
    icon: Kanban,
    label: "看板",
    description: "跨仓库任务流转看板",
    global: true,
    matchPrefix: "board",
  },
  { segment: "agents", icon: Bot, label: "Agents", description: "全局协作者团队", global: true, matchPrefix: "agents" },
  {
    segment: "schedules",
    icon: CalendarClock,
    label: "定时任务",
    description: "周期与定时调度",
    global: true,
    matchPrefix: "schedules",
  },
  {
    segment: "delegations",
    icon: GitFork,
    label: "集群委派",
    description: "跨仓库与跨设备子任务",
    global: true,
    matchPrefix: "delegations",
  },
]

const THEME_LABELS: Record<string, string> = {
  light: "浅色模式",
  dark: "深色模式",
  system: "跟随系统",
}

function navPath(segment: string, global: boolean, repoName: string | null): string {
  if (global) return `/${segment}`
  return repoName ? `/${encodeURIComponent(repoName)}/${segment}` : `/${segment}`
}

function isNavItemActive(item: NavItem, pathname: string, repoName: string | null): boolean {
  if (!item.matchPrefix) return false
  const prefix = item.global
    ? `/${item.matchPrefix}`
    : repoName
      ? `/${encodeURIComponent(repoName)}/${item.matchPrefix}`
      : null
  if (!prefix) return false
  return pathname === prefix || pathname.startsWith(`${prefix}/`)
}

function shortRepoName(name: string): string {
  const idx = name.lastIndexOf("/")
  return idx >= 0 ? name.slice(idx + 1) : name
}

function repoInitial(name: string): string {
  const short = shortRepoName(name).trim()
  return short ? short.slice(0, 1).toUpperCase() : "R"
}

function useIsMd(): boolean {
  const [isMd, setIsMd] = useState(
    () => typeof window !== "undefined" && window.matchMedia("(min-width: 768px)").matches,
  )
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 768px)")
    const handler = (e: MediaQueryListEvent) => setIsMd(e.matches)
    mq.addEventListener("change", handler)
    return () => mq.removeEventListener("change", handler)
  }, [])
  return isMd
}

function useRepoNavigation() {
  const navigate = useNavigate()
  const location = useLocation()
  const repos = useRepoStore((s) => s.repos)
  const setActiveRepo = useRepoStore((s) => s.setActiveRepo)

  return useCallback(
    (newRepoId: string) => {
      if (!newRepoId) return
      setActiveRepo(newRepoId)
      const repo = repos.find((r) => r.id === newRepoId)
      if (!repo) return
      const devMatch = location.pathname.match(/\/dev\/(issues|pulls)/)
      if (devMatch) {
        navigate(`/dev/${devMatch[1]}?repo=${encodeURIComponent(repo.id)}`)
        return
      }
      navigate(`/run?repo=${encodeURIComponent(repo.id)}`)
    },
    [location.pathname, navigate, repos, setActiveRepo],
  )
}

export function BranchSwitcher({
  repoId,
  currentBranch,
  align = "right",
}: {
  repoId: string
  currentBranch: string | null
  align?: "left" | "right"
}) {
  const updateRepoBranch = useRepoStore((s) => s.updateRepoBranch)
  const [open, setOpen] = useState(false)
  const [branches, setBranches] = useState<BranchList | null>(null)
  const [loading, setLoading] = useState(false)
  const [switching, setSwitching] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const ref = useRef<HTMLDivElement>(null)

  const close = useCallback(() => {
    setOpen(false)
    setError(null)
  }, [])

  useEffect(() => {
    if (!open) return
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close()
    }
    document.addEventListener("mousedown", handler)
    return () => document.removeEventListener("mousedown", handler)
  }, [open, close])

  const handleOpen = async () => {
    if (open) {
      close()
      return
    }
    setOpen(true)
    setLoading(true)
    setError(null)
    try {
      setBranches(await listBranches(repoId))
    } catch {
      setError("加载分支失败")
    } finally {
      setLoading(false)
    }
  }

  const handleCheckout = async (branch: string) => {
    if (branch === currentBranch || switching) return
    setSwitching(branch)
    setError(null)
    try {
      const result = await checkoutBranch(repoId, branch)
      updateRepoBranch(repoId, result.branch)
      close()
    } catch (err) {
      setError(err instanceof Error ? err.message : "切换失败")
    } finally {
      setSwitching(null)
    }
  }

  if (!currentBranch) return null

  return (
    <div ref={ref} className="relative min-w-0">
      <button
        type="button"
        onClick={handleOpen}
        className="flex max-w-full items-center gap-1 rounded-md bg-elevated px-2 py-1 text-xs text-fg-3 transition-colors hover:bg-brand-tint hover:text-selected"
      >
        <GitBranch className="h-3 w-3 shrink-0" />
        <span className="truncate">{currentBranch}</span>
        <ChevronDown className={clsx("h-3 w-3 shrink-0 transition-transform", open && "rotate-180")} />
      </button>

      {open && (
        <div
          className={clsx(
            "fs-popover absolute top-full z-50 mt-1.5 w-56 overflow-hidden rounded-xl",
            align === "left" ? "left-0" : "right-0",
          )}
        >
          {loading ? (
            <div className="flex items-center justify-center py-4">
              <Loader2 className="h-4 w-4 animate-spin text-fg-4" />
            </div>
          ) : branches ? (
            <div className="max-h-64 overflow-y-auto py-1">
              {branches.local.map((b) => (
                <button
                  key={b}
                  type="button"
                  disabled={switching !== null}
                  onClick={() => handleCheckout(b)}
                  className={clsx(
                    "flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs transition-colors",
                    b === currentBranch
                      ? "bg-brand-tint font-medium text-selected"
                      : "text-fg-2 hover:bg-surface-hover",
                  )}
                >
                  {b === currentBranch ? (
                    <Check className="h-3 w-3 shrink-0" />
                  ) : switching === b ? (
                    <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
                  ) : (
                    <span className="h-3 w-3 shrink-0" />
                  )}
                  <span className="truncate">{b}</span>
                </button>
              ))}
              {branches.remote.length > 0 && (
                <>
                  <div className="mx-3 my-1 border-t border-line" />
                  <div className="px-3 py-1 text-[10px] font-medium uppercase tracking-wider text-fg-4">Remote</div>
                  {branches.remote.map((b) => (
                    <button
                      key={`remote-${b}`}
                      type="button"
                      disabled={switching !== null}
                      onClick={() => handleCheckout(b)}
                      className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-fg-2 transition-colors hover:bg-elevated"
                    >
                      {switching === b ? (
                        <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
                      ) : (
                        <span className="h-3 w-3 shrink-0" />
                      )}
                      <span className="truncate">{b}</span>
                    </button>
                  ))}
                </>
              )}
            </div>
          ) : null}
          {error && <div className="border-t border-line px-3 py-2 text-xs text-status-error-fg">{error}</div>}
        </div>
      )}
    </div>
  )
}

export function PullRepoButton({ repoId, compact = false }: { repoId: string; compact?: boolean }) {
  const { pull, pullingId } = usePullRepo()
  const pulling = pullingId === repoId

  return (
    <button
      type="button"
      onClick={() => void pull(repoId)}
      disabled={pulling}
      aria-label="拉取代码"
      title="拉取代码"
      className={clsx(
        "flex shrink-0 items-center justify-center gap-1 rounded-md bg-elevated text-xs text-fg-3 transition-colors hover:bg-brand-tint hover:text-selected disabled:opacity-50",
        compact ? "h-6 px-2" : "h-8 px-2",
      )}
    >
      {pulling ? <Loader2 className="h-3 w-3 animate-spin" /> : <ArrowDownToLine className="h-3 w-3" />}
      <span className={compact ? "inline" : "hidden sm:inline"}>拉取</span>
    </button>
  )
}

function RepoSwitcher({
  repos,
  activeRepoId,
  onRepoChange,
}: {
  repos: Array<{ id: string; name: string }>
  activeRepoId: string | null
  onRepoChange: (repoId: string) => void
}) {
  const navigate = useNavigate()
  const [open, setOpen] = useState(false)
  const [focusedIndex, setFocusedIndex] = useState(-1)
  const ref = useRef<HTMLDivElement>(null)
  const activeRepo = repos.find((r) => r.id === activeRepoId)

  const close = useCallback(() => {
    setOpen(false)
    setFocusedIndex(-1)
  }, [])

  useEffect(() => {
    if (!open) return
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close()
    }
    document.addEventListener("mousedown", handler)
    return () => document.removeEventListener("mousedown", handler)
  }, [open, close])

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (!open) return
      switch (e.key) {
        case "Escape":
          e.preventDefault()
          close()
          break
        case "ArrowDown":
          e.preventDefault()
          setFocusedIndex((i) => Math.min(i + 1, repos.length - 1))
          break
        case "ArrowUp":
          e.preventDefault()
          setFocusedIndex((i) => Math.max(i - 1, 0))
          break
        case "Enter":
          if (focusedIndex >= 0 && focusedIndex < repos.length) {
            e.preventDefault()
            onRepoChange(repos[focusedIndex].id)
            close()
          }
          break
      }
    },
    [open, close, focusedIndex, repos, onRepoChange],
  )

  return (
    <div ref={ref} className="relative" onKeyDown={handleKeyDown}>
      <button
        type="button"
        data-guide="repo-switcher"
        onClick={() => setOpen((v) => !v)}
        aria-label="切换仓库"
        aria-haspopup="listbox"
        aria-expanded={open}
        className="flex max-w-[140px] items-center gap-1 rounded-md border border-strong bg-surface-elevated px-2 py-1 text-xs text-fg-2 transition-colors hover:border-focus sm:max-w-[200px]"
      >
        <Box className="h-3 w-3 shrink-0 text-fg-4" />
        <span className="truncate">
          <span className="sm:hidden">{activeRepo ? shortRepoName(activeRepo.name) : ""}</span>
          <span className="hidden sm:inline">{activeRepo?.name ?? ""}</span>
        </span>
        <ChevronDown className={clsx("h-3 w-3 shrink-0 text-fg-4 transition-transform", open && "rotate-180")} />
      </button>

      {open && (
        <div className="fs-popover absolute left-0 top-full z-50 mt-1.5 w-64 overflow-hidden rounded-xl">
          <div role="listbox" aria-label="仓库列表" className="max-h-64 overflow-y-auto py-1">
            {repos.map((r, i) => (
              <button
                key={r.id}
                type="button"
                role="option"
                aria-selected={r.id === activeRepoId}
                onClick={() => {
                  onRepoChange(r.id)
                  close()
                }}
                className={clsx(
                  "flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs transition-colors",
                  r.id === activeRepoId
                    ? "bg-brand-tint font-medium text-selected"
                    : "text-fg-2 hover:bg-surface-hover",
                  focusedIndex === i && "bg-surface-hover",
                )}
              >
                {r.id === activeRepoId ? <Check className="h-3 w-3 shrink-0" /> : <span className="h-3 w-3 shrink-0" />}
                <span className="truncate">{r.name}</span>
              </button>
            ))}
          </div>
          <div className="border-t border-line">
            <button
              type="button"
              data-guide="manage-repos"
              onClick={() => {
                navigate("/repos")
                close()
              }}
              className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-fg-3 transition-colors hover:bg-elevated hover:text-fg"
            >
              <Settings className="h-3 w-3 shrink-0" />
              <span>管理仓库</span>
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

function RailRepoPopover({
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
  onOpenChange: (open: boolean) => void
}) {
  const navigate = useNavigate()
  const repos = useRepoStore((s) => s.repos)
  const activeRepoId = useRepoStore((s) => s.activeRepoId)
  const handleRepoChange = useRepoNavigation()
  const [open, setOpen] = useState(false)
  const [focusedIndex, setFocusedIndex] = useState(-1)
  const ref = useRef<HTMLDivElement>(null)
  const activeRepo = repos.find((r) => r.id === activeRepoId)

  const setPopoverOpen = useCallback(
    (next: boolean) => {
      setOpen(next)
      onOpenChange(next)
    },
    [onOpenChange],
  )

  const close = useCallback(() => {
    setPopoverOpen(false)
    setFocusedIndex(-1)
  }, [setPopoverOpen])

  useEffect(() => {
    if (!open) return
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close()
    }
    document.addEventListener("mousedown", handler)
    return () => document.removeEventListener("mousedown", handler)
  }, [open, close])

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (!open) return
      switch (e.key) {
        case "Escape":
          e.preventDefault()
          close()
          break
        case "ArrowDown":
          e.preventDefault()
          setFocusedIndex((i) => Math.min(i + 1, repos.length - 1))
          break
        case "ArrowUp":
          e.preventDefault()
          setFocusedIndex((i) => Math.max(i - 1, 0))
          break
        case "Enter":
          if (focusedIndex >= 0 && focusedIndex < repos.length) {
            e.preventDefault()
            handleRepoChange(repos[focusedIndex].id)
            close()
          }
          break
      }
    },
    [open, close, focusedIndex, repos, handleRepoChange],
  )

  const focused = hoveredIndex === dockIndex || open
  const tooltip = activeRepo
    ? `${activeRepo.name}${activeRepo.branch ? ` (${activeRepo.branch})` : ""} · 点击切换仓库`
    : "切换 / 管理仓库"

  return (
    <div ref={ref} className="relative w-full" onKeyDown={handleKeyDown}>
      <button
        type="button"
        data-guide="repo-switcher"
        onClick={() => setPopoverOpen(!open)}
        onMouseEnter={() => onHover(dockIndex)}
        onFocus={() => onHover(dockIndex)}
        aria-label="切换仓库"
        aria-haspopup="listbox"
        aria-expanded={open}
        title={expanded ? undefined : tooltip}
        className={railRowClass({ active: open, focused })}
      >
        <span
          className={clsx(
            "flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border text-xs font-semibold transition-[transform,colors,box-shadow] duration-200 ease-[cubic-bezier(0.34,1.56,0.64,1)] motion-reduce:transition-none",
            dockIconScale(dockIndex, open ? dockIndex : hoveredIndex),
            open
              ? "border-selected bg-brand-tint text-selected shadow-sm"
              : activeRepo
                ? focused
                  ? "border-strong bg-surface-canvas text-fg shadow-xs"
                  : "border-default bg-elevated/80 text-fg-2"
                : "border-dashed border-default text-fg-4",
          )}
        >
          {activeRepo ? (
            <span className="font-mono text-xs leading-none">{repoInitial(activeRepo.name)}</span>
          ) : (
            <Box className="h-4 w-4" />
          )}
        </span>
        <RailLabel
          expanded={expanded}
          focused={focused}
          label={activeRepo ? shortRepoName(activeRepo.name) : "选择仓库"}
          description={activeRepo?.branch ? `分支: ${activeRepo.branch}` : "点击切换仓库"}
          highlight={open}
          alwaysShowDescription={Boolean(activeRepo?.branch)}
        />
      </button>

      {open && (
        <div className="fs-popover absolute left-full top-0 z-50 ml-2 w-72 rounded-xl">
          {activeRepo && (
            <div className="border-b border-line px-3 py-2.5">
              <div className="flex items-center gap-1.5 text-[10px] font-medium uppercase tracking-wider text-fg-5">
                <Box className="h-3 w-3" />
                当前仓库
              </div>
              <div className="mt-1 truncate text-xs font-semibold text-fg" title={activeRepo.name}>
                {activeRepo.name}
              </div>
              <div className="mt-2 flex items-center gap-1.5">
                <div className="min-w-0 flex-1">
                  <BranchSwitcher repoId={activeRepo.id} currentBranch={activeRepo.branch} align="left" />
                </div>
                <PullRepoButton repoId={activeRepo.id} compact />
              </div>
            </div>
          )}

          {repos.length > 0 ? (
            <div role="listbox" aria-label="仓库列表" className="max-h-64 overflow-y-auto py-1">
              {repos.map((r, i) => (
                <button
                  key={r.id}
                  type="button"
                  role="option"
                  aria-selected={r.id === activeRepoId}
                  onClick={() => {
                    handleRepoChange(r.id)
                    close()
                  }}
                  className={clsx(
                    "flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs transition-colors",
                    r.id === activeRepoId
                      ? "bg-brand-tint font-medium text-selected"
                      : "text-fg-2 hover:bg-surface-hover",
                    focusedIndex === i && "bg-surface-hover",
                  )}
                >
                  {r.id === activeRepoId ? (
                    <Check className="h-3 w-3 shrink-0" />
                  ) : (
                    <span className="h-3 w-3 shrink-0" />
                  )}
                  <span className="min-w-0 flex-1 truncate">{r.name}</span>
                  {r.branch && <span className="shrink-0 font-mono text-[10px] text-fg-5">{r.branch}</span>}
                </button>
              ))}
            </div>
          ) : (
            <div className="px-3 py-4 text-center text-xs text-fg-5">尚未注册仓库</div>
          )}

          <div className="border-t border-line">
            <button
              type="button"
              data-guide="manage-repos"
              onClick={() => {
                navigate("/repos")
                close()
              }}
              className="flex w-full items-center gap-2 rounded-b-xl px-3 py-2 text-left text-xs text-fg-3 transition-colors hover:bg-elevated hover:text-fg"
            >
              <Settings className="h-3 w-3 shrink-0" />
              <span>管理仓库</span>
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

function RailBrandBadge({
  latestVersion,
  expanded,
  dockIndex,
  hoveredIndex,
  onHover,
  onOpenChange,
}: {
  latestVersion: string | null
  expanded: boolean
  dockIndex: number
  hoveredIndex: number | null
  onHover: (idx: number) => void
  onOpenChange: (open: boolean) => void
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  const setPopoverOpen = useCallback(
    (next: boolean) => {
      setOpen(next)
      onOpenChange(next)
    },
    [onOpenChange],
  )

  useEffect(() => {
    if (!open) return
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setPopoverOpen(false)
    }
    document.addEventListener("mousedown", handler)
    return () => document.removeEventListener("mousedown", handler)
  }, [open, setPopoverOpen])

  const focused = hoveredIndex === dockIndex || open

  return (
    <div ref={ref} className="relative w-full">
      <button
        type="button"
        onClick={() => setPopoverOpen(!open)}
        onMouseEnter={() => onHover(dockIndex)}
        onFocus={() => onHover(dockIndex)}
        aria-label="Vianes 版本信息"
        title={
          expanded
            ? undefined
            : latestVersion
              ? `Vianes v${__APP_VERSION__} (v${latestVersion} 可用)`
              : `Vianes v${__APP_VERSION__}`
        }
        className={railRowClass({ active: open, focused })}
      >
        <span className={railIconBoxClass({ dockIndex, hoveredIndex, active: open, focused })}>
          <BrandMark size={18} />
          {latestVersion && (
            <span
              aria-hidden="true"
              className="absolute right-1 top-1 h-2 w-2 rounded-full bg-status-warning-solid ring-2 ring-surface"
            />
          )}
        </span>
        <RailLabel
          expanded={expanded}
          focused={focused}
          label="Vianes"
          description={latestVersion ? `v${latestVersion} 可用` : `v${__APP_VERSION__}`}
          highlight={open}
          alwaysShowDescription={Boolean(latestVersion)}
        />
      </button>

      {open && (
        <div className="fs-popover absolute left-full top-0 z-50 ml-2 w-60 rounded-xl p-3">
          <div className="flex items-center gap-2">
            <BrandLockup size={15} title="Vianes" />
            <span className="ml-auto rounded-[5px] bg-elevated px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-fg-3">
              v{__APP_VERSION__}
            </span>
          </div>
          {latestVersion ? (
            <div className="mt-2 rounded-md border border-status-warning-border/35 bg-status-warning-bg px-2.5 py-2 text-[11px] leading-relaxed text-status-warning-fg">
              新版本 <span className="font-mono font-semibold">v{latestVersion}</span> 可用，运行{" "}
              <code className="rounded bg-status-warning-border/15 px-1 font-mono">fourth-spark upgrade</code> 更新
            </div>
          ) : (
            <p className="mt-1.5 text-[11px] text-fg-4">当前已是最新版本</p>
          )}
        </div>
      )}
    </div>
  )
}

function useLatestVersion() {
  const [latest, setLatest] = useState<string | null>(null)
  useEffect(() => {
    const check = () =>
      fetch("/api/health")
        .then((r) => r.json())
        .then((d: { latestVersion?: string }) => {
          if (d.latestVersion && d.latestVersion !== __APP_VERSION__) setLatest(d.latestVersion)
        })
        .catch(() => {})

    check()
    const id = setInterval(check, VERSION_CHECK_INTERVAL_MS)
    const onFocus = () => check()
    window.addEventListener("focus", onFocus)
    return () => {
      clearInterval(id)
      window.removeEventListener("focus", onFocus)
    }
  }, [])
  return latest
}

function HeaderOverflowMenu({
  navigate,
  cycle,
  themeLabel,
  ThemeIcon,
}: {
  navigate: (path: string) => void
  cycle: () => void
  themeLabel: string
  ThemeIcon: LucideIcon
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener("mousedown", handler)
    return () => document.removeEventListener("mousedown", handler)
  }, [open])

  return (
    <div ref={ref} className="relative md:hidden">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-label="更多"
        className="flex h-8 w-8 items-center justify-center rounded-md text-fg-4 transition-colors hover:bg-elevated hover:text-fg-2"
      >
        <MoreVertical className="h-4 w-4" />
      </button>
      {open && (
        <div className="fs-popover absolute right-0 top-full z-50 mt-1.5 w-44 overflow-hidden rounded-xl py-1">
          <button
            type="button"
            onClick={() => {
              navigate("/analytics")
              setOpen(false)
            }}
            className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-xs text-fg-2 transition-colors hover:bg-elevated"
          >
            <BarChart3 className="h-3.5 w-3.5 text-fg-4" />
            统计
          </button>
          <button
            type="button"
            onClick={() => {
              navigate("/settings")
              setOpen(false)
            }}
            className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-xs text-fg-2 transition-colors hover:bg-elevated"
          >
            <Settings className="h-3.5 w-3.5 text-fg-4" />
            设置
          </button>
          <button
            type="button"
            onClick={() => {
              cycle()
              setOpen(false)
            }}
            className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-xs text-fg-2 transition-colors hover:bg-elevated"
          >
            <ThemeIcon className="h-3.5 w-3.5 text-fg-4" />
            {themeLabel}
          </button>
          <a
            href="https://github.com/kinminghao/fourth-spark"
            target="_blank"
            rel="noopener noreferrer"
            onClick={() => setOpen(false)}
            className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-xs text-fg-2 transition-colors hover:bg-elevated"
          >
            <svg className="h-3.5 w-3.5 text-fg-4" viewBox="0 0 24 24" fill="currentColor">
              <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
            </svg>
            GitHub
          </a>
          <button
            type="button"
            onClick={() => {
              useLayoutStore.getState().startGuideTour(sectionFromPath(window.location.pathname))
              setOpen(false)
            }}
            className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-xs text-fg-2 transition-colors hover:bg-elevated"
          >
            <HelpCircle className="h-3.5 w-3.5 text-fg-4" />
            功能引导
          </button>
        </div>
      )}
    </div>
  )
}

function MobileHeader({
  latestVersion,
  onOpenCommandPalette,
}: {
  latestVersion: string | null
  onOpenCommandPalette: () => void
}) {
  const navigate = useNavigate()
  const repos = useRepoStore((s) => s.repos)
  const activeRepoId = useRepoStore((s) => s.activeRepoId)
  const handleRepoChange = useRepoNavigation()
  const preference = useThemeStore((s) => s.preference)
  const cycle = useThemeStore((s) => s.cycle)
  const ThemeIcon = preference === "light" ? Sun : preference === "dark" ? Moon : Monitor
  const activeRepo = repos.find((r) => r.id === activeRepoId)

  return (
    <header className="fs-glass shrink-0 border-b border-line pt-[var(--safe-top)] md:hidden">
      <div className="flex h-11 items-center justify-between px-3">
        <div className="flex items-center gap-2">
          <BrandMark size={20} className="sm:hidden" title="Vianes" />
          <BrandLockup size={16} className="hidden sm:block" title="Vianes" />
        </div>

        <div className="flex items-center gap-1.5">
          {repos.length > 0 && (
            <div className="flex items-center gap-1.5">
              <RepoSwitcher repos={repos} activeRepoId={activeRepoId} onRepoChange={handleRepoChange} />
              {activeRepo && activeRepoId && <BranchSwitcher repoId={activeRepoId} currentBranch={activeRepo.branch} />}
              {activeRepo && <PullRepoButton repoId={activeRepo.id} />}
            </div>
          )}
          <button
            type="button"
            onClick={onOpenCommandPalette}
            aria-label="打开命令面板"
            title="打开命令面板 (⌘K)"
            className="flex h-7 w-7 items-center justify-center rounded-md text-fg-4 transition-colors hover:bg-elevated hover:text-fg-2"
          >
            <Search className="h-4 w-4" />
          </button>
          <HeaderOverflowMenu
            navigate={navigate}
            cycle={cycle}
            themeLabel={`主题: ${preference}`}
            ThemeIcon={ThemeIcon}
          />
        </div>
      </div>
      {latestVersion && (
        <div className="border-t border-default bg-status-warning-bg px-3 py-1">
          <span className="text-[10px] text-status-warning-fg">
            → v{latestVersion} 可用，运行{" "}
            <code className="rounded bg-status-warning-border/15 px-1 font-mono">fourth-spark upgrade</code> 更新
          </span>
        </div>
      )}
    </header>
  )
}

function usePendingCommanderApprovals(): number {
  const [count, setCount] = useState(0)
  const inboxUnread = useInboxStore((s) => s.counts.unread)

  useEffect(() => {
    let cancelled = false
    const fetchCount = () => {
      void listCommanderApprovals({ status: "pending" })
        .then((res) => {
          if (!cancelled) setCount(res.items.length)
        })
        .catch(() => {})
    }
    fetchCount()
    const timer = setInterval(() => {
      if (!document.hidden) fetchCount()
    }, 15_000)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [inboxUnread])

  return count
}

function DesktopIconRail({
  latestVersion,
  pendingApprovals,
  onOpenCommandPalette,
}: {
  latestVersion: string | null
  pendingApprovals: number
  onOpenCommandPalette: () => void
}) {
  const repoName = useRepoStore(selectActiveRepoName)
  const location = useLocation()
  const preference = useThemeStore((s) => s.preference)
  const cycle = useThemeStore((s) => s.cycle)
  const inboxUnread = useInboxStore((s) => s.counts.unread)
  const ThemeIcon = preference === "light" ? Sun : preference === "dark" ? Moon : Monitor

  const [railHovered, setRailHovered] = useState(false)
  const [railFocused, setRailFocused] = useState(false)
  const [brandOpen, setBrandOpen] = useState(false)
  const [repoOpen, setRepoOpen] = useState(false)
  const [quotaOpen, setQuotaOpen] = useState(false)
  const [peerOpen, setPeerOpen] = useState(false)
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null)
  const leaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const navRef = useRef<HTMLElement>(null)
  const prevPopoverOpenRef = useRef(false)

  const clearLeaveTimer = useCallback(() => {
    if (leaveTimerRef.current) {
      clearTimeout(leaveTimerRef.current)
      leaveTimerRef.current = null
    }
  }, [])

  useEffect(() => clearLeaveTimer, [clearLeaveTimer])

  // When a popover closes (e.g. after selecting a repo), browsers may not fire
  // mouseleave on <nav> if the pointer was over the unmounted popover. Collapse
  // immediately unless the pointer is still hovering the rail itself.
  const anyPopoverOpen = brandOpen || repoOpen || quotaOpen || peerOpen
  useEffect(() => {
    if (prevPopoverOpenRef.current && !anyPopoverOpen) {
      const stillHovering = navRef.current?.matches(":hover") ?? false
      if (!stillHovering) {
        clearLeaveTimer()
        setRailHovered(false)
        setRailFocused(false)
        setHoveredIndex(null)
      }
    }
    prevPopoverOpenRef.current = anyPopoverOpen
  }, [anyPopoverOpen, clearLeaveTimer])

  const handleMouseEnter = useCallback(() => {
    clearLeaveTimer()
    setRailHovered(true)
  }, [clearLeaveTimer])

  const handleMouseLeave = useCallback(() => {
    clearLeaveTimer()
    leaveTimerRef.current = setTimeout(() => {
      setRailHovered(false)
      setRailFocused(false)
      setHoveredIndex(null)
    }, 140)
  }, [clearLeaveTimer])

  const expanded = railHovered || railFocused || anyPopoverOpen

  const dockIdxSearch = 2
  const dockIdxMainStart = 3
  const dockIdxRepos = dockIdxMainStart + MAIN_NAV_ITEMS.length
  const dockIdxAnalytics = dockIdxRepos + 1
  const dockIdxQuota = dockIdxRepos + 2
  const dockIdxTheme = dockIdxRepos + 3
  const dockIdxGuide = dockIdxRepos + 4
  const dockIdxGitHub = dockIdxRepos + 5
  const dockIdxPeer = dockIdxRepos + 6
  const dockIdxSettings = dockIdxRepos + 7

  return (
    <div className="relative z-40 w-12 shrink-0">
      <nav
        ref={navRef}
        aria-label="主导航"
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        onFocusCapture={(e) => {
          // Only lock expansion on keyboard navigation (:focus-visible); mouse
          // clicks focus buttons/links too and must still collapse on mouseleave.
          const target = e.target as HTMLElement | null
          let isKeyboardFocus = false
          try {
            isKeyboardFocus = Boolean(target?.matches?.(":focus-visible"))
          } catch {
            isKeyboardFocus = false
          }
          if (isKeyboardFocus) {
            clearLeaveTimer()
            setRailFocused(true)
          }
        }}
        onBlurCapture={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setRailFocused(false)
            setHoveredIndex(null)
          }
        }}
        className={clsx(
          "absolute inset-y-0 left-0 flex flex-col border-r border-line px-1 py-2 transition-[width,box-shadow,background-color] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
          expanded
            ? "w-[192px] bg-surface/95 shadow-[8px_0_28px_-6px_color-mix(in_srgb,var(--surface-scrim)_28%,transparent)] backdrop-blur-md"
            : "w-12 bg-surface",
        )}
      >
        {/* Top: Brand + Repo Context */}
        <div className="flex flex-col gap-0.5">
          <RailBrandBadge
            latestVersion={latestVersion}
            expanded={expanded}
            dockIndex={0}
            hoveredIndex={hoveredIndex}
            onHover={setHoveredIndex}
            onOpenChange={setBrandOpen}
          />
          <RailRepoPopover
            expanded={expanded}
            dockIndex={1}
            hoveredIndex={hoveredIndex}
            onHover={setHoveredIndex}
            onOpenChange={setRepoOpen}
          />
          <button
            type="button"
            onClick={() => {
              setRailHovered(false)
              setRailFocused(false)
              setHoveredIndex(null)
              onOpenCommandPalette()
            }}
            onMouseEnter={() => setHoveredIndex(dockIdxSearch)}
            onFocus={() => setHoveredIndex(dockIdxSearch)}
            aria-label="打开命令面板"
            title={expanded ? undefined : "命令面板 (⌘K)"}
            className={railRowClass({ focused: hoveredIndex === dockIdxSearch })}
          >
            <span
              className={railIconBoxClass({
                dockIndex: dockIdxSearch,
                hoveredIndex,
                focused: hoveredIndex === dockIdxSearch,
              })}
            >
              <Search className="h-4 w-4 shrink-0" />
            </span>
            <RailLabel
              expanded={expanded}
              focused={hoveredIndex === dockIdxSearch}
              label="快速跳转"
              description="⌘K / Ctrl+K"
              alwaysShowDescription
            />
          </button>
        </div>

        <div className={clsx("my-2 h-px bg-line transition-[margin] duration-200", expanded ? "mx-3" : "mx-2.5")} />

        {/* Main Nav Items */}
        <div className="flex flex-1 flex-col gap-0.5">
          {MAIN_NAV_ITEMS.map((item, i) => {
            const dockIdx = dockIdxMainStart + i
            const forceActive = isNavItemActive(item, location.pathname, repoName)
            const focused = hoveredIndex === dockIdx
            return (
              <NavLink
                key={item.segment}
                to={navPath(item.segment, item.global, repoName)}
                title={expanded ? undefined : item.label}
                aria-label={item.label}
                onMouseEnter={() => setHoveredIndex(dockIdx)}
                onFocus={() => setHoveredIndex(dockIdx)}
                className={({ isActive }) => railRowClass({ active: isActive || forceActive, focused })}
              >
                {({ isActive }) => {
                  const active = isActive || forceActive
                  return (
                    <>
                      {active && (
                        <span className="absolute -left-1 top-2 bottom-2 w-[3px] rounded-r bg-action-primary" />
                      )}
                      <span className={railIconBoxClass({ dockIndex: dockIdx, hoveredIndex, active, focused })}>
                        <item.icon className="h-4 w-4 shrink-0" />
                        {item.segment === "inbox" && inboxUnread > 0 && (
                          <span
                            aria-hidden="true"
                            className="absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-action-primary px-1 font-mono text-[9px] font-semibold leading-none text-action-on-primary ring-2 ring-surface"
                          >
                            {inboxUnread > 99 ? "99+" : inboxUnread}
                          </span>
                        )}
                        {item.segment === "commander" && pendingApprovals > 0 && (
                          <span
                            aria-hidden="true"
                            className="absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-status-warning-solid px-1 font-mono text-[9px] font-semibold leading-none text-status-on-solid ring-2 ring-surface"
                          >
                            {pendingApprovals > 99 ? "99+" : pendingApprovals}
                          </span>
                        )}
                      </span>
                      <RailLabel
                        expanded={expanded}
                        focused={focused}
                        label={item.label}
                        description={
                          item.segment === "inbox" && inboxUnread > 0
                            ? `${inboxUnread} 条未读动态`
                            : item.segment === "commander" && pendingApprovals > 0
                              ? `${pendingApprovals} 条待审批闸门`
                              : item.description
                        }
                        highlight={active}
                        alwaysShowDescription={
                          (item.segment === "inbox" && inboxUnread > 0) ||
                          (item.segment === "commander" && pendingApprovals > 0)
                        }
                      />
                    </>
                  )
                }}
              </NavLink>
            )
          })}

          <NavLink
            to="/repos"
            title={expanded ? undefined : "仓库管理"}
            aria-label="仓库管理"
            onMouseEnter={() => setHoveredIndex(dockIdxRepos)}
            onFocus={() => setHoveredIndex(dockIdxRepos)}
            className={({ isActive }) => railRowClass({ active: isActive, focused: hoveredIndex === dockIdxRepos })}
          >
            {({ isActive }) => {
              const focused = hoveredIndex === dockIdxRepos
              return (
                <>
                  {isActive && <span className="absolute -left-1 top-2 bottom-2 w-[3px] rounded-r bg-action-primary" />}
                  <span
                    className={railIconBoxClass({ dockIndex: dockIdxRepos, hoveredIndex, active: isActive, focused })}
                  >
                    <Box className="h-4 w-4 shrink-0" />
                  </span>
                  <RailLabel
                    expanded={expanded}
                    focused={focused}
                    label="仓库管理"
                    description="运行时与 Worktree"
                    highlight={isActive}
                  />
                </>
              )
            }}
          </NavLink>
        </div>

        <div className={clsx("my-2 h-px bg-line transition-[margin] duration-200", expanded ? "mx-3" : "mx-2.5")} />

        {/* Bottom Utility Items */}
        <div className="flex flex-col gap-0.5">
          <NavLink
            to="/analytics"
            title={expanded ? undefined : "统计"}
            aria-label="统计"
            onMouseEnter={() => setHoveredIndex(dockIdxAnalytics)}
            onFocus={() => setHoveredIndex(dockIdxAnalytics)}
            className={({ isActive }) => railRowClass({ active: isActive, focused: hoveredIndex === dockIdxAnalytics })}
          >
            {({ isActive }) => {
              const focused = hoveredIndex === dockIdxAnalytics
              return (
                <>
                  {isActive && <span className="absolute -left-1 top-2 bottom-2 w-[3px] rounded-r bg-action-primary" />}
                  <span
                    className={railIconBoxClass({
                      dockIndex: dockIdxAnalytics,
                      hoveredIndex,
                      active: isActive,
                      focused,
                    })}
                  >
                    <BarChart3 className="h-4 w-4 shrink-0" />
                  </span>
                  <RailLabel
                    expanded={expanded}
                    focused={focused}
                    label="费用统计"
                    description="Token 与用量趋势"
                    highlight={isActive}
                  />
                </>
              )
            }}
          </NavLink>

          <QuotaUsagePopover
            expanded={expanded}
            dockIndex={dockIdxQuota}
            hoveredIndex={hoveredIndex}
            onHover={setHoveredIndex}
            onOpenChange={setQuotaOpen}
          />

          <button
            type="button"
            onClick={cycle}
            onMouseEnter={() => setHoveredIndex(dockIdxTheme)}
            onFocus={() => setHoveredIndex(dockIdxTheme)}
            title={expanded ? undefined : `主题: ${THEME_LABELS[preference] ?? preference}`}
            aria-label={`主题: ${preference}`}
            className={railRowClass({ focused: hoveredIndex === dockIdxTheme })}
          >
            <span
              className={railIconBoxClass({
                dockIndex: dockIdxTheme,
                hoveredIndex,
                focused: hoveredIndex === dockIdxTheme,
              })}
            >
              <ThemeIcon className="h-4 w-4 shrink-0" />
            </span>
            <RailLabel
              expanded={expanded}
              focused={hoveredIndex === dockIdxTheme}
              label="外观主题"
              description={THEME_LABELS[preference] ?? preference}
            />
          </button>

          <button
            type="button"
            onClick={() => useLayoutStore.getState().startGuideTour(sectionFromPath(location.pathname))}
            onMouseEnter={() => setHoveredIndex(dockIdxGuide)}
            onFocus={() => setHoveredIndex(dockIdxGuide)}
            title={expanded ? undefined : "功能引导"}
            aria-label="功能引导"
            className={railRowClass({ focused: hoveredIndex === dockIdxGuide })}
          >
            <span
              className={railIconBoxClass({
                dockIndex: dockIdxGuide,
                hoveredIndex,
                focused: hoveredIndex === dockIdxGuide,
              })}
            >
              <HelpCircle className="h-4 w-4 shrink-0" />
            </span>
            <RailLabel
              expanded={expanded}
              focused={hoveredIndex === dockIdxGuide}
              label="功能引导"
              description="交互式上手教程"
            />
          </button>

          <a
            href="https://github.com/kinminghao/fourth-spark"
            target="_blank"
            rel="noopener noreferrer"
            onMouseEnter={() => setHoveredIndex(dockIdxGitHub)}
            onFocus={() => setHoveredIndex(dockIdxGitHub)}
            title={expanded ? undefined : "GitHub"}
            aria-label="GitHub"
            className={railRowClass({ focused: hoveredIndex === dockIdxGitHub })}
          >
            <span
              className={railIconBoxClass({
                dockIndex: dockIdxGitHub,
                hoveredIndex,
                focused: hoveredIndex === dockIdxGitHub,
              })}
            >
              <svg className="h-4 w-4 shrink-0" viewBox="0 0 24 24" fill="currentColor">
                <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
              </svg>
            </span>
            <RailLabel
              expanded={expanded}
              focused={hoveredIndex === dockIdxGitHub}
              label="GitHub"
              description="项目源码与文档"
            />
          </a>

          <PeerStatusMenu
            expanded={expanded}
            dockIndex={dockIdxPeer}
            hoveredIndex={hoveredIndex}
            onHover={setHoveredIndex}
            onOpenChange={setPeerOpen}
          />

          <NavLink
            to="/settings"
            title={expanded ? undefined : "设置"}
            aria-label="设置"
            onMouseEnter={() => setHoveredIndex(dockIdxSettings)}
            onFocus={() => setHoveredIndex(dockIdxSettings)}
            className={({ isActive }) => railRowClass({ active: isActive, focused: hoveredIndex === dockIdxSettings })}
          >
            {({ isActive }) => {
              const focused = hoveredIndex === dockIdxSettings
              return (
                <>
                  {isActive && <span className="absolute -left-1 top-2 bottom-2 w-[3px] rounded-r bg-action-primary" />}
                  <span
                    className={railIconBoxClass({
                      dockIndex: dockIdxSettings,
                      hoveredIndex,
                      active: isActive,
                      focused,
                    })}
                  >
                    <Settings className="h-4 w-4 shrink-0" />
                  </span>
                  <RailLabel
                    expanded={expanded}
                    focused={focused}
                    label="系统设置"
                    description="账号与全局偏好"
                    highlight={isActive}
                  />
                </>
              )
            }}
          </NavLink>
        </div>
      </nav>
    </div>
  )
}

function BottomBar({ pendingApprovals }: { pendingApprovals: number }) {
  const repoName = useRepoStore(selectActiveRepoName)
  const location = useLocation()
  const inboxUnread = useInboxStore((s) => s.counts.unread)
  return (
    <nav className="fs-glass fixed bottom-0 left-0 right-0 z-30 border-t border-line pb-[var(--safe-bottom)] md:hidden">
      <div className="flex h-14 items-center justify-around px-2">
        {MAIN_NAV_ITEMS.map((item) => {
          const forceActive = isNavItemActive(item, location.pathname, repoName)
          return (
            <NavLink
              key={item.segment}
              to={navPath(item.segment, item.global, repoName)}
              aria-label={item.label}
              className={({ isActive }) =>
                clsx(
                  "relative flex h-10 w-12 items-center justify-center rounded-xl transition-all duration-150 active:scale-95",
                  isActive || forceActive
                    ? "bg-brand-tint text-selected"
                    : "text-fg-4 hover:bg-surface-hover hover:text-fg",
                )
              }
            >
              <item.icon className="h-5 w-5 shrink-0" />
              {item.segment === "inbox" && inboxUnread > 0 && (
                <span
                  aria-hidden="true"
                  className="absolute right-0.5 top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-action-primary px-1 font-mono text-[9px] font-semibold leading-none text-action-on-primary"
                >
                  {inboxUnread > 99 ? "99+" : inboxUnread}
                </span>
              )}
              {item.segment === "commander" && pendingApprovals > 0 && (
                <span
                  aria-hidden="true"
                  className="absolute right-0.5 top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-status-warning-solid px-1 font-mono text-[9px] font-semibold leading-none text-status-on-solid"
                >
                  {pendingApprovals > 99 ? "99+" : pendingApprovals}
                </span>
              )}
            </NavLink>
          )
        })}
      </div>
    </nav>
  )
}

export function Layout() {
  const isMd = useIsMd()
  const latestVersion = useLatestVersion()
  const pendingApprovals = usePendingCommanderApprovals()
  const reposCount = useRepoStore((s) => s.repos.length)
  const [commandOpen, setCommandOpen] = useState(false)
  const [assignModalOpen, setAssignModalOpen] = useState(false)
  const [assignDefaults, setAssignDefaults] = useState<{
    agentId?: string | null
    repoId?: string | null
    issueId?: string | null
    instruction?: string
  }>({})

  useEffect(() => {
    if (reposCount === 0) return
    const store = useInboxStore.getState()
    void store.loadInbox({ silent: true })
    void store.hydrateFilterSettings()
    return store.startGlobalStream()
  }, [reposCount])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault()
        setCommandOpen((prev) => !prev)
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [])

  return (
    <div className="flex h-full flex-col overflow-hidden bg-base text-fg">
      {!isMd && <MobileHeader latestVersion={latestVersion} onOpenCommandPalette={() => setCommandOpen(true)} />}
      <div className="flex min-h-0 flex-1">
        {isMd && (
          <DesktopIconRail
            latestVersion={latestVersion}
            pendingApprovals={pendingApprovals}
            onOpenCommandPalette={() => setCommandOpen(true)}
          />
        )}
        <main className="flex min-w-0 flex-1 flex-col overflow-hidden pb-[calc(3.5rem_+_var(--safe-bottom))] md:pb-0">
          <Outlet />
        </main>
      </div>
      {!isMd && <BottomBar pendingApprovals={pendingApprovals} />}
      <CommandPalette
        open={commandOpen}
        onClose={() => setCommandOpen(false)}
        onOpenAssignTask={(opts) => {
          if (typeof opts === "string" || opts == null) {
            setAssignDefaults({ agentId: opts ?? null })
          } else {
            setAssignDefaults(opts)
          }
          setAssignModalOpen(true)
        }}
      />
      <AssignTaskModal
        open={assignModalOpen}
        onClose={() => {
          setAssignModalOpen(false)
          setAssignDefaults({})
        }}
        defaultAgentId={assignDefaults.agentId ?? null}
        defaultRepoId={assignDefaults.repoId ?? null}
        issueId={assignDefaults.issueId ?? null}
        defaultInstruction={assignDefaults.instruction ?? ""}
      />
      <GuideTour />
      <SpeechPlayer />
    </div>
  )
}
