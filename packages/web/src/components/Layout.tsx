import clsx from "clsx"
import type { LucideIcon } from "lucide-react"
import {
  ArrowDownToLine,
  BarChart3,
  Bot,
  Box,
  Check,
  ChevronDown,
  Code2,
  GitBranch,
  HelpCircle,
  Loader2,
  Monitor,
  Moon,
  MoreVertical,
  Play,
  Settings,
  Sun,
  Zap,
} from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"
import { NavLink, Outlet, useLocation, useNavigate } from "react-router-dom"
import { usePullRepo } from "../hooks/use-pull-repo"
import { type BranchList, checkoutBranch, listBranches } from "../lib/api-client"
import { VERSION_CHECK_INTERVAL_MS } from "../lib/constants"
import { useLayoutStore } from "../stores/layout-store"
import { selectActiveRepoName, useRepoStore } from "../stores/repo-store"
import { useThemeStore } from "../stores/theme-store"
import { GuideTour } from "./GuideTour"
import { sectionFromPath } from "./guide-steps"
import { SpeechPlayer } from "./SpeechPlayer"

interface NavItem {
  segment: string
  icon: LucideIcon
  label: string
  global: boolean
  matchPrefix?: string
}

const MAIN_NAV_ITEMS: NavItem[] = [
  { segment: "run", icon: Play, label: "运行面板", global: false },
  { segment: "dev/issues", icon: Code2, label: "研发", global: false, matchPrefix: "dev" },
  { segment: "agents", icon: Bot, label: "Agents", global: false },
]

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
        navigate(`/${encodeURIComponent(repo.name)}/dev/${devMatch[1]}`)
        return
      }
      const subPage = location.pathname.match(/\/(run|agents|issues|pulls)/)?.[1] ?? "run"
      navigate(`/${encodeURIComponent(repo.name)}/${subPage}`)
    },
    [location.pathname, navigate, repos, setActiveRepo],
  )
}

function BranchSwitcher({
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
        className="flex max-w-full items-center gap-1 rounded-md bg-elevated px-2 py-1 text-xs text-fg-3 transition-colors hover:bg-blue-500/10 hover:text-blue-600"
      >
        <GitBranch className="h-3 w-3 shrink-0" />
        <span className="truncate">{currentBranch}</span>
        <ChevronDown className={clsx("h-3 w-3 shrink-0 transition-transform", open && "rotate-180")} />
      </button>

      {open && (
        <div
          className={clsx(
            "absolute top-full z-50 mt-1 w-56 overflow-hidden rounded-lg border border-line bg-surface shadow-lg",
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
                    b === currentBranch ? "font-medium text-blue-600" : "text-fg-2 hover:bg-elevated",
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
          {error && <div className="border-t border-line px-3 py-2 text-xs text-red-500">{error}</div>}
        </div>
      )}
    </div>
  )
}

function PullRepoButton({ repoId, compact = false }: { repoId: string; compact?: boolean }) {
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
        "flex shrink-0 items-center justify-center gap-1 rounded-md bg-elevated text-xs text-fg-3 transition-colors hover:bg-blue-500/10 hover:text-blue-600 disabled:opacity-50",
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
        className="flex max-w-[140px] items-center gap-1 rounded-md border border-line bg-base px-2 py-1 text-xs text-fg-2 transition-colors hover:border-blue-500 sm:max-w-[200px]"
      >
        <Box className="h-3 w-3 shrink-0 text-fg-4" />
        <span className="truncate">
          <span className="sm:hidden">{activeRepo ? shortRepoName(activeRepo.name) : ""}</span>
          <span className="hidden sm:inline">{activeRepo?.name ?? ""}</span>
        </span>
        <ChevronDown className={clsx("h-3 w-3 shrink-0 text-fg-4 transition-transform", open && "rotate-180")} />
      </button>

      {open && (
        <div className="absolute left-0 top-full z-50 mt-1 w-64 overflow-hidden rounded-lg border border-line bg-surface shadow-lg">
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
                  r.id === activeRepoId ? "font-medium text-blue-600" : "text-fg-2 hover:bg-elevated",
                  focusedIndex === i && "bg-elevated",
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

function RailRepoPopover() {
  const navigate = useNavigate()
  const repos = useRepoStore((s) => s.repos)
  const activeRepoId = useRepoStore((s) => s.activeRepoId)
  const handleRepoChange = useRepoNavigation()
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
            handleRepoChange(repos[focusedIndex].id)
            close()
          }
          break
      }
    },
    [open, close, focusedIndex, repos, handleRepoChange],
  )

  const tooltip = activeRepo
    ? `${activeRepo.name}${activeRepo.branch ? ` (${activeRepo.branch})` : ""} · 点击切换仓库`
    : "切换 / 管理仓库"

  return (
    <div ref={ref} className="relative" onKeyDown={handleKeyDown}>
      <button
        type="button"
        data-guide="repo-switcher"
        onClick={() => setOpen((v) => !v)}
        aria-label="切换仓库"
        aria-haspopup="listbox"
        aria-expanded={open}
        title={tooltip}
        className={clsx(
          "flex h-8 w-8 items-center justify-center rounded-lg border text-xs font-semibold transition-colors",
          open
            ? "border-blue-500 bg-blue-500/10 text-blue-500"
            : activeRepo
              ? "border-line bg-elevated/80 text-fg-2 hover:border-blue-500/60 hover:text-fg"
              : "border-dashed border-line text-fg-4 hover:border-blue-500/60 hover:text-fg-2",
        )}
      >
        {activeRepo ? (
          <span className="font-mono text-xs leading-none">{repoInitial(activeRepo.name)}</span>
        ) : (
          <Box className="h-4 w-4" />
        )}
      </button>

      {open && (
        <div className="absolute left-full top-0 z-50 ml-2 w-72 rounded-xl border border-line bg-surface shadow-xl">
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
                    r.id === activeRepoId ? "font-medium text-blue-500" : "text-fg-2 hover:bg-elevated",
                    focusedIndex === i && "bg-elevated",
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

function RailBrandBadge({ latestVersion }: { latestVersion: string | null }) {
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
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-label="Fourth Spark 版本信息"
        title={
          latestVersion
            ? `Fourth Spark v${__APP_VERSION__} (v${latestVersion} 可用)`
            : `Fourth Spark v${__APP_VERSION__}`
        }
        className="relative flex h-8 w-8 items-center justify-center rounded-lg text-blue-500 transition-colors hover:bg-elevated"
      >
        <Zap className="h-4 w-4" />
        {latestVersion && (
          <span
            aria-hidden="true"
            className="absolute right-1 top-1 h-2 w-2 rounded-full bg-amber-500 ring-2 ring-surface"
          />
        )}
      </button>

      {open && (
        <div className="absolute left-full top-0 z-50 ml-2 w-60 rounded-xl border border-line bg-surface p-3 shadow-xl">
          <div className="flex items-center gap-2">
            <Zap className="h-4 w-4 text-blue-500" />
            <span className="text-xs font-bold tracking-tight text-fg">Fourth Spark</span>
            <span className="ml-auto rounded bg-elevated px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-fg-4">
              v{__APP_VERSION__}
            </span>
          </div>
          {latestVersion ? (
            <div className="mt-2 rounded-md bg-amber-500/10 px-2.5 py-2 text-[11px] leading-relaxed text-amber-500">
              新版本 <span className="font-mono font-semibold">v{latestVersion}</span> 可用，运行{" "}
              <code className="rounded bg-amber-500/15 px-1 font-mono">fourth-spark upgrade</code> 更新
            </div>
          ) : (
            <p className="mt-1.5 text-[11px] text-fg-5">当前已是最新版本</p>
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
        <div className="absolute right-0 top-full z-50 mt-1 w-40 overflow-hidden rounded-lg border border-line bg-surface shadow-lg">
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

function MobileHeader({ latestVersion }: { latestVersion: string | null }) {
  const navigate = useNavigate()
  const repos = useRepoStore((s) => s.repos)
  const activeRepoId = useRepoStore((s) => s.activeRepoId)
  const handleRepoChange = useRepoNavigation()
  const preference = useThemeStore((s) => s.preference)
  const cycle = useThemeStore((s) => s.cycle)
  const ThemeIcon = preference === "light" ? Sun : preference === "dark" ? Moon : Monitor
  const activeRepo = repos.find((r) => r.id === activeRepoId)

  return (
    <header className="shrink-0 border-b border-line bg-surface pt-[var(--safe-top)] md:hidden">
      <div className="flex h-11 items-center justify-between px-3">
        <div className="flex items-center gap-2">
          <Zap className="h-4 w-4 text-blue-500" />
          <span className="hidden text-sm font-bold tracking-tight text-fg sm:inline">Fourth Spark</span>
        </div>

        <div className="flex items-center gap-1.5">
          {repos.length > 0 && (
            <div className="flex items-center gap-1.5">
              <RepoSwitcher repos={repos} activeRepoId={activeRepoId} onRepoChange={handleRepoChange} />
              {activeRepo && activeRepoId && <BranchSwitcher repoId={activeRepoId} currentBranch={activeRepo.branch} />}
              {activeRepo && <PullRepoButton repoId={activeRepo.id} />}
            </div>
          )}
          <HeaderOverflowMenu
            navigate={navigate}
            cycle={cycle}
            themeLabel={`主题: ${preference}`}
            ThemeIcon={ThemeIcon}
          />
        </div>
      </div>
      {latestVersion && (
        <div className="border-t border-line px-3 py-1">
          <span className="text-[10px] text-amber-500">
            → v{latestVersion} 可用，运行{" "}
            <code className="rounded bg-amber-500/10 px-1 font-mono">fourth-spark upgrade</code> 更新
          </span>
        </div>
      )}
    </header>
  )
}

function DesktopIconRail({ latestVersion }: { latestVersion: string | null }) {
  const repoName = useRepoStore(selectActiveRepoName)
  const location = useLocation()
  const preference = useThemeStore((s) => s.preference)
  const cycle = useThemeStore((s) => s.cycle)
  const ThemeIcon = preference === "light" ? Sun : preference === "dark" ? Moon : Monitor

  return (
    <nav aria-label="主导航" className="flex w-12 shrink-0 flex-col items-center border-r border-line bg-surface py-2">
      {/* Top: Brand + Repo Context */}
      <div className="flex flex-col items-center gap-2">
        <RailBrandBadge latestVersion={latestVersion} />
        <RailRepoPopover />
      </div>

      <div className="my-2.5 h-px w-6 bg-line" />

      {/* Main Nav Icons */}
      <div className="flex flex-1 flex-col items-center gap-1">
        {MAIN_NAV_ITEMS.map((item) => {
          const forceActive = isNavItemActive(item, location.pathname, repoName)
          return (
            <NavLink
              key={item.segment}
              to={navPath(item.segment, item.global, repoName)}
              title={item.label}
              aria-label={item.label}
              className={({ isActive }) =>
                clsx(
                  "relative flex h-8 w-8 items-center justify-center rounded-lg transition-colors",
                  isActive || forceActive
                    ? "bg-blue-500/15 text-blue-500"
                    : "text-fg-4 hover:bg-elevated hover:text-fg-2",
                )
              }
            >
              {({ isActive }) => (
                <>
                  {(isActive || forceActive) && (
                    <span className="absolute -left-2 top-1.5 bottom-1.5 w-0.5 rounded-r bg-blue-500" />
                  )}
                  <item.icon className="h-4 w-4 shrink-0" />
                </>
              )}
            </NavLink>
          )
        })}
        <NavLink
          to="/repos"
          title="仓库管理"
          aria-label="仓库管理"
          className={({ isActive }) =>
            clsx(
              "relative flex h-8 w-8 items-center justify-center rounded-lg transition-colors",
              isActive ? "bg-blue-500/15 text-blue-500" : "text-fg-4 hover:bg-elevated hover:text-fg-2",
            )
          }
        >
          {({ isActive }) => (
            <>
              {isActive && <span className="absolute -left-2 top-1.5 bottom-1.5 w-0.5 rounded-r bg-blue-500" />}
              <Box className="h-4 w-4 shrink-0" />
            </>
          )}
        </NavLink>
      </div>

      {/* Bottom Utility Icons */}
      <div className="flex flex-col items-center gap-1 pt-2">
        <NavLink
          to="/analytics"
          title="统计"
          aria-label="统计"
          className={({ isActive }) =>
            clsx(
              "flex h-8 w-8 items-center justify-center rounded-lg transition-colors",
              isActive ? "bg-blue-500/15 text-blue-500" : "text-fg-4 hover:bg-elevated hover:text-fg-2",
            )
          }
        >
          <BarChart3 className="h-4 w-4" />
        </NavLink>
        <button
          type="button"
          onClick={cycle}
          title={`主题: ${preference}`}
          aria-label={`主题: ${preference}`}
          className="flex h-8 w-8 items-center justify-center rounded-lg text-fg-4 transition-colors hover:bg-elevated hover:text-fg-2"
        >
          <ThemeIcon className="h-4 w-4" />
        </button>
        <button
          type="button"
          onClick={() => useLayoutStore.getState().startGuideTour(sectionFromPath(location.pathname))}
          title="功能引导"
          aria-label="功能引导"
          className="flex h-8 w-8 items-center justify-center rounded-lg text-fg-4 transition-colors hover:bg-elevated hover:text-fg-2"
        >
          <HelpCircle className="h-4 w-4" />
        </button>
        <a
          href="https://github.com/kinminghao/fourth-spark"
          target="_blank"
          rel="noopener noreferrer"
          title="GitHub"
          aria-label="GitHub"
          className="flex h-8 w-8 items-center justify-center rounded-lg text-fg-4 transition-colors hover:bg-elevated hover:text-fg-2"
        >
          <svg className="h-4 w-4" viewBox="0 0 24 24" fill="currentColor">
            <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
          </svg>
        </a>
        <NavLink
          to="/settings"
          title="设置"
          aria-label="设置"
          className={({ isActive }) =>
            clsx(
              "flex h-8 w-8 items-center justify-center rounded-lg transition-colors",
              isActive ? "bg-blue-500/15 text-blue-500" : "text-fg-4 hover:bg-elevated hover:text-fg-2",
            )
          }
        >
          <Settings className="h-4 w-4" />
        </NavLink>
      </div>
    </nav>
  )
}

function BottomBar() {
  const repoName = useRepoStore(selectActiveRepoName)
  const location = useLocation()
  return (
    <nav className="fixed bottom-0 left-0 right-0 z-30 border-t border-line bg-surface pb-[var(--safe-bottom)] md:hidden">
      <div className="flex h-14 items-center justify-around">
        {MAIN_NAV_ITEMS.map((item) => {
          const forceActive = isNavItemActive(item, location.pathname, repoName)
          return (
            <NavLink
              key={item.segment}
              to={navPath(item.segment, item.global, repoName)}
              aria-label={item.label}
              className={({ isActive }) =>
                clsx(
                  "flex h-10 w-10 items-center justify-center rounded-md transition-colors",
                  isActive || forceActive
                    ? "bg-blue-500/10 text-blue-600"
                    : "text-fg-3 hover:bg-elevated hover:text-fg",
                )
              }
            >
              <item.icon className="h-5 w-5 shrink-0" />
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

  return (
    <div className="flex h-full flex-col overflow-hidden bg-base text-fg">
      {!isMd && <MobileHeader latestVersion={latestVersion} />}
      <div className="flex min-h-0 flex-1">
        {isMd && <DesktopIconRail latestVersion={latestVersion} />}
        <main className="flex min-w-0 flex-1 flex-col overflow-hidden pb-[calc(3.5rem_+_var(--safe-bottom))] md:pb-0">
          <Outlet />
        </main>
      </div>
      {!isMd && <BottomBar />}
      <GuideTour />
      <SpeechPlayer />
    </div>
  )
}
