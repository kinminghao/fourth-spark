import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { getDataDir } from "../../cli/log-path"
import type { SessionConfig } from "../../core/runtime-types"

export const CODEX_AUTO_APPROVE_MODE_ID = "bypass"
export const CODEX_DEFAULT_MODE_ID = "on-request"

export type CodexSandboxMode = "read-only" | "workspace-write" | "danger-full-access"
export type CodexApprovalPolicy = "untrusted" | "on-failure" | "on-request" | "never"

export interface CodexModePreset {
  id: string
  name: string
  description: string
  sandbox: CodexSandboxMode
  approvalPolicy: CodexApprovalPolicy
  autoApprove: boolean
}

export const CODEX_MODE_PRESETS: readonly CodexModePreset[] = [
  {
    id: "on-request",
    name: "Standard (按需审批)",
    description: "工作区可写，按需弹出审批",
    sandbox: "workspace-write",
    approvalPolicy: "on-request",
    autoApprove: false,
  },
  {
    id: "untrusted",
    name: "Safe (严格审批)",
    description: "所有非只读命令和修改均需审批",
    sandbox: "workspace-write",
    approvalPolicy: "untrusted",
    autoApprove: false,
  },
  {
    id: "read-only",
    name: "Read Only (只读)",
    description: "只读沙箱，不允许修改文件",
    sandbox: "read-only",
    approvalPolicy: "on-request",
    autoApprove: false,
  },
  {
    id: CODEX_AUTO_APPROVE_MODE_ID,
    name: "Bypass (免审)",
    description: "自动批准常规审批，仅拦截高危黑名单命令",
    sandbox: "workspace-write",
    approvalPolicy: "on-request",
    autoApprove: true,
  },
]

export const DEFAULT_REASONING_EFFORTS: ReadonlyArray<{ value: string; name: string }> = [
  { value: "low", name: "Low" },
  { value: "medium", name: "Medium" },
  { value: "high", name: "High" },
  { value: "xhigh", name: "XHigh" },
]

export interface CodexModelEffortOption {
  reasoningEffort: string
  description?: string
}

export interface CodexModelEntry {
  id: string
  model: string
  displayName?: string
  description?: string
  hidden?: boolean
  isDefault?: boolean
  defaultReasoningEffort?: string
  supportedReasoningEfforts?: CodexModelEffortOption[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

export function resolveCodexModePreset(modeId?: string | null): CodexModePreset {
  const normalized = modeId?.trim()
  if (normalized) {
    const found = CODEX_MODE_PRESETS.find((preset) => preset.id === normalized)
    if (found) return found
  }
  return CODEX_MODE_PRESETS[0]
}

export function isKnownCodexMode(modeId: string): boolean {
  return CODEX_MODE_PRESETS.some((preset) => preset.id === modeId)
}

export function parseModelListResponse(raw: unknown): CodexModelEntry[] {
  if (!isRecord(raw) || !Array.isArray(raw.data)) return []
  const models: CodexModelEntry[] = []
  for (const item of raw.data) {
    if (!isRecord(item)) continue
    const id = asString(item.id) ?? asString(item.model)
    if (!id) continue
    if (item.hidden === true) continue
    const efforts: CodexModelEffortOption[] = []
    if (Array.isArray(item.supportedReasoningEfforts)) {
      for (const eff of item.supportedReasoningEfforts) {
        if (typeof eff === "string" && eff.trim()) {
          efforts.push({ reasoningEffort: eff.trim() })
        } else if (isRecord(eff)) {
          const val = asString(eff.reasoningEffort) ?? asString(eff.effort) ?? asString(eff.value)
          if (val) {
            efforts.push({ reasoningEffort: val, description: asString(eff.description) })
          }
        }
      }
    }
    models.push({
      id,
      model: asString(item.model) ?? id,
      displayName: asString(item.displayName),
      description: asString(item.description),
      hidden: item.hidden === true,
      isDefault: item.isDefault === true,
      defaultReasoningEffort: asString(item.defaultReasoningEffort),
      ...(efforts.length > 0 ? { supportedReasoningEfforts: efforts } : {}),
    })
  }
  return models
}

function formatEffortLabel(value: string): string {
  if (value === "xhigh") return "XHigh"
  return value.charAt(0).toUpperCase() + value.slice(1)
}

export function buildCodexSessionConfig(
  models: readonly CodexModelEntry[],
  active: { model?: string; effort?: string; mode?: string } = {},
): SessionConfig {
  const defaultModel = models.find((m) => m.isDefault) ?? models[0]
  const currentModelId = active.model ?? defaultModel?.id ?? ""
  const activeModelEntry = models.find((m) => m.id === currentModelId || m.model === currentModelId) ?? defaultModel

  const modelOptions = models.map((m) => ({
    value: m.id,
    name: m.displayName ?? m.id,
    ...(m.description ? { description: m.description } : {}),
  }))
  if (currentModelId && !modelOptions.some((opt) => opt.value === currentModelId)) {
    modelOptions.unshift({ value: currentModelId, name: currentModelId })
  }

  const effortOptions =
    activeModelEntry?.supportedReasoningEfforts && activeModelEntry.supportedReasoningEfforts.length > 0
      ? activeModelEntry.supportedReasoningEfforts.map((eff) => ({
          value: eff.reasoningEffort,
          name: formatEffortLabel(eff.reasoningEffort),
          ...(eff.description ? { description: eff.description } : {}),
        }))
      : DEFAULT_REASONING_EFFORTS.map((eff) => ({ value: eff.value, name: eff.name }))

  const currentEffort =
    active.effort ??
    activeModelEntry?.defaultReasoningEffort ??
    (effortOptions.some((e) => e.value === "medium") ? "medium" : (effortOptions[0]?.value ?? ""))

  if (currentEffort && !effortOptions.some((opt) => opt.value === currentEffort)) {
    effortOptions.push({ value: currentEffort, name: formatEffortLabel(currentEffort) })
  }

  const modePreset = resolveCodexModePreset(active.mode)
  const modeOptions = CODEX_MODE_PRESETS.map((preset) => ({
    value: preset.id,
    name: preset.name,
    description: preset.description,
  }))

  const configOptions: Array<Record<string, unknown>> = [
    {
      id: "model",
      name: "Model",
      currentValue: currentModelId,
      options: modelOptions,
    },
    {
      id: "thought_level",
      name: "Thinking",
      currentValue: currentEffort,
      options: effortOptions,
    },
    {
      id: "mode",
      name: "Mode",
      currentValue: modePreset.id,
      options: modeOptions,
    },
  ]

  return {
    configOptions,
    models: {
      currentModelId,
      availableModels: modelOptions.map((opt) => ({ id: opt.value, name: opt.name })),
    },
    modes: {
      currentModeId: modePreset.id,
      availableModes: modeOptions.map((opt) => ({ id: opt.value, name: opt.name })),
    },
  }
}

export const CODEX_CONFIG_CACHE_TTL_MS = 5 * 60_000

export interface CodexConfigCacheEntry {
  config: SessionConfig
  updatedAt: number
  cliVersion?: string
}

export function resolveCodexConfigCachePath(overridePath?: string): string {
  const explicit = overridePath?.trim() || process.env.FOURTH_SPARK_CODEX_CONFIG_CACHE_PATH?.trim()
  if (explicit) return explicit
  return join(getDataDir(), "codex-config-cache.json")
}

export function isCodexConfigCacheFresh(
  entry: CodexConfigCacheEntry | null | undefined,
  options: { now?: number; ttlMs?: number; currentCliVersion?: string } = {},
): boolean {
  if (!entry) return false
  const ttlMs = options.ttlMs ?? CODEX_CONFIG_CACHE_TTL_MS
  const now = options.now ?? Date.now()
  if (ttlMs <= 0) return false
  if (!Number.isFinite(entry.updatedAt) || entry.updatedAt <= 0) return false
  if (now - entry.updatedAt >= ttlMs) return false
  if (options.currentCliVersion && entry.cliVersion !== options.currentCliVersion) return false
  return true
}

export async function readCodexConfigCacheEntry(overridePath?: string): Promise<CodexConfigCacheEntry | null> {
  const path = resolveCodexConfigCachePath(overridePath)
  try {
    const raw = await readFile(path, "utf8")
    if (!raw.trim()) return null
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed) || !Array.isArray(parsed.configOptions) || parsed.configOptions.length === 0) {
      return null
    }
    const config: SessionConfig = {
      configOptions: parsed.configOptions,
      ...(parsed.models !== undefined ? { models: parsed.models } : {}),
      ...(parsed.modes !== undefined ? { modes: parsed.modes } : {}),
    }
    const updatedAt = typeof parsed.updatedAt === "number" && Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : 0
    const cliVersion = asString(parsed.cliVersion)
    return {
      config,
      updatedAt,
      ...(cliVersion ? { cliVersion } : {}),
    }
  } catch {
    return null
  }
}

export async function readCodexConfigCache(overridePath?: string): Promise<SessionConfig | null> {
  const entry = await readCodexConfigCacheEntry(overridePath)
  return entry?.config ?? null
}

export async function writeCodexConfigCache(
  config: SessionConfig,
  overridePath?: string,
  meta?: { cliVersion?: string },
): Promise<void> {
  if (!Array.isArray(config.configOptions) || config.configOptions.length === 0) return
  const path = resolveCodexConfigCachePath(overridePath)
  const payload = {
    configOptions: config.configOptions,
    ...(config.models !== undefined ? { models: config.models } : {}),
    ...(config.modes !== undefined ? { modes: config.modes } : {}),
    ...(meta?.cliVersion ? { cliVersion: meta.cliVersion } : {}),
    updatedAt: Date.now(),
  }
  const tmpPath = `${path}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`
  try {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8")
    await rename(tmpPath, path)
  } catch {
    await unlink(tmpPath).catch(() => {})
  }
}

export interface PersistedCodexConfigValues {
  modelId?: string
  thoughtLevel?: string
  mode?: string
}

/**
 * Merge a session's persisted DB config values with the cached/discovered
 * Codex option catalog so unloaded sessions still expose full interactive
 * dropdowns instead of empty read-only labels.
 */
export function mergePersistedCodexConfig(
  persisted: PersistedCodexConfigValues,
  defaults: SessionConfig | null,
): SessionConfig {
  const baseDefaults = defaults ?? buildCodexSessionConfig([], {})
  const overrides: Record<string, string | undefined> = {
    model: persisted.modelId,
    thought_level: persisted.thoughtLevel,
    mode: persisted.mode,
  }

  const mergedOptions: unknown[] = []
  const seenIds = new Set<string>()

  for (const item of baseDefaults.configOptions) {
    if (!isRecord(item)) {
      mergedOptions.push(item)
      continue
    }
    const id = typeof item.id === "string" ? item.id : ""
    if (id) seenIds.add(id)
    const override = id ? overrides[id] : undefined
    mergedOptions.push(override ? { ...item, currentValue: override } : { ...item })
  }

  const fallbackMeta: Array<{ id: string; name: string; value?: string }> = [
    { id: "model", name: "Model", value: persisted.modelId },
    { id: "thought_level", name: "Thinking", value: persisted.thoughtLevel },
    { id: "mode", name: "Mode", value: persisted.mode },
  ]
  for (const entry of fallbackMeta) {
    if (entry.value && !seenIds.has(entry.id)) {
      mergedOptions.push({
        id: entry.id,
        name: entry.name,
        currentValue: entry.value,
        options: [],
      })
    }
  }

  const models = isRecord(baseDefaults.models)
    ? { ...baseDefaults.models, ...(persisted.modelId ? { currentModelId: persisted.modelId } : {}) }
    : persisted.modelId
      ? { currentModelId: persisted.modelId }
      : baseDefaults.models

  const modes = isRecord(baseDefaults.modes)
    ? { ...baseDefaults.modes, ...(persisted.mode ? { currentModeId: persisted.mode } : {}) }
    : persisted.mode
      ? { currentModeId: persisted.mode }
      : baseDefaults.modes

  return {
    configOptions: mergedOptions,
    ...(models !== undefined ? { models } : {}),
    ...(modes !== undefined ? { modes } : {}),
  }
}
