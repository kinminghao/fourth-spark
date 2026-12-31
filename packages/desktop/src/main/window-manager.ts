import { existsSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { BrowserWindow, Notification, nativeTheme, screen, session, shell } from "electron"
import type { EngineManager } from "../engine/engine-manager"
import { isAllowedNavigationTarget, isSafeExternalUrl, isSameOrigin, isTrustedBootOrigin } from "../engine/url-guard"
import type { EngineStatusSnapshot } from "../shared/engine-types"
import { IPC_CHANNELS } from "../shared/ipc-channels"

const ALLOWED_PERMISSIONS = new Set(["notifications", "clipboard-read", "clipboard-sanitized-write"])
const DEFAULT_WIDTH = 1360
const DEFAULT_HEIGHT = 880
const MIN_WIDTH = 900
const MIN_HEIGHT = 600

export interface WindowManagerOptions {
  engineManager: EngineManager
  appVersion: string
  distDir: string
  resourcesPath?: string
  devBuildResourcesDir?: string
  shouldHideOnClose: () => boolean
}

export class WindowManager {
  private readonly engineManager: EngineManager
  private readonly appVersion: string
  private readonly distDir: string
  private readonly resourcesPath?: string
  private readonly devBuildResourcesDir?: string
  private readonly shouldHideOnClose: () => boolean

  private mainWindow: BrowserWindow | null = null
  private activeEngineUrl: string | null = null
  private trayHiddenNotified = false
  private permissionHandlerInstalled = false
  private suppressAutoNavigateToReady = false

  constructor(options: WindowManagerOptions) {
    this.engineManager = options.engineManager
    this.appVersion = options.appVersion
    this.distDir = options.distDir
    this.resourcesPath = options.resourcesPath
    this.devBuildResourcesDir = options.devBuildResourcesDir
    this.shouldHideOnClose = options.shouldHideOnClose
  }

  getBootHtmlPath(): string {
    return join(this.distDir, "boot.html")
  }

  getBootFileUrl(): string {
    return pathToFileURL(this.getBootHtmlPath()).href
  }

  getWindow(): BrowserWindow | null {
    return this.mainWindow && !this.mainWindow.isDestroyed() ? this.mainWindow : null
  }

  setActiveEngineUrl(url: string | null): void {
    this.activeEngineUrl = url
  }

  setSuppressAutoNavigate(suppress: boolean): void {
    this.suppressAutoNavigateToReady = suppress
  }

  isAutoNavigateSuppressed(): boolean {
    return this.suppressAutoNavigateToReady
  }

  createMainWindow(): BrowserWindow {
    const existing = this.getWindow()
    if (existing) {
      return existing
    }

    this.installPermissionHandler()

    const bounds = this.resolveInitialBounds()
    const backgroundColor = nativeTheme.shouldUseDarkColors ? "#09090b" : "#ffffff"
    const windowIcon = this.resolveWindowIconPath()

    const win = new BrowserWindow({
      title: "Fourth Spark",
      width: bounds.width,
      height: bounds.height,
      ...(bounds.x !== undefined ? { x: bounds.x } : {}),
      ...(bounds.y !== undefined ? { y: bounds.y } : {}),
      ...(windowIcon ? { icon: windowIcon } : {}),
      minWidth: MIN_WIDTH,
      minHeight: MIN_HEIGHT,
      show: false,
      backgroundColor,
      autoHideMenuBar: process.platform === "linux",
      webPreferences: {
        preload: join(this.distDir, "preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
        webviewTag: false,
        navigateOnDragDrop: false,
        additionalArguments: [`--fourth-spark-version=${this.appVersion}`],
      },
    })

    if (bounds.isMaximized) {
      win.maximize()
    }

    win.once("ready-to-show", () => {
      if (!win.isDestroyed()) {
        win.show()
      }
    })

    // Persist window bounds on resize/move/close
    let saveBoundsTimer: ReturnType<typeof setTimeout> | null = null
    const scheduleSaveBounds = () => {
      if (saveBoundsTimer) clearTimeout(saveBoundsTimer)
      saveBoundsTimer = setTimeout(() => {
        this.persistBounds(win)
      }, 400)
    }

    win.on("resize", scheduleSaveBounds)
    win.on("move", scheduleSaveBounds)
    win.on("maximize", scheduleSaveBounds)
    win.on("unmaximize", scheduleSaveBounds)

    win.on("close", (event) => {
      if (saveBoundsTimer) {
        clearTimeout(saveBoundsTimer)
        saveBoundsTimer = null
      }
      this.persistBounds(win)

      if (this.shouldHideOnClose()) {
        event.preventDefault()
        win.hide()
        if (
          (process.platform === "linux" || process.platform === "win32") &&
          !this.trayHiddenNotified &&
          Notification.isSupported()
        ) {
          this.trayHiddenNotified = true
          new Notification({
            title: "Fourth Spark",
            body: "Fourth Spark 已最小化到系统托盘继续运行。",
          }).show()
        }
      }
    })

    win.on("closed", () => {
      if (this.mainWindow === win) {
        this.mainWindow = null
      }
    })

    // Block all popups (target="_blank") and route safe http(s) links to OS browser
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (isSafeExternalUrl(url)) {
        void shell.openExternal(url)
      }
      return { action: "deny" }
    })

    // Guard top-level navigation and HTTP 301/302 redirects: only allow built-in boot.html or active engine origin
    const guardNavigation = (event: Electron.Event, url: string) => {
      const allowed = isAllowedNavigationTarget(url, {
        activeEngineUrl: this.activeEngineUrl,
        trustedBootFileUrl: this.getBootFileUrl(),
      })
      if (!allowed) {
        event.preventDefault()
        if (isSafeExternalUrl(url)) {
          void shell.openExternal(url)
        }
      }
    }
    win.webContents.on("will-navigate", guardNavigation)
    win.webContents.on("will-redirect", guardNavigation)

    // If loading the active web app fails, recover to built-in boot/diagnostics screen
    win.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3) return // -3 = ERR_ABORTED
      if (isTrustedBootOrigin(validatedURL, this.getBootFileUrl())) {
        console.error(
          `[window-manager] Failed to load built-in boot screen (${validatedURL}): ${errorDescription} (${errorCode})`,
        )
        return
      }
      void this.loadBootScreen({ loadError: `${errorDescription} (${errorCode})` })
    })

    this.mainWindow = win
    void this.loadBootScreen()
    return win
  }

  showAndFocus(): void {
    const win = this.getWindow() ?? this.createMainWindow()
    if (win.isMinimized()) {
      win.restore()
    }
    win.show()
    win.focus()
  }

  async loadBootScreen(query?: Record<string, string>): Promise<void> {
    const win = this.getWindow() ?? this.createMainWindow()
    const targetUrl = new URL(this.getBootFileUrl())
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        targetUrl.searchParams.set(key, value)
      }
    }
    await win.loadURL(targetUrl.href)
  }

  async openRemoteConfigView(): Promise<void> {
    this.suppressAutoNavigateToReady = true
    this.showAndFocus()
    await this.loadBootScreen({ view: "remote" })
  }

  async loadEngineUrl(url: string): Promise<void> {
    const win = this.getWindow() ?? this.createMainWindow()
    this.activeEngineUrl = url
    this.suppressAutoNavigateToReady = false

    const currentUrl = win.webContents.getURL()
    if (currentUrl && isSameOrigin(currentUrl, url)) {
      return
    }
    await win.loadURL(url)
  }

  sendEngineStatus(snapshot: EngineStatusSnapshot): void {
    const win = this.getWindow()
    if (!win) return
    const currentUrl = win.webContents.getURL()
    // Defense-in-depth: only push desktop status snapshots to trusted local boot UI
    if (!isTrustedBootOrigin(currentUrl, this.getBootFileUrl())) {
      return
    }
    win.webContents.send(IPC_CHANNELS.ENGINE_STATUS_CHANGED, snapshot)
  }

  private installPermissionHandler(): void {
    if (this.permissionHandlerInstalled) return
    this.permissionHandlerInstalled = true

    session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
      if (!ALLOWED_PERMISSIONS.has(permission)) {
        callback(false)
        return
      }
      const guardContext = {
        activeEngineUrl: this.activeEngineUrl,
        trustedBootFileUrl: this.getBootFileUrl(),
      }
      // P1-3: Validate the actual requesting frame URL (prevents cross-origin embedded iframes from requesting permissions)
      const requestingUrl = details?.requestingUrl
      if (!requestingUrl || !isAllowedNavigationTarget(requestingUrl, guardContext)) {
        callback(false)
        return
      }
      const topLevelUrl = webContents.getURL()
      callback(isAllowedNavigationTarget(topLevelUrl, guardContext))
    })
  }

  private resolveInitialBounds(): { x?: number; y?: number; width: number; height: number; isMaximized?: boolean } {
    const saved = this.engineManager.getWindowBounds()
    if (!saved) {
      return { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT }
    }

    const width = Math.max(MIN_WIDTH, saved.width)
    const height = Math.max(MIN_HEIGHT, saved.height)

    if (saved.x !== undefined && saved.y !== undefined) {
      const display = screen.getDisplayMatching({ x: saved.x, y: saved.y, width, height })
      const area = display.workArea
      const visible =
        saved.x + 100 <= area.x + area.width &&
        saved.x + width - 100 >= area.x &&
        saved.y + 80 <= area.y + area.height &&
        saved.y + height - 80 >= area.y
      if (visible) {
        return { x: saved.x, y: saved.y, width, height, isMaximized: saved.isMaximized }
      }
    }

    return { width, height, isMaximized: saved.isMaximized }
  }

  private resolveWindowIconPath(): string | null {
    if (process.platform !== "win32" && process.platform !== "linux") {
      return null
    }
    const filenames = process.platform === "win32" ? ["icon.ico", "tray-linux.png"] : ["tray-linux.png"]
    const candidates: string[] = []
    for (const filename of filenames) {
      if (this.resourcesPath) {
        candidates.push(join(this.resourcesPath, "tray", filename))
      }
      if (this.devBuildResourcesDir) {
        candidates.push(join(this.devBuildResourcesDir, filename))
      }
    }
    for (const candidate of candidates) {
      if (existsSync(candidate)) {
        return candidate
      }
    }
    return null
  }

  private persistBounds(win: BrowserWindow): void {
    if (win.isDestroyed()) return
    const isMaximized = win.isMaximized()
    const bounds = isMaximized ? win.getNormalBounds() : win.getBounds()
    this.engineManager.updateWindowBounds({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      isMaximized,
    })
  }
}
