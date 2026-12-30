import clsx from "clsx"
import { AlertTriangle, Check, ExternalLink, Loader2, RefreshCw, Star, Terminal } from "lucide-react"
import { useCallback, useEffect, useState } from "react"
import type { RuntimeInfo } from "../lib/api-client"
import * as api from "../lib/api-client"
import { RuntimeBadge, StatusPill } from "./ui"

function getCapabilityTags(rt: RuntimeInfo): string[] {
  const caps = rt.capabilities
  const tags: string[] = []
  if (caps.mcp) tags.push("MCP")
  if (caps.permission) tags.push("交互审批")
  if (caps.sessionConfig) tags.push("会话配置")
  if (caps.todo) tags.push("任务清单")
  if (caps.costTracking) tags.push("费用统计")
  if (caps.revert) tags.push("回退")
  if (caps.attachments) tags.push("图片附件")
  return tags
}

export function RuntimesSettingsSection() {
  const [runtimes, setRuntimes] = useState<RuntimeInfo[]>([])
  const [defaultRuntime, setDefaultRuntime] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async (refresh = false) => {
    if (refresh) setRefreshing(true)
    else setLoading(true)
    setError(null)
    try {
      const catalog = await api.listRuntimes({ refresh })
      setRuntimes(catalog.runtimes)
      setDefaultRuntime(catalog.defaultRuntime)
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载执行引擎状态失败")
    } finally {
      setLoading(false)
      setRefreshing(false)
    }
  }, [])

  useEffect(() => {
    void load(false)
  }, [load])

  const handleToggle = async (rt: RuntimeInfo) => {
    const nextEnabled = !(rt.enabled === true)
    setBusyId(rt.id)
    setError(null)
    try {
      const catalog = await api.setRuntimeEnabled(rt.id, nextEnabled)
      setRuntimes(catalog.runtimes)
      setDefaultRuntime(catalog.defaultRuntime)
    } catch (err) {
      setError(err instanceof Error ? err.message : "更新执行引擎开关失败")
    } finally {
      setBusyId(null)
    }
  }

  const handleSetDefault = async (runtimeId: string) => {
    setBusyId(runtimeId)
    setError(null)
    try {
      const catalog = await api.setDefaultRuntime(runtimeId)
      setRuntimes(catalog.runtimes)
      setDefaultRuntime(catalog.defaultRuntime)
    } catch (err) {
      setError(err instanceof Error ? err.message : "设置默认执行引擎失败")
    } finally {
      setBusyId(null)
    }
  }

  const activeCount = runtimes.filter((r) => r.available).length

  return (
    <div className="space-y-4">
      <section className="fs-card rounded-xl p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-blue-500/12 text-accent ring-1 ring-inset ring-blue-500/20">
              <Terminal className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-fg">执行引擎（Runtimes）</h2>
              <p className="mt-0.5 text-xs text-fg-4">
                自动检测本机已安装的 CLI 执行引擎。已安装的引擎默认自动激活，可随时开关、设置默认引擎或跳转安装。
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {!loading && (
              <span className="rounded-full border border-line bg-base px-2.5 py-0.5 font-mono text-[10px] tabular-nums text-fg-4">
                已启用 {activeCount} / {runtimes.length}
              </span>
            )}
            <button
              type="button"
              onClick={() => void load(true)}
              disabled={loading || refreshing}
              className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-base px-3 py-1.5 text-xs font-medium text-fg-2 transition-colors hover:border-line-hard hover:bg-elevated disabled:opacity-50"
            >
              <RefreshCw className={clsx("h-3.5 w-3.5", (loading || refreshing) && "animate-spin")} />
              重新检测
            </button>
          </div>
        </div>

        {error && (
          <div className="mt-4 flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/8 px-3 py-2 text-xs text-danger">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {!loading && activeCount === 0 && (
          <div className="mt-4 flex items-start gap-2.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs text-warn">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="space-y-0.5">
              <p className="font-medium">当前未检测到已启用的执行引擎</p>
              <p className="text-fg-3">
                请任选下方任意一个 CLI
                通过官方链接完成安装（或打开已安装引擎的开关），安装完成后点击右上角「重新检测」即可自动激活，无需重启服务。
              </p>
            </div>
          </div>
        )}

        {loading ? (
          <div className="mt-5 flex items-center gap-2 text-xs text-fg-4">
            <Loader2 className="h-4 w-4 animate-spin" />
            正在检测本机已安装的执行引擎…
          </div>
        ) : (
          <div className="mt-4 space-y-3">
            {runtimes.map((rt) => {
              const installed = rt.installed === true
              const supported = rt.versionSupported !== false
              const canToggle = installed && supported
              const isAvailable = rt.available === true
              const isDefault = defaultRuntime === rt.id && isAvailable
              const isBusy = busyId === rt.id
              const capTags = getCapabilityTags(rt)

              return (
                <div
                  key={rt.id}
                  data-runtime-card={rt.id}
                  className={clsx(
                    "rounded-xl border p-4 transition-colors",
                    isAvailable ? "border-line bg-base/80" : "border-line/70 bg-base/40",
                  )}
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold text-fg">{rt.name}</span>
                        <RuntimeBadge runtimeType={rt.id} compact />
                        {isAvailable ? (
                          <StatusPill tone="success" icon={<Check className="h-2.5 w-2.5" />}>
                            已启用
                          </StatusPill>
                        ) : installed && !supported ? (
                          <StatusPill tone="warn" icon={<AlertTriangle className="h-2.5 w-2.5" />}>
                            版本过低
                          </StatusPill>
                        ) : installed && rt.userDisabled ? (
                          <StatusPill tone="neutral">已停用</StatusPill>
                        ) : (
                          <StatusPill tone="neutral">未安装</StatusPill>
                        )}
                        {isDefault && (
                          <StatusPill tone="accent" icon={<Star className="h-2.5 w-2.5" />}>
                            默认引擎
                          </StatusPill>
                        )}
                        {rt.version && (
                          <span className="font-mono text-[11px] text-fg-4" title={rt.version}>
                            {rt.version}
                          </span>
                        )}
                      </div>

                      {rt.description && <p className="text-xs text-fg-4">{rt.description}</p>}

                      {rt.versionWarning && <p className="text-xs text-warn">{rt.versionWarning}</p>}

                      {capTags.length > 0 && (
                        <div className="flex flex-wrap gap-1 pt-0.5">
                          {capTags.map((tag) => (
                            <span
                              key={tag}
                              className="rounded-md border border-line/70 bg-surface px-1.5 py-0.5 text-[10px] text-fg-4"
                            >
                              {tag}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-2.5">
                      {isAvailable && !isDefault && (
                        <button
                          type="button"
                          onClick={() => void handleSetDefault(rt.id)}
                          disabled={isBusy}
                          className="rounded-lg border border-line bg-surface px-2.5 py-1 text-xs font-medium text-fg-3 transition-colors hover:border-blue-500/40 hover:text-accent disabled:opacity-40"
                        >
                          设为默认
                        </button>
                      )}

                      {rt.installUrl && (
                        <a
                          href={rt.installUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className={clsx(
                            "inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors",
                            !installed
                              ? "border border-blue-500/40 bg-blue-500/10 text-accent hover:bg-blue-500/15"
                              : !supported
                                ? "border border-amber-500/40 bg-amber-500/10 text-warn hover:bg-amber-500/15"
                                : "border border-line bg-surface text-fg-4 hover:border-line-hard hover:text-fg-2",
                          )}
                        >
                          {!installed ? "安装指引" : !supported ? "升级指引" : "文档"}
                          <ExternalLink className="h-3 w-3" />
                        </a>
                      )}

                      <button
                        type="button"
                        role="switch"
                        aria-checked={rt.enabled === true}
                        aria-label={`启用 ${rt.name}`}
                        title={
                          !installed
                            ? `尚未安装 ${rt.name}，请先安装后再启用`
                            : !supported
                              ? (rt.versionWarning ?? "版本过低，请先升级")
                              : rt.enabled
                                ? `停用 ${rt.name}`
                                : `启用 ${rt.name}`
                        }
                        disabled={!canToggle || isBusy}
                        onClick={() => void handleToggle(rt)}
                        className={clsx(
                          "relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus:outline-none focus:ring-2 focus:ring-blue-500/30 disabled:cursor-not-allowed disabled:opacity-40",
                          rt.enabled ? "border-blue-500/60 bg-blue-600" : "border-line bg-elevated",
                        )}
                      >
                        <span
                          className={clsx(
                            "inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform",
                            rt.enabled ? "translate-x-4" : "translate-x-0.5",
                          )}
                        />
                      </button>
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </section>
    </div>
  )
}
