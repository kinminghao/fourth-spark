import type {
  CliInstallResult,
  DesktopPublicConfig,
  EngineStatusSnapshot,
  WslActionResult,
  WslPreflightResult,
} from "./engine-types"

export type DesktopPlatform = "darwin" | "linux" | "win32" | (string & {})

export const IPC_CHANNELS = {
  GET_ENGINE_STATUS: "desktop:get-engine-status",
  ENGINE_STATUS_CHANGED: "desktop:engine-status-changed",
  GET_CONFIG: "desktop:get-config",
  RESTART_ENGINE: "desktop:restart-engine",
  SWITCH_TO_LOCAL: "desktop:switch-to-local",
  SWITCH_TO_WSL: "desktop:switch-to-wsl",
  SWITCH_TO_REMOTE: "desktop:switch-to-remote",
  GET_WSL_STATUS: "desktop:get-wsl-status",
  INSTALL_WSL: "desktop:install-wsl",
  UPGRADE_WSL_DISTRO: "desktop:upgrade-wsl-distro",
  OPEN_LOGS: "desktop:open-logs",
  COPY_DIAGNOSTICS: "desktop:copy-diagnostics",
  INSTALL_CLI: "desktop:install-cli",
  MIGRATE_FROM_DOCKER: "desktop:migrate-from-docker",
  OPEN_EXTERNAL: "desktop:open-external",
  RETURN_TO_APP: "desktop:return-to-app",
} as const

export interface OpenLogsResult {
  ok: boolean
  path?: string
  error?: string
}

export interface FourthSparkDesktopApi {
  readonly platform: DesktopPlatform
  readonly appVersion: string
  getEngineStatus(): Promise<EngineStatusSnapshot>
  onEngineStatus(cb: (snapshot: EngineStatusSnapshot) => void): () => void
  getConfig(): Promise<DesktopPublicConfig>
  restartEngine(): Promise<void>
  switchToLocalMode(options?: { attachIfRunning?: boolean }): Promise<void>
  switchToWslMode(options?: { distro?: string; attachIfRunning?: boolean }): Promise<void>
  switchToRemoteMode(remoteUrl: string): Promise<void>
  getWslStatus(): Promise<WslPreflightResult>
  installWsl(options?: { distro?: string }): Promise<WslActionResult>
  upgradeWslDistro(distro: string): Promise<WslActionResult>
  openLogs(): Promise<OpenLogsResult>
  copyDiagnostics(): Promise<void>
  installCliToPath(options?: { target?: "user" | "system" }): Promise<CliInstallResult>
  migrateFromDocker(): Promise<void>
  openExternal(url: string): Promise<boolean>
  returnToApp(): Promise<boolean>
}
