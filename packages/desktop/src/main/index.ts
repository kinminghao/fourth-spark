import { execFile } from "node:child_process"
import { mkdirSync } from "node:fs"
import { join, resolve } from "node:path"
import { app, clipboard, dialog, Notification, shell } from "electron"
import {
  buildMacElevatedSymlinkOsascriptArgs,
  installCliFromBundledBinary,
  syncInstalledCliIfNeeded,
} from "../engine/cli-installer"
import { migrateLegacyUserDataIfNeeded } from "../engine/desktop-config"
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

// Ensure Electron derives userData as ".../Vianes" instead of workspace package name "desktop"
app.setName("Vianes")

// Smoothly inherit Chromium userData (Local Storage, cookies, preferences) from legacy
// ".../Fourth Spark" on first launch after upgrading to Vianes.app. Must run before
// requestSingleInstanceLock() creates SingletonLock in target userData.
try {
  const migration = migrateLegacyUserDataIfNeeded({
    appDataDir: app.getPath("appData"),
    currentUserDataDir: app.getPath("userData"),
    argv: process.argv,
  })
  if (migration.status === "partial_failure") {
    console.warn(
      "[desktop] Legacy userData migration incomplete; will retry on next launch. Failed entries:",
      migration.failedEntries,
    )
  }
} catch (err) {
  console.warn("[desktop] Legacy userData migration skipped:", err)
}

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
  let cachedCanMigrateFromDocker = engineManager.getStatus().capabilities.canMigrateFromDocker
  let migrationInteractiveInFlight = false
  let cachedMigrateFromDockerEnabled =
    engineManager.getStatus().state !== "stopping" && engineManager.getStatus().phase !== "db_migrating"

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
        message: `已在 WSL (${activeDistro}) 中安装 Vianes CLI (fourth-spark)`,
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
      message: `Vianes CLI (${appVersion}) 已安装`,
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

  const executeDockerMigration = async (): Promise<void> => {
    const { migration } = await engineManager.migrateFromDocker()
    if (Notification.isSupported()) {
      const report = migration.report
      const bodyParts = [
        `已成功导入 ${report.sourceTables.length} 张数据表（当前共 ${report.targetTables.length} 张表）。`,
      ]
      if (report.preMigrateBackupPath) {
        bodyParts.push(`原内置库已备份至：${report.preMigrateBackupPath}`)
      }
      new Notification({
        title: "Vianes 数据迁移完成",
        body: bodyParts.join("\n"),
      }).show()
    }
  }

  const computeMigrateFromDockerEnabled = (snapshot = engineManager.getStatus()): boolean =>
    !migrationInteractiveInFlight && snapshot.state !== "stopping" && snapshot.phase !== "db_migrating"

  const runDockerMigrationInteractive = async (): Promise<void> => {
    if (migrationInteractiveInFlight) return
    const status = engineManager.getStatus()
    if (!status.capabilities.canMigrateFromDocker) return
    if (status.state === "stopping" || status.phase === "db_migrating") return

    migrationInteractiveInFlight = true
    cachedMigrateFromDockerEnabled = false
    rebuildAppMenu()

    try {
      if (status.ready?.attachedExisting) {
        await dialog.showMessageBox({
          type: "warning",
          title: "无法在附着模式下迁移",
          message: "当前连接着外部运行中的 CLI 实例",
          detail: "请先在终端停止该 CLI（fourth-spark stop），切回桌面内置托管引擎后再点击迁移。",
          buttons: ["知道了"],
          defaultId: 0,
        })
        return
      }

      const { response } = await dialog.showMessageBox({
        type: "question",
        title: "从旧版 Docker 迁移数据",
        message: "确定要从旧版 Docker 自动导入数据吗？",
        detail: [
          "1. 支持自动识别旧版容器（fourth-spark-db）或已停止/移除容器后保留的 fourth-spark_pgdata 数据卷，自动导出数据并在完成后恢复原状。",
          "2. 当前内置数据库会先自动留底备份，原有的 Docker 容器与 fourth-spark_pgdata 数据卷绝不会被修改或删除。",
          "3. 迁移期间本地服务会短暂停止并自动升级表结构，完成后将自动重启回到应用。",
        ].join("\n\n"),
        buttons: ["开始迁移", "取消"],
        defaultId: 0,
        cancelId: 1,
      })

      if (response !== 0) return

      windowManager.setSuppressAutoNavigate(false)
      windowManager.showAndFocus()
      await windowManager.loadBootScreen()
      await executeDockerMigration().catch(() => undefined)
    } finally {
      migrationInteractiveInFlight = false
      const nextEnabled = computeMigrateFromDockerEnabled()
      if (nextEnabled !== cachedMigrateFromDockerEnabled) {
        cachedMigrateFromDockerEnabled = nextEnabled
        rebuildAppMenu()
      }
    }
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
      canMigrateFromDocker: cachedCanMigrateFromDocker,
      migrateFromDockerEnabled: cachedMigrateFromDockerEnabled,
      migrateFromDocker: () => void runDockerMigrationInteractive(),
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
      migrateFromDocker: () => executeDockerMigration(),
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
        migrateFromDocker: () => void runDockerMigrationInteractive(),
        quitApp: quitAppAction,
      },
    })
    trayManager.init(engineManager.getStatus())

    windowManager.createMainWindow()

    engineManager.onStatus((snapshot) => {
      let needMenuRebuild = false
      if (snapshot.ready?.wslDistro && snapshot.ready.wslDistro !== cachedActiveWslDistro) {
        cachedActiveWslDistro = snapshot.ready.wslDistro
        trayManager?.setWslDistros(cachedWslDistros, cachedActiveWslDistro)
        needMenuRebuild = true
      }
      if (snapshot.capabilities.canMigrateFromDocker !== cachedCanMigrateFromDocker) {
        cachedCanMigrateFromDocker = snapshot.capabilities.canMigrateFromDocker
        needMenuRebuild = true
      }
      const nextMigrateEnabled = computeMigrateFromDockerEnabled(snapshot)
      if (nextMigrateEnabled !== cachedMigrateFromDockerEnabled) {
        cachedMigrateFromDockerEnabled = nextMigrateEnabled
        needMenuRebuild = true
      }
      if (needMenuRebuild) {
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
