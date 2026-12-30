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
  Cpu,
  Eye,
  EyeOff,
  FileText,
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
  Terminal,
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
import { RuntimesSettingsSection } from "../components/RuntimesSettingsSection"
import { SpeechSettingsSection } from "../components/SpeechSettingsSection"
import { ActiveIndicator, Button, IconButton, PageHeader, SectionCard, type TileTone } from "../components/ui"
import type { AccountUsage, GitHost, ModelInfo, UsageResult, UsageWindow } from "../lib/api-client"
import * as api from "../lib/api-client"
import { getServerUrl, isNativePlatform, setServerUrl } from "../lib/config"
import { freezeMonitor } from "../lib/freeze-monitor"
import { useRepoStore } from "../stores/repo-store"
import { RepoListContent } from "./ReposPage"

type Tab = "repos" | "runtimes" | "peers" | "usage" | "git" | "models" | "agents" | "general" | "server" | "diagnostics"

type TabGroupId = "workspace" | "accounts" | "system"

interface SettingsTabDef {
  id: Tab
  label: string
  icon: typeof Zap
  group: TabGroupId
}

const TAB_GROUPS: Array<{ id: TabGroupId; label: string }> = [
  { id: "workspace", label: "工作环境" },
  { id: "accounts", label: "账号与模型" },
  { id: "system", label: "偏好与系统" },
]

const BASE_TABS: SettingsTabDef[] = [
  { id: "repos", label: "仓库", icon: Box, group: "workspace" },
  { id: "runtimes", label: "执行引擎", icon: Terminal, group: "workspace" },
  { id: "peers", label: "设备互联", icon: Network, group: "workspace" },
  { id: "usage", label: "账号与额度", icon: Zap, group: "accounts" },
  { id: "models", label: "常用模型", icon: Cpu, group: "accounts" },
  { id: "git", label: "Git 源站", icon: GitBranch, group: "accounts" },
  { id: "agents", label: "AGENTS.md", icon: FileText, group: "accounts" },
  { id: "general", label: "通用偏好", icon: Keyboard, group: "system" },
  { id: "diagnostics", label: "性能诊断", icon: Activity, group: "system" },
]

const SERVER_TAB: SettingsTabDef = {
  id: "server",
  label: "服务器",
  icon: Wifi,
  group: "system",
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
  iconTone = "accent",
  addLabel,
  emptyText,
  usageUnavailable = false,
  renderLoginModal,
}: {
  provider: string
  title: string
  description: ReactNode
  icon: typeof Sparkles
  iconTone?: TileTone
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
    <SectionCard
      title={title}
      description={description}
      icon={<Icon className="h-4 w-4" />}
      iconTone={iconTone}
      actions={
        <IconButton size="sm" onClick={load} disabled={loading} aria-label={`刷新 ${title}`} title={`刷新 ${title}`}>
          <RefreshCw className={clsx("h-3.5 w-3.5", loading && "animate-spin")} />
        </IconButton>
      }
    >
      <div className="space-y-2.5">
        {loading && !data ? (
          <div className="flex flex-col items-center gap-2.5 py-8 text-fg-4">
            <Loader2 className="h-5 w-5 animate-spin" />
            <p className="text-xs">加载中…</p>
          </div>
        ) : error && !data ? (
          <div className="flex flex-col items-center gap-2.5 py-8 text-red-400">
            <div className="flex h-10 w-10 items-center justify-center rounded-full bg-red-500/10">
              <AlertTriangle className="h-5 w-5" />
            </div>
            <p className="max-w-xs text-center text-xs leading-relaxed">{error}</p>
          </div>
        ) : data && data.accounts.length === 0 ? (
          <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-line py-8 text-fg-5">
            <div className="flex h-9 w-9 items-center justify-center rounded-full bg-elevated text-fg-4">
              <Users className="h-4 w-4" />
            </div>
            <p className="max-w-xs text-center text-xs leading-relaxed text-fg-4">{emptyText}</p>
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
          className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-dashed border-line py-2.5 text-xs font-medium text-fg-4 transition-colors hover:border-line-hard hover:bg-elevated/40 hover:text-fg-2"
        >
          <Plus className="h-3.5 w-3.5" /> {addLabel}
        </button>
      </div>
      {error && data && (
        <div className="mt-3 flex items-start gap-2 rounded-lg border border-red-500/25 bg-red-500/8 px-3 py-2 text-xs text-danger">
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
    </SectionCard>
  )
}

function OpencodeGoSection() {
  return (
    <ProviderAccountSection
      provider={OPENCODE_GO_PROVIDER}
      title="OpenCode Go"
      icon={Sparkles}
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

function OpenAiSection() {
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
      iconTone="purple"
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
        className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-dashed border-line py-2.5 text-xs font-medium text-fg-4 transition-colors hover:border-line-hard hover:bg-elevated/40 hover:text-fg-2"
      >
        <Plus className="h-3.5 w-3.5" /> 添加 Git 源站
      </button>
    )
  }

  return (
    <div className="space-y-3 rounded-xl border border-line bg-base p-4">
      <div className="flex gap-3">
        <label className="flex-1">
          <span className="text-xs font-medium text-fg-3">名称</span>
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="公司 Gitea"
            className="fs-input mt-1 h-9 w-full px-3 text-xs placeholder:text-fg-5"
          />
        </label>
        <label className="w-28">
          <span className="text-xs font-medium text-fg-3">平台</span>
          <select
            value={platform}
            onChange={(e) => setPlatform(e.target.value)}
            className="fs-input mt-1 h-9 w-full px-2.5 text-xs"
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
          className="fs-input mt-1 h-9 w-full px-3 font-mono text-xs placeholder:text-fg-5"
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
            className="fs-input h-9 w-full px-3 pr-9 font-mono text-xs placeholder:text-fg-5"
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
        <Button variant="ghost" size="sm" onClick={reset}>
          取消
        </Button>
        <Button
          variant="primary"
          size="sm"
          onClick={() => void submit()}
          disabled={saving || !host.trim() || !name.trim() || !token.trim()}
        >
          <Save className="h-3.5 w-3.5" />
          {saving ? "保存中…" : "保存"}
        </Button>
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
    <SectionCard
      title={`全局 ${activeRuntime.fileName}`}
      description={activeRuntime.description}
      icon={<FileText className="h-4 w-4" />}
      iconTone="purple"
      actions={
        <Button variant="primary" size="sm" onClick={() => void handleSave()} disabled={saving || loading || !dirty}>
          <Save className="h-3.5 w-3.5" />
          {saving ? "保存中…" : "保存"}
        </Button>
      }
    >
      <div className="inline-flex flex-wrap gap-1 rounded-xl border border-line/80 bg-elevated/65 p-1">
        {GLOBAL_INSTRUCTION_RUNTIMES.map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => setRuntimeType(item.id)}
            className={clsx(
              "rounded-lg px-3 py-1 text-xs font-medium transition-all duration-150",
              runtimeType === item.id ? "bg-base text-fg shadow-xs ring-1 ring-line/60" : "text-fg-4 hover:text-fg-2",
            )}
          >
            {item.label}
          </button>
        ))}
      </div>

      {error && (
        <div className="mt-3 flex items-start gap-2 rounded-lg border border-red-500/25 bg-red-500/8 px-3 py-2 text-xs text-danger">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="min-w-0 break-words">{error}</span>
        </div>
      )}

      <div className="mt-4">
        {loading ? (
          <div className="flex flex-col items-center gap-2.5 py-10 text-fg-4">
            <Loader2 className="h-5 w-5 animate-spin" />
            <p className="text-xs">加载中…</p>
          </div>
        ) : (
          <textarea
            value={content}
            onChange={(e) => setContent(e.target.value)}
            spellCheck={false}
            className="fs-input h-96 w-full resize-y px-4 py-3 font-mono text-sm leading-relaxed placeholder:text-fg-5"
            placeholder={`# ${activeRuntime.fileName}\n\n在此编写全局 Agent 指令…`}
          />
        )}
      </div>

      <p className="mt-3 font-mono text-[11px] text-fg-5">文件路径：{activeRuntime.path}</p>
    </SectionCard>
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
    <SectionCard
      title="Git 源站管理"
      description="为不同的 Git 托管平台配置访问凭证，用于同步 Issues 与 PR。系统会根据仓库的 git URL 自动匹配对应的源站。"
      icon={<GitBranch className="h-4 w-4" />}
      iconTone="accent"
      actions={
        !loading && hosts.length > 0 ? (
          <span className="rounded-full border border-line bg-base px-2.5 py-0.5 font-mono text-[10px] tabular-nums text-fg-4">
            {hosts.length} 个源站
          </span>
        ) : undefined
      }
    >
      <div className="space-y-2.5">
        {loading ? (
          <div className="flex items-center justify-center gap-2 py-8 text-xs text-fg-4">
            <Loader2 className="h-4 w-4 animate-spin" />
            <span>加载中…</span>
          </div>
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
        Token 存储在数据库中。也可通过环境变量 <span className="font-mono text-fg-4">GITEA_TOKEN</span> 设置全局
        fallback。
      </p>
    </SectionCard>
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
    <SectionCard
      title="常用模型"
      description="勾选常用模型，在新建对话时快速选择。"
      icon={<Cpu className="h-4 w-4" />}
      iconTone="accent"
      actions={
        pinnedCount > 0 ? (
          <span className="rounded-full border border-blue-500/25 bg-blue-500/10 px-2.5 py-0.5 font-mono text-[10px] font-medium tabular-nums text-accent">
            已选 {pinnedCount} 个
          </span>
        ) : undefined
      }
    >
      <div>
        {!activeRepoId ? (
          <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-line py-10 text-fg-5">
            <Cpu className="h-5 w-5" />
            <p className="text-xs text-fg-4">请先在左侧选择一个仓库以加载可用模型。</p>
          </div>
        ) : loading ? (
          <div className="flex flex-col items-center gap-2.5 py-10 text-fg-4">
            <Loader2 className="h-5 w-5 animate-spin" />
            <p className="text-xs">加载模型列表…</p>
          </div>
        ) : error ? (
          <div className="flex flex-col items-center gap-2.5 py-10 text-danger">
            <AlertTriangle className="h-5 w-5" />
            <p className="max-w-xs text-center text-xs leading-relaxed">{error}</p>
          </div>
        ) : models.length === 0 ? (
          <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-line py-10 text-fg-5">
            <Cpu className="h-5 w-5" />
            <p className="text-xs text-fg-4">当前仓库没有可用模型。</p>
          </div>
        ) : (
          <>
            <div className="flex gap-1 overflow-x-auto rounded-xl border border-line/80 bg-elevated/65 p-1">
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
                      "flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-all duration-150",
                      isActive ? "bg-base text-fg shadow-xs ring-1 ring-line/60" : "text-fg-4 hover:text-fg-2",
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

            <div className="fs-input mt-3 flex items-center gap-2 px-3 py-1.5">
              <Search className="h-3.5 w-3.5 shrink-0 text-fg-5" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索模型…"
                className="min-w-0 flex-1 bg-transparent text-xs text-fg placeholder:text-fg-5 focus:outline-none"
              />
              {query && (
                <button type="button" onClick={() => setQuery("")} className="text-fg-5 hover:text-fg-3">
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>

            <div className="mt-3 overflow-hidden rounded-xl border border-line bg-base">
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
    </SectionCard>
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
    <SectionCard
      title="服务器连接"
      description="配置远程 Fourth Spark Server 地址。"
      icon={<Wifi className="h-4 w-4" />}
      iconTone="accent"
    >
      <div className="space-y-3">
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
            className="fs-input mt-1 h-9 w-full px-3 font-mono text-xs placeholder:text-fg-5"
          />
        </label>

        <div className="flex items-center gap-2">
          <Button variant="secondary" size="sm" onClick={() => void testConnection()} disabled={testing || !url.trim()}>
            {testing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
            测试连接
          </Button>
          <Button variant="primary" size="sm" onClick={handleSave} disabled={!dirty}>
            <Save className="h-3.5 w-3.5" />
            保存
          </Button>
          {result === "ok" && (
            <span className="inline-flex items-center gap-1 text-xs font-medium text-success">
              <Check className="h-3.5 w-3.5" /> 连接成功
            </span>
          )}
          {result === "fail" && (
            <span className="inline-flex items-center gap-1 text-xs font-medium text-danger">
              <AlertTriangle className="h-3.5 w-3.5" /> 连接失败
            </span>
          )}
        </div>
      </div>

      <p className="mt-4 text-[11px] text-fg-5">保存后需重新打开 App 生效。确保手机与开发机在同一局域网。</p>
    </SectionCard>
  )
}

function AccountSection() {
  return (
    <div className="space-y-4">
      <AntigravityUsageSection />
      <CodexUsageSection />
      <OpencodeGoSection />
      <OpenAiSection />
    </div>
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
    <SectionCard
      title="快捷输入"
      description="配置常用的快捷输入按钮，显示在对话输入框上方。"
      icon={<Keyboard className="h-4 w-4" />}
      iconTone="success"
      actions={
        items.length > 0 ? (
          <span className="rounded-full border border-line bg-base px-2.5 py-0.5 font-mono text-[10px] tabular-nums text-fg-4">
            {items.length} 项
          </span>
        ) : undefined
      }
    >
      <div className="space-y-2">
        {items.length === 0 ? (
          <p className="rounded-xl border border-dashed border-line px-3 py-5 text-center text-xs text-fg-4">
            尚未配置快捷输入，点击下方「添加」创建常用指令按钮。
          </p>
        ) : (
          items.map((item, i) => (
            <div key={i} className="flex items-center gap-2 rounded-xl border border-line bg-base px-3 py-2">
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
                className="fs-input h-7 w-24 min-w-0 px-2 text-xs placeholder:text-fg-5"
              />
              <input
                type="text"
                value={item.text}
                onChange={(e) => updateItem(i, { text: e.target.value })}
                placeholder="发送内容"
                className="fs-input h-7 min-w-0 flex-1 px-2 text-xs placeholder:text-fg-5"
              />
              <label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-[11px] text-fg-4">
                <input
                  type="checkbox"
                  checked={item.autoSend ?? false}
                  onChange={(e) => updateItem(i, { autoSend: e.target.checked })}
                  className="h-3.5 w-3.5 rounded border-line accent-blue-500"
                />
                直接发送
              </label>
              <IconButton
                variant="dangerGhost"
                size="xs"
                onClick={() => removeItem(i)}
                aria-label="删除快捷输入"
                title="删除"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </IconButton>
            </div>
          ))
        )}
      </div>

      <div className="mt-4 flex items-center justify-between gap-2 border-t border-line/70 pt-3">
        <Button variant="secondary" size="sm" onClick={addItem}>
          <Plus className="h-3.5 w-3.5" />
          添加
        </Button>
        <Button variant="primary" size="sm" onClick={() => void handleSave()} disabled={saving}>
          <Save className="h-3.5 w-3.5" />
          {saving ? "保存中…" : "保存"}
        </Button>
      </div>

      <p className="mt-3 text-[11px] text-fg-5">「直接发送」开启后，点击按钮将直接发送消息；关闭则填入输入框供编辑。</p>
    </SectionCard>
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
      <div className="mx-auto max-w-5xl space-y-5">
        <PageHeader
          icon={<Settings className="h-4 w-4" />}
          title="系统设置"
          description="管理执行引擎、多机互联、账号额度与全局偏好"
        />

        {/* Mobile horizontal pill strip */}
        <div className="flex gap-1 overflow-x-auto rounded-xl border border-line/80 bg-elevated/65 p-1 scrollbar-none md:hidden">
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

        {/* Desktop 2-column settings layout */}
        <div className="flex flex-col gap-5 md:flex-row md:items-start">
          <nav aria-label="系统设置分类" className="hidden w-52 shrink-0 md:sticky md:top-0 md:block">
            <div className="fs-card space-y-4 rounded-xl p-2.5">
              {TAB_GROUPS.map((group) => {
                const groupTabs = tabs.filter((t) => t.group === group.id)
                if (groupTabs.length === 0) return null
                return (
                  <div key={group.id}>
                    <div className="mb-1 px-2.5 text-[10px] font-semibold uppercase tracking-wider text-fg-5">
                      {group.label}
                    </div>
                    <ul className="space-y-0.5">
                      {groupTabs.map((t) => {
                        const active = tab === t.id
                        return (
                          <li key={t.id}>
                            <button
                              type="button"
                              aria-current={active ? "page" : undefined}
                              onClick={() => setTab(t.id)}
                              className={clsx(
                                "relative flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs transition-all duration-150",
                                active
                                  ? "bg-blue-500/10 font-semibold text-fg"
                                  : "font-medium text-fg-3 hover:bg-elevated/70 hover:text-fg",
                              )}
                            >
                              <ActiveIndicator active={active} />
                              <t.icon className={clsx("h-3.5 w-3.5 shrink-0", active ? "text-accent" : "text-fg-4")} />
                              <span className="truncate">{t.label}</span>
                            </button>
                          </li>
                        )
                      })}
                    </ul>
                  </div>
                )
              })}
            </div>
          </nav>

          <div className="min-w-0 flex-1">
            {tab === "repos" && <RepoListContent embedded />}
            {tab === "runtimes" && <RuntimesSettingsSection />}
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
    </div>
  )
}
