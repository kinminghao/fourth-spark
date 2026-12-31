import { createServer } from "node:net"

export const DEFAULT_LOCAL_PORT = 3000
export const DEFAULT_FALLBACK_POOL_START = 3001
export const DEFAULT_FALLBACK_POOL_END = 3010

export type PortAvailabilityChecker = (port: number, host: string) => Promise<boolean>

export interface PickLocalPortOptions {
  preferredPort?: number
  fallbackPoolStart?: number
  fallbackPoolEnd?: number
  host?: string
  checkPort?: PortAvailabilityChecker
}

/**
 * Probe whether a TCP port is currently free to bind on `host`.
 */
export function isPortAvailable(port: number, host = "127.0.0.1"): Promise<boolean> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return Promise.resolve(false)
  }
  return new Promise((resolve) => {
    const server = createServer()
    server.unref()

    server.once("error", () => {
      resolve(false)
    })

    server.listen({ port, host, exclusive: true }, () => {
      server.close(() => {
        resolve(true)
      })
    })
  })
}

/**
 * Select a deterministic local port so browser `localStorage` (theme, pinned
 * repos, sidebar layout) stays stable across Desktop restarts:
 * 1. Try `preferredPort` (default 3000) first.
 * 2. If occupied, try deterministic fallback pool 3001..3010.
 * 3. If all candidates are busy, return `0` to let the OS assign a free port.
 */
export async function pickLocalPort(options: PickLocalPortOptions = {}): Promise<number> {
  const host = options.host ?? "127.0.0.1"
  const preferredPort = options.preferredPort ?? DEFAULT_LOCAL_PORT
  const poolStart = options.fallbackPoolStart ?? DEFAULT_FALLBACK_POOL_START
  const poolEnd = options.fallbackPoolEnd ?? DEFAULT_FALLBACK_POOL_END
  const checkPort = options.checkPort ?? isPortAvailable

  if (preferredPort === 0) {
    return 0
  }

  const candidates: number[] = []
  if (Number.isInteger(preferredPort) && preferredPort >= 1 && preferredPort <= 65535) {
    candidates.push(preferredPort)
  }
  for (let p = poolStart; p <= poolEnd; p++) {
    if (!candidates.includes(p)) {
      candidates.push(p)
    }
  }

  for (const port of candidates) {
    if (await checkPort(port, host)) {
      return port
    }
  }

  return 0
}
