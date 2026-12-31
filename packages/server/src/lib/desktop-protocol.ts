import type { RuntimeDbMode } from "../cli/runtime-state"
import type { EmbeddedPgProgressEvent } from "../db/embedded-pg"
import { EmbeddedPgError } from "../db/embedded-pg"
import { DatabaseDowngradeError } from "../db/migrate"
import { InstanceLockError } from "./instance-lock"

export const DESKTOP_EVENT_PREFIX = "__FOURTH_SPARK_EVENT__ "
export const DESKTOP_PROTOCOL_VERSION = 1

export type DesktopPhase = "pg_download" | "pg_init" | "pg_start" | "migrate" | "http_start"

export interface DesktopPhaseEvent {
  type: "phase"
  phase: DesktopPhase
  progress?: number
  message?: string
}

export interface DesktopReadyEvent {
  type: "ready"
  version: string
  pid: number
  host: string
  port: number
  url: string
  db: {
    mode: RuntimeDbMode
    host: string | null
    port: number | null
    version: string | null
  }
}

export interface DesktopErrorEvent {
  type: "error"
  code: string
  fatal: boolean
  message: string
}

export interface DesktopStoppingEvent {
  type: "stopping"
  reason: string
}

export type DesktopEventPayload = DesktopPhaseEvent | DesktopReadyEvent | DesktopErrorEvent | DesktopStoppingEvent

export type DesktopEventEnvelope = DesktopEventPayload & {
  protocol: typeof DESKTOP_PROTOCOL_VERSION
}

export type DesktopShutdownReason = "DESKTOP_SHUTDOWN" | "PARENT_DISCONNECTED"

export interface DesktopStdinControllerOptions {
  stdin?: NodeJS.ReadableStream
  onShutdown: (reason: DesktopShutdownReason) => void
  onInvalidLine?: (line: string) => void
}

export interface DesktopStdinController {
  detach: () => void
}

/**
 * Format a desktop handshake protocol frame (magic prefix + single-line JSON).
 */
export function formatDesktopEvent(event: DesktopEventPayload): string {
  const envelope: DesktopEventEnvelope = {
    protocol: DESKTOP_PROTOCOL_VERSION,
    ...event,
  }
  return `${DESKTOP_EVENT_PREFIX}${JSON.stringify(envelope)}\n`
}

/**
 * Emit a desktop handshake protocol frame directly to stdout (or custom writer).
 */
export function emitDesktopEvent(
  event: DesktopEventPayload,
  writer: (line: string) => void = (line) => {
    process.stdout.write(line)
  },
): string {
  const formatted = formatDesktopEvent(event)
  writer(formatted)
  return formatted
}

/**
 * Parse a single stdout line into a desktop protocol envelope, or return `null`
 * if the line is not a valid protocol frame.
 */
export function parseDesktopEventLine(line: string): DesktopEventEnvelope | null {
  const trimmed = line.replace(/\r?\n$/, "")
  if (!trimmed.startsWith(DESKTOP_EVENT_PREFIX)) return null
  const jsonPart = trimmed.slice(DESKTOP_EVENT_PREFIX.length)
  try {
    const parsed = JSON.parse(jsonPart) as Partial<DesktopEventEnvelope>
    if (typeof parsed !== "object" || parsed === null) return null
    if (parsed.protocol !== DESKTOP_PROTOCOL_VERSION) return null
    if (parsed.type !== "phase" && parsed.type !== "ready" && parsed.type !== "error" && parsed.type !== "stopping") {
      return null
    }
    return parsed as DesktopEventEnvelope
  } catch {
    return null
  }
}

/**
 * Map an internal embedded PostgreSQL progress event to a desktop protocol
 * `phase` event (or `null` when no frame needs to be emitted).
 */
export function mapEmbeddedPgProgressToDesktopEvent(event: EmbeddedPgProgressEvent): DesktopPhaseEvent | null {
  switch (event.phase) {
    case "pg_download": {
      const clamped =
        event.progress !== undefined && Number.isFinite(event.progress)
          ? Math.max(0, Math.min(100, Math.round(event.progress)))
          : undefined
      return {
        type: "phase",
        phase: "pg_download",
        ...(clamped !== undefined ? { progress: clamped } : {}),
        message: event.message,
      }
    }
    case "pg_extract":
    case "pg_initdb":
      return {
        type: "phase",
        phase: "pg_init",
        message: event.message,
      }
    case "pg_start":
      return {
        type: "phase",
        phase: "pg_start",
        message: event.message,
      }
    case "pg_ready":
      return null
  }
}

/**
 * Derive a stable machine-readable error code for desktop error frames.
 */
export function classifyDesktopErrorCode(err: unknown): string {
  if (err instanceof EmbeddedPgError) return err.code
  if (err instanceof InstanceLockError) return "INSTANCE_LOCKED"
  if (err instanceof DatabaseDowngradeError) return "DATABASE_DOWNGRADE"
  if (err && typeof err === "object" && "code" in err && typeof (err as { code: unknown }).code === "string") {
    return (err as { code: string }).code
  }
  return "STARTUP_FAILED"
}

/**
 * Attach the desktop stdin control channel and parent-disconnect EOF watchdog.
 *
 * - NDJSON command `{"type":"shutdown"}` triggers `onShutdown("DESKTOP_SHUTDOWN")`.
 * - Stream `end` or `close` triggers `onShutdown("PARENT_DISCONNECTED")` so
 *   crashing Electron or dropped WSL2 bridges never leave orphan servers or PG.
 * - Guaranteed to invoke `onShutdown` at most once.
 */
export function attachDesktopStdinController(options: DesktopStdinControllerOptions): DesktopStdinController {
  const stdin: NodeJS.ReadableStream = options.stdin ?? process.stdin
  let buffer = ""
  let detached = false
  let triggered = false

  const triggerShutdown = (reason: DesktopShutdownReason) => {
    if (detached || triggered) return
    triggered = true
    options.onShutdown(reason)
  }

  const processLine = (rawLine: string) => {
    const line = rawLine.trim()
    if (!line) return
    try {
      const parsed = JSON.parse(line) as { type?: unknown }
      if (parsed && typeof parsed === "object" && parsed.type === "shutdown") {
        triggerShutdown("DESKTOP_SHUTDOWN")
        return
      }
      options.onInvalidLine?.(line)
    } catch {
      options.onInvalidLine?.(line)
    }
  }

  const onData = (chunk: string | Buffer) => {
    if (detached || triggered) return
    buffer += typeof chunk === "string" ? chunk : chunk.toString("utf-8")
    let newlineIdx = buffer.indexOf("\n")
    while (newlineIdx !== -1) {
      const line = buffer.slice(0, newlineIdx)
      buffer = buffer.slice(newlineIdx + 1)
      processLine(line)
      if (detached || triggered) return
      newlineIdx = buffer.indexOf("\n")
    }
  }

  const onDisconnect = () => {
    if (detached || triggered) return
    if (buffer.trim().length > 0) {
      const remaining = buffer
      buffer = ""
      processLine(remaining)
      if (triggered) return
    }
    triggerShutdown("PARENT_DISCONNECTED")
  }

  stdin.on("data", onData)
  stdin.on("end", onDisconnect)
  stdin.on("close", onDisconnect)
  stdin.resume()

  return {
    detach() {
      if (detached) return
      detached = true
      stdin.off("data", onData)
      stdin.off("end", onDisconnect)
      stdin.off("close", onDisconnect)
      stdin.pause()
      const maybeUnref = stdin as NodeJS.ReadableStream & { unref?: () => void }
      maybeUnref.unref?.()
    },
  }
}
