import { Plus, RotateCcw, Save, ShieldAlert, X } from "lucide-react"
import { useEffect, useState } from "react"
import * as api from "../lib/api-client"
import { Button, SectionCard } from "./ui"

export const ANTIGRAVITY_BLACKLIST_SETTING_KEY = "antigravity_command_blacklist"

export const DEFAULT_ANTIGRAVITY_COMMAND_BLACKLIST: readonly string[] = [
  "rm -rf /",
  "rm -rf ~",
  "rm -rf *",
  "git push --force",
  "git push -f",
  "git reset --hard",
  "drop database",
  "drop table",
  "truncate table",
  "kubectl delete",
  "helm uninstall",
  "terraform destroy",
  "mkfs",
  "dd if=",
  "shutdown",
  "reboot",
]

const REGEX_RULE_RE = /^\/(.+)\/([a-z]*)$/

export function parseBlacklistSetting(raw: string | undefined): { rules: string[]; isCustom: boolean } {
  if (raw === undefined) {
    return { rules: [...DEFAULT_ANTIGRAVITY_COMMAND_BLACKLIST], isCustom: false }
  }
  const trimmed = raw.trim()
  if (!trimmed) return { rules: [], isCustom: true }
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (Array.isArray(parsed)) {
      return {
        rules: parsed
          .filter((entry): entry is string => typeof entry === "string")
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0 && !entry.startsWith("#")),
        isCustom: true,
      }
    }
  } catch {
    // Fall back to newline-delimited rules
  }
  return {
    rules: trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#")),
    isCustom: true,
  }
}

export function validateBlacklistRule(rule: string): string | null {
  const trimmed = rule.trim()
  if (!trimmed) return "规则不能为空"
  const regexMatch = REGEX_RULE_RE.exec(trimmed)
  if (regexMatch) {
    const [, pattern, rawFlags] = regexMatch
    const safeFlags = rawFlags.replace(/[gy]/g, "")
    try {
      new RegExp(pattern, safeFlags)
    } catch (err) {
      return `正则表达式语法错误：${err instanceof Error ? err.message : String(err)}`
    }
  }
  return null
}

export function AntigravityBlacklistSection() {
  const [rules, setRules] = useState<string[]>([])
  const [isCustom, setIsCustom] = useState(false)
  const [newRule, setNewRule] = useState("")
  const [loaded, setLoaded] = useState(false)
  const [saving, setSaving] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [statusMessage, setStatusMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const settings = await api.getSettings()
        if (cancelled) return
        const parsed = parseBlacklistSetting(settings[ANTIGRAVITY_BLACKLIST_SETTING_KEY])
        setRules(parsed.rules)
        setIsCustom(parsed.isCustom)
      } catch {
        if (!cancelled) {
          setRules([...DEFAULT_ANTIGRAVITY_COMMAND_BLACKLIST])
          setIsCustom(false)
        }
      } finally {
        if (!cancelled) setLoaded(true)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  const handleAdd = () => {
    const trimmed = newRule.trim()
    const validationError = validateBlacklistRule(trimmed)
    if (validationError) {
      setError(validationError)
      return
    }
    if (rules.includes(trimmed)) {
      setError("该规则已存在")
      return
    }
    setRules((prev) => [...prev, trimmed])
    setNewRule("")
    setDirty(true)
    setError(null)
    setStatusMessage(null)
  }

  const handleRemove = (index: number) => {
    setRules((prev) => prev.filter((_, i) => i !== index))
    setDirty(true)
    setError(null)
    setStatusMessage(null)
  }

  const handleSave = async () => {
    for (const rule of rules) {
      const validationError = validateBlacklistRule(rule)
      if (validationError) {
        setError(`规则「${rule}」无效：${validationError}`)
        return
      }
    }
    setSaving(true)
    setError(null)
    setStatusMessage(null)
    try {
      await api.updateSetting(ANTIGRAVITY_BLACKLIST_SETTING_KEY, JSON.stringify(rules))
      setIsCustom(true)
      setDirty(false)
      setStatusMessage("已保存并即时生效")
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存黑名单失败")
    } finally {
      setSaving(false)
    }
  }

  const handleReset = async () => {
    setSaving(true)
    setError(null)
    setStatusMessage(null)
    try {
      await api.deleteSetting(ANTIGRAVITY_BLACKLIST_SETTING_KEY)
      setRules([...DEFAULT_ANTIGRAVITY_COMMAND_BLACKLIST])
      setIsCustom(false)
      setDirty(false)
      setStatusMessage("已恢复默认高危黑名单")
    } catch (err) {
      setError(err instanceof Error ? err.message : "恢复默认失败")
    } finally {
      setSaving(false)
    }
  }

  if (!loaded) return null

  return (
    <SectionCard
      title="Bypass 高危命令黑名单（Antigravity / Codex / Claude Code）"
      description={
        <>
          在 Antigravity、Codex 或 Claude Code 的 <span className="font-mono text-fg-3">Bypass (免审)</span>{" "}
          模式下自动放行普通权限，但命中以下规则的命令仍会强制拦截并弹窗确认。支持子串（忽略大小写）和{" "}
          <span className="font-mono text-fg-3">/regex/i</span> 正则。
        </>
      }
      icon={<ShieldAlert className="h-4 w-4" />}
      iconTone="warn"
      actions={
        <span className="shrink-0 rounded-full border border-line bg-base px-2.5 py-0.5 font-mono text-[10px] tabular-nums text-fg-4">
          {isCustom ? "自定义" : "默认"} · {rules.length} 条
        </span>
      }
    >
      <div className="flex flex-wrap gap-1.5">
        {rules.length === 0 ? (
          <p className="text-xs text-fg-4">当前黑名单为空，Bypass 模式下将自动放行所有命令。</p>
        ) : (
          rules.map((rule, index) => (
            <span
              key={`${rule}-${index}`}
              className="inline-flex items-center gap-1.5 rounded-lg border border-status-warning-border/40 bg-status-warning-bg px-2.5 py-1 font-mono text-xs text-status-warning-fg"
            >
              <span>{rule}</span>
              <button
                type="button"
                aria-label={`删除规则 ${rule}`}
                onClick={() => handleRemove(index)}
                className="rounded p-0.5 text-status-warning-fg/75 transition-colors hover:bg-status-error-bg hover:text-status-error-fg"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          ))
        )}
      </div>

      <div className="mt-4 flex items-center gap-2">
        <input
          type="text"
          aria-label="新增高危命令规则"
          value={newRule}
          onChange={(e) => {
            setNewRule(e.target.value)
            if (error) setError(null)
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault()
              handleAdd()
            }
          }}
          placeholder="输入关键字或正则，如 git push --force 或 /\brm\s+-rf\b/i"
          className="fs-input h-8 flex-1 px-3 font-mono text-xs placeholder:text-fg-5"
        />
        <Button variant="secondary" size="md" onClick={handleAdd} disabled={!newRule.trim()}>
          <Plus className="h-3.5 w-3.5" />
          添加
        </Button>
      </div>

      {error && (
        <p className="mt-2 rounded-lg border border-status-error-border/40 bg-status-error-bg px-3 py-1.5 text-xs text-status-error-fg">
          {error}
        </p>
      )}
      {statusMessage && !error && <p className="mt-2 text-xs text-success">{statusMessage}</p>}

      <div className="mt-4 flex items-center justify-between gap-2 border-t border-line/70 pt-3">
        <Button variant="secondary" size="sm" onClick={() => void handleReset()} disabled={saving}>
          <RotateCcw className="h-3.5 w-3.5" />
          恢复默认
        </Button>
        <Button variant="primary" size="sm" onClick={() => void handleSave()} disabled={saving || !dirty}>
          <Save className="h-3.5 w-3.5" />
          {saving ? "保存中…" : "保存黑名单"}
        </Button>
      </div>
    </SectionCard>
  )
}
