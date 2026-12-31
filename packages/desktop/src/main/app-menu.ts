import { Menu, type MenuItemConstructorOptions } from "electron"
import type { WslDistroInfo } from "../shared/engine-types"

export interface AppMenuActions {
  showWindow: () => void
  openInBrowser: () => void
  switchToRemote: () => void
  switchToLocal: () => void
  switchToWslDistro?: (distro: string) => void
  refreshWslDistros?: () => void
  wslDistros?: WslDistroInfo[]
  activeWslDistro?: string | null
  restartEngine: () => void
  openLogs: () => void
  copyDiagnostics: () => void
  installCli: () => void
  canMigrateFromDocker?: boolean
  migrateFromDockerEnabled?: boolean
  migrateFromDocker?: () => void
  quitApp: () => void
}

export function installApplicationMenu(actions: AppMenuActions): void {
  const isMac = process.platform === "darwin"
  const isWin = process.platform === "win32"

  const wslMenuItems: MenuItemConstructorOptions[] =
    isWin && actions.switchToWslDistro
      ? [
          {
            label: "WSL 发行版",
            submenu: [
              ...(actions.wslDistros && actions.wslDistros.length > 0
                ? actions.wslDistros.map<MenuItemConstructorOptions>((d) => ({
                    label: d.isDefault ? `${d.name} (默认)` : d.name,
                    type: "radio",
                    checked: d.name === actions.activeWslDistro,
                    click: () => actions.switchToWslDistro?.(d.name),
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
                click: () => actions.refreshWslDistros?.(),
              },
            ],
          },
        ]
      : []

  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: "Fourth Spark",
            submenu: [
              { role: "about" as const, label: "关于 Fourth Spark" },
              { type: "separator" as const },
              {
                label: "切换到远程服务器...",
                accelerator: "CommandOrControl+,",
                click: () => actions.switchToRemote(),
              },
              {
                label: "安装 CLI 到 PATH...",
                click: () => actions.installCli(),
              },
              { type: "separator" as const },
              { role: "services" as const },
              { type: "separator" as const },
              { role: "hide" as const },
              { role: "hideOthers" as const },
              { role: "unhide" as const },
              { type: "separator" as const },
              {
                label: "退出 Fourth Spark",
                accelerator: "CommandOrControl+Q",
                click: () => actions.quitApp(),
              },
            ],
          },
        ]
      : []),
    {
      label: "编辑",
      submenu: [
        { role: "undo", label: "撤销" },
        { role: "redo", label: "重做" },
        { type: "separator" },
        { role: "cut", label: "剪切" },
        { role: "copy", label: "复制" },
        { role: "paste", label: "粘贴" },
        ...(isMac ? [{ role: "pasteAndMatchStyle" as const, label: "粘贴并匹配样式" }] : []),
        { role: "delete", label: "删除" },
        { role: "selectAll", label: "全选" },
      ],
    },
    {
      label: "视图",
      submenu: [
        { role: "reload", label: "刷新页面" },
        { role: "forceReload", label: "强制刷新" },
        { role: "toggleDevTools", label: "开发者工具" },
        { type: "separator" },
        { role: "resetZoom", label: "实际大小" },
        { role: "zoomIn", label: "放大" },
        { role: "zoomOut", label: "缩小" },
        { type: "separator" },
        { role: "togglefullscreen", label: "切换全屏" },
      ],
    },
    {
      label: "引擎",
      submenu: [
        {
          label: "在默认浏览器中打开",
          click: () => actions.openInBrowser(),
        },
        {
          label: isWin ? "重启 WSL2 引擎" : "重启引擎",
          click: () => actions.restartEngine(),
        },
        { type: "separator" },
        {
          label: "切换到远程服务器...",
          click: () => actions.switchToRemote(),
        },
        {
          label: isWin ? "切回 WSL2 托管引擎" : "切回本地托管引擎",
          click: () => actions.switchToLocal(),
        },
        ...wslMenuItems,
        { type: "separator" },
        {
          label: isWin ? "查看 WSL 日志" : "查看本地日志",
          click: () => actions.openLogs(),
        },
        {
          label: "复制诊断信息",
          click: () => actions.copyDiagnostics(),
        },
        {
          label: isWin ? "在 WSL 中安装 CLI 到 PATH..." : "安装 CLI 到 PATH...",
          click: () => actions.installCli(),
        },
        ...(actions.canMigrateFromDocker && actions.migrateFromDocker
          ? [
              {
                label: "从旧版 Docker 迁移数据...",
                enabled: actions.migrateFromDockerEnabled ?? true,
                click: () => actions.migrateFromDocker?.(),
              },
            ]
          : []),
      ],
    },
    {
      label: "窗口",
      submenu: [
        { role: "minimize", label: "最小化" },
        { role: "zoom", label: "缩放" },
        ...(isMac
          ? [{ type: "separator" as const }, { role: "front" as const, label: "前置全部窗口" }]
          : [{ role: "close" as const, label: "关闭窗口" }]),
      ],
    },
  ]

  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}
