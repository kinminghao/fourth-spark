import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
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

export const LEGACY_USER_DATA_DIR_NAME = "Fourth Spark"
export const VIANES_USER_DATA_DIR_NAME = "Vianes"
export const USER_DATA_MIGRATION_MARKER = ".migrated-from-fourth-spark"
export const USER_DATA_MIGRATION_IN_PROGRESS_MARKER = ".migrating-from-fourth-spark"

// Transient Chromium / Electron lock, socket, and disposable cache entries that must not be
// copied across userData directories or treated as existing user profile state.
const TRANSIENT_USER_DATA_ENTRIES = new Set([
  ".DS_Store",
  "Thumbs.db",
  "SingletonLock",
  "SingletonSocket",
  "SingletonCookie",
  "LOCK",
  "lockfile",
  "RunningChromeVersion",
  "Crashpad",
  "Cache",
  "Code Cache",
  "GPUCache",
  "ShaderCache",
  "GrShaderCache",
  "GraphiteDawnCache",
  "DawnWebGPUCache",
  "DawnGraphiteCache",
  USER_DATA_MIGRATION_MARKER,
  USER_DATA_MIGRATION_IN_PROGRESS_MARKER,
])

function isTransientUserDataEntry(name: string): boolean {
  return TRANSIENT_USER_DATA_ENTRIES.has(name) || name.startsWith("Singleton")
}

export interface LegacyUserDataMigrationOptions {
  appDataDir: string
  currentUserDataDir?: string
  argv?: readonly string[]
  legacyDirName?: string
  targetDirName?: string
  /** Optional copy implementation override for deterministic testing. */
  copyEntry?: typeof cpSync
}

export type LegacyUserDataMigrationStatus =
  | "migrated"
  | "partial_failure"
  | "already_migrated"
  | "target_already_initialized"
  | "no_legacy_dir"
  | "skipped_custom_dir"

export interface LegacyUserDataMigrationResult {
  status: LegacyUserDataMigrationStatus
  legacyDir: string
  targetDir: string
  copiedEntries: string[]
  skippedEntries: string[]
  failedEntries: string[]
}

function hasCustomUserDataDirArg(argv: readonly string[]): boolean {
  return argv.some((arg) => arg === "--user-data-dir" || arg.startsWith("--user-data-dir="))
}

function hasInitializedProfileData(dir: string): boolean {
  if (!existsSync(dir)) return false
  try {
    if (!statSync(dir).isDirectory()) return false
    const entries = readdirSync(dir)
    return entries.some((entry) => !isTransientUserDataEntry(entry))
  } catch {
    return false
  }
}

/**
 * Non-destructively migrate Chromium/Electron userData (e.g. Local Storage theme & UI preferences,
 * cookies, session state) from legacy ".../Fourth Spark" to ".../Vianes" on first launch after
 * upgrading to Vianes.app. Leaves "~/.fourth-spark" (DB + desktop.json) and the legacy userData
 * directory intact so upgrades never lose user state and rollbacks stay safe.
 */
export function migrateLegacyUserDataIfNeeded(options: LegacyUserDataMigrationOptions): LegacyUserDataMigrationResult {
  const legacyDirName = options.legacyDirName ?? LEGACY_USER_DATA_DIR_NAME
  const targetDirName = options.targetDirName ?? VIANES_USER_DATA_DIR_NAME
  const legacyDir = join(options.appDataDir, legacyDirName)
  const targetDir = join(options.appDataDir, targetDirName)
  const copyFn = options.copyEntry ?? cpSync

  if (options.argv && hasCustomUserDataDirArg(options.argv)) {
    return {
      status: "skipped_custom_dir",
      legacyDir,
      targetDir,
      copiedEntries: [],
      skippedEntries: [],
      failedEntries: [],
    }
  }
  if (options.currentUserDataDir && resolve(options.currentUserDataDir) !== resolve(targetDir)) {
    return {
      status: "skipped_custom_dir",
      legacyDir,
      targetDir,
      copiedEntries: [],
      skippedEntries: [],
      failedEntries: [],
    }
  }

  const markerPath = join(targetDir, USER_DATA_MIGRATION_MARKER)
  if (existsSync(markerPath)) {
    return {
      status: "already_migrated",
      legacyDir,
      targetDir,
      copiedEntries: [],
      skippedEntries: [],
      failedEntries: [],
    }
  }

  if (!existsSync(legacyDir)) {
    return {
      status: "no_legacy_dir",
      legacyDir,
      targetDir,
      copiedEntries: [],
      skippedEntries: [],
      failedEntries: [],
    }
  }
  try {
    if (!statSync(legacyDir).isDirectory()) {
      return {
        status: "no_legacy_dir",
        legacyDir,
        targetDir,
        copiedEntries: [],
        skippedEntries: [],
        failedEntries: [],
      }
    }
  } catch {
    return {
      status: "no_legacy_dir",
      legacyDir,
      targetDir,
      copiedEntries: [],
      skippedEntries: [],
      failedEntries: [],
    }
  }

  const inProgressMarkerPath = join(targetDir, USER_DATA_MIGRATION_IN_PROGRESS_MARKER)
  const isResumingPartialMigration = existsSync(inProgressMarkerPath)

  if (!isResumingPartialMigration && hasInitializedProfileData(targetDir)) {
    return {
      status: "target_already_initialized",
      legacyDir,
      targetDir,
      copiedEntries: [],
      skippedEntries: [],
      failedEntries: [],
    }
  }

  mkdirSync(targetDir, { recursive: true })
  writeFileSync(inProgressMarkerPath, `${new Date().toISOString()}\n`, { mode: 0o600 })

  const copiedEntries: string[] = []
  const skippedEntries: string[] = []
  const failedEntries: string[] = []

  for (const entry of readdirSync(legacyDir)) {
    if (isTransientUserDataEntry(entry)) {
      skippedEntries.push(entry)
      continue
    }

    const srcPath = join(legacyDir, entry)
    const dstPath = join(targetDir, entry)
    try {
      const lstat = lstatSync(srcPath)
      if (!lstat.isFile() && !lstat.isDirectory()) {
        skippedEntries.push(entry)
        continue
      }
      copyFn(srcPath, dstPath, {
        recursive: true,
        force: false,
        errorOnExist: false,
        dereference: false,
        filter: (src) => {
          const name = src.split(/[\\/]/).pop() ?? ""
          if (isTransientUserDataEntry(name)) return false
          try {
            const st = lstatSync(src)
            return st.isFile() || st.isDirectory()
          } catch {
            return false
          }
        },
      })
      copiedEntries.push(entry)
    } catch {
      failedEntries.push(entry)
    }
  }

  if (failedEntries.length > 0) {
    return { status: "partial_failure", legacyDir, targetDir, copiedEntries, skippedEntries, failedEntries }
  }

  try {
    unlinkSync(inProgressMarkerPath)
  } catch {
    // best-effort cleanup
  }

  writeFileSync(
    markerPath,
    `${JSON.stringify(
      {
        migratedAt: new Date().toISOString(),
        from: legacyDir,
        copiedEntries,
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  )

  return { status: "migrated", legacyDir, targetDir, copiedEntries, skippedEntries, failedEntries }
}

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
