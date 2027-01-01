import clsx from "clsx"
import {
  AlertTriangle,
  Check,
  Copy,
  Eye,
  EyeOff,
  Laptop,
  Loader2,
  Monitor,
  Network,
  Plus,
  Power,
  RefreshCw,
  RotateCw,
  Save,
  ShieldCheck,
} from "lucide-react"
import { useEffect, useState } from "react"
import type { PeerInfo, PeerSyncScope, PeerSyncSummary } from "../lib/api-client"
import { usePeerStore } from "../stores/peer-store"
import { useToastStore } from "../stores/toast-store"
import { InlineConfirm } from "./InlineConfirm"
import { Button, SectionCard } from "./ui"

type SyncScopeToggleKey = Exclude<keyof PeerSyncScope, "commanderAssets">

const SYNC_ITEMS: Array<{ key: SyncScopeToggleKey; label: string; description: string }> = [
  {
    key: "customAgents",
    label: "自定义 Agent",
    description: "全局协作者定义（含指挥官本体）、模型选择、Prompt 与片段组合",
  },
  { key: "promptFragments", label: "Prompt 片段", description: "全局可复用提示词片段" },
  { key: "agentMemories", label: "Agent 记忆", description: "跨会话积累的经验、偏好与决策记忆" },
  { key: "agentsMd", label: "全局 AGENTS.md / CLAUDE.md", description: "各运行时的全局指令文件" },
  { key: "gitHosts", label: "Git 源站与凭证", description: "GitHub / Gitea / GitLab 地址与访问令牌" },
  { key: "settings", label: "通用配置与运维规则", description: "钉选模型、智能运维参数、命令黑名单等偏好" },
  {
    key: "commanderConfig",
    label: "指挥官配置",
    description: "指挥官路由策略、风险等级映射、治理红线与管辖仓库范围",
  },
  {
    key: "commanderProfiles",
    label: "指挥官仓库画像",
    description: "跨设备共享的仓库画像、人工备注与钉选字段",
  },
]

function formatSyncSummaryDetails(summary: PeerSyncSummary): string[] {
  const d = summary.details
  const parts: string[] = []
  if (d.commanderConfigs) parts.push(`指挥官配置 ${d.commanderConfigs}`)
  if (d.commanderRepoProfiles) parts.push(`仓库画像 ${d.commanderRepoProfiles}`)
  if (d.customAgents) parts.push(`Agent ${d.customAgents}`)
  if (d.promptFragments) parts.push(`Prompt 片段 ${d.promptFragments}`)
  if (d.agentMemories) parts.push(`记忆 ${d.agentMemories}`)
  if (d.gitHosts) parts.push(`Git 源站 ${d.gitHosts}`)
  if (d.settings) parts.push(`通用配置 ${d.settings}`)
  if (d.agentsMd) parts.push(`AGENTS.md ${d.agentsMd}`)
  if (d.tombstones) parts.push(`删除同步 ${d.tombstones}`)
  return parts
}

function extractErrorMessage(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : String(err ?? "")
  if (!raw) return fallback
  try {
    const parsed = JSON.parse(raw) as { error?: unknown }
    if (typeof parsed?.error === "string" && parsed.error.trim()) {
      return parsed.error.trim()
    }
  } catch {
    // plain text error message
  }
  return raw
}

function formatRelative(ts: number | null): string {
  if (!ts) return "从未"
  const diff = Math.max(0, Date.now() - ts)
  const sec = Math.floor(diff / 1000)
  if (sec < 10) return "刚刚"
  if (sec < 60) return `${sec} 秒前`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min} 分钟前`
  const hr = Math.floor(min / 60)
  if (hr < 24) return `${hr} 小时前`
  return new Date(ts).toLocaleDateString()
}

function statusMeta(peer: PeerInfo): { label: string; dot: string; badge: string } {
  if (!peer.enabled) {
    return { label: "已停用", dot: "bg-fg-5", badge: "bg-elevated text-fg-4" }
  }
  switch (peer.status) {
    case "online":
      return {
        label: peer.latencyMs != null ? `在线 · ${peer.latencyMs}ms` : "在线",
        dot: "bg-status-success-solid",
        badge: "bg-status-success-bg text-status-success-fg",
      }
    case "connecting":
      return {
        label: "连接中…",
        dot: "bg-status-warning-solid animate-pulse",
        badge: "bg-status-warning-bg text-status-warning-fg",
      }
    case "auth_error":
      return {
        label: "密钥不匹配",
        dot: "bg-status-error-solid",
        badge: "bg-status-error-bg text-status-error-fg",
      }
    default:
      return { label: "离线", dot: "bg-fg-5", badge: "bg-elevated text-fg-4" }
  }
}

export function PeersSettingsSection() {
  const self = usePeerStore((s) => s.self)
  const peers = usePeerStore((s) => s.peers)
  const syncing = usePeerStore((s) => s.syncing)
  const loadPeers = usePeerStore((s) => s.loadPeers)
  const updateSelf = usePeerStore((s) => s.updateSelf)
  const addPeer = usePeerStore((s) => s.addPeer)
  const updatePeer = usePeerStore((s) => s.updatePeer)
  const removePeer = usePeerStore((s) => s.removePeer)
  const pingPeer = usePeerStore((s) => s.pingPeer)
  const syncPeer = usePeerStore((s) => s.syncPeer)
  const syncAll = usePeerStore((s) => s.syncAll)
  const addToast = useToastStore((s) => s.addToast)

  const [peerName, setPeerName] = useState("")
  const [advertisedUrl, setAdvertisedUrl] = useState("")
  const [tagsInput, setTagsInput] = useState("")
  const [descriptionInput, setDescriptionInput] = useState("")
  const [showToken, setShowToken] = useState(false)
  const [copiedField, setCopiedField] = useState<string | null>(null)
  const [savingSelf, setSavingSelf] = useState(false)
  const [regenerating, setRegenerating] = useState(false)
  const [confirmRegen, setConfirmRegen] = useState(false)

  // Add peer form
  const [newUrl, setNewUrl] = useState("")
  const [newToken, setNewToken] = useState("")
  const [newName, setNewName] = useState("")
  const [adding, setAdding] = useState(false)
  const [addError, setAddError] = useState<string | null>(null)

  // Per-peer busy states
  const [busyPeerId, setBusyPeerId] = useState<string | null>(null)

  useEffect(() => {
    void loadPeers()
  }, [loadPeers])

  useEffect(() => {
    if (!self) return
    setPeerName(self.peerName)
    setAdvertisedUrl(self.advertisedUrl ?? self.detectedUrls[0] ?? "")
    setTagsInput((self.tags ?? []).join(", "))
    setDescriptionInput(self.description ?? "")
  }, [self])

  const copyValue = (key: string, text: string) => {
    void navigator.clipboard?.writeText(text)
    setCopiedField(key)
    setTimeout(() => setCopiedField((prev) => (prev === key ? null : prev)), 1800)
  }

  const handleSaveSelf = async () => {
    if (!peerName.trim()) {
      addToast("设备名称不能为空", "error")
      return
    }
    const parsedTags = tagsInput
      .split(/[,，\s]+/)
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean)
    setSavingSelf(true)
    try {
      await updateSelf({
        peerName: peerName.trim(),
        advertisedUrl: advertisedUrl.trim() || null,
        tags: [...new Set(parsedTags)],
        description: descriptionInput.trim(),
      })
      addToast("本机身份信息已保存", "success")
    } catch (err) {
      addToast(err instanceof Error ? err.message : "保存失败", "error")
    } finally {
      setSavingSelf(false)
    }
  }

  const toggleSuggestedTag = (tag: string) => {
    const current = tagsInput
      .split(/[,，\s]+/)
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean)
    const next = current.includes(tag) ? current.filter((t) => t !== tag) : [...current, tag]
    setTagsInput(next.join(", "))
  }

  const handleRegenerateToken = async () => {
    setRegenerating(true)
    try {
      await updateSelf({ regenerateToken: true })
      setConfirmRegen(false)
      addToast("已重新生成本机配对密钥（旧设备需更新密钥）", "warning")
    } catch (err) {
      addToast(err instanceof Error ? err.message : "重置密钥失败", "error")
    } finally {
      setRegenerating(false)
    }
  }

  const handleToggleSyncItem = async (key: SyncScopeToggleKey) => {
    if (!self) return
    const nextValue = !self.syncScope[key]
    try {
      await updateSelf({ syncScope: { [key]: nextValue } })
    } catch (err) {
      addToast(err instanceof Error ? err.message : "更新同步选项失败", "error")
    }
  }

  const handleAddPeer = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!newUrl.trim() || !newToken.trim()) {
      setAddError("请填写对端 Tailscale 地址与配对密钥")
      return
    }
    setAdding(true)
    setAddError(null)
    try {
      const created = await addPeer({
        url: newUrl.trim(),
        pairToken: newToken.trim(),
        name: newName.trim() || undefined,
      })
      setNewUrl("")
      setNewToken("")
      setNewName("")
      addToast(`已与 ${created.name} 建立双向互联，正在同步资产`, "success")
    } catch (err) {
      setAddError(extractErrorMessage(err, "连接失败"))
    } finally {
      setAdding(false)
    }
  }

  const handleSyncSingle = async (peer: PeerInfo, full = false) => {
    setBusyPeerId(peer.id)
    try {
      await syncPeer(peer.id, full)
      addToast(`已与 ${peer.name} 完成双向同步`, "success")
    } catch (err) {
      addToast(err instanceof Error ? err.message : "同步失败", "error")
    } finally {
      setBusyPeerId(null)
    }
  }

  const handlePingSingle = async (peer: PeerInfo) => {
    setBusyPeerId(peer.id)
    try {
      const online = await pingPeer(peer.id)
      addToast(online ? `${peer.name} 连接正常` : `${peer.name} 当前不可达`, online ? "success" : "warning")
    } finally {
      setBusyPeerId(null)
    }
  }

  const handleToggleEnabled = async (peer: PeerInfo) => {
    setBusyPeerId(peer.id)
    try {
      await updatePeer(peer.id, { enabled: !peer.enabled })
      addToast(peer.enabled ? `已停用 ${peer.name}` : `已启用 ${peer.name}`, "info")
    } catch (err) {
      addToast(err instanceof Error ? err.message : "操作失败", "error")
    } finally {
      setBusyPeerId(null)
    }
  }

  const handleDeletePeer = async (peer: PeerInfo) => {
    setBusyPeerId(peer.id)
    try {
      await removePeer(peer.id)
      addToast(`已移除设备 ${peer.name}`, "info")
    } catch (err) {
      addToast(err instanceof Error ? err.message : "移除失败", "error")
    } finally {
      setBusyPeerId(null)
    }
  }

  const handleSyncAll = async (full = false) => {
    try {
      const results = await syncAll(full)
      const ok = results.filter((r) => r.ok).length
      if (results.length === 0) {
        addToast("当前没有在线的互联设备", "info")
      } else if (ok === results.length) {
        addToast(`已与 ${ok} 台设备完成${full ? "全量" : ""}双向同步`, "success")
      } else {
        addToast(`同步完成 ${ok}/${results.length} 台，部分设备失败`, "warning")
      }
    } catch (err) {
      addToast(err instanceof Error ? err.message : "同步失败", "error")
    }
  }

  return (
    <div className="space-y-4">
      {/* 1. Local Device Identity & Pairing Info */}
      <SectionCard
        title="本机设备身份"
        description="将本机 Tailscale 地址与配对密钥填入另一台电脑的「添加对端设备」，即可建立对等双向互联"
        icon={<Laptop className="h-4 w-4" />}
        iconTone="accent"
      >
        {!self ? (
          <div className="flex items-center gap-2 py-4 text-xs text-fg-4">
            <Loader2 className="h-4 w-4 animate-spin" />
            正在读取本机设备身份…
          </div>
        ) : (
          <div className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block space-y-1">
                <span className="text-xs font-medium text-fg-3">设备显示名称</span>
                <input
                  type="text"
                  value={peerName}
                  onChange={(e) => setPeerName(e.target.value)}
                  placeholder="例如：MacBook-Pro / Office-Mac"
                  className="h-9 w-full rounded-lg border border-strong bg-base px-3 text-xs text-fg outline-none focus:border-focus"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-xs font-medium text-fg-3">本机内网地址（Tailscale URL）</span>
                <div className="flex gap-1.5">
                  <input
                    type="text"
                    value={advertisedUrl}
                    onChange={(e) => setAdvertisedUrl(e.target.value)}
                    placeholder="http://100.x.y.z:3000"
                    className="h-9 min-w-0 flex-1 rounded-lg border border-strong bg-base px-3 font-mono text-xs text-fg outline-none focus:border-focus"
                  />
                  {advertisedUrl && (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => copyValue("url", advertisedUrl)}
                      title="复制本机地址"
                    >
                      {copiedField === "url" ? (
                        <Check className="h-3.5 w-3.5 text-status-success-fg" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                    </Button>
                  )}
                </div>
              </label>
            </div>

            {self.detectedUrls.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] text-fg-4">检测到的地址：</span>
                {self.detectedUrls.map((u) => (
                  <button
                    key={u}
                    type="button"
                    onClick={() => setAdvertisedUrl(u)}
                    className={clsx(
                      "rounded-md border px-2 py-0.5 font-mono text-[11px] transition-colors",
                      advertisedUrl === u
                        ? "border-selected/50 bg-brand-tint text-selected"
                        : "border-line bg-base text-fg-3 hover:border-line-hard hover:text-fg",
                    )}
                  >
                    {u}
                  </button>
                ))}
              </div>
            )}

            <div className="rounded-xl border border-line bg-base/70 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <ShieldCheck className="h-4 w-4 text-status-success-fg" />
                  <span className="text-xs font-medium text-fg-2">本机配对密钥</span>
                  <span className="font-mono text-[10px] text-fg-5">ID: {self.peerId.slice(0, 8)}</span>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setShowToken((v) => !v)}
                    className="flex h-7 items-center gap-1 rounded-md border border-line bg-surface px-2 text-[11px] text-fg-3 hover:text-fg"
                  >
                    {showToken ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
                    {showToken ? "隐藏" : "显示"}
                  </button>
                  <button
                    type="button"
                    onClick={() => copyValue("token", self.pairToken)}
                    className="flex h-7 items-center gap-1 rounded-md border border-line bg-surface px-2 text-[11px] text-fg-3 hover:text-fg"
                  >
                    {copiedField === "token" ? (
                      <Check className="h-3 w-3 text-status-success-fg" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                    复制密钥
                  </button>
                  {confirmRegen ? (
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        disabled={regenerating}
                        onClick={() => void handleRegenerateToken()}
                        className="flex h-7 items-center gap-1 rounded-md border border-status-error-border/45 bg-status-error-bg px-2 text-[11px] font-medium text-status-error-fg hover:border-status-error-border/75 disabled:opacity-50"
                      >
                        确认重置
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmRegen(false)}
                        className="flex h-7 items-center rounded-md border border-line bg-surface px-2 text-[11px] text-fg-3 hover:text-fg"
                      >
                        取消
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmRegen(true)}
                      className="flex h-7 items-center gap-1 rounded-md border border-line bg-surface px-2 text-[11px] text-fg-3 hover:border-status-error-border/45 hover:text-status-error-fg"
                    >
                      重置密钥
                    </button>
                  )}
                </div>
              </div>
              <div className="mt-2 rounded-lg bg-surface px-3 py-2 font-mono text-xs text-fg-2 select-all">
                {showToken
                  ? self.pairToken
                  : `${self.pairToken.slice(0, 6)}••••••••••••••••••••${self.pairToken.slice(-4)}`}
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block space-y-1">
                <span className="text-xs font-medium text-fg-3">节点能力标签（供 AI 路由任务）</span>
                <input
                  type="text"
                  value={tagsInput}
                  onChange={(e) => setTagsInput(e.target.value)}
                  placeholder="逗号分隔，例如：gpu, docker, linux, ios-build"
                  className="h-9 w-full rounded-lg border border-strong bg-base px-3 font-mono text-xs text-fg outline-none focus:border-focus"
                />
                <div className="flex flex-wrap items-center gap-1 pt-0.5">
                  <span className="text-[10px] text-fg-5">常用：</span>
                  {["gpu", "docker", "macos", "linux", "ios-build", "high-mem", "prod-vpn"].map((tag) => {
                    const active = tagsInput
                      .split(/[,，\s]+/)
                      .map((t) => t.trim().toLowerCase())
                      .includes(tag)
                    return (
                      <button
                        key={tag}
                        type="button"
                        onClick={() => toggleSuggestedTag(tag)}
                        className={clsx(
                          "rounded border px-1.5 py-0.5 font-mono text-[10px] transition-colors",
                          active
                            ? "border-status-running-border/45 bg-status-running-bg text-status-running-fg"
                            : "border-line bg-base text-fg-4 hover:border-line-hard hover:text-fg",
                        )}
                      >
                        {tag}
                      </button>
                    )
                  })}
                </div>
              </label>

              <label className="block space-y-1">
                <span className="text-xs font-medium text-fg-3">节点角色说明（可选）</span>
                <input
                  type="text"
                  value={descriptionInput}
                  onChange={(e) => setDescriptionInput(e.target.value)}
                  placeholder="例如：公司主力机，可访问内网数据库与 GPU 集群"
                  className="h-9 w-full rounded-lg border border-strong bg-base px-3 text-xs text-fg outline-none focus:border-focus"
                />
                <p className="text-[10px] text-fg-5">
                  AI 拆解并分发跨设备任务时会读取此说明与标签，自动挑选最合适的执行节点。
                </p>
              </label>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-[11px] text-fg-4">
                <Laptop className="h-3.5 w-3.5" />
                <span>本机已就绪运行时：{self.runtimes.join(" · ") || "无"}</span>
              </div>
              <Button size="sm" onClick={() => void handleSaveSelf()} disabled={savingSelf}>
                {savingSelf ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
                保存本机配置
              </Button>
            </div>
          </div>
        )}
      </SectionCard>

      {/* 2. Add Peer Form */}
      <SectionCard
        title="添加对端设备"
        description="输入同一 Tailscale 内网中另一台 Vianes 设备的地址与配对密钥，握手后将自动双向建立连接"
        icon={<Plus className="h-4 w-4" />}
        iconTone="purple"
      >
        <form onSubmit={(e) => void handleAddPeer(e)} className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-3">
            <label className="block space-y-1">
              <span className="text-xs font-medium text-fg-3">对端地址 *</span>
              <input
                type="text"
                value={newUrl}
                onChange={(e) => setNewUrl(e.target.value)}
                placeholder="http://100.x.y.z:3000"
                className="h-9 w-full rounded-lg border border-strong bg-base px-3 font-mono text-xs text-fg outline-none focus:border-focus"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-xs font-medium text-fg-3">对端配对密钥 *</span>
              <input
                type="password"
                value={newToken}
                onChange={(e) => setNewToken(e.target.value)}
                placeholder="粘贴对端的配对密钥"
                className="h-9 w-full rounded-lg border border-strong bg-base px-3 font-mono text-xs text-fg outline-none focus:border-focus"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-xs font-medium text-fg-3">自定义备注名（可选）</span>
              <input
                type="text"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="留空则使用对端设备名"
                className="h-9 w-full rounded-lg border border-strong bg-base px-3 text-xs text-fg outline-none focus:border-focus"
              />
            </label>
          </div>

          {addError && (
            <div className="flex items-center gap-2 rounded-lg border border-status-error-border/40 bg-status-error-bg px-3 py-2 text-xs text-status-error-fg">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              <span>{addError}</span>
            </div>
          )}

          <div className="flex justify-end">
            <Button type="submit" size="sm" disabled={adding}>
              {adding ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
              配对并连接
            </Button>
          </div>
        </form>
      </SectionCard>

      {/* 3. Connected Peers List */}
      <SectionCard
        title={`已互联设备 (${peers.length})`}
        description="在线设备的仓库、会话、收件箱、看板与定时任务会自动聚合到你的所有入口界面"
        icon={<Network className="h-4 w-4" />}
        iconTone="purple"
        actions={
          peers.length > 0 ? (
            <div className="flex items-center gap-1.5">
              <Button variant="secondary" size="sm" disabled={syncing} onClick={() => void handleSyncAll(false)}>
                {syncing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
                增量同步全部
              </Button>
              <Button variant="ghost" size="sm" disabled={syncing} onClick={() => void handleSyncAll(true)}>
                全量对齐
              </Button>
            </div>
          ) : null
        }
      >
        {peers.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-line py-8 text-center">
            <Network className="mb-2 h-6 w-6 text-fg-5" />
            <p className="text-xs font-medium text-fg-3">尚未连接其他设备</p>
            <p className="mt-1 max-w-sm text-[11px] text-fg-4">
              在上方输入同一 Tailscale 内网里另一台电脑的地址和配对密钥，即可实现跨电脑提需求、远端执行以及 Agent
              记忆双向流动。
            </p>
          </div>
        ) : (
          <div className="space-y-2.5">
            {peers.map((peer) => {
              const meta = statusMeta(peer)
              const busy = busyPeerId === peer.id
              return (
                <div
                  key={peer.id}
                  className="rounded-xl border border-line bg-base/70 p-3.5 transition-colors hover:border-line-hard"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <Monitor className="h-4 w-4 shrink-0 text-status-running-fg" />
                        <span className="text-sm font-semibold text-fg">{peer.name}</span>
                        <span
                          className={clsx(
                            "inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[10px] font-medium",
                            meta.badge,
                          )}
                        >
                          <span className={clsx("h-1.5 w-1.5 rounded-full", meta.dot)} />
                          {meta.label}
                        </span>
                      </div>

                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-fg-4">
                        <span className="font-mono">{peer.url}</span>
                        {peer.status === "online" && (
                          <span>
                            {peer.repoCount} 个仓库 · {peer.runningCount} 个运行中
                          </span>
                        )}
                        <span>上次同步：{formatRelative(peer.lastSyncAt)}</span>
                      </div>

                      {peer.capabilities?.description && (
                        <p className="text-[11px] text-fg-3">{peer.capabilities.description}</p>
                      )}

                      {((peer.capabilities?.tags && peer.capabilities.tags.length > 0) ||
                        (peer.capabilities?.runtimes && peer.capabilities.runtimes.length > 0)) && (
                        <div className="flex flex-wrap items-center gap-1 pt-0.5">
                          {peer.capabilities?.tags?.map((tag) => (
                            <span
                              key={`tag-${tag}`}
                              className="rounded bg-status-running-bg px-1.5 py-0.5 font-mono text-[10px] text-status-running-fg ring-1 ring-inset ring-status-running-border/35"
                            >
                              #{tag}
                            </span>
                          ))}
                          {peer.capabilities?.runtimes?.map((rt) => (
                            <span
                              key={rt}
                              className="rounded bg-elevated px-1.5 py-0.5 font-mono text-[10px] text-fg-3"
                            >
                              {rt}
                            </span>
                          ))}
                        </div>
                      )}

                      {peer.lastSyncSummary && (
                        <div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-[10px] text-fg-4">
                          <span className="rounded bg-status-success-bg px-1.5 py-0.5 font-mono text-status-success-fg">
                            拉取 {peer.lastSyncSummary.pulled} · 推送 {peer.lastSyncSummary.pushed}
                          </span>
                          {formatSyncSummaryDetails(peer.lastSyncSummary).map((chip) => (
                            <span key={chip} className="rounded bg-elevated px-1.5 py-0.5 text-fg-3">
                              {chip}
                            </span>
                          ))}
                        </div>
                      )}

                      {(peer.lastError || peer.lastSyncError) && (
                        <p className="pt-0.5 text-[11px] text-status-warning-fg">
                          {peer.lastSyncError || peer.lastError}
                        </p>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={busy || !peer.enabled || peer.status !== "online"}
                        onClick={() => void handleSyncSingle(peer, false)}
                        title="与该设备双向同步配置与记忆"
                      >
                        {busy ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <RefreshCw className="h-3.5 w-3.5" />
                        )}
                        同步
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={busy || !peer.enabled}
                        onClick={() => void handlePingSingle(peer)}
                        title="立即检测连通性"
                      >
                        <RotateCw className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={busy}
                        onClick={() => void handleToggleEnabled(peer)}
                        title={peer.enabled ? "停用该设备" : "启用该设备"}
                      >
                        <Power className={clsx("h-3.5 w-3.5", peer.enabled ? "text-status-success-fg" : "text-fg-5")} />
                      </Button>
                      <InlineConfirm
                        title="移除互联设备"
                        onConfirm={() => void handleDeletePeer(peer)}
                        disabled={busy}
                      />
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </SectionCard>

      {/* 4. Asset Sync Scope */}
      <SectionCard
        title="跨设备资产与配置流动"
        description="开启的项目会在编辑时实时推送，并在设备上线重连时自动双向增量对齐"
        icon={<RefreshCw className="h-4 w-4" />}
        iconTone="success"
      >
        {self && (
          <div className="space-y-3">
            <div className="grid gap-2 sm:grid-cols-2">
              {SYNC_ITEMS.map((item) => {
                const enabled = self.syncScope[item.key]
                return (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => void handleToggleSyncItem(item.key)}
                    className={clsx(
                      "flex items-start justify-between gap-3 rounded-xl border p-3 text-left transition-colors",
                      enabled
                        ? "border-selected/45 bg-brand-tint/65 hover:bg-brand-tint"
                        : "border-line bg-base/50 opacity-70 hover:opacity-100",
                    )}
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-medium text-fg">{item.label}</div>
                      <div className="mt-0.5 text-[11px] text-fg-4">{item.description}</div>
                    </div>
                    <span
                      className={clsx(
                        "mt-0.5 flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition-colors",
                        enabled ? "bg-action-primary justify-end" : "bg-elevated justify-start",
                      )}
                    >
                      <span
                        className={clsx(
                          "h-4 w-4 rounded-full shadow-xs",
                          enabled ? "bg-action-on-primary" : "bg-surface-canvas",
                        )}
                      />
                    </span>
                  </button>
                )
              })}
            </div>

            <div className="rounded-lg border border-line bg-elevated/40 px-3 py-2 text-[11px] text-fg-4">
              <strong className="font-medium text-fg-3">不同步范围说明：</strong>
              各运行时的账号登录状态与 OAuth 凭证（Claude / OpenAI / OpenCode Go / Codex /
              Antigravity）以及本机路径与端口设置仅在本机生效，不会在设备间流动。
            </div>
          </div>
        )}
      </SectionCard>
    </div>
  )
}
