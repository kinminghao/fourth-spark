// ---------------------------------------------------------------------------
// Process manager — thin wiring module.
//
// Real behavior now lives in:
//   * core/runtime-manager.ts          — DefaultRuntimeManager (lifecycle,
//                                        session monitor, cloud lease pool)
//   * runtimes/opencode/provider.ts    — OpenCodeProvider (per-repo `opencode
//                                        serve` process, port allocation,
//                                        MCP injection, orphan adoption)
//
// Providers resolve the server port dynamically via `getServerPort()` (or an
// explicit port/getter passed to `initRuntimeProviders(actualPort)` after
// `Bun.serve` binds), preventing top-level PORT closure capture bugs.
// ---------------------------------------------------------------------------

import { runtimeDiscovery } from "../core/runtime-discovery"
import { createDefaultRuntimeManager } from "../core/runtime-manager"
import { createAntigravityProvider } from "../runtimes/antigravity/provider"
import { createClaudeCodeProvider } from "../runtimes/claude-code/provider"
import { createCodexProvider } from "../runtimes/codex/provider"
import { createOpenCodeProvider } from "../runtimes/opencode/provider"
import { getServerPort, setServerPort } from "./config"

const manager = createDefaultRuntimeManager({
  onStartup: async () => {
    await runtimeDiscovery.getCatalog({ refresh: true })
  },
  isRuntimeAvailable: async (runtimeId) => {
    const available = await runtimeDiscovery.getAvailableRuntimeIds()
    return available.includes(runtimeId)
  },
})

/**
 * Register (or re-register) all built-in runtime providers using a dynamic
 * port getter or an explicit bound server port.
 */
export function initRuntimeProviders(portOrGetter: number | (() => number) = getServerPort): void {
  const portSource: () => number =
    typeof portOrGetter === "number"
      ? (() => {
          setServerPort(portOrGetter)
          return () => getServerPort()
        })()
      : portOrGetter

  manager.registerProvider(createOpenCodeProvider(portSource))
  manager.registerProvider(createClaudeCodeProvider(portSource))
  manager.registerProvider(createAntigravityProvider(portSource))
  manager.registerProvider(createCodexProvider(portSource))
}

// Default lazy registration reading getServerPort() dynamically at call time.
initRuntimeProviders(getServerPort)

export const runtimeManager = manager
export const processManager = manager
