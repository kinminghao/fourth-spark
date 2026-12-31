import { contextBridge, ipcRenderer } from "electron"
import type { EngineStatusSnapshot } from "../shared/engine-types"
import { type DesktopPlatform, type FourthSparkDesktopApi, IPC_CHANNELS } from "../shared/ipc-channels"

function readAppVersionFromArgv(): string {
  const prefix = "--fourth-spark-version="
  for (const arg of process.argv) {
    if (arg.startsWith(prefix)) {
      return arg.slice(prefix.length) || "0.0.0"
    }
  }
  return "0.0.0"
}

const api: FourthSparkDesktopApi = {
  platform: process.platform as DesktopPlatform,
  appVersion: readAppVersionFromArgv(),

  getEngineStatus: () => ipcRenderer.invoke(IPC_CHANNELS.GET_ENGINE_STATUS),

  onEngineStatus: (cb) => {
    const listener = (_event: Electron.IpcRendererEvent, snapshot: EngineStatusSnapshot) => {
      cb(snapshot)
    }
    ipcRenderer.on(IPC_CHANNELS.ENGINE_STATUS_CHANGED, listener)
    return () => {
      ipcRenderer.off(IPC_CHANNELS.ENGINE_STATUS_CHANGED, listener)
    }
  },

  getConfig: () => ipcRenderer.invoke(IPC_CHANNELS.GET_CONFIG),

  restartEngine: () => ipcRenderer.invoke(IPC_CHANNELS.RESTART_ENGINE),

  switchToLocalMode: (options) => ipcRenderer.invoke(IPC_CHANNELS.SWITCH_TO_LOCAL, options),

  switchToRemoteMode: (remoteUrl) => ipcRenderer.invoke(IPC_CHANNELS.SWITCH_TO_REMOTE, remoteUrl),

  openLogs: () => ipcRenderer.invoke(IPC_CHANNELS.OPEN_LOGS),

  copyDiagnostics: () => ipcRenderer.invoke(IPC_CHANNELS.COPY_DIAGNOSTICS),

  installCliToPath: (options) => ipcRenderer.invoke(IPC_CHANNELS.INSTALL_CLI, options),

  openExternal: (url) => ipcRenderer.invoke(IPC_CHANNELS.OPEN_EXTERNAL, url),

  returnToApp: () => ipcRenderer.invoke(IPC_CHANNELS.RETURN_TO_APP),
}

contextBridge.exposeInMainWorld("fourthSparkDesktop", api)
