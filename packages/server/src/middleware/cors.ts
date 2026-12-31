import { cors } from "hono/cors"
import { getExtraOrigins, getFrontendOrigin, getRuntimeBindHost, getServerPort } from "../lib/config"

const STATIC_LOCAL_ORIGINS = new Set([
  "capacitor://localhost", // Capacitor iOS WebView
  "app://localhost", // Electron custom scheme
  "app://.", // Electron standard local scheme
  "fourth-spark://localhost", // Fourth Spark desktop custom scheme
])

/**
 * Dynamically check whether an Origin header is permitted.
 * Re-evaluates `FRONTEND_ORIGIN`, `EXTRA_ORIGINS`, and the currently active
 * dynamic server port on every call (never frozen at module import time).
 */
export function isAllowedCorsOrigin(origin: string): boolean {
  if (!origin) return false
  if (STATIC_LOCAL_ORIGINS.has(origin)) return true
  if (origin === getFrontendOrigin()) return true
  if (getExtraOrigins().includes(origin)) return true

  const port = getServerPort()
  if (port > 0) {
    if (origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`) {
      return true
    }

    const activeBindHost = getRuntimeBindHost()
    if (activeBindHost && activeBindHost !== "0.0.0.0" && activeBindHost !== "::" && activeBindHost !== "[::]") {
      const formattedHost =
        activeBindHost.includes(":") && !activeBindHost.startsWith("[") ? `[${activeBindHost}]` : activeBindHost
      if (origin === `http://${formattedHost}:${port}`) {
        return true
      }
    }
  }
  return false
}

export function resolveCorsOrigin(origin: string): string {
  return isAllowedCorsOrigin(origin) ? origin : getFrontendOrigin()
}

// Allow the Vite dev frontend, dynamic localhost server port, Electron desktop,
// and Capacitor iOS app to call this backend.
// Includes the headers browsers send for SSE (Accept, Cache-Control, Last-Event-ID).
export const corsMiddleware = cors({
  origin: (origin) => resolveCorsOrigin(origin),
  allowMethods: ["GET", "POST", "DELETE", "PATCH", "OPTIONS"],
  allowHeaders: ["Content-Type", "Authorization", "Accept", "Cache-Control", "Last-Event-ID"],
  exposeHeaders: ["Content-Type"],
  credentials: true,
})
