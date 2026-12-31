import type { DesktopDbMode } from "./desktop-protocol"

export type EngineMode = "local" | "remote" | "wsl"

export type WslPreflightCode = "WSL_NOT_INSTALLED" | "WSL_NO_DISTRO" | "WSL_VERSION_1_ONLY" | "WSL_READY"

export type WslNotInstalledReason =
  | "missing_binary"
  | "feature_disabled"
  | "virtualization_disabled"
  | "kernel_update_required"
  | "unknown_error"

export interface WslDistroInfo {
  name: string
  state: string
  version: 1 | 2
  isDefault: boolean
  isSystem: boolean
}

export interface WslPreflightResult {
  code: WslPreflightCode
  reason?: WslNotInstalledReason
  selectedDistro: string | null
  allDistros: WslDistroInfo[]
  userDistros: WslDistroInfo[]
  wsl2Distros: WslDistroInfo[]
  wsl1Distros: WslDistroInfo[]
  recommendedCommand?: string
  rawStatusOutput?: string
  rawListOutput?: string
  fallbackFromMissingDistro?: string
}

export interface WslPreflightErrorMeta {
  code: WslPreflightCode
  reason?: WslNotInstalledReason
  recommendedCommand?: string
  wsl1Distros?: string[]
  availableWsl2Distros?: string[]
}

export interface WslActionResult {
  launched: boolean
  displayCommand?: string
  error?: string
}

export type EngineLifecycleState = "idle" | "starting" | "ready" | "degraded" | "stopping" | "stopped" | "error"

/**
 * Unified boot phases covering Phase 1C embedded PostgreSQL phases,
 * remote server connection, and Phase 3 Windows WSL2 preflight/sync phases
 * so the Splash UI needs zero rewrites in Phase 3.
 */
export type EngineBootPhase =
  | "wsl_check"
  | "wsl_sync"
  | "db_migrating"
  | "connecting"
  | "pg_download"
  | "pg_init"
  | "pg_start"
  | "migrate"
  | "http_start"

export interface EngineReadyInfo {
  mode: EngineMode
  url: string
  version: string
  host: string
  port: number
  pid?: number
  /** True when attached to an already-running external local CLI instance. */
  attachedExisting?: boolean
  /** Active WSL2 distribution name when running in WSL bridge mode. */
  wslDistro?: string
  /** Network mode used to reach the WSL2 sidecar from Windows host. */
  networkMode?: "localhost" | "wsl-eth0-fallback"
  db?: {
    mode: DesktopDbMode
    host: string | null
    port: number | null
    version: string | null
  }
}

export interface EngineErrorInfo {
  code: string
  message: string
  fatal: boolean
  stderrTail?: string[]
  /** Populated on INSTANCE_LOCKED when a healthy local CLI instance is detected. */
  existingInstanceUrl?: string
  /** Structured WSL2 preflight metadata for Boot UI guided recovery. */
  wslPreflight?: WslPreflightErrorMeta
}

export interface EngineStatusSnapshot {
  mode: EngineMode
  state: EngineLifecycleState
  capabilities: EngineCapabilities
  phase?: EngineBootPhase
  progress?: number
  message?: string
  ready?: EngineReadyInfo
  error?: EngineErrorInfo
  updatedAt: number
}

export type EngineAdapterEvent =
  | { type: "status"; snapshot: EngineStatusSnapshot }
  | { type: "log"; stream: "stderr" | "stdout"; line: string }

export interface EngineCapabilities {
  canRestart: boolean
  canOpenLocalLogs: boolean
  canInstallCli: boolean
  canMigrateFromDocker: boolean
  supportsPgProgress: boolean
}

export interface DockerMigrationReport {
  container: string
  dumpPath: string
  sourceTables: string[]
  targetTables: string[]
  missingTables: string[]
  preMigrateBackupPath?: string | null
  autoStartedContainer?: boolean
  migrationsApplied?: boolean
  sourceVolume?: string
  usedEphemeralContainer?: boolean
}

export interface DockerMigrationProgress {
  step?: string
  message: string
}

export interface DockerMigrationResult {
  report: DockerMigrationReport
  message: string
}

export interface EngineStartOptions {
  /** Preferred local port (defaults to 3000 to keep localStorage origin stable). */
  preferredPort?: number
  /** Custom data directory (defaults to ~/.fourth-spark). */
  dataDir?: string
  /** Target URL for remote mode. */
  remoteUrl?: string
  /** Optional target distro for Phase 3 WSL mode. */
  wslDistro?: string
  /** Allow attaching to an already-running healthy local CLI instance. */
  attachIfRunning?: boolean
}

export interface EngineLogLocation {
  dir: string
  file?: string
}

export interface EngineAdapter {
  readonly mode: EngineMode
  readonly capabilities: EngineCapabilities
  start(options?: EngineStartOptions): Promise<EngineReadyInfo>
  stop(reason?: string): Promise<void>
  getStatus(): EngineStatusSnapshot
  onEvent(listener: (event: EngineAdapterEvent) => void): () => void
  getLogLocation(): Promise<EngineLogLocation | null>
  migrateFromDocker?(
    onProgress?: (event: DockerMigrationProgress) => void,
    options?: { dataDir?: string; wslDistro?: string },
  ): Promise<DockerMigrationResult>
}

export interface DesktopPublicConfig {
  mode: EngineMode
  remoteUrl: string | null
  preferredPort: number
  wslDistro: string | null
}

export interface CliInstallSkippedTarget {
  path: string
  reason: string
}

export interface CliInstallResult {
  ok: boolean
  binaryPath: string
  symlinks: string[]
  inPath: boolean
  needsElevation?: boolean
  elevationCommand?: string
  pathExportHint?: string
  skippedTargets?: CliInstallSkippedTarget[]
  version?: string
  error?: string
}
