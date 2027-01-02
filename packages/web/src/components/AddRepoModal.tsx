import { AlertTriangle, Box, ChevronDown, ExternalLink, FolderSearch, GitBranch, Loader2 } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { useNavigate } from "react-router-dom"
import { cloneRepo, listGitHosts, listRuntimes, type RuntimeInfo, resolveRepo } from "../lib/api-client"
import { DEBOUNCE_MS, DEBOUNCE_SLOW_MS } from "../lib/constants"
import { extractHostFromGitUrl } from "../lib/git-url"
import { useRepoStore } from "../stores/repo-store"
import { DirectoryBrowser } from "./DirectoryBrowser"
import { Button, ModalShell, SegmentedControl } from "./ui"

type Mode = "browse" | "clone"

export function AddRepoModal({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate()
  const [mode, setMode] = useState<Mode>("browse")
  const [localPath, setLocalPath] = useState("")
  const [name, setName] = useState("")
  const [gitUrl, setGitUrl] = useState("")
  const [cloneTargetDir, setCloneTargetDir] = useState("")
  const [showCloneDirPicker, setShowCloneDirPicker] = useState(false)
  const [runtimeType, setRuntimeType] = useState("")
  const [runtimes, setRuntimes] = useState<RuntimeInfo[]>([])
  const [runtimesLoading, setRuntimesLoading] = useState(true)
  const [runtimesError, setRuntimesError] = useState<string | null>(null)
  const [resolving, setResolving] = useState(false)
  const [cloning, setCloning] = useState(false)
  const [error, setError] = useState("")
  const [hostWarning, setHostWarning] = useState<string | null>(null)
  const addRepo = useRepoStore((s) => s.addRepo)

  useEffect(() => {
    let cancelled = false
    void listRuntimes()
      .then((result) => {
        if (cancelled) return
        setRuntimes(result.runtimes)
        const firstAvailable = result.runtimes.find((r) => r.available !== false)?.id
        setRuntimeType(result.defaultRuntime ?? firstAvailable ?? result.runtimes[0]?.id ?? "")
        setRuntimesError(null)
      })
      .catch((err: unknown) => {
        if (!cancelled) setRuntimesError(err instanceof Error ? err.message : "运行时列表加载失败")
      })
      .finally(() => {
        if (!cancelled) setRuntimesLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  const selectedRuntime = runtimes.find((runtime) => runtime.id === runtimeType)
  const hasAnyAvailableRuntime = runtimes.some((r) => r.available !== false)
  const selectedRuntimeUnavailable = Boolean(selectedRuntime && selectedRuntime.available === false)

  const canSubmit =
    name.trim() !== "" &&
    gitUrl.trim() !== "" &&
    localPath.trim() !== "" &&
    !resolving &&
    !cloning &&
    !(hasAnyAvailableRuntime && selectedRuntimeUnavailable)

  const parseApiError = (err: unknown): string => {
    const msg = err instanceof Error ? err.message : "操作失败"
    try {
      const parsed = JSON.parse(msg)
      return parsed.error ?? msg
    } catch {
      return msg
    }
  }

  const handleResolvePath = async (path: string) => {
    const trimmed = path.trim()
    if (!trimmed) return
    setResolving(true)
    setError("")
    try {
      const result = await resolveRepo(trimmed)
      setLocalPath(result.localPath)
      if (result.name) setName(result.name)
      if (result.gitUrl) setGitUrl(result.gitUrl)
    } catch (err) {
      setError(parseApiError(err))
    }
    setResolving(false)
  }

  const resolveRef = useRef(handleResolvePath)
  resolveRef.current = handleResolvePath

  useEffect(() => {
    if (mode !== "browse") return
    const trimmed = localPath.trim()
    if (!trimmed) return
    const timer = setTimeout(() => {
      void resolveRef.current(trimmed)
    }, DEBOUNCE_SLOW_MS)
    return () => clearTimeout(timer)
  }, [localPath, mode])

  useEffect(() => {
    const trimmed = gitUrl.trim()
    if (!trimmed) {
      setHostWarning(null)
      return
    }
    const host = extractHostFromGitUrl(trimmed)
    if (!host) {
      setHostWarning(null)
      return
    }

    let cancelled = false
    const timer = setTimeout(() => {
      listGitHosts()
        .then((hosts) => {
          if (cancelled) return
          const found = hosts.some((h) => h.host.toLowerCase() === host.toLowerCase())
          setHostWarning(found ? null : host)
        })
        .catch(() => {
          if (!cancelled) setHostWarning(null)
        })
    }, DEBOUNCE_MS)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [gitUrl])

  const handleBrowseSelect = (path: string) => {
    setLocalPath(path)
    setError("")
    void handleResolvePath(path)
  }

  const handleCloneTargetSelect = (path: string) => {
    setCloneTargetDir(path)
    setShowCloneDirPicker(false)
  }

  const handleClone = async () => {
    const trimmedUrl = gitUrl.trim()
    if (!trimmedUrl) {
      setError("请输入 Git 仓库地址")
      return
    }
    setCloning(true)
    setError("")
    try {
      const target = cloneTargetDir.trim() || undefined
      const result = await cloneRepo(trimmedUrl, target)
      setLocalPath(result.localPath)
      if (result.name) setName(result.name)
      if (result.gitUrl) setGitUrl(result.gitUrl)
    } catch (err) {
      setError(parseApiError(err))
    }
    setCloning(false)
  }

  const handleSubmit = async () => {
    if (!canSubmit) return
    setError("")
    const effectiveRuntimeArg = selectedRuntimeUnavailable ? undefined : runtimeType || undefined
    const repo = await addRepo(name.trim(), gitUrl.trim(), localPath.trim(), effectiveRuntimeArg)
    if (repo) onClose()
  }

  const switchMode = (m: Mode) => {
    setMode(m)
    setLocalPath("")
    setName("")
    setGitUrl("")
    setCloneTargetDir("")
    setShowCloneDirPicker(false)
    setError("")
    setHostWarning(null)
  }

  return (
    <ModalShell
      open
      onClose={onClose}
      size="md"
      title="添加仓库"
      subtitle="选择本地已有仓库，或克隆远端 Git 仓库"
      icon={<Box className="h-4 w-4" />}
      footer={
        <>
          <Button variant="ghost" size="md" onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" size="md" onClick={handleSubmit} disabled={!canSubmit}>
            添加仓库
          </Button>
        </>
      }
    >
      <div className="mb-4">
        <SegmentedControl
          ariaLabel="添加仓库方式"
          fullWidth
          value={mode}
          onChange={switchMode}
          options={[
            {
              value: "browse",
              label: (
                <>
                  <FolderSearch className="h-3.5 w-3.5" />
                  已有仓库
                </>
              ),
            },
            {
              value: "clone",
              label: (
                <>
                  <GitBranch className="h-3.5 w-3.5" />
                  克隆新仓库
                </>
              ),
            },
          ]}
        />
      </div>

      <div className="flex flex-col gap-4">
        {mode === "browse" ? (
          <>
            <DirectoryBrowser onSelect={handleBrowseSelect} />
            <div className="flex flex-col gap-1.5">
              <label htmlFor="m-path" className="text-xs font-medium text-fg-3">
                本地路径
              </label>
              <input
                id="m-path"
                value={localPath}
                onChange={(e) => setLocalPath(e.target.value)}
                onBlur={(e) => void handleResolvePath(e.target.value)}
                placeholder="/home/you/code/repo"
                className="fs-input w-full px-3 py-2 font-mono text-sm placeholder:text-fg-5"
              />
              <span className="text-[11px] text-fg-4">
                {resolving ? "正在读取 Git 信息…" : "点选目录或手动输入路径"}
              </span>
            </div>
          </>
        ) : (
          <>
            <div className="flex flex-col gap-1.5">
              <label htmlFor="m-clone-url" className="text-xs font-medium text-fg-3">
                Git 仓库地址
              </label>
              <input
                id="m-clone-url"
                value={gitUrl}
                onChange={(e) => setGitUrl(e.target.value)}
                placeholder="https://github.com/org/repo.git"
                className="fs-input w-full px-3 py-2 font-mono text-xs placeholder:text-fg-5"
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <label className="text-xs font-medium text-fg-3">目标目录</label>
              <div className="flex items-center gap-2">
                <input
                  value={cloneTargetDir}
                  onChange={(e) => setCloneTargetDir(e.target.value)}
                  placeholder="默认: ~/.fourth-spark/repos/"
                  className="fs-input min-w-0 flex-1 px-3 py-2 font-mono text-xs placeholder:text-fg-5"
                />
                <button
                  type="button"
                  onClick={() => setShowCloneDirPicker((v) => !v)}
                  className={`shrink-0 rounded-lg border px-2.5 py-2 text-sm transition-colors ${
                    showCloneDirPicker
                      ? "border-selected/50 bg-brand-tint text-selected"
                      : "border-strong bg-base text-fg-4 hover:bg-elevated hover:text-fg"
                  }`}
                >
                  <ChevronDown
                    className={`h-3.5 w-3.5 transition-transform ${showCloneDirPicker ? "rotate-180" : ""}`}
                  />
                </button>
              </div>
              {showCloneDirPicker && <DirectoryBrowser onSelect={handleCloneTargetSelect} />}
              <span className="text-[11px] text-fg-4">留空则克隆到默认目录，选择目录后仓库将克隆到该目录下</span>
            </div>

            <button
              type="button"
              onClick={handleClone}
              disabled={cloning || !gitUrl.trim()}
              className="w-full rounded-lg bg-action-primary px-4 py-2 text-sm font-medium text-action-on-primary shadow-xs transition-all duration-150 hover:bg-action-primary-hover active:bg-action-primary-pressed active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40"
            >
              {cloning ? (
                <span className="flex items-center justify-center gap-1.5">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  正在克隆仓库…
                </span>
              ) : (
                "克隆"
              )}
            </button>

            {localPath && (
              <div className="rounded-lg border border-status-success-border/40 bg-status-success-bg px-3 py-2 text-xs text-status-success-fg">
                克隆完成: <span className="font-mono">{localPath}</span>
              </div>
            )}
          </>
        )}

        <div className="flex flex-col gap-1.5">
          <label htmlFor="m-name" className="text-xs font-medium text-fg-3">
            名称
          </label>
          <input
            id="m-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="my-project"
            className="fs-input w-full px-3 py-2 text-sm placeholder:text-fg-5"
          />
        </div>

        {mode === "browse" && (
          <div className="flex flex-col gap-1.5">
            <label htmlFor="m-git" className="text-xs font-medium text-fg-3">
              Git 远程地址
            </label>
            <input
              id="m-git"
              value={gitUrl}
              onChange={(e) => setGitUrl(e.target.value)}
              placeholder="https://github.com/org/repo.git"
              className="fs-input w-full px-3 py-2 font-mono text-xs placeholder:text-fg-5"
            />
          </div>
        )}

        {hostWarning && (
          <div className="flex items-start gap-2 rounded-lg border border-status-warning-border/40 bg-status-warning-bg px-3 py-2 text-xs text-status-warning-fg">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>
              源站 <strong>{hostWarning}</strong> 尚未配置访问凭证，Issue/PR 同步将不可用。
              <button
                type="button"
                onClick={() => {
                  onClose()
                  navigate("/settings")
                }}
                className="ml-1 font-medium underline hover:opacity-80"
              >
                去配置
              </button>
            </span>
          </div>
        )}

        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-fg-3">执行引擎</span>
            <button
              type="button"
              onClick={() => {
                onClose()
                navigate("/settings?tab=runtimes")
              }}
              className="text-[11px] font-medium text-accent hover:opacity-80"
            >
              管理引擎与安装指引 →
            </button>
          </div>
          <div className="flex flex-wrap gap-2">
            {runtimes.map((opt) => {
              const unavailable = opt.available === false
              const statusTag =
                !opt.installed && opt.installed !== undefined
                  ? "未安装"
                  : opt.versionSupported === false
                    ? "版本过低"
                    : opt.userDisabled
                      ? "已停用"
                      : null
              return (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={runtimeType === opt.id}
                  onClick={() => setRuntimeType(opt.id)}
                  className={`flex flex-1 items-center justify-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-medium transition-all duration-150 ${
                    runtimeType === opt.id
                      ? unavailable
                        ? "border-status-warning-border/50 bg-status-warning-bg text-status-warning-fg shadow-2xs"
                        : "border-selected/50 bg-brand-tint text-selected shadow-2xs"
                      : unavailable
                        ? "border-line/70 bg-base/50 text-fg-5 hover:border-line hover:text-fg-3"
                        : "border-line bg-base text-fg-3 hover:border-line-hard hover:bg-elevated hover:text-fg"
                  }`}
                >
                  <span>{opt.name}</span>
                  {statusTag && (
                    <span className="rounded bg-elevated px-1 py-px text-[10px] font-normal text-fg-4">
                      {statusTag}
                    </span>
                  )}
                </button>
              )
            })}
          </div>
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-fg-4" aria-live="polite">
            {runtimesLoading ? (
              <span>正在检测本机执行引擎…</span>
            ) : selectedRuntimeUnavailable && selectedRuntime ? (
              <span className="flex flex-wrap items-center gap-1.5 text-warn">
                <span>
                  {selectedRuntime.installed === false
                    ? `${selectedRuntime.name} 尚未安装`
                    : selectedRuntime.versionWarning
                      ? selectedRuntime.versionWarning
                      : `${selectedRuntime.name} 当前已停用`}
                </span>
                {selectedRuntime.installUrl && (
                  <a
                    href={selectedRuntime.installUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-0.5 font-medium text-accent underline hover:opacity-80"
                  >
                    安装指引
                    <ExternalLink className="h-3 w-3" />
                  </a>
                )}
              </span>
            ) : selectedRuntime ? (
              <span>
                {selectedRuntime.description ?? `已就绪：${selectedRuntime.name}`}
                {selectedRuntime.version ? `（${selectedRuntime.version}）` : ""}
              </span>
            ) : (
              <span>暂未检测到可用的执行引擎，可先添加仓库再安装</span>
            )}
          </div>
          {runtimesError && <span className="text-[11px] text-warn">运行时列表暂不可用。{runtimesError}</span>}
        </div>

        {error && (
          <p className="rounded-lg border border-status-error-border/40 bg-status-error-bg px-3 py-2 text-xs text-status-error-fg">
            {error}
          </p>
        )}
      </div>
    </ModalShell>
  )
}
