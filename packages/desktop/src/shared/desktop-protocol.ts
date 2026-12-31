export const DESKTOP_EVENT_PREFIX = "__FOURTH_SPARK_EVENT__ "
export const DESKTOP_PROTOCOL_VERSION = 1

export type DesktopPhase = "pg_download" | "pg_init" | "pg_start" | "migrate" | "http_start"
export type DesktopDbMode = "embedded" | "external" | "docker"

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
    mode: DesktopDbMode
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

const VALID_PHASES = new Set<DesktopPhase>(["pg_download", "pg_init", "pg_start", "migrate", "http_start"])
const VALID_DB_MODES = new Set<DesktopDbMode>(["embedded", "external", "docker"])

/**
 * Parse a single stdout line into a Phase 1C desktop protocol envelope.
 * Returns `null` for non-protocol noise lines or malformed frames.
 */
export function parseDesktopEventLine(line: string): DesktopEventEnvelope | null {
  const trimmed = line.replace(/\r?\n$/, "")
  if (!trimmed.startsWith(DESKTOP_EVENT_PREFIX)) return null

  const jsonPart = trimmed.slice(DESKTOP_EVENT_PREFIX.length)
  try {
    const parsed = JSON.parse(jsonPart) as Record<string, unknown>
    if (typeof parsed !== "object" || parsed === null) return null
    if (parsed.protocol !== DESKTOP_PROTOCOL_VERSION) return null

    switch (parsed.type) {
      case "phase": {
        if (typeof parsed.phase !== "string" || !VALID_PHASES.has(parsed.phase as DesktopPhase)) {
          return null
        }
        const progress =
          typeof parsed.progress === "number" && Number.isFinite(parsed.progress)
            ? Math.max(0, Math.min(100, Math.round(parsed.progress)))
            : undefined
        const message = typeof parsed.message === "string" ? parsed.message : undefined
        return {
          protocol: DESKTOP_PROTOCOL_VERSION,
          type: "phase",
          phase: parsed.phase as DesktopPhase,
          ...(progress !== undefined ? { progress } : {}),
          ...(message !== undefined ? { message } : {}),
        }
      }
      case "ready": {
        if (
          typeof parsed.version !== "string" ||
          typeof parsed.pid !== "number" ||
          !Number.isInteger(parsed.pid) ||
          typeof parsed.host !== "string" ||
          typeof parsed.port !== "number" ||
          !Number.isInteger(parsed.port) ||
          typeof parsed.url !== "string"
        ) {
          return null
        }
        const rawDb = parsed.db as Record<string, unknown> | undefined
        const dbMode =
          rawDb && typeof rawDb.mode === "string" && VALID_DB_MODES.has(rawDb.mode as DesktopDbMode)
            ? (rawDb.mode as DesktopDbMode)
            : "embedded"
        return {
          protocol: DESKTOP_PROTOCOL_VERSION,
          type: "ready",
          version: parsed.version,
          pid: parsed.pid,
          host: parsed.host,
          port: parsed.port,
          url: parsed.url,
          db: {
            mode: dbMode,
            host: typeof rawDb?.host === "string" ? rawDb.host : null,
            port: typeof rawDb?.port === "number" && Number.isInteger(rawDb.port) ? rawDb.port : null,
            version: typeof rawDb?.version === "string" ? rawDb.version : null,
          },
        }
      }
      case "error": {
        if (
          typeof parsed.code !== "string" ||
          typeof parsed.fatal !== "boolean" ||
          typeof parsed.message !== "string"
        ) {
          return null
        }
        return {
          protocol: DESKTOP_PROTOCOL_VERSION,
          type: "error",
          code: parsed.code,
          fatal: parsed.fatal,
          message: parsed.message,
        }
      }
      case "stopping": {
        if (typeof parsed.reason !== "string") return null
        return {
          protocol: DESKTOP_PROTOCOL_VERSION,
          type: "stopping",
          reason: parsed.reason,
        }
      }
      default:
        return null
    }
  } catch {
    return null
  }
}

export interface DesktopLineParserCallbacks {
  onEvent: (event: DesktopEventEnvelope) => void
  onNoiseLine?: (line: string) => void
}

/**
 * Stateful line-buffered NDJSON frame parser that tolerates half-packets,
 * sticky packets (multiple frames in one chunk), CRLF line endings, and
 * arbitrary non-protocol noise lines.
 */
export class DesktopProtocolLineParser {
  private buffer = ""
  private readonly callbacks: DesktopLineParserCallbacks

  constructor(callbacks: DesktopLineParserCallbacks) {
    this.callbacks = callbacks
  }

  feed(chunk: string): void {
    if (!chunk) return
    this.buffer += chunk
    let newlineIdx = this.buffer.indexOf("\n")
    while (newlineIdx !== -1) {
      const line = this.buffer.slice(0, newlineIdx).replace(/\r$/, "")
      this.buffer = this.buffer.slice(newlineIdx + 1)
      this.handleLine(line)
      newlineIdx = this.buffer.indexOf("\n")
    }
  }

  flush(): void {
    if (this.buffer.length === 0) return
    const remaining = this.buffer.replace(/\r$/, "")
    this.buffer = ""
    if (remaining.length > 0) {
      this.handleLine(remaining)
    }
  }

  reset(): void {
    this.buffer = ""
  }

  private handleLine(line: string): void {
    if (line.length === 0) return
    const event = parseDesktopEventLine(line)
    if (event) {
      this.callbacks.onEvent(event)
    } else {
      this.callbacks.onNoiseLine?.(line)
    }
  }
}

export function formatDesktopShutdownCommand(): string {
  return '{"type":"shutdown"}\n'
}
