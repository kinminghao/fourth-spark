import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { DATA_DIR } from "../../cli/log-path"
import type { SessionConfig } from "../../core/runtime-types"

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

export function resolveAntigravityConfigCachePath(overridePath?: string): string {
  const explicit = overridePath?.trim() || process.env.FOURTH_SPARK_AGY_CONFIG_CACHE_PATH?.trim()
  if (explicit) return explicit
  return join(DATA_DIR, "antigravity-config-cache.json")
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

  return {
    configOptions: mergedOptions,
    ...(models !== undefined ? { models } : {}),
    ...(modes !== undefined ? { modes } : {}),
  }
}
