import { existsSync } from "node:fs"
import { join } from "node:path"
import { Menu, nativeImage, Tray } from "electron"
import { isSafeExternalUrl } from "../engine/url-guard"
import type { EngineStatusSnapshot } from "../shared/engine-types"

export interface TrayActions {
  showWindow: () => void
  openInBrowser: (url: string) => void
  switchToRemote: () => void
  switchToLocal: () => void
  restartLocal: () => void
  openLogs: () => void
  installCli: () => void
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

  update(snapshot: EngineStatusSnapshot): void {
    if (!this.tray || this.tray.isDestroyed()) return

    const readyUrl = snapshot.ready?.url && isSafeExternalUrl(snapshot.ready.url) ? snapshot.ready.url : null
    const statusLabel = formatTrayStatusLabel(this.appVersion, snapshot)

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
              label: "切回本地托管引擎",
              click: () => this.actions.switchToLocal(),
            },
          ]
        : []),
      {
        label: snapshot.mode === "remote" ? "重新连接远程服务器" : "重启引擎",
        enabled: snapshot.capabilities.canRestart,
        click: () => this.actions.restartLocal(),
      },
      {
        label: "查看日志",
        enabled: snapshot.capabilities.canOpenLocalLogs,
        click: () => this.actions.openLogs(),
      },
      {
        label: "安装 CLI 到 PATH...",
        enabled: snapshot.capabilities.canInstallCli,
        click: () => this.actions.installCli(),
      },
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
    const filename = process.platform === "darwin" ? "trayTemplate.png" : "tray-linux.png"
    const candidates: string[] = []
    if (this.resourcesPath) {
      candidates.push(join(this.resourcesPath, "tray", filename))
    }
    candidates.push(join(this.devBuildResourcesDir, filename))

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

  switch (snapshot.state) {
    case "ready":
      return snapshot.ready ? `${ver} · 运行中 (${snapshot.ready.host}:${snapshot.ready.port})` : `${ver} · 运行中`
    case "starting":
      return snapshot.progress !== undefined ? `${ver} · 启动中 (${snapshot.progress}%)` : `${ver} · 启动中...`
    case "stopping":
      return `${ver} · 正在停止...`
    case "error":
      return `${ver} · 启动异常 (${snapshot.error?.code ?? "ERROR"})`
    case "stopped":
      return `${ver} · 已停止`
    default:
      return ver
  }
}
