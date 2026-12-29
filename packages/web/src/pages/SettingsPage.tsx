import clsx from "clsx"
import {
  Activity,
  AlertTriangle,
  Ban,
  Box,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Cloud,
  Cpu,
  Eye,
  EyeOff,
  FileText,
  Gauge,
  GitBranch,
  Keyboard,
  Loader2,
  Network,
  Plus,
  RefreshCw,
  Save,
  Search,
  Settings,
  Sparkles,
  Trash2,
  User,
  Users,
  Wifi,
  X,
  Zap,
} from "lucide-react"
import type { ReactNode } from "react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useSearchParams } from "react-router-dom"
import { AntigravityBlacklistSection } from "../components/AntigravityBlacklistSection"
import { AntigravityUsageSection } from "../components/AntigravityUsageSection"
import { CodexUsageSection } from "../components/CodexUsageSection"
import { InlineConfirm } from "../components/InlineConfirm"
import { PeersSettingsSection } from "../components/PeersSettingsSection"
import { SpeechSettingsSection } from "../components/SpeechSettingsSection"
import { Button, PageHeader, SectionCard } from "../components/ui"
import type { AccountUsage, GitHost, ModelInfo, UsageResult, UsageWindow } from "../lib/api-client"
import * as api from "../lib/api-client"
import { getServerUrl, isNativePlatform, setServerUrl } from "../lib/config"
import { freezeMonitor } from "../lib/freeze-monitor"
import { useRepoStore } from "../stores/repo-store"
import { RepoListContent } from "./ReposPage"

let usageCache: { data: UsageResult; fetchedAt: number } | null = null

function formatElapsed(ts: number): string {
  const ms = Date.now() - ts
  const m = Math.floor(ms / 60_000)
  if (m < 1) return "刚刚"
  if (m < 60) return `${m} 分钟前`
  return `${Math.floor(m / 60)} 小时前`
}

type Tab = "repos" | "peers" | "usage" | "git" | "models" | "agents" | "general" | "server" | "diagnostics"

const BASE_TABS: { id: Tab; label: string; icon: typeof Zap }[] = [
  { id: "repos", label: "仓库", icon: Box },
  { id: "peers", label: "设备互联", icon: Network },
  { id: "usage", label: "账号", icon: Zap },
  { id: "git", label: "Git 源站", icon: GitBranch },
  { id: "models", label: "模型", icon: Cpu },
  { id: "agents", label: "AGENTS.md", icon: FileText },
  { id: "general", label: "通用", icon: Keyboard },
  { id: "diagnostics", label: "诊断", icon: Activity },
]

const SERVER_TAB: { id: Tab; label: string; icon: typeof Zap } = {
  id: "server",
  label: "服务器",
  icon: Wifi,
}

function formatReset(resetsAt: string | undefined): string | null {
  if (!resetsAt) return null
  const diff = new Date(resetsAt).getTime() - Date.now()
  if (diff <= 0) return "已重置"
  const h = Math.floor(diff / 3_600_000)
  const m = Math.floor((diff % 3_600_000) / 60_000)
  if (h > 0) return `${h}h ${m}m 后重置`
  return `${m}m 后重置`
}

function barColor(pct: number): string {
  if (pct >= 90) return "bg-red-500"
  if (pct >= 70) return "bg-amber-500"
  return "bg-blue-500"
}

function UsageBar({ label, window: w }: { label: string; window: UsageWindow | null | undefined }) {
  if (!w) return null
  const pct = Math.round(w.utilization)
  const reset = formatReset(w.resets_at)
  const danger = pct >= 90
  const warn = pct >= 70
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-3">
        <span className="min-w-0 truncate text-xs font-medium text-fg-3">{label}</span>
        <div className="flex shrink-0 items-center gap-2">
          {reset && (
            <span className="inline-flex items-center gap-1 rounded-full bg-elevated px-1.5 py-0.5 text-[10px] font-medium text-fg-4 tabular-nums">
              <Clock className="h-2.5 w-2.5" />
              {reset}
            </span>
          )}
          <span
            className={clsx(
              "text-sm font-bold leading-none tabular-nums",
              danger ? "text-red-400" : warn ? "text-amber-400" : "text-fg",
            )}
          >
            {pct}%
          </span>
        </div>
      </div>
      <div className="h-2.5 overflow-hidden rounded-full bg-elevated ring-1 ring-inset ring-line/60">
        <div
          className={clsx(
            "h-full rounded-full transition-all duration-500 ease-out",
            barColor(pct),
            danger ? "shadow-sm shadow-red-500/50" : warn ? "shadow-sm shadow-amber-500/40" : null,
          )}
          style={{ width: `${Math.min(pct, 100)}%` }}
        />
      </div>
    </div>
  )
}

function AccountCard({
  account,
  onSwitch,
  switching,
  onDelete,
  deleting,
  mutedError,
  usageUnavailable,
}: {
  account: AccountUsage
  onSwitch?: (id: string) => void
  switching?: boolean
  onDelete?: (id: string) => void
  deleting?: boolean
  mutedError?: boolean
  usageUnavailable?: boolean
}) {
  const active = account.active
  return (
    <div
      className={clsx(
        "relative overflow-hidden rounded-xl border bg-base p-4 shadow-sm transition-colors",
        active ? "border-blue-500/30 ring-1 ring-inset ring-blue-500/20" : "border-line",
      )}
    >
      {active && <span aria-hidden className="absolute inset-y-0 left-0 w-1 bg-blue-500" />}

      <div className="flex items-center gap-2.5">
        <div
          className={clsx(
            "flex h-7 w-7 shrink-0 items-center justify-center rounded-lg",
            active ? "bg-blue-500/15 text-blue-500" : "bg-elevated text-fg-4",
          )}
        >
          <User className="h-3.5 w-3.5" />
        </div>
        <span className="min-w-0 flex-1 truncate text-sm font-semibold text-fg">{account.label}</span>

        {active && (
          <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-blue-500/15 px-2 py-0.5 text-[10px] font-semibold text-blue-500">
            <span className="h-1.5 w-1.5 rounded-full bg-blue-500 shadow-sm shadow-blue-500/60" />
            当前
          </span>
        )}
        {!active && onSwitch && (
          <button
            type="button"
            onClick={() => onSwitch(account.id)}
            disabled={switching}
            className="inline-flex shrink-0 items-center gap-1 rounded-full border border-line px-2 py-0.5 text-[10px] font-medium text-fg-4 transition-colors hover:border-blue-500/50 hover:text-blue-500 disabled:opacity-40"
          >
            {switching && <Loader2 className="h-2.5 w-2.5 fs-spin" />}
            切换
          </button>
        )}
        {account.excluded && (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-elevated px-2 py-0.5 text-[10px] font-medium text-fg-5">
            <Ban className="h-2.5 w-2.5" />
            不自动切
          </span>
        )}
        {account.needsReauth && (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-red-500/15 px-2 py-0.5 text-[10px] font-medium text-red-400">
            <AlertTriangle className="h-2.5 w-2.5" />
            需重新登录
          </span>
        )}
        {onDelete && (
          <InlineConfirm
            onConfirm={() => onDelete(account.id)}
            disabled={deleting}
            size="sm"
            title="删除账号"
            triggerClassName="text-fg-5 transition-colors hover:text-red-400 disabled:opacity-40"
          />
        )}
      </div>

      {account.holders && account.holders.length > 0 && (
        <div className="mt-2 flex items-center gap-1.5 text-[11px] text-fg-5">
          <Users className="h-3 w-3 shrink-0" />
          <span className="truncate">{account.holders.join(", ")}</span>
        </div>
      )}

      {((mutedError && account.error) || (usageUnavailable && !account.error)) && !account.usage ? (
        <div className="mt-3 text-[11px] text-fg-5">用量暂不可用</div>
      ) : account.error && !account.usage ? (
        <div className="mt-3 flex items-start gap-2 rounded-lg bg-red-500/10 px-3 py-2 text-xs text-red-400">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="min-w-0 break-words">{account.error}</span>
        </div>
      ) : account.usage ? (
        <div className="mt-4 space-y-3">
          <UsageBar label="5 小时窗口" window={account.usage.five_hour} />
          <UsageBar label="7 天窗口" window={account.usage.seven_day} />
          <UsageBar label="每月窗口" window={account.usage.monthly} />
          {account.usage.scoped?.map((s) => (
            <UsageBar key={s.label} label={s.label} window={s} />
          ))}
        </div>
      ) : null}
    </div>
  )
}

type LoginStep = "idle" | "loading" | "waiting" | "exchanging" | "done" | "error"

function ClaudeLoginModal({ onClose, onSuccess }: { onClose: () => void; onSuccess: () => void }) {
  const [step, setStep] = useState<LoginStep>("idle")
  const [url, setUrl] = useState("")
  const [pendingId, setPendingId] = useState("")
  const [code, setCode] = useState("")
  const [error, setError] = useState("")
  const [resultLabel, setResultLabel] = useState("")
  const [existing, setExisting] = useState(false)

  const startAuth = async () => {
    setStep("loading")
    setError("")
    try {
      const result = await api.authorizeAccount()
      setUrl(result.url)
      setPendingId(result.pendingId)
      setStep("waiting")
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setStep("error")
    }
  }

  const submitCode = async () => {
    if (!code.trim() || !pendingId) return
    setStep("exchanging")
    setError("")
    try {
      const result = await api.exchangeAccount(pendingId, code.trim())
      if (result.ok) {
        setResultLabel(result.label)
        setExisting(result.existing)
        setStep("done")
      } else {
        const detail = result.detail || result.reason
        if (result.attemptsLeft !== undefined && result.attemptsLeft > 0) {
          setError(`${detail}（还可重试 ${result.attemptsLeft} 次）`)
          setStep("waiting")
        } else if (result.reason === "throttled") {
          setError(`请求过快，请稍后再试`)
          setStep("waiting")
        } else {
          setError(detail)
          setStep("error")
        }
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setStep("error")
    }
  }

  useEffect(() => {
    startAuth()
  }, [startAuth])

  return (
    <div
      className="fs-backdrop fixed inset-0 z-50 flex items-end justify-center bg-black/50 p-0 backdrop-blur-sm sm:items-center sm:p-4"
      onClick={onClose}
    >
      <div
        className="flex w-full max-w-lg flex-col rounded-t-2xl border border-line bg-surface p-5 shadow-2xl sm:rounded-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-fg">登录 Claude 账号</h2>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1 text-fg-4 transition-colors hover:bg-elevated hover:text-fg-3"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {step === "loading" && (
          <div className="flex items-center justify-center py-12">
            <Loader2 className="h-5 w-5 fs-spin text-fg-4" />
          </div>
        )}

        {step === "waiting" && (
          <div className="mt-4 space-y-4">
            <div className="space-y-2">
              <p className="text-xs text-fg-3">
                <span className="font-medium text-fg">第 1 步：</span>点击下方链接，在浏览器中登录你的 Claude 账号。
              </p>
              <a
                href={url}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center gap-2 rounded-lg border border-blue-500/30 bg-blue-500/5 px-3 py-2.5 text-xs font-medium text-blue-400 transition-colors hover:bg-blue-500/10"
              >
                <Zap className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">打开 Claude 登录页面</span>
              </a>
            </div>

            <div className="space-y-2">
              <p className="text-xs text-fg-3">
                <span className="font-medium text-fg">第 2 步：</span>登录成功后，页面会显示一个授权码，复制粘贴到下方。
              </p>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void submitCode()
                  }}
                  placeholder="粘贴授权码…"
                  className="min-w-0 flex-1 rounded-md border border-line bg-base px-3 py-2 font-mono text-sm text-fg placeholder:text-fg-6 focus:border-blue-500 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => void submitCode()}
                  disabled={!code.trim()}
                  className="shrink-0 rounded-md bg-blue-600 px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-blue-500 disabled:opacity-40"
                >
                  确认
                </button>
              </div>
            </div>

            {error && (
              <div className="flex items-start gap-1.5 rounded-md border border-red-400/30 bg-red-400/5 px-3 py-2">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-400" />
                <span className="text-xs text-red-400">{error}</span>
              </div>
            )}
          </div>
        )}

        {step === "exchanging" && (
          <div className="flex flex-col items-center gap-2 py-12">
            <Loader2 className="h-5 w-5 fs-spin text-blue-500" />
            <p className="text-xs text-fg-4">正在验证授权码…</p>
          </div>
        )}

        {step === "done" && (
          <div className="mt-4 space-y-4">
            <div className="flex flex-col items-center gap-2 py-6">
              <div className="flex h-10 w-10 items-center justify-center rounded-full bg-green-500/10">
                <Check className="h-5 w-5 text-green-500" />
              </div>
              <p className="text-sm font-medium text-fg">{existing ? "账号已更新" : "账号添加成功"}</p>
              <p className="text-xs text-fg-4">{resultLabel}</p>
            </div>
            <button
              type="button"
              onClick={onSuccess}
              className="w-full rounded-md bg-blue-600 py-2 text-xs font-medium text-white transition-colors hover:bg-blue-500"
            >
              完成
            </button>
          </div>
        )}

        {step === "error" && (
          <div className="mt-4 space-y-4">
            <div className="flex flex-col items-center gap-2 py-6">
              <div className="flex h-10 w-10 items-center justify-center rounded-full bg-red-500/10">
                <AlertTriangle className="h-5 w-5 text-red-400" />
              </div>
              <p className="max-w-xs text-center text-xs text-red-400">{error}</p>
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => {
                  setCode("")
                  void startAuth()
                }}
                className="flex-1 rounded-md border border-line py-2 text-xs font-medium text-fg-3 transition-colors hover:bg-elevated"
              >
                重试
              </button>
              <button
                type="button"
                onClick={onClose}
                className="flex-1 rounded-md bg-blue-600 py-2 text-xs font-medium text-white transition-colors hover:bg-blue-500"
              >
                关闭
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

function UsageSection() {
  const [data, setData] = useState<UsageResult | null>(usageCache?.data ?? null)
  const [loading, setLoading] = useState(!usageCache)
  const [error, setError] = useState<string | null>(null)
  const [switchingId, setSwitchingId] = useState<string | null>(null)
  const [cachedAt, setCachedAt] = useState<number | null>(usageCache?.fetchedAt ?? null)
  const [, setTick] = useState(0)
  const [showLogin, setShowLogin] = useState(false)

  const applyResult = useCallback((r: UsageResult) => {
    const now = Date.now()
    usageCache = { data: r, fetchedAt: now }
    setData(r)
    setCachedAt(now)
  }, [])

  const load = useCallback(() => {
    setLoading(true)
    setError(null)
    api
      .fetchUsage()
      .then((r) => {
        applyResult(r)
        setLoading(false)
      })
      .catch((e) => {
        setError(e instanceof Error ? e.message : String(e))
        setLoading(false)
      })
  }, [applyResult])

  useEffect(() => {
    if (!usageCache) load()
  }, [load])

  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), 30_000)
    return () => clearInterval(id)
  }, [])

  const switchRef = useRef(false)
  const handleSwitch = useCallback(
    (accountId: string) => {
      if (switchRef.current) return
      switchRef.current = true
      setSwitchingId(accountId)
      api
        .switchUsageAccount(accountId)
        .then((r) => {
          applyResult(r)
          setSwitchingId(null)
        })
        .catch((e) => {
          setError(e instanceof Error ? e.message : String(e))
          setSwitchingId(null)
        })
        .finally(() => {
          switchRef.current = false
        })
    },
    [applyResult],
  )

  return (
    <section className="fs-card rounded-xl p-5">
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-blue-500/10 text-blue-500">
            <Gauge className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-fg">Claude 订阅额度</h2>
            <p className="mt-0.5 text-xs text-fg-4">各账号的 Pro/Max 订阅窗口用量。</p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {cachedAt && <span className="text-[10px] tabular-nums text-fg-5">{formatElapsed(cachedAt)}</span>}
          <button
            type="button"
            onClick={load}
            disabled={loading}
            className="rounded-md p-1.5 text-fg-4 transition-colors hover:bg-elevated hover:text-fg-2 disabled:opacity-40"
          >
            <RefreshCw className={clsx("h-4 w-4", loading && "fs-spin")} />
          </button>
        </div>
      </div>

      <div className="mt-4 space-y-2.5">
        {loading && !data ? (
          <div className="flex flex-col items-center gap-2.5 py-10 text-fg-5">
            <Loader2 className="h-5 w-5 fs-spin" />
            <p className="text-xs">加载中…</p>
          </div>
        ) : error && !data ? (
          <div className="flex flex-col items-center gap-2.5 py-10 text-red-400">
            <div className="flex h-10 w-10 items-center justify-center rounded-full bg-red-500/10">
              <AlertTriangle className="h-5 w-5" />
            </div>
            <p className="max-w-xs text-center text-xs leading-relaxed">{error}</p>
          </div>
        ) : data && data.accounts.length === 0 ? (
          <div className="flex flex-col items-center gap-2.5 py-10 text-fg-5">
            <div className="flex h-10 w-10 items-center justify-center rounded-full bg-elevated text-fg-4">
              <Users className="h-5 w-5" />
            </div>
            <p className="max-w-xs text-center text-xs leading-relaxed">暂无账号，点击下方按钮登录 Claude 账号。</p>
          </div>
        ) : data ? (
          data.accounts.map((a) => (
            <AccountCard key={a.id} account={a} onSwitch={handleSwitch} switching={switchingId === a.id} />
          ))
        ) : null}

        <button
          type="button"
          onClick={() => setShowLogin(true)}
          className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-line py-2.5 text-xs text-fg-4 transition-colors hover:border-fg-5 hover:text-fg-3"
        >
          <Plus className="h-3.5 w-3.5" /> 添加 Claude 账号
        </button>
      </div>

      {showLogin && (
        <ClaudeLoginModal
          onClose={() => setShowLogin(false)}
          onSuccess={() => {
            setShowLogin(false)
            load()
          }}
        />
      )}
    </section>
  )
}

const OPENCODE_GO_PROVIDER = "opencode-go"
const OPENCODE_GO_CONSOLE_URL = "https://opencode.ai/console"
const OPENCODE_GO_GUIDE_URL = "https://opencode.ai/v2/docs/console/go/"

function ApiKeyLoginModal({ onClose, onSuccess }: { onClose: () => void; onSuccess: () => void }) {
  const [key, setKey] = useState("")
  const [step, setStep] = useState<"idle" | "loading" | "error">("idle")
  const [error, setError] = useState("")

  const submit = async () => {
    if (!key.trim()) return
    setStep("loading")
    setError("")
    try {
      const result = await api.addApiKeyAccount(OPENCODE_GO_PROVIDER, key)
      if (result.ok) {
        onSuccess()
        return
      }
      const message =
        {
          "invalid-key": "API Key 无效，请检查后重试。",
          unreachable: "无法连接 opencode.ai，请检查网络后重试。",
          "unsupported-provider": "该 provider 不支持 API Key 登录。",
        }[result.reason] ?? "验证失败，请稍后重试。"
      setError(message)
      setStep("error")
    } catch {
      setError("验证失败，请稍后重试。")
      setStep("error")
    }
  }

  return (
    <div
      className="fs-backdrop fixed inset-0 z-50 flex items-end justify-center bg-black/50 p-0 backdrop-blur-sm sm:items-center sm:p-4"
      onClick={onClose}
    >
      <div
        className="flex w-full max-w-lg flex-col rounded-t-2xl border border-line bg-surface p-5 shadow-2xl sm:rounded-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-fg">添加 OpenCode Go 账号</h2>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1 text-fg-4 transition-colors hover:bg-elevated hover:text-fg-3"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="mt-4 space-y-4">
          <p className="text-xs text-fg-3">
            在 OpenCode Console 订阅 Go，复制 API Key 并粘贴到下方。
            <a
              href={OPENCODE_GO_CONSOLE_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="ml-1 text-blue-500 hover:underline"
            >
              订阅 / 获取 API Key
            </a>
            <a
              href={OPENCODE_GO_GUIDE_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="ml-2 text-blue-500 hover:underline"
            >
              接入指南
            </a>
          </p>
          <label className="block">
            <span className="text-xs font-medium text-fg-3">API Key</span>
            <input
              type="password"
              value={key}
              onChange={(e) => setKey(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void submit()
              }}
              placeholder="oc_sk_…"
              autoFocus
              className="mt-1 w-full rounded-md border border-line bg-base px-3 py-2 font-mono text-sm text-fg placeholder:text-fg-6 focus:border-blue-500 focus:outline-none"
            />
          </label>
          {step === "error" && (
            <div className="flex items-start gap-1.5 rounded-md border border-red-400/30 bg-red-400/5 px-3 py-2">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-400" />
              <span className="text-xs text-red-400">{error}</span>
            </div>
          )}
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-line px-3 py-2 text-xs font-medium text-fg-3 transition-colors hover:bg-elevated"
            >
              取消
            </button>
            <button
              type="button"
              onClick={() => void submit()}
              disabled={!key.trim() || step === "loading"}
              className="flex items-center gap-1.5 rounded-md bg-blue-600 px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-blue-500 disabled:opacity-40"
            >
              {step === "loading" && <Loader2 className="h-3 w-3 fs-spin" />}
              {step === "loading" ? "添加中…" : "添加"}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

function ProviderAccountSection({
  provider,
  title,
  description,
  icon: Icon,
  localOnly = false,
  addLabel,
  emptyText,
  usageUnavailable = false,
  renderLoginModal,
}: {
  provider: string
  title: string
  description: ReactNode
  icon: typeof Sparkles
  localOnly?: boolean
  addLabel: string
  emptyText: string
  usageUnavailable?: boolean
  renderLoginModal: (onClose: () => void, onSuccess: () => void) => ReactNode
}) {
  const [data, setData] = useState<UsageResult | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [switchingId, setSwitchingId] = useState<string | null>(null)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [showLogin, setShowLogin] = useState(false)

  const load = useCallback(() => {
    setLoading(true)
    setError(null)
    api
      .fetchUsage(provider)
      .then((result) => setData(result))
      .catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setLoading(false))
  }, [provider])

  useEffect(() => {
    load()
    const interval = setInterval(load, 30_000)
    return () => clearInterval(interval)
  }, [load])

  const handleSwitch = (id: string) => {
    setSwitchingId(id)
    api
      .switchUsageAccount(id, provider)
      .then(setData)
      .catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setSwitchingId(null))
  }

  const handleDelete = (id: string) => {
    setDeletingId(id)
    api
      .deleteUsageAccount(id)
      .then(load)
      .catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setDeletingId(null))
  }

  return (
    <section className="fs-card rounded-xl p-5">
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-blue-500/10 text-blue-500">
            <Icon className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <h2 className="text-sm font-semibold text-fg">{title}</h2>
              {localOnly && (
                <span className="rounded-full bg-elevated px-1.5 py-0.5 text-[10px] font-medium text-fg-4">仅本地</span>
              )}
            </div>
            <div className="mt-0.5 text-xs text-fg-4">{description}</div>
          </div>
        </div>
        <button
          type="button"
          onClick={load}
          disabled={loading}
          className="rounded-md p-1.5 text-fg-4 transition-colors hover:bg-elevated hover:text-fg-2 disabled:opacity-40"
        >
          <RefreshCw className={clsx("h-4 w-4", loading && "fs-spin")} />
        </button>
      </div>
      <div className="mt-4 space-y-2.5">
        {loading && !data ? (
          <div className="flex flex-col items-center gap-2.5 py-10 text-fg-5">
            <Loader2 className="h-5 w-5 fs-spin" />
            <p className="text-xs">加载中…</p>
          </div>
        ) : error && !data ? (
          <div className="flex flex-col items-center gap-2.5 py-10 text-red-400">
            <div className="flex h-10 w-10 items-center justify-center rounded-full bg-red-500/10">
              <AlertTriangle className="h-5 w-5" />
            </div>
            <p className="max-w-xs text-center text-xs leading-relaxed">{error}</p>
          </div>
        ) : data && data.accounts.length === 0 ? (
          <div className="flex flex-col items-center gap-2.5 py-10 text-fg-5">
            <div className="flex h-10 w-10 items-center justify-center rounded-full bg-elevated text-fg-4">
              <Users className="h-5 w-5" />
            </div>
            <p className="max-w-xs text-center text-xs leading-relaxed">{emptyText}</p>
          </div>
        ) : data ? (
          data.accounts.map((account) => (
            <AccountCard
              key={account.id}
              account={account}
              onSwitch={handleSwitch}
              switching={switchingId === account.id}
              onDelete={handleDelete}
              deleting={deletingId === account.id}
              mutedError
              usageUnavailable={usageUnavailable}
            />
          ))
        ) : null}
        <button
          type="button"
          onClick={() => setShowLogin(true)}
          className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-line py-2.5 text-xs text-fg-4 transition-colors hover:border-fg-5 hover:text-fg-3"
        >
          <Plus className="h-3.5 w-3.5" /> {addLabel}
        </button>
      </div>
      {error && data && (
        <div className="mt-3 flex items-start gap-2 rounded-lg bg-red-500/10 px-3 py-2 text-xs text-red-400">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="min-w-0 break-words">{error}</span>
        </div>
      )}
      {showLogin &&
        renderLoginModal(
          () => setShowLogin(false),
          () => {
            setShowLogin(false)
            load()
          },
        )}
    </section>
  )
}

function OpencodeGoSection({ localOnly = false }: { localOnly?: boolean }) {
  return (
    <ProviderAccountSection
      provider={OPENCODE_GO_PROVIDER}
      title="OpenCode Go"
      icon={Sparkles}
      localOnly={localOnly}
      addLabel="添加 OpenCode Go 账号"
      emptyText="尚未添加 OpenCode Go 账号，前往 OpenCode Console 订阅并复制 API Key。"
      description={
        <>
          OpenCode Go 订阅账号，粘贴 API Key 接入开源编码模型。
          <a
            href={OPENCODE_GO_CONSOLE_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="ml-1 text-blue-500 hover:underline"
          >
            订阅 / 获取 API Key
          </a>
          <a
            href={OPENCODE_GO_GUIDE_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="ml-2 text-blue-500 hover:underline"
          >
            接入指南
          </a>
        </>
      }
      renderLoginModal={(onClose, onSuccess) => <ApiKeyLoginModal onClose={onClose} onSuccess={onSuccess} />}
    />
  )
}

type OpenAiLoginMethod = "callback" | "device"
type ActiveOpenAiLogin = { method: OpenAiLoginMethod; login: api.OAuthLoginStart }

function OpenAiLoginModal({ onClose, onSuccess }: { onClose: () => void; onSuccess: () => void }) {
  const requestId = useRef(0)
  const closed = useRef(false)
  const openedUrl = useRef<string | null>(null)
  const started = useRef(false)
  const [method, setMethod] = useState<OpenAiLoginMethod>("callback")
  const [active, setActive] = useState<ActiveOpenAiLogin | null>(null)
  const [starting, setStarting] = useState(true)
  const [error, setError] = useState("")
  const [complete, setComplete] = useState(false)

  const begin = useCallback((nextMethod: OpenAiLoginMethod) => {
    const id = ++requestId.current
    closed.current = false
    setMethod(nextMethod)
    setStarting(true)
    setActive(null)
    setError("")
    setComplete(false)
    openedUrl.current = null
    void api
      .startOAuthLogin("openai", nextMethod)
      .then((login) => {
        if (closed.current) {
          void api.cancelOAuthLogin("openai", login.pendingId, nextMethod).catch(() => {})
          return
        }
        if (id === requestId.current) setActive({ method: nextMethod, login })
      })
      .catch((cause: unknown) => {
        if (id === requestId.current) setError(cause instanceof Error ? cause.message : String(cause))
      })
      .finally(() => {
        if (id === requestId.current) setStarting(false)
      })
  }, [])

  useEffect(() => {
    if (started.current) return
    started.current = true
    begin("callback")
  }, [begin])

  const login = active?.login

  useEffect(() => {
    if (!login || openedUrl.current === login.url) return
    openedUrl.current = login.url
    window.open(login.url, "_blank", "noopener,noreferrer")
  }, [login])

  useEffect(() => {
    if (!active || error || complete) return
    let cancelled = false
    const poll = async () => {
      try {
        const state = await api.getOAuthLoginState("openai", active.login.pendingId, active.method)
        if (cancelled || state.state === "pending") return
        if (state.result.ok) {
          setComplete(true)
          onSuccess()
          return
        }
        const message =
          {
            unknown: "登录会话已失效，请重试",
            expired: "登录会话已失效，请重试",
            "exchange-failed": "授权完成，但换取凭证失败，请重试",
            "profile-failed": "无法识别 ChatGPT 账号，请重试",
          }[state.result.reason] ??
          state.result.detail ??
          state.result.reason
        setError(message)
      } catch (cause) {
        if (cancelled) return
        const message = cause instanceof Error ? cause.message : String(cause)
        setError(message.includes("unknown login session") ? "登录会话已失效，请重试" : message)
      }
    }
    const interval = setInterval(() => void poll(), 1_500)
    void poll()
    return () => {
      cancelled = true
      clearInterval(interval)
    }
  }, [active, complete, error, onSuccess])

  const close = useCallback(() => {
    closed.current = true
    if (active && !complete) {
      void api.cancelOAuthLogin("openai", active.login.pendingId, active.method).catch(() => {})
    }
    onClose()
  }, [active, complete, onClose])

  const changeMethod = useCallback(
    (nextMethod: OpenAiLoginMethod) => {
      if (nextMethod === method || starting) return
      if (active && !complete) {
        void api.cancelOAuthLogin("openai", active.login.pendingId, active.method).catch(() => {})
      }
      begin(nextMethod)
    },
    [active, begin, complete, method, starting],
  )

  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") close()
    }
    window.addEventListener("keydown", handleKey)
    return () => window.removeEventListener("keydown", handleKey)
  }, [close])

  const methodButtonClass = (value: OpenAiLoginMethod) =>
    clsx(
      "rounded-md px-2 py-1.5 text-xs font-medium transition-colors disabled:opacity-40",
      method === value ? "bg-surface text-fg shadow-sm" : "text-fg-4 hover:text-fg-3",
    )

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="openai-login-title"
      className="fs-backdrop fixed inset-0 z-50 flex items-end justify-center bg-black/50 p-0 backdrop-blur-sm sm:items-center sm:p-4"
      onClick={close}
    >
      <div
        className="flex w-full max-w-lg flex-col rounded-t-2xl border border-line bg-surface p-5 shadow-2xl sm:rounded-xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h2 id="openai-login-title" className="text-sm font-semibold text-fg">
            添加 ChatGPT 账号
          </h2>
          <button
            type="button"
            onClick={close}
            className="rounded-md p-1 text-fg-4 transition-colors hover:bg-elevated hover:text-fg-3"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="mt-3 grid grid-cols-2 gap-1 rounded-lg border border-line bg-base p-1">
          <button
            type="button"
            onClick={() => changeMethod("callback")}
            disabled={starting}
            className={methodButtonClass("callback")}
          >
            浏览器授权
          </button>
          <button
            type="button"
            onClick={() => changeMethod("device")}
            disabled={starting}
            className={methodButtonClass("device")}
          >
            设备码（无头）
          </button>
        </div>
        <div className="mt-4 space-y-4">
          {starting ? (
            <div className="flex items-center gap-2 text-xs text-fg-4">
              <Loader2 className="h-4 w-4 fs-spin" />
              正在发起登录…
            </div>
          ) : login ? (
            login.mode === "oauth-device" ? (
              <>
                <p className="text-xs text-fg-3">在浏览器打开下方页面，输入设备码完成授权：</p>
                <div className="rounded-lg border border-line bg-base px-3 py-3 text-center font-mono text-lg tracking-[0.2em] text-fg">
                  {login.userCode}
                </div>
                <a
                  href={login.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex text-xs text-blue-500 hover:underline"
                >
                  打开 ChatGPT 设备授权页面
                </a>
                <p className="text-[11px] text-fg-5">适用于远程或容器环境。等待浏览器授权…</p>
              </>
            ) : (
              <>
                <p className="text-xs text-fg-3">
                  请在浏览器中完成 ChatGPT 授权。等待浏览器授权…若未自动打开，请点击下方链接。
                </p>
                <a
                  href={login.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex text-xs text-blue-500 hover:underline"
                >
                  打开 ChatGPT 授权页面
                </a>
              </>
            )
          ) : null}
          {error && (
            <div className="flex items-start gap-1.5 rounded-md border border-red-400/30 bg-red-400/5 px-3 py-2">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-400" />
              <span className="text-xs text-red-400">{error}</span>
            </div>
          )}
          <div className="flex justify-end gap-2">
            {error && (
              <button
                type="button"
                onClick={() => begin(method)}
                className="rounded-md border border-line px-3 py-2 text-xs font-medium text-fg-3 transition-colors hover:bg-elevated"
              >
                重新发起
              </button>
            )}
            <button
              type="button"
              onClick={close}
              className="rounded-md border border-line px-3 py-2 text-xs font-medium text-fg-3 transition-colors hover:bg-elevated"
            >
              取消
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

function OpenAiSection({ localOnly }: { localOnly: boolean }) {
  return (
    <ProviderAccountSection
      provider="openai"
      title="OpenAI (ChatGPT)"
      description={
        <>
          使用 ChatGPT 账号登录，凭证写入本机 opencode，供 Codex/OpenAI 模型使用。{" "}
          <a
            href="https://chatgpt.com/"
            target="_blank"
            rel="noopener noreferrer"
            className="text-blue-500 hover:underline"
          >
            ChatGPT
          </a>
        </>
      }
      icon={Sparkles}
      localOnly={localOnly}
      addLabel="添加 ChatGPT 账号"
      emptyText="尚未添加 ChatGPT 账号，点击下方按钮登录。"
      usageUnavailable
      renderLoginModal={(onClose, onSuccess) => <OpenAiLoginModal onClose={onClose} onSuccess={onSuccess} />}
    />
  )
}

function GitHostRow({ host, onDelete }: { host: GitHost; onDelete: () => void }) {
  return (
    <div className="group flex items-center gap-3 rounded-lg border border-line bg-base px-4 py-3">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="text-sm font-medium text-fg">{host.name}</span>
          <span className="rounded bg-elevated px-1.5 py-0.5 font-mono text-[10px] text-fg-4">{host.platform}</span>
        </div>
        <div className="mt-0.5 flex items-center gap-2 font-mono text-xs text-fg-4">
          <span>{host.host}</span>
          <span className="text-fg-6">·</span>
          <span className="text-fg-5">{host.token}</span>
        </div>
      </div>
      <InlineConfirm
        onConfirm={onDelete}
        size="md"
        triggerClassName="text-fg-5 opacity-0 transition-opacity hover:text-red-400 group-hover:opacity-100"
      />
    </div>
  )
}

const TOKEN_GUIDANCE: Record<string, { scope: string; linkFn: (host: string) => string | null }> = {
  github: {
    scope: "repo",
    linkFn: () => "https://github.com/settings/tokens/new?scopes=repo",
  },
  gitlab: {
    scope: "api",
    linkFn: (h) => (h ? `https://${h}/-/user_settings/personal_access_tokens` : null),
  },
  gitea: {
    scope: "issue 和 pull request 读写",
    linkFn: (h) => (h ? `https://${h}/user/settings/applications` : null),
  },
}

function TokenGuidance({ platform, host }: { platform: string; host: string }) {
  const guide = TOKEN_GUIDANCE[platform]
  if (!guide) return null
  const link = guide.linkFn(host)
  return (
    <p className="text-[11px] leading-relaxed text-fg-5">
      需要 <span className="font-medium text-fg-4">{guide.scope}</span> 权限。
      {link ? (
        <a href={link} target="_blank" rel="noopener noreferrer" className="ml-1 text-blue-500 hover:underline">
          去创建 Token →
        </a>
      ) : (
        <span className="ml-1 text-fg-6">（填写 Host 后可跳转创建页）</span>
      )}
    </p>
  )
}

function AddHostForm({ onAdded }: { onAdded: () => void }) {
  const [open, setOpen] = useState(false)
  const [host, setHost] = useState("")
  const [name, setName] = useState("")
  const [token, setToken] = useState("")
  const [platform, setPlatform] = useState("gitea")
  const [saving, setSaving] = useState(false)
  const [visible, setVisible] = useState(false)

  const reset = () => {
    setHost("")
    setName("")
    setToken("")
    setPlatform("gitea")
    setOpen(false)
  }

  const submit = async () => {
    if (!host.trim() || !name.trim() || !token.trim()) return
    setSaving(true)
    try {
      await api.createGitHost(host.trim(), name.trim(), token.trim(), platform)
      reset()
      onAdded()
    } finally {
      setSaving(false)
    }
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-line py-2.5 text-xs text-fg-4 transition-colors hover:border-fg-5 hover:text-fg-3"
      >
        <Plus className="h-3.5 w-3.5" /> 添加 Git 源站
      </button>
    )
  }

  return (
    <div className="space-y-3 rounded-lg border border-line bg-base p-4">
      <div className="flex gap-3">
        <label className="flex-1">
          <span className="text-xs font-medium text-fg-3">名称</span>
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="公司 Gitea"
            className="mt-1 w-full rounded-md border border-line bg-surface px-3 py-1.5 text-sm text-fg placeholder:text-fg-6 focus:border-blue-500 focus:outline-none"
          />
        </label>
        <label className="w-28">
          <span className="text-xs font-medium text-fg-3">平台</span>
          <select
            value={platform}
            onChange={(e) => setPlatform(e.target.value)}
            className="mt-1 w-full rounded-md border border-line bg-surface px-3 py-1.5 text-sm text-fg focus:border-blue-500 focus:outline-none"
          >
            <option value="gitea">Gitea</option>
            <option value="github">GitHub</option>
            <option value="gitlab">GitLab</option>
          </select>
        </label>
      </div>
      <label className="block">
        <span className="text-xs font-medium text-fg-3">Host</span>
        <input
          type="text"
          value={host}
          onChange={(e) => setHost(e.target.value)}
          placeholder="git.btsai.work"
          className="mt-1 w-full rounded-md border border-line bg-surface px-3 py-1.5 font-mono text-sm text-fg placeholder:text-fg-6 focus:border-blue-500 focus:outline-none"
        />
      </label>
      <label className="block">
        <span className="text-xs font-medium text-fg-3">Token</span>
        <div className="relative mt-1">
          <input
            type={visible ? "text" : "password"}
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder="Personal Access Token"
            className="w-full rounded-md border border-line bg-surface px-3 py-1.5 pr-9 font-mono text-sm text-fg placeholder:text-fg-6 focus:border-blue-500 focus:outline-none"
          />
          <button
            type="button"
            onClick={() => setVisible(!visible)}
            className="absolute right-2.5 top-1/2 -translate-y-1/2 text-fg-5 hover:text-fg-3"
          >
            {visible ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
          </button>
        </div>
      </label>
      <TokenGuidance platform={platform} host={host.trim()} />
      <div className="flex justify-end gap-2 pt-1">
        <button type="button" onClick={reset} className="rounded-md px-3 py-1.5 text-xs text-fg-4 hover:bg-elevated">
          取消
        </button>
        <button
          type="button"
          onClick={() => void submit()}
          disabled={saving || !host.trim() || !name.trim() || !token.trim()}
          className="rounded-md bg-blue-600 px-4 py-1.5 text-xs font-medium text-white transition-colors hover:bg-blue-500 disabled:opacity-40"
        >
          {saving ? "保存中…" : "保存"}
        </button>
      </div>
    </div>
  )
}

const GLOBAL_INSTRUCTION_RUNTIMES = [
  {
    id: "opencode",
    label: "OpenCode",
    fileName: "AGENTS.md",
    path: "~/.config/opencode/AGENTS.md",
    description: "此内容会注入到所有 OpenCode 仓库的 Agent 系统指令中。修改后热加载，即时生效。",
  },
  {
    id: "antigravity",
    label: "Antigravity",
    fileName: "AGENTS.md",
    path: "~/.gemini/AGENTS.md",
    description: "此内容会作为全局常驻规则被 Antigravity 自动加载到所有项目中。",
  },
  {
    id: "codex",
    label: "Codex",
    fileName: "AGENTS.md",
    path: "~/.codex/AGENTS.md",
    description: "此内容会作为全局常驻规则被 Codex 自动加载到所有项目中。",
  },
  {
    id: "claude-code",
    label: "Claude Code",
    fileName: "CLAUDE.md",
    path: "~/.claude/CLAUDE.md",
    description: "此内容会被 Claude Code 自动加载为全局指令文件。",
  },
] as const

type GlobalInstructionRuntime = (typeof GLOBAL_INSTRUCTION_RUNTIMES)[number]["id"]

function AgentsMdSection() {
  const [runtimeType, setRuntimeType] = useState<GlobalInstructionRuntime>("opencode")
  const [content, setContent] = useState("")
  const [saved, setSaved] = useState("")
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const activeRuntime =
    GLOBAL_INSTRUCTION_RUNTIMES.find((item) => item.id === runtimeType) ?? GLOBAL_INSTRUCTION_RUNTIMES[0]

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    api
      .getGlobalAgentsMd(runtimeType)
      .then((r) => {
        if (cancelled) return
        setContent(r.content)
        setSaved(r.content)
        setLoading(false)
      })
      .catch((e) => {
        if (cancelled) return
        setError(e instanceof Error ? e.message : String(e))
        setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [runtimeType])

  const handleSave = async () => {
    setSaving(true)
    setError(null)
    try {
      await api.updateGlobalAgentsMd(content, runtimeType)
      setSaved(content)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
    setSaving(false)
  }

  const dirty = content !== saved

  return (
    <section className="fs-card rounded-xl p-5">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-fg">全局 {activeRuntime.fileName}</h2>
          <p className="mt-1 text-xs text-fg-4">{activeRuntime.description}</p>
        </div>
        <button
          type="button"
          onClick={() => void handleSave()}
          disabled={saving || loading || !dirty}
          className="flex shrink-0 items-center gap-1.5 rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-blue-500 disabled:opacity-40"
        >
          <Save className="h-3.5 w-3.5" />
          {saving ? "保存中…" : "保存"}
        </button>
      </div>

      <div className="mt-4 inline-flex rounded-lg border border-line bg-base p-0.5">
        {GLOBAL_INSTRUCTION_RUNTIMES.map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => setRuntimeType(item.id)}
            className={clsx(
              "rounded-md px-3 py-1 text-xs font-medium transition-colors",
              runtimeType === item.id ? "bg-elevated text-fg shadow-xs" : "text-fg-4 hover:text-fg-2",
            )}
          >
            {item.label}
          </button>
        ))}
      </div>

      {error && (
        <div className="mt-3 flex items-start gap-2 rounded-lg bg-red-500/10 px-3 py-2 text-xs text-red-400">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="min-w-0 break-words">{error}</span>
        </div>
      )}

      <div className="mt-4">
        {loading ? (
          <div className="flex flex-col items-center gap-2.5 py-10 text-fg-5">
            <Loader2 className="h-5 w-5 fs-spin" />
            <p className="text-xs">加载中…</p>
          </div>
        ) : (
          <textarea
            value={content}
            onChange={(e) => setContent(e.target.value)}
            spellCheck={false}
            className="h-96 w-full resize-y rounded-lg border border-line bg-base px-4 py-3 font-mono text-sm leading-relaxed text-fg placeholder:text-fg-6 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            placeholder={`# ${activeRuntime.fileName}\n\n在此编写全局 Agent 指令…`}
          />
        )}
      </div>

      <p className="mt-3 text-[11px] text-fg-5">文件路径：{activeRuntime.path}</p>
    </section>
  )
}

function GitHostSection() {
  const [hosts, setHosts] = useState<GitHost[]>([])
  const [loading, setLoading] = useState(true)

  const load = () => {
    api
      .listGitHosts()
      .then((h) => {
        setHosts(h)
        setLoading(false)
      })
      .catch(() => setLoading(false))
  }

  useEffect(load, [])

  const handleDelete = async (id: string) => {
    await api.deleteGitHost(id)
    setHosts((prev) => prev.filter((h) => h.id !== id))
  }

  return (
    <section className="fs-card rounded-xl p-5">
      <h2 className="text-sm font-semibold text-fg">Git 源站管理</h2>
      <p className="mt-1 text-xs text-fg-4">
        为不同的 Git 托管平台配置访问凭证，用于同步 Issues。系统会根据仓库的 git URL 自动匹配对应的源站。
      </p>

      <div className="mt-4 space-y-2">
        {loading ? (
          <p className="py-4 text-center font-mono text-xs text-fg-5">加载中…</p>
        ) : (
          <>
            {hosts.map((h) => (
              <GitHostRow key={h.id} host={h} onDelete={() => void handleDelete(h.id)} />
            ))}
            <AddHostForm onAdded={load} />
          </>
        )}
      </div>

      <p className="mt-4 text-[11px] text-fg-5">
        Token 存储在数据库中。也可通过环境变量 GITEA_TOKEN 设置全局 fallback。
      </p>
    </section>
  )
}

const PINNED_MODELS_KEY = "pinned_models"

type GroupedModels = { provider: string; models: ModelInfo[] }[]

function groupModelsByProvider(models: ModelInfo[]): GroupedModels {
  const map = new Map<string, ModelInfo[]>()
  for (const m of models) {
    const key = m.providerName || m.providerID
    const list = map.get(key)
    if (list) list.push(m)
    else map.set(key, [m])
  }
  return Array.from(map, ([provider, models]) => ({ provider, models })).sort((a, b) => {
    const aCfg = a.models.some((m) => m.configured)
    const bCfg = b.models.some((m) => m.configured)
    if (aCfg !== bCfg) return aCfg ? -1 : 1
    return a.provider.localeCompare(b.provider)
  })
}

function fmtCtx(limit: number | undefined): string {
  if (!limit) return ""
  if (limit >= 1_000_000) return `${(limit / 1_000_000).toFixed(limit % 1_000_000 === 0 ? 0 : 1)}M`
  if (limit >= 1_000) return `${Math.round(limit / 1_000)}K`
  return String(limit)
}

function fmtCost(cost: { input?: number; output?: number } | undefined): string {
  if (!cost) return ""
  const parts: string[] = []
  if (cost.input != null) parts.push(`$${cost.input}/Mi`)
  if (cost.output != null) parts.push(`$${cost.output}/Mo`)
  return parts.join(" ")
}

function ModelManagementSection() {
  const activeRepoId = useRepoStore((s) => s.activeRepoId)
  const [models, setModels] = useState<ModelInfo[]>([])
  const [pinnedIds, setPinnedIds] = useState<Set<string>>(new Set())
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [activeProvider, setActiveProvider] = useState<string | null>(null)
  const [query, setQuery] = useState("")

  useEffect(() => {
    let cancelled = false
    async function load() {
      setLoading(true)
      setError(null)
      try {
        const [settings, modelList] = await Promise.all([
          api.getSettings(),
          activeRepoId ? api.listModels(activeRepoId) : Promise.resolve([]),
        ])
        if (cancelled) return
        const raw = settings[PINNED_MODELS_KEY]
        const pinned: string[] = raw ? JSON.parse(raw) : []
        setPinnedIds(new Set(pinned))
        setModels(modelList)
        setActiveProvider(null)
        setQuery("")
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e))
      }
      if (!cancelled) setLoading(false)
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [activeRepoId])

  const toggleModel = async (modelId: string) => {
    const next = new Set(pinnedIds)
    if (next.has(modelId)) next.delete(modelId)
    else next.add(modelId)
    setPinnedIds(next)
    try {
      await api.updateSetting(PINNED_MODELS_KEY, JSON.stringify([...next]))
    } catch {
      setPinnedIds(pinnedIds)
    }
  }

  const grouped = useMemo(() => groupModelsByProvider(models), [models])
  const pinnedCount = models.filter((m) => pinnedIds.has(m.id)).length

  const selectedGroup = activeProvider ? grouped.find((g) => g.provider === activeProvider) : grouped[0]

  const q = query.trim().toLowerCase()
  const visibleModels = selectedGroup
    ? q
      ? selectedGroup.models.filter((m) => (m.name || m.id).toLowerCase().includes(q) || m.id.toLowerCase().includes(q))
      : selectedGroup.models
    : []

  return (
    <section className="fs-card rounded-xl p-5">
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-blue-500/10 text-blue-500">
            <Cpu className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-fg">常用模型</h2>
            <p className="mt-0.5 text-xs text-fg-4">
              勾选常用模型，在新建对话时快速选择。
              {pinnedCount > 0 && <span className="ml-1 text-blue-400">已选 {pinnedCount} 个</span>}
            </p>
          </div>
        </div>
      </div>

      <div className="mt-4">
        {!activeRepoId ? (
          <div className="flex flex-col items-center gap-2.5 py-10 text-fg-5">
            <Cpu className="h-5 w-5" />
            <p className="text-xs">请先在左侧选择一个仓库以加载可用模型。</p>
          </div>
        ) : loading ? (
          <div className="flex flex-col items-center gap-2.5 py-10 text-fg-5">
            <Loader2 className="h-5 w-5 fs-spin" />
            <p className="text-xs">加载模型列表…</p>
          </div>
        ) : error ? (
          <div className="flex flex-col items-center gap-2.5 py-10 text-red-400">
            <AlertTriangle className="h-5 w-5" />
            <p className="max-w-xs text-center text-xs leading-relaxed">{error}</p>
          </div>
        ) : models.length === 0 ? (
          <div className="flex flex-col items-center gap-2.5 py-10 text-fg-5">
            <Cpu className="h-5 w-5" />
            <p className="text-xs">当前仓库没有可用模型。</p>
          </div>
        ) : (
          <>
            <div className="flex gap-1 overflow-x-auto rounded-lg border border-line bg-base p-1">
              {grouped.map((g) => {
                const isActive = g.provider === (activeProvider ?? grouped[0]?.provider)
                const count = g.models.filter((m) => pinnedIds.has(m.id)).length
                return (
                  <button
                    key={g.provider}
                    type="button"
                    onClick={() => {
                      setActiveProvider(g.provider)
                      setQuery("")
                    }}
                    className={clsx(
                      "flex shrink-0 items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors",
                      isActive ? "bg-surface text-fg shadow-sm" : "text-fg-4 hover:text-fg-3",
                    )}
                  >
                    {g.provider}
                    {count > 0 && (
                      <span className="rounded-full bg-blue-500/15 px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-blue-500">
                        {count}
                      </span>
                    )}
                  </button>
                )
              })}
            </div>

            <div className="mt-3 flex items-center gap-2 rounded-md border border-line bg-base px-3 py-1.5">
              <Search className="h-3.5 w-3.5 shrink-0 text-fg-5" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索模型…"
                className="min-w-0 flex-1 bg-transparent text-xs text-fg placeholder:text-fg-6 focus:outline-none"
              />
              {query && (
                <button type="button" onClick={() => setQuery("")} className="text-fg-5 hover:text-fg-3">
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>

            <div className="mt-3 rounded-lg border border-line bg-base">
              {visibleModels.length === 0 ? (
                <div className="px-3 py-6 text-center text-xs text-fg-5">无匹配模型</div>
              ) : (
                <div className="divide-y divide-line/40">
                  {visibleModels.map((m) => {
                    const checked = pinnedIds.has(m.id)
                    const ctx = fmtCtx(m.contextLimit)
                    const cost = fmtCost(m.cost)
                    return (
                      <label
                        key={m.id}
                        className={clsx(
                          "flex cursor-pointer items-center gap-3 px-3 py-2 transition-colors hover:bg-elevated/60",
                          checked && "bg-blue-500/5",
                        )}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => void toggleModel(m.id)}
                          className="h-3.5 w-3.5 shrink-0 cursor-pointer rounded border-line accent-blue-500"
                        />
                        <span className="min-w-0 flex-1 truncate font-mono text-xs text-fg">{m.name || m.id}</span>
                        <span className="flex shrink-0 items-center gap-2">
                          {ctx && <span className="rounded bg-surface px-1.5 py-0.5 text-[10px] text-fg-5">{ctx}</span>}
                          {cost && <span className="text-[10px] text-fg-6">{cost}</span>}
                        </span>
                      </label>
                    )
                  })}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </section>
  )
}

function ServerSection() {
  const [url, setUrl] = useState(getServerUrl)
  const [testing, setTesting] = useState(false)
  const [result, setResult] = useState<"ok" | "fail" | null>(null)
  const [saved, setSaved] = useState(getServerUrl)

  const dirty = url !== saved

  const testConnection = async () => {
    const target = url.replace(/\/+$/, "")
    if (!target) return
    setTesting(true)
    setResult(null)
    try {
      const res = await fetch(`${target}/api/health`, { signal: AbortSignal.timeout(5_000) })
      setResult(res.ok ? "ok" : "fail")
    } catch {
      setResult("fail")
    }
    setTesting(false)
  }

  const handleSave = () => {
    const normalized = url.replace(/\/+$/, "")
    setServerUrl(normalized)
    setSaved(normalized)
    setUrl(normalized)
  }

  return (
    <section className="fs-card rounded-xl p-5">
      <div className="flex min-w-0 items-center gap-2.5">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-blue-500/10 text-blue-500">
          <Wifi className="h-4 w-4" />
        </div>
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-fg">服务器连接</h2>
          <p className="mt-0.5 text-xs text-fg-4">配置远程 Fourth Spark Server 地址。</p>
        </div>
      </div>

      <div className="mt-4 space-y-3">
        <label className="block">
          <span className="text-xs font-medium text-fg-3">服务器地址</span>
          <input
            type="url"
            value={url}
            onChange={(e) => {
              setUrl(e.target.value)
              setResult(null)
            }}
            placeholder="http://192.168.1.100:3000"
            className="mt-1 w-full rounded-md border border-line bg-base px-3 py-2 font-mono text-sm text-fg placeholder:text-fg-6 focus:border-blue-500 focus:outline-none"
          />
        </label>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void testConnection()}
            disabled={testing || !url.trim()}
            className="flex items-center gap-1.5 rounded-md border border-line px-3 py-1.5 text-xs font-medium text-fg-3 transition-colors hover:bg-elevated disabled:opacity-40"
          >
            {testing ? <Loader2 className="h-3.5 w-3.5 fs-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
            测试连接
          </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={!dirty}
            className="flex items-center gap-1.5 rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-blue-500 disabled:opacity-40"
          >
            <Save className="h-3.5 w-3.5" />
            保存
          </button>
          {result === "ok" && (
            <span className="inline-flex items-center gap-1 text-xs font-medium text-green-500">
              <Check className="h-3.5 w-3.5" /> 连接成功
            </span>
          )}
          {result === "fail" && (
            <span className="inline-flex items-center gap-1 text-xs font-medium text-red-400">
              <AlertTriangle className="h-3.5 w-3.5" /> 连接失败
            </span>
          )}
        </div>
      </div>

      <p className="mt-4 text-[11px] text-fg-5">保存后需重新打开 App 生效。确保手机与开发机在同一局域网。</p>
    </section>
  )
}

type AccountMode = "local" | "cloud"

function AccountSection() {
  const [mode, setMode] = useState<AccountMode>("local")
  const [isWorker, setIsWorker] = useState(false)
  const [loaded, setLoaded] = useState(false)

  useEffect(() => {
    api
      .getCloudStatus()
      .then((s) => {
        const worker = s.mode === "worker"
        setIsWorker(worker)
        setMode(worker ? "cloud" : "local")
      })
      .catch(() => {})
      .finally(() => setLoaded(true))
  }, [])

  const handleStatusChange = useCallback((s: api.CloudStatus) => {
    const worker = s.mode === "worker"
    setIsWorker(worker)
    if (worker) setMode("cloud")
  }, [])

  return (
    <div className="space-y-4">
      <div className="flex gap-1 rounded-lg border border-line bg-base p-1">
        <button
          type="button"
          onClick={() => {
            if (!isWorker) setMode("local")
          }}
          disabled={isWorker}
          className={clsx(
            "flex flex-1 items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors",
            mode === "local" ? "bg-surface text-fg shadow-sm" : "text-fg-4 hover:text-fg-3",
            isWorker && mode !== "local" && "cursor-not-allowed opacity-40",
          )}
          title={isWorker ? "需先断开账号池连接" : undefined}
        >
          <Zap className="h-3.5 w-3.5" />
          本地模式
        </button>
        <button
          type="button"
          onClick={() => setMode("cloud")}
          className={clsx(
            "flex flex-1 items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors",
            mode === "cloud" ? "bg-surface text-fg shadow-sm" : "text-fg-4 hover:text-fg-3",
          )}
        >
          <Cloud className="h-3.5 w-3.5" />
          账号池
        </button>
      </div>
      {loaded && mode === "local" && <UsageSection />}
      {loaded && mode === "cloud" && <CloudPoolSection onStatusChange={handleStatusChange} />}
      {loaded && <AntigravityUsageSection localOnly={isWorker} />}
      {loaded && <CodexUsageSection localOnly={isWorker} />}
      {loaded && <OpencodeGoSection localOnly={isWorker} />}
      {loaded && <OpenAiSection localOnly={isWorker} />}
    </div>
  )
}

function AccountSwitchModal({ onClose, onSwitched }: { onClose: () => void; onSwitched: () => void }) {
  const [accounts, setAccounts] = useState<api.AccountUsage[]>([])
  const [loading, setLoading] = useState(true)
  const [switching, setSwitching] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    api
      .fetchUsage()
      .then((r) => setAccounts(r.accounts))
      .catch(() => {})
      .finally(() => setLoading(false))
  }, [])

  const handleSwitch = async (id: string) => {
    setSwitching(id)
    setError(null)
    try {
      await api.switchUsageAccount(id)
      onSwitched()
      onClose()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setError(msg || "切换失败")
      setSwitching(null)
    }
  }

  const fiveHour = (a: api.AccountUsage) => a.usage?.five_hour
  const sevenDay = (a: api.AccountUsage) => a.usage?.seven_day

  return (
    <div
      className="fs-backdrop fixed inset-0 z-50 flex items-end justify-center bg-black/50 p-0 backdrop-blur-sm sm:items-center sm:p-4"
      onClick={onClose}
    >
      <div
        className="flex max-h-[85vh] w-full flex-col rounded-t-2xl border border-line bg-surface p-4 shadow-2xl sm:mx-4 sm:max-w-lg sm:rounded-xl sm:p-5"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 items-center justify-between">
          <h2 className="text-sm font-semibold text-fg">切换账号</h2>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1 text-fg-4 transition-colors hover:bg-elevated hover:text-fg-3"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {loading ? (
          <div className="flex items-center justify-center py-10">
            <Loader2 className="h-5 w-5 fs-spin text-fg-4" />
          </div>
        ) : accounts.length === 0 ? (
          <p className="py-10 text-center text-xs text-fg-4">暂无可用账号</p>
        ) : (
          <div className="mt-3 min-h-0 flex-1 space-y-1.5 overflow-y-auto pb-[var(--safe-bottom)]">
            {accounts.map((a) => (
              <button
                key={a.id}
                type="button"
                disabled={switching !== null}
                onClick={() => {
                  if (!a.active) void handleSwitch(a.id)
                }}
                className={clsx(
                  "flex w-full items-center gap-2 rounded-lg border px-3 py-2.5 text-left transition-colors sm:gap-3",
                  a.active ? "border-blue-500/40 bg-blue-500/5" : "border-line hover:bg-elevated",
                  switching === a.id && "opacity-60",
                )}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-xs font-medium text-fg">{a.label}</span>
                    {a.active && (
                      <span className="rounded bg-blue-500/15 px-1.5 py-0.5 text-[9px] font-semibold text-blue-500">
                        当前
                      </span>
                    )}
                    {switching === a.id && <Loader2 className="h-3 w-3 fs-spin text-blue-500" />}
                  </div>
                </div>
                <div className="flex shrink-0 gap-2 text-right sm:gap-4">
                  <div className="w-14 sm:w-20">
                    <div className="text-[10px] text-fg-5">5h</div>
                    {fiveHour(a) ? (
                      <>
                        <div
                          className={clsx(
                            "text-xs font-medium",
                            (fiveHour(a)?.utilization ?? 0) > 80 ? "text-red-400" : "text-fg-3",
                          )}
                        >
                          {Math.round(fiveHour(a)?.utilization ?? 0)}%
                        </div>
                        <div className="hidden text-[9px] text-fg-5 sm:block">
                          {fiveHour(a)?.resets_at ? formatReset(fiveHour(a)?.resets_at) : ""}
                        </div>
                      </>
                    ) : (
                      <div className="text-[10px] text-fg-5">—</div>
                    )}
                  </div>
                  <div className="w-14 sm:w-20">
                    <div className="text-[10px] text-fg-5">7d</div>
                    {sevenDay(a) ? (
                      <>
                        <div
                          className={clsx(
                            "text-xs font-medium",
                            (sevenDay(a)?.utilization ?? 0) > 80 ? "text-red-400" : "text-fg-3",
                          )}
                        >
                          {Math.round(sevenDay(a)?.utilization ?? 0)}%
                        </div>
                        <div className="hidden text-[9px] text-fg-5 sm:block">
                          {sevenDay(a)?.resets_at ? formatReset(sevenDay(a)?.resets_at) : ""}
                        </div>
                      </>
                    ) : (
                      <div className="text-[10px] text-fg-5">—</div>
                    )}
                  </div>
                </div>
              </button>
            ))}
          </div>
        )}

        {error && (
          <div className="mt-3 flex shrink-0 items-center gap-1.5 rounded-md border border-red-400/30 bg-red-400/5 px-3 py-2">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-red-400" />
            <span className="text-xs text-red-400">{error}</span>
          </div>
        )}
      </div>
    </div>
  )
}

function CloudPoolSection({ onStatusChange }: { onStatusChange?: (s: api.CloudStatus) => void }) {
  const [url, setUrl] = useState("")
  const [workerId, setWorkerId] = useState("")
  const [savedUrl, setSavedUrl] = useState("")
  const [savedWorkerId, setSavedWorkerId] = useState("")
  const [testing, setTesting] = useState(false)
  const [result, setResult] = useState<"ok" | "fail" | null>(null)
  const [saving, setSaving] = useState(false)
  const [status, setStatus] = useState<api.CloudStatus | null>(null)
  const [showSwitchModal, setShowSwitchModal] = useState(false)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      const [settings, cloudStatus] = await Promise.all([
        api.getSettings().catch(() => ({}) as Record<string, string>),
        api.getCloudStatus().catch(() => null),
      ])
      if (cancelled) return
      const masterUrl = settings.cloud_master_url ?? ""
      const cwid = settings.cloud_worker_id || cloudStatus?.defaultWorkerId || ""
      setUrl(masterUrl)
      setSavedUrl(masterUrl)
      setWorkerId(cwid)
      setSavedWorkerId(settings.cloud_worker_id ?? "")
      setStatus(cloudStatus)
    })()
    return () => {
      cancelled = true
    }
  }, [])

  const mode = status?.mode ?? (savedUrl ? "worker" : "local")
  const isWorker = mode === "worker"
  const needsReload = !isWorker && !!url.trim() && !!workerId.trim()
  const dirty = url !== savedUrl || workerId !== savedWorkerId || needsReload

  const testConnection = async () => {
    const target = url.replace(/\/+$/, "")
    if (!target) return
    setTesting(true)
    setResult(null)
    const ok = await api.testMasterConnection(target)
    setResult(ok ? "ok" : "fail")
    setTesting(false)
  }

  const handleSave = async () => {
    const normalized = url.replace(/\/+$/, "")
    const trimmedId = workerId.trim()
    setSaving(true)
    try {
      await api.updateSetting("cloud_master_url", normalized)
      await api.updateSetting("cloud_worker_id", trimmedId)
      setSavedUrl(normalized)
      setSavedWorkerId(trimmedId)
      setUrl(normalized)
      setWorkerId(trimmedId)
      const fresh = await api.reloadCloudPool().catch(() => null)
      if (fresh) {
        setStatus(fresh)
        onStatusChange?.(fresh)
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <section className="fs-card rounded-xl p-5">
      <div className="flex min-w-0 items-center gap-2.5">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-blue-500/10 text-blue-500">
          <Cloud className="h-4 w-4" />
        </div>
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-fg">账号池配置</h2>
          <p className="mt-0.5 text-xs text-fg-4">连接 claude-accounts-pool Master，共享多账号池。</p>
        </div>
      </div>

      <div className="mt-4 space-y-2">
        <div className="flex items-center gap-2 rounded-lg border border-line bg-base px-3 py-2">
          <span
            className={clsx(
              "h-2 w-2 shrink-0 rounded-full",
              isWorker ? "bg-blue-500 shadow-sm shadow-blue-500/60" : "bg-green-500 shadow-sm shadow-green-500/60",
            )}
          />
          <span className="text-xs font-medium text-fg-3">{isWorker ? "Worker 模式" : "本地模式"}</span>
          {isWorker && status?.workerId && (
            <span className="rounded bg-elevated px-1.5 py-0.5 font-mono text-[10px] text-fg-4">{status.workerId}</span>
          )}
          {isWorker && status?.connected != null && (
            <span
              className={clsx("ml-auto text-[10px] font-medium", status.connected ? "text-green-500" : "text-red-400")}
            >
              {status.connected ? "已连接" : "未连接"}
            </span>
          )}
        </div>
        {isWorker && status?.heldAccount && (
          <div className="flex items-center gap-2 rounded-lg border border-line bg-base px-3 py-2">
            <User className="h-3.5 w-3.5 shrink-0 text-blue-500" />
            <span className="text-xs text-fg-4">当前账号</span>
            <span className="min-w-0 truncate text-xs font-medium text-fg">{status.heldAccount.label}</span>
            <button
              type="button"
              onClick={() => setShowSwitchModal(true)}
              className="ml-auto rounded-md border border-line px-2 py-0.5 text-[10px] font-medium text-fg-4 transition-colors hover:bg-elevated hover:text-fg-3"
            >
              切换账号
            </button>
          </div>
        )}
      </div>

      <div className="mt-4 space-y-3">
        <label className="block">
          <span className="text-xs font-medium text-fg-3">Master URL</span>
          <input
            type="url"
            value={url}
            onChange={(e) => {
              setUrl(e.target.value)
              setResult(null)
            }}
            placeholder="http://100.64.0.36:8787"
            className="mt-1 w-full rounded-md border border-line bg-base px-3 py-2 font-mono text-sm text-fg placeholder:text-fg-6 focus:border-blue-500 focus:outline-none"
          />
        </label>

        <label className="block">
          <span className="text-xs font-medium text-fg-3">Worker ID</span>
          <input
            type="text"
            value={workerId}
            onChange={(e) => setWorkerId(e.target.value)}
            placeholder="fourth-spark-1"
            className="mt-1 w-full rounded-md border border-line bg-base px-3 py-2 font-mono text-sm text-fg placeholder:text-fg-6 focus:border-blue-500 focus:outline-none"
          />
          <span className="mt-1 block text-[11px] text-fg-5">
            此 Worker 在账号池中的唯一标识，建议用小写字母、数字和连字符。
          </span>
        </label>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void testConnection()}
            disabled={testing || !url.trim()}
            className="flex items-center gap-1.5 rounded-md border border-line px-3 py-1.5 text-xs font-medium text-fg-3 transition-colors hover:bg-elevated disabled:opacity-40"
          >
            {testing ? <Loader2 className="h-3.5 w-3.5 fs-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
            测试连接
          </button>
          <button
            type="button"
            onClick={() => void handleSave()}
            disabled={!dirty || saving}
            className="flex items-center gap-1.5 rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-blue-500 disabled:opacity-40"
          >
            <Save className="h-3.5 w-3.5" />
            {saving ? "保存中…" : "保存"}
          </button>
          {result === "ok" && (
            <span className="inline-flex items-center gap-1 text-xs font-medium text-green-500">
              <Check className="h-3.5 w-3.5" /> 连接成功
            </span>
          )}
          {result === "fail" && (
            <span className="inline-flex items-center gap-1 text-xs font-medium text-red-400">
              <AlertTriangle className="h-3.5 w-3.5" /> 连接失败
            </span>
          )}
        </div>
      </div>

      <p className="mt-4 text-[11px] text-fg-5">清空 Master URL 可切回本地模式。</p>

      {showSwitchModal && (
        <AccountSwitchModal
          onClose={() => setShowSwitchModal(false)}
          onSwitched={async () => {
            const fresh = await api.getCloudStatus().catch(() => null)
            if (fresh) {
              setStatus(fresh)
              onStatusChange?.(fresh)
            }
          }}
        />
      )}
    </section>
  )
}

interface QuickInput {
  label: string
  text: string
  autoSend?: boolean
}

function QuickInputSection() {
  const [items, setItems] = useState<QuickInput[]>([])
  const [saving, setSaving] = useState(false)
  const [loaded, setLoaded] = useState(false)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const settings = await api.getSettings()
        if (cancelled) return
        const raw = settings.quick_inputs
        if (raw) {
          try {
            setItems(JSON.parse(raw))
          } catch {
            /* ignore bad JSON */
          }
        }
      } catch {
        /* ignore */
      }
      if (!cancelled) setLoaded(true)
    })()
    return () => {
      cancelled = true
    }
  }, [])

  const handleSave = async () => {
    setSaving(true)
    try {
      const valid = items.filter((i) => i.label.trim() && i.text.trim())
      await api.updateSetting("quick_inputs", JSON.stringify(valid))
      setItems(valid)
    } finally {
      setSaving(false)
    }
  }

  const addItem = () => {
    setItems([...items, { label: "", text: "", autoSend: true }])
  }

  const updateItem = (index: number, updates: Partial<QuickInput>) => {
    setItems(items.map((item, i) => (i === index ? { ...item, ...updates } : item)))
  }

  const removeItem = (index: number) => {
    setItems(items.filter((_, i) => i !== index))
  }

  const moveItem = (index: number, direction: -1 | 1) => {
    const target = index + direction
    if (target < 0 || target >= items.length) return
    const next = [...items]
    ;[next[index], next[target]] = [next[target], next[index]]
    setItems(next)
  }

  if (!loaded) return null

  return (
    <section className="fs-card rounded-xl p-5">
      <div className="flex min-w-0 items-center gap-2.5">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-emerald-500/10 text-emerald-500">
          <Keyboard className="h-4 w-4" />
        </div>
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-fg">快捷输入</h2>
          <p className="mt-0.5 text-xs text-fg-4">配置常用的快捷输入按钮，显示在对话输入框上方。</p>
        </div>
      </div>

      <div className="mt-4 space-y-2">
        {items.map((item, i) => (
          <div key={i} className="flex items-center gap-2 rounded-lg border border-line bg-base px-3 py-2">
            <div className="flex shrink-0 flex-col gap-0.5">
              <button
                type="button"
                onClick={() => moveItem(i, -1)}
                disabled={i === 0}
                className="text-fg-5 hover:text-fg-3 disabled:opacity-20"
              >
                <ChevronUp className="h-3 w-3" />
              </button>
              <button
                type="button"
                onClick={() => moveItem(i, 1)}
                disabled={i === items.length - 1}
                className="text-fg-5 hover:text-fg-3 disabled:opacity-20"
              >
                <ChevronDown className="h-3 w-3" />
              </button>
            </div>
            <input
              type="text"
              value={item.label}
              onChange={(e) => updateItem(i, { label: e.target.value })}
              placeholder="按钮文字"
              className="w-20 min-w-0 rounded border border-line bg-surface px-2 py-1 text-xs text-fg placeholder:text-fg-6 focus:border-blue-500 focus:outline-none"
            />
            <input
              type="text"
              value={item.text}
              onChange={(e) => updateItem(i, { text: e.target.value })}
              placeholder="发送内容"
              className="min-w-0 flex-1 rounded border border-line bg-surface px-2 py-1 text-xs text-fg placeholder:text-fg-6 focus:border-blue-500 focus:outline-none"
            />
            <label className="flex shrink-0 items-center gap-1 text-[11px] text-fg-4">
              <input
                type="checkbox"
                checked={item.autoSend ?? false}
                onChange={(e) => updateItem(i, { autoSend: e.target.checked })}
                className="h-3.5 w-3.5 rounded border-line"
              />
              直接发送
            </label>
            <button
              type="button"
              onClick={() => removeItem(i)}
              className="shrink-0 text-fg-5 transition-colors hover:text-red-400"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </div>
        ))}
      </div>

      <div className="mt-3 flex items-center gap-2">
        <button
          type="button"
          onClick={addItem}
          className="flex items-center gap-1.5 rounded-md border border-line px-3 py-1.5 text-xs font-medium text-fg-3 transition-colors hover:bg-elevated"
        >
          <Plus className="h-3.5 w-3.5" />
          添加
        </button>
        <button
          type="button"
          onClick={() => void handleSave()}
          disabled={saving}
          className="flex items-center gap-1.5 rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-blue-500 disabled:opacity-40"
        >
          <Save className="h-3.5 w-3.5" />
          {saving ? "保存中…" : "保存"}
        </button>
      </div>

      <p className="mt-3 text-[11px] text-fg-5">「直接发送」开启后，点击按钮将直接发送消息；关闭则填入输入框供编辑。</p>
    </section>
  )
}

function DiagnosticsSection() {
  const handleDownload = useCallback(() => {
    const data = freezeMonitor.exportData()
    const blob = new Blob([data], { type: "application/json" })
    const url = URL.createObjectURL(blob)
    const a = document.createElement("a")
    a.href = url
    a.download = `diagnostics-${new Date().toISOString().slice(0, 19).replace(/:/g, "-")}.json`
    a.click()
    URL.revokeObjectURL(url)
  }, [])

  return (
    <SectionCard
      title="性能与诊断数据"
      description="记录运行期间的 SSE 频率、消息更新与内存指标，便于排查卡顿问题。"
      icon={<Activity className="h-4 w-4" />}
      iconTone="accent"
    >
      <p className="text-xs leading-relaxed text-fg-3">
        页面运行期间持续记录性能指标（SSE
        频率、消息更新频率、内存占用等）。遇到卡顿时点击下方按钮下载诊断文件，发给开发者排查。
      </p>
      <Button variant="primary" size="md" onClick={handleDownload} className="mt-4">
        <Activity className="h-3.5 w-3.5" />
        下载诊断数据
      </Button>
    </SectionCard>
  )
}

export function SettingsPage() {
  const [searchParams, setSearchParams] = useSearchParams()
  const tabs = useMemo(() => (isNativePlatform() || getServerUrl() ? [...BASE_TABS, SERVER_TAB] : BASE_TABS), [])
  const rawTab = searchParams.get("tab") as Tab | null
  const [tab, setTabState] = useState<Tab>(() => (rawTab && tabs.some((t) => t.id === rawTab) ? rawTab : "usage"))

  useEffect(() => {
    if (rawTab && tabs.some((t) => t.id === rawTab) && rawTab !== tab) {
      setTabState(rawTab)
    }
  }, [rawTab, tabs, tab])

  const setTab = useCallback(
    (next: Tab) => {
      setTabState(next)
      setSearchParams(
        (prev) => {
          const p = new URLSearchParams(prev)
          p.set("tab", next)
          return p
        },
        { replace: true },
      )
    },
    [setSearchParams],
  )

  return (
    <div className="flex-1 overflow-y-auto p-4 md:p-6">
      <div className="mx-auto max-w-4xl space-y-5">
        <PageHeader
          icon={<Settings className="h-4 w-4" />}
          title="系统设置"
          description="管理账号池、模型偏好、Git 源站与全局运行参数"
        />

        <div className="flex gap-1 overflow-x-auto rounded-xl border border-line/80 bg-elevated/65 p-1 scrollbar-none">
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id)}
              className={clsx(
                "flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg px-3 py-1.5 text-xs font-medium transition-all duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
                tab === t.id
                  ? "bg-base text-fg shadow-xs ring-1 ring-line/60"
                  : "text-fg-4 hover:bg-base/40 hover:text-fg-2",
              )}
            >
              <t.icon className={clsx("h-3.5 w-3.5", tab === t.id && "text-accent")} />
              {t.label}
            </button>
          ))}
        </div>

        <div>
          {tab === "repos" && <RepoListContent embedded />}
          {tab === "peers" && <PeersSettingsSection />}
          {tab === "usage" && <AccountSection />}
          {tab === "git" && <GitHostSection />}
          {tab === "models" && <ModelManagementSection />}
          {tab === "agents" && <AgentsMdSection />}
          {tab === "general" && (
            <div className="space-y-4">
              <AntigravityBlacklistSection />
              <QuickInputSection />
              <SpeechSettingsSection />
            </div>
          )}
          {tab === "server" && <ServerSection />}
          {tab === "diagnostics" && <DiagnosticsSection />}
        </div>
      </div>
    </div>
  )
}
