import type {
  EngineAdapter,
  EngineAdapterEvent,
  EngineCapabilities,
  EngineLogLocation,
  EngineReadyInfo,
  EngineStartOptions,
  EngineStatusSnapshot,
} from "../shared/engine-types"

/**
 * Phase 3 extension slot for Windows WSL2 sidecar bridging.
 *
 * When implemented in Phase 3, this adapter will:
 * 1. Run `wsl.exe --status` / `-l -q` during `wsl_check`.
 * 2. Sync the bundled Linux `fourth-spark` binary into WSL during `wsl_sync`.
 * 3. Spawn `wsl.exe -d <distro> -- ~/.fourth-spark/bin/fourth-spark serve --managed-by-desktop`
 *    and reuse Phase 2's `DesktopProtocolLineParser` + stdin shutdown / EOF watchdog.
 */
export class WslBridgeAdapter implements EngineAdapter {
  readonly mode = "wsl" as const
  readonly capabilities: EngineCapabilities = {
    canRestart: true,
    canOpenLocalLogs: true,
    canInstallCli: true,
    supportsPgProgress: true,
  }

  private readonly listeners = new Set<(event: EngineAdapterEvent) => void>()
  private status: EngineStatusSnapshot = {
    mode: "wsl",
    state: "idle",
    capabilities: {
      canRestart: true,
      canOpenLocalLogs: true,
      canInstallCli: true,
      supportsPgProgress: true,
    },
    updatedAt: Date.now(),
  }

  getStatus(): EngineStatusSnapshot {
    return { ...this.status, capabilities: { ...this.capabilities } }
  }

  onEvent(listener: (event: EngineAdapterEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  async getLogLocation(): Promise<EngineLogLocation | null> {
    return null
  }

  async start(_options?: EngineStartOptions): Promise<EngineReadyInfo> {
    const error = {
      code: "WSL_NOT_IMPLEMENTED",
      message: "Windows WSL2 桥接模式将在 Phase 3 提供，当前版本支持 macOS/Linux 本地引擎与远程服务器模式。",
      fatal: true,
    }
    this.status = {
      mode: "wsl",
      state: "error",
      capabilities: { ...this.capabilities },
      error,
      updatedAt: Date.now(),
    }
    for (const listener of this.listeners) {
      try {
        listener({ type: "status", snapshot: this.getStatus() })
      } catch {
        // isolate listener failures
      }
    }
    const err = new Error(error.message)
    ;(err as Error & { code?: string }).code = error.code
    throw err
  }

  async stop(): Promise<void> {
    this.status = {
      mode: "wsl",
      state: "stopped",
      capabilities: { ...this.capabilities },
      updatedAt: Date.now(),
    }
  }
}
