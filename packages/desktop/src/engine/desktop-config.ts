import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import type { DesktopPublicConfig, EngineMode } from "../shared/engine-types"

export interface WindowBoundsConfig {
  x?: number
  y?: number
  width: number
  height: number
  isMaximized?: boolean
}

export interface DesktopConfig extends DesktopPublicConfig {
  windowBounds?: WindowBoundsConfig
}

const VALID_MODES = new Set<EngineMode>(["local", "remote", "wsl"])

export const DEFAULT_PREFERRED_PORT = 3000

export function getDesktopDataDir(env: Record<string, string | undefined> = process.env): string {
  const custom = env.FOURTH_SPARK_DATA_DIR?.trim()
  return custom ? resolve(custom) : join(homedir(), ".fourth-spark")
}

export function getDesktopLogDir(env: Record<string, string | undefined> = process.env): string {
  return join(getDesktopDataDir(env), "logs")
}

export function getDesktopConfigPath(env: Record<string, string | undefined> = process.env): string {
  return join(getDesktopDataDir(env), "desktop.json")
}

export function createDefaultDesktopConfig(platform: NodeJS.Platform = process.platform): DesktopConfig {
  return {
    mode: platform === "win32" ? "wsl" : "local",
    remoteUrl: null,
    preferredPort: DEFAULT_PREFERRED_PORT,
    wslDistro: null,
  }
}

export function toPublicConfig(config: DesktopConfig): DesktopPublicConfig {
  return {
    mode: config.mode,
    remoteUrl: config.remoteUrl,
    preferredPort: config.preferredPort,
    wslDistro: config.wslDistro,
  }
}

function parseWindowBounds(raw: unknown): WindowBoundsConfig | undefined {
  if (typeof raw !== "object" || raw === null) return undefined
  const obj = raw as Record<string, unknown>
  if (typeof obj.width !== "number" || !Number.isFinite(obj.width) || obj.width < 400) return undefined
  if (typeof obj.height !== "number" || !Number.isFinite(obj.height) || obj.height < 300) return undefined
  return {
    ...(typeof obj.x === "number" && Number.isFinite(obj.x) ? { x: Math.round(obj.x) } : {}),
    ...(typeof obj.y === "number" && Number.isFinite(obj.y) ? { y: Math.round(obj.y) } : {}),
    width: Math.round(obj.width),
    height: Math.round(obj.height),
    ...(typeof obj.isMaximized === "boolean" ? { isMaximized: obj.isMaximized } : {}),
  }
}

export function loadDesktopConfig(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): DesktopConfig {
  const defaults = createDefaultDesktopConfig(platform)
  const configPath = getDesktopConfigPath(env)
  if (!existsSync(configPath)) return defaults

  try {
    const parsed = JSON.parse(readFileSync(configPath, "utf-8")) as Record<string, unknown>
    if (typeof parsed !== "object" || parsed === null) return defaults

    let mode =
      typeof parsed.mode === "string" && VALID_MODES.has(parsed.mode as EngineMode)
        ? (parsed.mode as EngineMode)
        : defaults.mode

    // Phase 3: Embedded PG does not run natively on win32; migrate legacy "local" to "wsl"
    if (platform === "win32" && mode === "local") {
      mode = "wsl"
    }

    const remoteUrl = typeof parsed.remoteUrl === "string" && parsed.remoteUrl.trim() ? parsed.remoteUrl.trim() : null

    const preferredPort =
      typeof parsed.preferredPort === "number" &&
      Number.isInteger(parsed.preferredPort) &&
      parsed.preferredPort >= 0 &&
      parsed.preferredPort <= 65535
        ? parsed.preferredPort
        : defaults.preferredPort

    const wslDistro = typeof parsed.wslDistro === "string" && parsed.wslDistro.trim() ? parsed.wslDistro.trim() : null
    const windowBounds = parseWindowBounds(parsed.windowBounds)

    return {
      mode,
      remoteUrl,
      preferredPort,
      wslDistro,
      ...(windowBounds ? { windowBounds } : {}),
    }
  } catch {
    return defaults
  }
}

export function saveDesktopConfig(
  config: DesktopConfig,
  env: Record<string, string | undefined> = process.env,
): string {
  const configPath = getDesktopConfigPath(env)
  mkdirSync(dirname(configPath), { recursive: true })

  const tmpPath = `${configPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  writeFileSync(tmpPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
  try {
    renameSync(tmpPath, configPath)
  } catch (err) {
    try {
      unlinkSync(tmpPath)
    } catch {
      // best-effort cleanup
    }
    throw err
  }
  return configPath
}
