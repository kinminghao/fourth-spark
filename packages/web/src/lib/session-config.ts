import type { SessionConfig } from "./api-client"

export interface ConfigChoice {
  value: string
  label: string
}

export interface ConfigControl {
  id: string
  configId: string | null
  label: string
  value: string
  options: ConfigChoice[]
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function getChoices(value: unknown): ConfigChoice[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    if (typeof item === "string") return [{ value: item, label: item }]
    const entry = record(item)
    if (!entry) return []
    const choiceValue = entry.value ?? entry.id
    const label = entry.label ?? entry.name
    return typeof choiceValue === "string" && typeof label === "string" ? [{ value: choiceValue, label }] : []
  })
}

export function getConfigControls(config: SessionConfig): ConfigControl[] {
  return config.configOptions.flatMap((option, index) => {
    const entry = record(option)
    if (!entry) return []
    const rawId = entry.configId ?? entry.id ?? entry.key
    const label = entry.label ?? entry.name ?? rawId
    if (typeof label !== "string") return []
    const configId = typeof rawId === "string" && rawId.trim() ? rawId : null
    const options = getChoices(entry.options)
    const name = String(entry.name ?? entry.id ?? "").toLowerCase()
    const fallback = name.includes("model")
      ? getChoices(config.models)
      : name.includes("mode")
        ? getChoices(config.modes)
        : []
    const current = entry.currentValue ?? entry.value ?? entry.selected
    return [
      {
        id: configId ?? String(index),
        configId,
        label,
        value: typeof current === "string" ? current : "",
        options: options.length ? options : fallback,
      },
    ]
  })
}
