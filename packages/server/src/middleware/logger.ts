import { Writable } from "node:stream"
import type { MiddlewareHandler } from "hono"
import { type Logger, pino } from "pino"
import { getLogFile } from "../cli/log-path"
import { closeRotatingLog, getRotatingLogPath, initRotatingLog, writeRotatingLog } from "../lib/log-rotate"

function isManagedByDesktop(env: Record<string, string | undefined> = process.env): boolean {
  return env.FOURTH_SPARK_MANAGED_BY_DESKTOP === "1"
}

function getLoggerConfigSignature(env: Record<string, string | undefined> = process.env): string {
  const level = env.LOG_LEVEL ?? "info"
  const pretty = env.LOG_PRETTY === "1" ? "1" : "0"
  const managed = isManagedByDesktop(env) ? "1" : "0"
  return `${level}|${pretty}|${managed}`
}

/**
 * Lazily-initialized rotating file stream.
 * Does NOT create directories or open file descriptors at module import time;
 * resolves `getLogFile()` (honoring `FOURTH_SPARK_DATA_DIR`) on first write.
 * When `FOURTH_SPARK_MANAGED_BY_DESKTOP=1`, never writes ordinary logs to stdout.
 */
function createLazyDestination(): Writable {
  return new Writable({
    write(chunk: Buffer, _encoding, callback) {
      let wroteToFile = false
      try {
        const targetLogFile = getLogFile()
        if (getRotatingLogPath() !== targetLogFile) {
          initRotatingLog(targetLogFile)
        }
        writeRotatingLog(chunk)
        wroteToFile = true
      } catch {
        // If log file creation/write fails (e.g. read-only HOME or restricted
        // environment), fall back to stderr rather than crashing callers;
        // never write ordinary logs to stdout.
        process.stderr.write(chunk)
      }

      // In desktop-managed mode, if developer requested pretty/console logs,
      // mirror to stderr instead of stdout to protect the stdout handshake protocol.
      if (wroteToFile && isManagedByDesktop() && process.env.LOG_PRETTY === "1") {
        process.stderr.write(chunk)
      }
      callback()
    },
  })
}

function buildPinoLogger(): Logger {
  const level = process.env.LOG_LEVEL ?? "info"
  if (process.env.LOG_PRETTY === "1" && !isManagedByDesktop()) {
    return pino({
      level,
      transport: { target: "pino-pretty", options: { colorize: true } },
    })
  }
  return pino({ level }, createLazyDestination())
}

let activeLogger: Logger | null = null
let activeSignature: string | null = null

function getActiveLogger(): Logger {
  const sig = getLoggerConfigSignature()
  if (!activeLogger || activeSignature !== sig) {
    activeLogger = buildPinoLogger()
    activeSignature = sig
  }
  return activeLogger
}

/**
 * Close any open rotating log descriptor and reset the underlying pino instance
 * so the next log write rebinds cleanly to updated `FOURTH_SPARK_DATA_DIR`,
 * `FOURTH_SPARK_LOG_FILE`, `FOURTH_SPARK_MANAGED_BY_DESKTOP`, or `LOG_PRETTY`.
 */
export function reconfigureLogger(): void {
  closeRotatingLog()
  activeLogger = null
  activeSignature = null
}

/**
 * Dynamic Proxy over the active pino logger.
 * Ensures changing `FOURTH_SPARK_MANAGED_BY_DESKTOP=1` or calling
 * `reconfigureLogger()` rebuilds the underlying pino destination so even with
 * `LOG_PRETTY=1` set in the environment, desktop-managed mode never leaks
 * ordinary logs to stdout.
 */
export const logger: Logger = new Proxy({} as Logger, {
  get(_target, prop) {
    if (prop === "then") return undefined
    const instance = getActiveLogger()
    const value = Reflect.get(instance, prop, instance)
    return typeof value === "function" ? value.bind(instance) : value
  },
  has(_target, prop) {
    return Reflect.has(getActiveLogger(), prop)
  },
  ownKeys() {
    return Reflect.ownKeys(getActiveLogger())
  },
  getOwnPropertyDescriptor(_target, prop) {
    return Reflect.getOwnPropertyDescriptor(getActiveLogger(), prop)
  },
  getPrototypeOf() {
    return Object.getPrototypeOf(getActiveLogger())
  },
})

// Logs method, path, status, and duration for every request as structured JSON.
export const requestLogger: MiddlewareHandler = async (c, next) => {
  const start = Date.now()
  await next()
  logger.info(
    {
      method: c.req.method,
      path: c.req.path,
      status: c.res.status,
      durationMs: Date.now() - start,
    },
    "request",
  )
}
