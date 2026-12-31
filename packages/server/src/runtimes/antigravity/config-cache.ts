import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { getDataDir } from "../../cli/log-path"
import type { SessionConfig } from "../../core/runtime-types"

export const AUTO_APPROVE_MODE_ID = "bypass"
export const AUTO_APPROVE_MODE_LABEL = "Bypass (免审)"

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function hasModeChoice(options: unknown[], target: string): boolean {
  for (const item of options) {
    if (typeof item === "string" && item === target) return true
    if (isRecord(item) && (item.value === target || item.id === target)) return true
  }
  return false
}

/**
 * Inject Fourth Spark's virtual 5th mode (`bypass` / 免审) into Antigravity's
 * mode config option catalog and optionally project `bypass` as the active value.
 */
export function augmentModeConfigOptions(config: SessionConfig, effectiveMode?: string): SessionConfig {
  const forceBypass = effectiveMode === AUTO_APPROVE_MODE_ID
  const configOptions = (config.configOptions ?? []).map((item) => {
    if (!isRecord(item)) return item
    const id = typeof item.id === "string" ? item.id : typeof item.configId === "string" ? item.configId : ""
    if (id !== "mode") return item
    const next: Record<string, unknown> = { ...item }
    if (Array.isArray(item.options) && !hasModeChoice(item.options, AUTO_APPROVE_MODE_ID)) {
      next.options = [...item.options, { value: AUTO_APPROVE_MODE_ID, name: AUTO_APPROVE_MODE_LABEL }]
    }
    if (forceBypass) {
      next.currentValue = AUTO_APPROVE_MODE_ID
    }
    return next
  })

  let modes = config.modes
  if (isRecord(modes)) {
    const nextModes: Record<string, unknown> = { ...modes }
    if (Array.isArray(modes.availableModes) && !hasModeChoice(modes.availableModes, AUTO_APPROVE_MODE_ID)) {
      nextModes.availableModes = [...modes.availableModes, { id: AUTO_APPROVE_MODE_ID, name: AUTO_APPROVE_MODE_LABEL }]
    }
    if (forceBypass) {
      nextModes.currentModeId = AUTO_APPROVE_MODE_ID
    }
    modes = nextModes
  } else if (forceBypass) {
    modes = { currentModeId: AUTO_APPROVE_MODE_ID }
  }

  return {
    configOptions,
    ...(config.models !== undefined ? { models: config.models } : {}),
    ...(modes !== undefined ? { modes } : {}),
  }
}

export function resolveAntigravityConfigCachePath(overridePath?: string): string {
  const explicit = overridePath?.trim() || process.env.FOURTH_SPARK_AGY_CONFIG_CACHE_PATH?.trim()
  if (explicit) return explicit
  return join(getDataDir(), "antigravity-config-cache.json")
}

export async function readAntigravityConfigCache(overridePath?: string): Promise<SessionConfig | null> {
  const path = resolveAntigravityConfigCachePath(overridePath)
  try {
    const raw = await readFile(path, "utf8")
    if (!raw.trim()) return null
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed) || !Array.isArray(parsed.configOptions) || parsed.configOptions.length === 0) {
      return null
    }
    return {
      configOptions: parsed.configOptions,
      ...(parsed.models !== undefined ? { models: parsed.models } : {}),
      ...(parsed.modes !== undefined ? { modes: parsed.modes } : {}),
    }
  } catch {
    return null
  }
}

export async function writeAntigravityConfigCache(config: SessionConfig, overridePath?: string): Promise<void> {
  if (!Array.isArray(config.configOptions) || config.configOptions.length === 0) return
  const path = resolveAntigravityConfigCachePath(overridePath)
  const payload = {
    configOptions: config.configOptions,
    ...(config.models !== undefined ? { models: config.models } : {}),
    ...(config.modes !== undefined ? { modes: config.modes } : {}),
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

export interface PersistedSessionConfigValues {
  modelId?: string
  thoughtLevel?: string
  mode?: string
}

/**
 * Merge a session's persisted DB config values with the cached/discovered
 * Antigravity option catalog so unloaded sessions still expose full interactive
 * dropdowns instead of empty read-only labels.
 */
export function mergePersistedSessionConfig(
  persisted: PersistedSessionConfigValues,
  defaults: SessionConfig | null,
): SessionConfig {
  const overrides: Record<string, string | undefined> = {
    model: persisted.modelId,
    thought_level: persisted.thoughtLevel,
    mode: persisted.mode,
  }

  const mergedOptions: unknown[] = []
  const seenIds = new Set<string>()

  for (const item of defaults?.configOptions ?? []) {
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

  const models = isRecord(defaults?.models)
    ? { ...defaults.models, ...(persisted.modelId ? { currentModelId: persisted.modelId } : {}) }
    : persisted.modelId
      ? { currentModelId: persisted.modelId }
      : defaults?.models

  const modes = isRecord(defaults?.modes)
    ? { ...defaults.modes, ...(persisted.mode ? { currentModeId: persisted.mode } : {}) }
    : persisted.mode
      ? { currentModeId: persisted.mode }
      : defaults?.modes

  return augmentModeConfigOptions(
    {
      configOptions: mergedOptions,
      ...(models !== undefined ? { models } : {}),
      ...(modes !== undefined ? { modes } : {}),
    },
    persisted.mode,
  )
}
