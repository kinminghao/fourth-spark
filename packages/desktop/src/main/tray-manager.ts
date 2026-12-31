import { existsSync } from "node:fs"
import { join } from "node:path"
import { Menu, type MenuItemConstructorOptions, nativeImage, Tray } from "electron"
import { isSafeExternalUrl } from "../engine/url-guard"
import type { EngineStatusSnapshot, WslDistroInfo } from "../shared/engine-types"

export interface TrayActions {
  showWindow: () => void
  openInBrowser: (url: string) => void
  switchToRemote: () => void
  switchToLocal: () => void
  switchToWslDistro?: (distro: string) => void
  refreshWslDistros?: () => void
  restartLocal: () => void
  openLogs: () => void
  installCli: () => void
  migrateFromDocker?: () => void
  quitApp: () => void
}

export interface TrayManagerOptions {
  appVersion: string
  resourcesPath?: string
  devBuildResourcesDir: string
  actions: TrayActions
}

export class TrayManager {
  private readonly appVersion: string
  private readonly resourcesPath?: string
  private readonly devBuildResourcesDir: string
  private readonly actions: TrayActions
  private tray: Tray | null = null
  private lastSnapshot: EngineStatusSnapshot | null = null
  private wslDistros: WslDistroInfo[] = []
  private configuredWslDistro: string | null = null

  constructor(options: TrayManagerOptions) {
    this.appVersion = options.appVersion
    this.resourcesPath = options.resourcesPath
    this.devBuildResourcesDir = options.devBuildResourcesDir
    this.actions = options.actions
  }

  isAvailable(): boolean {
    return this.tray !== null && !this.tray.isDestroyed()
  }

  init(initialStatus: EngineStatusSnapshot): boolean {
    const iconPath = this.resolveTrayIconPath()
    if (!iconPath) {
      return false
    }

    try {
      const image = nativeImage.createFromPath(iconPath)
      if (image.isEmpty()) {
        return false
      }
      if (process.platform === "darwin") {
        image.setTemplateImage(true)
      }
      const tray = new Tray(image)
      tray.setToolTip(`Fourth Spark v${this.appVersion}`)
      tray.on("click", () => {
        if (process.platform !== "darwin") {
          this.actions.showWindow()
        }
      })
      tray.on("double-click", () => {
        this.actions.showWindow()
      })
      this.tray = tray
      this.update(initialStatus)
      return true
    } catch {
      this.tray = null
      return false
    }
  }

  setWslDistros(distros: WslDistroInfo[], configuredWslDistro?: string | null): void {
    this.wslDistros = [...distros]
    if (configuredWslDistro !== undefined) {
      this.configuredWslDistro = configuredWslDistro
    }
    if (this.lastSnapshot) {
      this.update(this.lastSnapshot)
    }
  }

  update(snapshot: EngineStatusSnapshot): void {
    this.lastSnapshot = snapshot
    if (!this.tray || this.tray.isDestroyed()) return

    const isWin = process.platform === "win32"
    const readyUrl = snapshot.ready?.url && isSafeExternalUrl(snapshot.ready.url) ? snapshot.ready.url : null
    const statusLabel = formatTrayStatusLabel(this.appVersion, snapshot)
    const activeWslDistro = snapshot.ready?.wslDistro ?? this.configuredWslDistro

    const wslSubmenu: MenuItemConstructorOptions[] =
      isWin && this.actions.switchToWslDistro
        ? [
            {
              label: "WSL 发行版",
              submenu: [
                ...(this.wslDistros.length > 0
                  ? this.wslDistros.map<MenuItemConstructorOptions>((d) => ({
                      label: d.isDefault ? `${d.name} (默认)` : d.name,
                      type: "radio",
                      checked: d.name === activeWslDistro,
                      click: () => this.actions.switchToWslDistro?.(d.name),
                    }))
                  : [
                      {
                        label: "未检测到可用的 WSL2 发行版",
                        enabled: false,
                      },
                    ]),
                { type: "separator" },
                {
                  label: "重新检测 WSL 发行版",
                  click: () => this.actions.refreshWslDistros?.(),
                },
              ],
            },
          ]
        : []

    const menu = Menu.buildFromTemplate([
      {
        label: statusLabel,
        enabled: false,
      },
      { type: "separator" },
      {
        label: "显示窗口",
        click: () => this.actions.showWindow(),
      },
      {
        label: "在默认浏览器中打开",
        enabled: Boolean(readyUrl),
        click: () => {
          if (readyUrl) this.actions.openInBrowser(readyUrl)
        },
      },
      { type: "separator" },
      {
        label: "切换到远程服务器...",
        click: () => this.actions.switchToRemote(),
      },
      ...(snapshot.mode === "remote"
        ? [
            {
              label: isWin ? "切回 WSL2 托管引擎" : "切回本地托管引擎",
              click: () => this.actions.switchToLocal(),
            },
          ]
        : []),
      ...wslSubmenu,
      {
        label: snapshot.mode === "remote" ? "重新连接远程服务器" : isWin ? "重启 WSL2 引擎" : "重启引擎",
        enabled: snapshot.capabilities.canRestart,
        click: () => this.actions.restartLocal(),
      },
      {
        label: isWin ? "查看 WSL 日志" : "查看日志",
        enabled: snapshot.capabilities.canOpenLocalLogs,
        click: () => this.actions.openLogs(),
      },
      {
        label: isWin ? "在 WSL 中安装 CLI 到 PATH..." : "安装 CLI 到 PATH...",
        enabled: snapshot.capabilities.canInstallCli,
        click: () => this.actions.installCli(),
      },
      ...(snapshot.capabilities.canMigrateFromDocker && this.actions.migrateFromDocker
        ? [
            {
              label: "从旧版 Docker 迁移数据...",
              enabled: snapshot.state !== "stopping" && snapshot.phase !== "db_migrating",
              click: () => this.actions.migrateFromDocker?.(),
            },
          ]
        : []),
      { type: "separator" },
      {
        label: "完全退出 Fourth Spark",
        click: () => this.actions.quitApp(),
      },
    ])

    this.tray.setToolTip(statusLabel)
    this.tray.setContextMenu(menu)
  }

  destroy(): void {
    if (this.tray && !this.tray.isDestroyed()) {
      this.tray.destroy()
    }
    this.tray = null
  }

  private resolveTrayIconPath(): string | null {
    const filenames =
      process.platform === "darwin"
        ? ["trayTemplate.png"]
        : process.platform === "win32"
          ? ["icon.ico", "tray-linux.png"]
          : ["tray-linux.png"]
    const candidates: string[] = []
    for (const filename of filenames) {
      if (this.resourcesPath) {
        candidates.push(join(this.resourcesPath, "tray", filename))
      }
      candidates.push(join(this.devBuildResourcesDir, filename))
    }

    for (const candidate of candidates) {
      if (existsSync(candidate)) {
        return candidate
      }
    }
    return null
  }
}

function formatTrayStatusLabel(appVersion: string, snapshot: EngineStatusSnapshot): string {
  const ver = `Fourth Spark v${appVersion}`
  if (snapshot.mode === "remote") {
    if (snapshot.state === "ready" && snapshot.ready) {
      return `${ver} · 远程 (${snapshot.ready.host}:${snapshot.ready.port})`
    }
    if (snapshot.state === "degraded") {
      return `${ver} · 远程连接异常`
    }
    if (snapshot.state === "starting") {
      return `${ver} · 正在连接远程服务器...`
    }
    if (snapshot.state === "error") {
      return `${ver} · 远程连接失败`
    }
    return `${ver} · 远程模式`
  }

  const enginePrefix =
    snapshot.mode === "wsl"
      ? snapshot.ready?.wslDistro
        ? `${ver} · WSL2 (${snapshot.ready.wslDistro})`
        : `${ver} · WSL2`
      : ver

  switch (snapshot.state) {
    case "ready":
      return snapshot.ready
        ? `${enginePrefix} · 运行中 (${snapshot.ready.host}:${snapshot.ready.port})`
        : `${enginePrefix} · 运行中`
    case "starting":
      if (snapshot.phase === "db_migrating") {
        return `${enginePrefix} · 正在迁移旧版数据...`
      }
      return snapshot.progress !== undefined
        ? `${enginePrefix} · 启动中 (${snapshot.progress}%)`
        : `${enginePrefix} · 启动中...`
    case "stopping":
      return `${enginePrefix} · 正在停止...`
    case "error":
      return `${enginePrefix} · 启动异常 (${snapshot.error?.code ?? "ERROR"})`
    case "stopped":
      return `${enginePrefix} · 已停止`
    default:
      return enginePrefix
  }
}
