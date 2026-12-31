import { mkdirSync } from "node:fs"
import { clipboard, type IpcMainInvokeEvent, ipcMain, shell } from "electron"
import type { EngineManager } from "../engine/engine-manager"
import { assertTrustedBootOrigin, isSafeExternalUrl } from "../engine/url-guard"
import {
  assertValidWslDistroName,
  buildWslInstallPowerShellArgs,
  buildWslUpgradePowerShellArgs,
  launchElevatedWslCommand,
} from "../engine/wsl-detector"
import type { CliInstallResult, WslActionResult, WslPreflightResult } from "../shared/engine-types"
import { IPC_CHANNELS, type OpenLogsResult } from "../shared/ipc-channels"
import type { WindowManager } from "./window-manager"

export interface IpcHandlersDeps {
  engineManager: EngineManager
  windowManager: WindowManager
  installCli: (options?: { target?: "user" | "system" }) => Promise<CliInstallResult>
  migrateFromDocker?: () => Promise<void>
  onWslStatusDetected?: (result: WslPreflightResult) => void
}

export function registerIpcHandlers(deps: IpcHandlersDeps): void {
  const { engineManager, windowManager, installCli } = deps

  const assertTrustedSender = (event: IpcMainInvokeEvent) => {
    // P1-3: Require a valid mainFrame senderFrame and never fall back to webContents.getURL()
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame) {
      const err = new Error("Untrusted IPC sender: only mainFrame is allowed")
      ;(err as Error & { code?: string }).code = "UNTRUSTED_IPC_ORIGIN"
      throw err
    }
    assertTrustedBootOrigin(event.senderFrame.url, windowManager.getBootFileUrl())
  }

  ipcMain.handle(IPC_CHANNELS.GET_ENGINE_STATUS, (event) => {
    assertTrustedSender(event)
    return engineManager.getStatus()
  })

  ipcMain.handle(IPC_CHANNELS.GET_CONFIG, (event) => {
    assertTrustedSender(event)
    return engineManager.getConfig()
  })

  ipcMain.handle(IPC_CHANNELS.RESTART_ENGINE, async (event) => {
    assertTrustedSender(event)
    windowManager.setSuppressAutoNavigate(false)
    await engineManager.restart()
  })

  ipcMain.handle(IPC_CHANNELS.SWITCH_TO_LOCAL, async (event, options?: { attachIfRunning?: boolean }) => {
    assertTrustedSender(event)
    windowManager.setSuppressAutoNavigate(false)
    await engineManager.switchToLocal({
      attachIfRunning: Boolean(options?.attachIfRunning),
    })
  })

  ipcMain.handle(
    IPC_CHANNELS.SWITCH_TO_WSL,
    async (event, options?: { distro?: unknown; attachIfRunning?: boolean }) => {
      assertTrustedSender(event)
      let validatedDistro: string | undefined
      if (options?.distro !== undefined) {
        if (typeof options.distro !== "string") {
          throw new Error("WSL distro must be a string")
        }
        validatedDistro = assertValidWslDistroName(options.distro)
      }
      windowManager.setSuppressAutoNavigate(false)
      await engineManager.switchToWsl({
        ...(validatedDistro !== undefined ? { distro: validatedDistro } : {}),
        attachIfRunning: Boolean(options?.attachIfRunning),
      })
    },
  )

  ipcMain.handle(IPC_CHANNELS.SWITCH_TO_REMOTE, async (event, remoteUrl: unknown) => {
    assertTrustedSender(event)
    if (typeof remoteUrl !== "string") {
      throw new Error("Remote URL must be a string")
    }
    windowManager.setSuppressAutoNavigate(false)
    await engineManager.switchToRemote(remoteUrl)
  })

  ipcMain.handle(IPC_CHANNELS.GET_WSL_STATUS, async (event): Promise<WslPreflightResult> => {
    assertTrustedSender(event)
    const status = await engineManager.detectWsl()
    deps.onWslStatusDetected?.(status)
    return status
  })

  ipcMain.handle(IPC_CHANNELS.INSTALL_WSL, async (event, options?: { distro?: unknown }): Promise<WslActionResult> => {
    assertTrustedSender(event)
    const distro = typeof options?.distro === "string" && options.distro.trim() ? options.distro.trim() : "Ubuntu"
    try {
      const invocation = buildWslInstallPowerShellArgs(distro)
      return launchElevatedWslCommand(invocation)
    } catch (err) {
      return {
        launched: false,
        error: err instanceof Error ? err.message : String(err),
      }
    }
  })

  ipcMain.handle(IPC_CHANNELS.UPGRADE_WSL_DISTRO, async (event, distro: unknown): Promise<WslActionResult> => {
    assertTrustedSender(event)
    if (typeof distro !== "string" || !distro.trim()) {
      return { launched: false, error: "WSL 发行版名称无效" }
    }
    const target = distro.trim()
    try {
      const preflight = await engineManager.detectWsl()
      deps.onWslStatusDetected?.(preflight)
      const allowedWsl1Distros = preflight.wsl1Distros.map((d) => d.name)
      const invocation = buildWslUpgradePowerShellArgs(target, { allowedWsl1Distros })
      return launchElevatedWslCommand(invocation)
    } catch (err) {
      return {
        launched: false,
        error: err instanceof Error ? err.message : String(err),
      }
    }
  })

  ipcMain.handle(IPC_CHANNELS.OPEN_LOGS, async (event): Promise<OpenLogsResult> => {
    assertTrustedSender(event)
    const loc = await engineManager.getLogLocation()
    if (!loc) {
      return { ok: false, error: "当前模式无本地日志目录" }
    }
    try {
      // Skip mkdirSync for Windows UNC paths (\\wsl.localhost\...); WslBridgeAdapter creates them inside WSL
      if (!loc.dir.startsWith("\\\\")) {
        mkdirSync(loc.dir, { recursive: true })
      }
      const openErr = await shell.openPath(loc.dir)
      if (openErr) {
        return { ok: false, path: loc.dir, error: openErr }
      }
      return { ok: true, path: loc.dir }
    } catch (err) {
      return {
        ok: false,
        path: loc.dir,
        error: err instanceof Error ? err.message : String(err),
      }
    }
  })

  ipcMain.handle(IPC_CHANNELS.COPY_DIAGNOSTICS, (event) => {
    assertTrustedSender(event)
    const report = engineManager.buildDiagnosticsReport()
    clipboard.writeText(report)
  })

  ipcMain.handle(IPC_CHANNELS.INSTALL_CLI, async (event, options?: { target?: "user" | "system" }) => {
    assertTrustedSender(event)
    return installCli(options)
  })

  ipcMain.handle(IPC_CHANNELS.MIGRATE_FROM_DOCKER, async (event) => {
    assertTrustedSender(event)
    if (engineManager.getStatus().ready?.attachedExisting) {
      const err = new Error("当前连接着外部运行中的 CLI 实例，请先停止该 CLI（fourth-spark stop）后再迁移")
      ;(err as Error & { code?: string }).code = "INSTANCE_LOCKED"
      throw err
    }
    windowManager.setSuppressAutoNavigate(false)
    if (deps.migrateFromDocker) {
      await deps.migrateFromDocker()
      return
    }
    await engineManager.migrateFromDocker()
  })

  ipcMain.handle(IPC_CHANNELS.OPEN_EXTERNAL, async (event, url: unknown): Promise<boolean> => {
    assertTrustedSender(event)
    if (typeof url !== "string" || !isSafeExternalUrl(url)) {
      return false
    }
    await shell.openExternal(url)
    return true
  })

  // P2-2: Return to the already-running engine UI without restarting the active engine
  ipcMain.handle(IPC_CHANNELS.RETURN_TO_APP, async (event): Promise<boolean> => {
    assertTrustedSender(event)
    const readyUrl = engineManager.getStatus().ready?.url
    if (!readyUrl || !isSafeExternalUrl(readyUrl)) {
      return false
    }
    windowManager.setSuppressAutoNavigate(false)
    await windowManager.loadEngineUrl(readyUrl)
    return true
  })
}
