import { execFile } from "node:child_process"
import { mkdirSync } from "node:fs"
import { join, resolve } from "node:path"
import { app, clipboard, dialog, shell } from "electron"
import {
  buildMacElevatedSymlinkOsascriptArgs,
  installCliFromBundledBinary,
  syncInstalledCliIfNeeded,
} from "../engine/cli-installer"
import { EngineManager } from "../engine/engine-manager"
import { LocalSidecarAdapter, resolveSidecarCommand } from "../engine/local-sidecar-adapter"
import { RemoteServerAdapter } from "../engine/remote-server-adapter"
import { resolveShellPath } from "../engine/shell-path"
import { isSafeExternalUrl } from "../engine/url-guard"
import { WslBridgeAdapter } from "../engine/wsl-bridge-adapter"
import type { CliInstallResult, WslDistroInfo, WslPreflightResult } from "../shared/engine-types"
import { installApplicationMenu } from "./app-menu"
import { registerIpcHandlers } from "./ipc-handlers"
import { TrayManager } from "./tray-manager"
import { WindowManager } from "./window-manager"

// Aligned above LocalSidecarAdapter escalation total (12s stdin + 5s SIGTERM + 2s SIGKILL = 19s)
const MAX_QUIT_WAIT_MS = 20_000

// Ensure Electron derives userData as ".../Fourth Spark" instead of workspace package name "desktop"
app.setName("Fourth Spark")

const gotSingleInstanceLock = app.requestSingleInstanceLock()
if (!gotSingleInstanceLock) {
  app.quit()
} else {
  bootstrapDesktopApp()
}

function bootstrapDesktopApp(): void {
  // Never use __dirname here: Bun.build({ target: "node", format: "cjs" }) statically
  // inlines __dirname to the CI/build machine's source path, breaking packaged apps.
  const appRoot = app.getAppPath()
  const distDir = join(appRoot, "dist")
  const devRepoRoot = app.isPackaged ? undefined : resolve(appRoot, "../..")
  const devBuildResourcesDir = join(appRoot, "build-resources")
  const resourcesPath = app.isPackaged ? process.resourcesPath : undefined
  const appVersion = app.getVersion()

  let isQuitting = false
  let cleanShutdownDone = false
  let shutdownInFlight: Promise<void> | null = null

  const engineManager = new EngineManager({
    appVersion,
    platform: process.platform,
    createAdapter: (mode) => {
      switch (mode) {
        case "local":
          return new LocalSidecarAdapter({
            resourcesPath,
            devRepoRoot,
          })
        case "remote":
          return new RemoteServerAdapter()
        case "wsl":
          return new WslBridgeAdapter({
            resourcesPath,
            devRepoRoot,
          })
      }
    },
  })

  let trayManager: TrayManager | null = null
  let cachedWslDistros: WslDistroInfo[] = []
  let cachedActiveWslDistro: string | null = engineManager.getConfig().wslDistro

  const windowManager = new WindowManager({
    engineManager,
    appVersion,
    distDir,
    resourcesPath,
    devBuildResourcesDir,
    shouldHideOnClose: () => {
      if (isQuitting) return false
      if (process.platform === "darwin") return true
      return Boolean(trayManager?.isAvailable())
    },
  })

  const resolveBundledCliBinary = (): string | null => {
    const resolved = resolveSidecarCommand({
      resourcesPath,
      devRepoRoot,
    })
    return resolved?.binaryPath ?? null
  }

  const runCliInstall = async (options?: {
    target?: "user" | "system"
    interactive?: boolean
  }): Promise<CliInstallResult> => {
    if (engineManager.getConfig().mode === "wsl") {
      const wslResult = await engineManager.installWslCli()
      if (!options?.interactive) {
        return wslResult
      }
      if (!wslResult.ok) {
        await dialog.showMessageBox({
          type: "error",
          title: "安装 WSL CLI 失败",
          message: "无法在 WSL 中安装 fourth-spark CLI",
          detail: wslResult.error,
        })
        return wslResult
      }

      const activeDistro = engineManager.getStatus().ready?.wslDistro ?? engineManager.getConfig().wslDistro ?? "WSL2"
      const details = [
        `WSL 发行版：${activeDistro}`,
        `二进制位置：${wslResult.binaryPath}`,
        ...(wslResult.symlinks.length > 0 ? [`已创建软链：${wslResult.symlinks.join(", ")}`] : []),
        ...(wslResult.skippedTargets && wslResult.skippedTargets.length > 0
          ? [`已跳过：${wslResult.skippedTargets.map((s) => `${s.path} (${s.reason})`).join("; ")}`]
          : []),
        ...(wslResult.pathExportHint
          ? [`当前 WSL PATH 未包含安装目录，可将以下内容加入 ~/.bashrc 或 ~/.zshrc：\n${wslResult.pathExportHint}`]
          : ["已在 WSL 中配置生效，打开 WSL 终端即可直接运行 fourth-spark --version。"]),
      ]
      const buttons = wslResult.pathExportHint ? ["复制 PATH 配置命令", "好的"] : ["好的"]
      const { response } = await dialog.showMessageBox({
        type: "info",
        title: "WSL CLI 安装完成",
        message: `已在 WSL (${activeDistro}) 中安装 Fourth Spark CLI`,
        detail: details.join("\n\n"),
        buttons,
        defaultId: 0,
      })
      if (wslResult.pathExportHint && response === 0) {
        clipboard.writeText(wslResult.pathExportHint)
      }
      return wslResult
    }

    const sourceBinary = resolveBundledCliBinary()
    if (!sourceBinary) {
      const failResult: CliInstallResult = {
        ok: false,
        binaryPath: "",
        symlinks: [],
        inPath: false,
        error: "未找到已编译的 fourth-spark 单二进制（开发模式请先运行 bash scripts/build.sh）。",
      }
      if (options?.interactive) {
        await dialog.showMessageBox({
          type: "error",
          title: "安装 CLI 失败",
          message: failResult.error ?? "安装失败",
        })
      }
      return failResult
    }

    const resolvedPath = await resolveShellPath()
    const result = installCliFromBundledBinary({
      sourceBinaryPath: sourceBinary,
      bundledVersion: appVersion,
      resolvedPath,
      target: options?.target,
    })

    if (!options?.interactive) {
      return result
    }

    if (!result.ok) {
      await dialog.showMessageBox({
        type: "error",
        title: "安装 CLI 失败",
        message: "无法安装 fourth-spark CLI",
        detail: result.error,
      })
      return result
    }

    if (process.platform === "darwin" && result.needsElevation && result.elevationCommand) {
      const { response } = await dialog.showMessageBox({
        type: "info",
        title: "CLI 已安装到用户目录",
        message: "已安装 fourth-spark 到 ~/.fourth-spark/bin/fourth-spark",
        detail: [
          `已创建用户软链：${result.symlinks.join(", ") || "无"}`,
          "/usr/local/bin 当前不可写，您可以授权创建全局软链，或复制命令到终端执行：",
          result.elevationCommand,
        ].join("\n\n"),
        buttons: ["授权创建 /usr/local/bin 软链", "复制命令", "完成"],
        defaultId: 0,
        cancelId: 2,
      })

      if (response === 0) {
        const elevated = await runMacElevatedSymlink(result.binaryPath, "/usr/local/bin/fourth-spark")
        if (elevated.ok) {
          await dialog.showMessageBox({
            type: "info",
            title: "CLI 安装完成",
            message: "已成功创建 /usr/local/bin/fourth-spark 软链",
            detail: "现在可在任意新终端窗口中运行 fourth-spark --version。",
          })
        } else {
          await dialog.showMessageBox({
            type: "warning",
            title: "未能创建系统软链",
            message: elevated.error ?? "授权已取消",
            detail: `您仍可手动执行：\n${result.elevationCommand}`,
          })
        }
      } else if (response === 1) {
        clipboard.writeText(result.elevationCommand)
      }
      return result
    }

    const details = [
      `二进制位置：${result.binaryPath}`,
      ...(result.symlinks.length > 0 ? [`已创建软链：${result.symlinks.join(", ")}`] : []),
      ...(result.skippedTargets && result.skippedTargets.length > 0
        ? [`已跳过：${result.skippedTargets.map((s) => `${s.path} (${s.reason})`).join("; ")}`]
        : []),
      ...(result.pathExportHint
        ? [`当前 PATH 未包含安装目录，可将以下内容加入 shell 配置：\n${result.pathExportHint}`]
        : ["已检测到 PATH 配置生效，可在终端中直接运行 fourth-spark --version。"]),
    ]

    const buttons = result.pathExportHint ? ["复制 PATH 配置命令", "好的"] : ["好的"]
    const { response } = await dialog.showMessageBox({
      type: "info",
      title: "CLI 安装完成",
      message: `Fourth Spark CLI (${appVersion}) 已安装`,
      detail: details.join("\n\n"),
      buttons,
      defaultId: 0,
    })

    if (result.pathExportHint && response === 0) {
      clipboard.writeText(result.pathExportHint)
    }

    return result
  }

  const openLogsAction = async () => {
    const loc = await engineManager.getLogLocation()
    if (!loc) return
    try {
      if (!loc.dir.startsWith("\\\\")) {
        mkdirSync(loc.dir, { recursive: true })
      }
      await shell.openPath(loc.dir)
    } catch {
      // ignore
    }
  }

  const openInBrowserAction = () => {
    const url = engineManager.getStatus().ready?.url
    if (url && isSafeExternalUrl(url)) {
      void shell.openExternal(url)
    }
  }

  const quitAppAction = () => {
    isQuitting = true
    app.quit()
  }

  app.on("second-instance", () => {
    windowManager.showAndFocus()
  })

  app.on("activate", () => {
    windowManager.showAndFocus()
  })

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin" && !trayManager?.isAvailable()) {
      isQuitting = true
      app.quit()
    }
  })

  app.on("before-quit", (event) => {
    if (cleanShutdownDone) return
    event.preventDefault()
    isQuitting = true
    if (shutdownInFlight) return

    shutdownInFlight = Promise.race([
      engineManager.stop("DESKTOP_SHUTDOWN"),
      new Promise<void>((resolveTimer) => setTimeout(resolveTimer, MAX_QUIT_WAIT_MS)),
    ]).finally(() => {
      trayManager?.destroy()
      cleanShutdownDone = true
      shutdownInFlight = null
      app.quit()
    })
  })

  const switchToManagedAction = () => {
    windowManager.setSuppressAutoNavigate(false)
    void windowManager.loadBootScreen()
    void engineManager.switchToDefaultManagedMode().catch(() => undefined)
  }

  const switchToWslDistroAction = (distro: string) => {
    cachedActiveWslDistro = distro
    windowManager.setSuppressAutoNavigate(false)
    void windowManager.loadBootScreen()
    void engineManager.switchToWsl({ distro }).catch(() => undefined)
  }

  const rebuildAppMenu = () => {
    installApplicationMenu({
      showWindow: () => windowManager.showAndFocus(),
      openInBrowser: openInBrowserAction,
      switchToRemote: () => void windowManager.openRemoteConfigView(),
      switchToLocal: switchToManagedAction,
      switchToWslDistro: switchToWslDistroAction,
      refreshWslDistros: () => void refreshWslDistrosAction(),
      wslDistros: cachedWslDistros,
      activeWslDistro: cachedActiveWslDistro,
      restartEngine: () => {
        windowManager.setSuppressAutoNavigate(false)
        void windowManager.loadBootScreen()
        void engineManager.restart().catch(() => undefined)
      },
      openLogs: () => void openLogsAction(),
      copyDiagnostics: () => {
        clipboard.writeText(engineManager.buildDiagnosticsReport())
      },
      installCli: () => void runCliInstall({ interactive: true }),
      quitApp: quitAppAction,
    })
  }

  const applyDetectedWslStatus = (preflight: WslPreflightResult) => {
    cachedWslDistros = preflight.wsl2Distros
    cachedActiveWslDistro =
      engineManager.getStatus().ready?.wslDistro ?? preflight.selectedDistro ?? engineManager.getConfig().wslDistro
    trayManager?.setWslDistros(cachedWslDistros, cachedActiveWslDistro)
    rebuildAppMenu()
  }

  const refreshWslDistrosAction = async () => {
    if (process.platform !== "win32") return
    try {
      const preflight = await engineManager.detectWsl()
      applyDetectedWslStatus(preflight)
    } catch {
      // non-fatal
    }
  }

  void app.whenReady().then(async () => {
    registerIpcHandlers({
      engineManager,
      windowManager,
      installCli: (options) => runCliInstall({ ...options, interactive: false }),
      onWslStatusDetected: applyDetectedWslStatus,
    })

    rebuildAppMenu()

    trayManager = new TrayManager({
      appVersion,
      resourcesPath,
      devBuildResourcesDir,
      actions: {
        showWindow: () => windowManager.showAndFocus(),
        openInBrowser: (url) => {
          if (isSafeExternalUrl(url)) {
            void shell.openExternal(url)
          }
        },
        switchToRemote: () => void windowManager.openRemoteConfigView(),
        switchToLocal: switchToManagedAction,
        switchToWslDistro: switchToWslDistroAction,
        refreshWslDistros: () => void refreshWslDistrosAction(),
        restartLocal: () => {
          windowManager.setSuppressAutoNavigate(false)
          void windowManager.loadBootScreen()
          void engineManager.restart().catch(() => undefined)
        },
        openLogs: () => void openLogsAction(),
        installCli: () => void runCliInstall({ interactive: true }),
        quitApp: quitAppAction,
      },
    })
    trayManager.init(engineManager.getStatus())

    windowManager.createMainWindow()

    engineManager.onStatus((snapshot) => {
      if (snapshot.ready?.wslDistro) {
        cachedActiveWslDistro = snapshot.ready.wslDistro
        trayManager?.setWslDistros(cachedWslDistros, cachedActiveWslDistro)
        rebuildAppMenu()
      }
      trayManager?.update(snapshot)
      windowManager.sendEngineStatus(snapshot)

      if (snapshot.state === "ready" && snapshot.ready?.url) {
        windowManager.setActiveEngineUrl(snapshot.ready.url)
        if (!windowManager.isAutoNavigateSuppressed()) {
          void windowManager.loadEngineUrl(snapshot.ready.url)
        }
      } else if (snapshot.state === "error") {
        windowManager.setActiveEngineUrl(null)
        void windowManager.loadBootScreen()
      }
    })

    // Silently keep previously-installed host CLI in sync after macOS/Linux Desktop upgrades
    if (process.platform !== "win32") {
      const bundledCli = resolveBundledCliBinary()
      if (bundledCli) {
        syncInstalledCliIfNeeded({
          sourceBinaryPath: bundledCli,
          bundledVersion: appVersion,
        })
      }
    } else {
      void refreshWslDistrosAction()
    }

    // Start configured engine (local / wsl / remote); errors are surfaced on boot UI
    void engineManager.start().catch(() => undefined)
  })
}

function runMacElevatedSymlink(sourceBinary: string, linkPath: string): Promise<{ ok: boolean; error?: string }> {
  const args = buildMacElevatedSymlinkOsascriptArgs(sourceBinary, linkPath)
  return new Promise((resolvePromise) => {
    execFile("/usr/bin/osascript", args, { timeout: 60_000 }, (err) => {
      if (err) {
        resolvePromise({ ok: false, error: err.message })
      } else {
        resolvePromise({ ok: true })
      }
    })
  })
}
