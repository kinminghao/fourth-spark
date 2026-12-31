import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { getDataDir } from "../../cli/log-path"
import type { SessionConfig } from "../../core/runtime-types"

export const CLAUDE_AUTO_APPROVE_MODE_ID = "bypass"
export const CLAUDE_DEFAULT_MODE_ID = "default"
export const CLAUDE_CONFIG_CACHE_TTL_MS = 5 * 60_000

export type ClaudePermissionMode = "default" | "acceptEdits" | "plan" | "auto" | "dontAsk" | "bypassPermissions"

export interface ClaudeModePreset {
  id: string
  name: string
  description: string
  permissionMode: ClaudePermissionMode
  autoApprove: boolean
}

export const CLAUDE_MODE_PRESETS: readonly ClaudeModePreset[] = [
  {
    id: "default",
    name: "Standard (按需审批)",
    description: "编辑文件与执行命令按需弹出审批",
    permissionMode: "default",
    autoApprove: false,
  },
  {
    id: "acceptEdits",
    name: "Accept Edits (自动改文件)",
    description: "自动批准文件修改，命令执行仍需审批",
    permissionMode: "acceptEdits",
    autoApprove: false,
  },
  {
    id: "plan",
    name: "Plan (规划只读)",
    description: "只读分析与规划，不直接修改文件",
    permissionMode: "plan",
    autoApprove: false,
  },
  {
    id: "auto",
    name: "Auto (智能审批)",
    description: "使用 Claude Code 内置 Auto Mode 分类器自动审批",
    permissionMode: "auto",
    autoApprove: false,
  },
  {
    id: CLAUDE_AUTO_APPROVE_MODE_ID,
    name: "Bypass (免审)",
    description: "自动批准常规审批，仅拦截高危黑名单命令",
    permissionMode: "default",
    autoApprove: true,
  },
]

export const DEFAULT_CLAUDE_EFFORTS: ReadonlyArray<{ value: string; name: string }> = [
  { value: "low", name: "Low" },
  { value: "medium", name: "Medium" },
  { value: "high", name: "High" },
  { value: "xhigh", name: "XHigh" },
  { value: "max", name: "Max" },
]

export interface ClaudeModelEntry {
  value: string
  displayName?: string
  description?: string
  supportsEffort?: boolean
  supportedEffortLevels?: string[]
}

export interface ClaudeConfigCacheEntry {
  config: SessionConfig
  updatedAt: number
  cliVersion?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

export function resolveClaudeModePreset(modeId?: string | null): ClaudeModePreset {
  const normalized = modeId?.trim()
  if (normalized) {
    const found = CLAUDE_MODE_PRESETS.find((preset) => preset.id === normalized)
    if (found) return found
  }
  return CLAUDE_MODE_PRESETS[0]
}

export function isKnownClaudeMode(modeId: string): boolean {
  return CLAUDE_MODE_PRESETS.some((preset) => preset.id === modeId)
}

export function parseClaudeModels(rawModels: unknown): ClaudeModelEntry[] {
  if (!Array.isArray(rawModels)) return []
  const models: ClaudeModelEntry[] = []
  for (const item of rawModels) {
    if (!isRecord(item)) continue
    const value = asString(item.value) ?? asString(item.id)
    if (!value) continue
    const efforts = Array.isArray(item.supportedEffortLevels)
      ? item.supportedEffortLevels.filter((e): e is string => typeof e === "string" && e.trim().length > 0)
      : undefined
    models.push({
      value,
      displayName: asString(item.displayName) ?? asString(item.name),
      description: asString(item.description),
      supportsEffort: item.supportsEffort === true,
      ...(efforts?.length ? { supportedEffortLevels: efforts } : {}),
    })
  }
  return models
}

function formatEffortLabel(value: string): string {
  if (value === "xhigh") return "XHigh"
  return value.charAt(0).toUpperCase() + value.slice(1)
}

export function buildClaudeSessionConfig(
  models: readonly ClaudeModelEntry[],
  active: { model?: string; effort?: string; mode?: string } = {},
): SessionConfig {
  const defaultEntry = models.find((m) => m.value === "default") ?? models[0]
  const currentModelId = active.model ?? defaultEntry?.value ?? "default"
  const activeEntry = models.find((m) => m.value === currentModelId) ?? defaultEntry

  const modelOptions = models.map((m) => ({
    value: m.value,
    name: m.displayName ?? m.value,
    ...(m.description ? { description: m.description } : {}),
  }))
  if (currentModelId && !modelOptions.some((opt) => opt.value === currentModelId)) {
    modelOptions.unshift({ value: currentModelId, name: currentModelId })
  }

  const effortOptions =
    activeEntry?.supportedEffortLevels && activeEntry.supportedEffortLevels.length > 0
      ? activeEntry.supportedEffortLevels.map((level) => ({
          value: level,
          name: formatEffortLabel(level),
        }))
      : DEFAULT_CLAUDE_EFFORTS.map((e) => ({ value: e.value, name: e.name }))

  const currentEffort =
    active.effort ?? (effortOptions.some((e) => e.value === "high") ? "high" : (effortOptions[0]?.value ?? "medium"))
  if (currentEffort && !effortOptions.some((opt) => opt.value === currentEffort)) {
    effortOptions.push({ value: currentEffort, name: formatEffortLabel(currentEffort) })
  }

  const modePreset = resolveClaudeModePreset(active.mode)
  const modeOptions = CLAUDE_MODE_PRESETS.map((preset) => ({
    value: preset.id,
    name: preset.name,
    description: preset.description,
  }))

  return {
    configOptions: [
      { id: "model", name: "Model", currentValue: currentModelId, options: modelOptions },
      { id: "thought_level", name: "Thinking", currentValue: currentEffort, options: effortOptions },
      { id: "mode", name: "Mode", currentValue: modePreset.id, options: modeOptions },
    ],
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

export function resolveClaudeConfigCachePath(overridePath?: string): string {
  const explicit = overridePath?.trim() || process.env.FOURTH_SPARK_CLAUDE_CONFIG_CACHE_PATH?.trim()
  if (explicit) return explicit
  return join(getDataDir(), "claude-code-config-cache.json")
}

export function isClaudeConfigCacheFresh(
  entry: ClaudeConfigCacheEntry | null | undefined,
  options: { now?: number; ttlMs?: number; currentCliVersion?: string } = {},
): boolean {
  if (!entry) return false
  const ttlMs = options.ttlMs ?? CLAUDE_CONFIG_CACHE_TTL_MS
  const now = options.now ?? Date.now()
  if (ttlMs <= 0) return false
  if (!Number.isFinite(entry.updatedAt) || entry.updatedAt <= 0) return false
  if (now - entry.updatedAt >= ttlMs) return false
  if (options.currentCliVersion && entry.cliVersion !== options.currentCliVersion) return false
  return true
}

export async function readClaudeConfigCacheEntry(overridePath?: string): Promise<ClaudeConfigCacheEntry | null> {
  const path = resolveClaudeConfigCachePath(overridePath)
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

export async function readClaudeConfigCache(overridePath?: string): Promise<SessionConfig | null> {
  const entry = await readClaudeConfigCacheEntry(overridePath)
  return entry?.config ?? null
}

export async function writeClaudeConfigCache(
  config: SessionConfig,
  overridePath?: string,
  meta?: { cliVersion?: string },
): Promise<void> {
  if (!Array.isArray(config.configOptions) || config.configOptions.length === 0) return
  const path = resolveClaudeConfigCachePath(overridePath)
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

export interface PersistedClaudeConfigValues {
  modelId?: string
  thoughtLevel?: string
  mode?: string
}

export function mergePersistedClaudeConfig(
  persisted: PersistedClaudeConfigValues,
  defaults: SessionConfig | null,
): SessionConfig {
  const baseDefaults = defaults ?? buildClaudeSessionConfig([], {})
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
    if (override) {
      const existingOpts = Array.isArray(item.options) ? item.options : []
      const hasOverride = existingOpts.some((opt) => isRecord(opt) && opt.value === override)
      const nextOpts = hasOverride ? existingOpts : [{ value: override, name: override }, ...existingOpts]
      mergedOptions.push({ ...item, currentValue: override, options: nextOpts })
    } else {
      mergedOptions.push({ ...item })
    }
  }

  const fallbackMeta: Array<{ id: string; name: string; value?: string }> = [
    { id: "model", name: "Model", value: persisted.modelId },
    { id: "thought_level", name: "Thinking", value: persisted.thoughtLevel },
    { id: "mode", name: "Mode", value: persisted.mode },
  ]
  for (const entry of fallbackMeta) {
    if (entry.value && !seenIds.has(entry.id)) {
      mergedOptions.push({ id: entry.id, name: entry.name, currentValue: entry.value, options: [] })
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
