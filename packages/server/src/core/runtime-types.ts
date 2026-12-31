// ---------------------------------------------------------------------------
// Shared runtime data types — the frontend-facing contract for agent runtimes.
// Copied from lib/opencode.ts so the abstraction layer owns these definitions
// and runtime implementations depend on this file, not on the OpenCode-specific
// module. Kept in shape with OpenCode responses (boundary trust: the runtime is
// a local, controlled process).
// ---------------------------------------------------------------------------

export type Session = {
  id: string
  title?: string
  parentID?: string
  directory?: string
  createdAt?: string
  updatedAt?: string
  time?: { created: number; updated: number }
  model?: { providerID?: string; modelID?: string; variant?: string; mode?: string }
  mode?: string
  /** Runtime-assigned session id when it differs from the internal id. */
  runtimeSessionId?: string
}

export type MessagePart = {
  id?: string
  type: string
  content?: string
  text?: string
  toolName?: string
  tool?: string
  callID?: string
  input?: unknown
  output?: unknown
  state?: {
    status?: string
    input?: unknown
    output?: unknown
    title?: string
    error?: string
    resolution?: string
    metadata?: Record<string, unknown>
    time?: { start?: number; end?: number }
  }
  // url must be a data: URL — OpenCode's validateMedia rejects anything else
  mime?: string
  url?: string
  filename?: string
}

export type Message = {
  id: string
  role: string
  parts?: MessagePart[]
  info?: { id?: string; agent?: string; providerID?: string; modelID?: string }
}

export type Todo = {
  id: string
  content: string
  status: string
  priority?: string
}

export type Agent = {
  id: string
  name: string
  description?: string
}

export type ProviderModel = {
  id: string
  name?: string
  status?: string
  capabilities?: {
    toolcall?: boolean
    input?: { text?: boolean; image?: boolean; pdf?: boolean }
    output?: { text?: boolean; image?: boolean }
  }
  cost?: { input?: number; output?: number }
  limit?: { context?: number }
}

export type Provider = {
  id: string
  name?: string
  models?: Record<string, ProviderModel>
}

export type ProviderListResponse = {
  all: Provider[]
  default?: unknown
  connected?: unknown
}

export type SessionStatus = {
  type: "idle" | "busy" | "retry" | "error"
  outcome?: TurnOutcome
  reason?: string
}

export type TurnOutcome =
  | "completed"
  | "truncated"
  | "cancelled"
  | "interrupted"
  | "failed"
  | "permission_denied"
  | "unknown"

export type TurnUsage = {
  input?: number
  output?: number
  reasoning?: number
  cacheRead?: number
  cacheWrite?: number
  total?: number
}

export type ConfigRestoreWarning = {
  configId: string
  desired: string
  actual?: string
  reason: string
}

export type SessionConfig = {
  configOptions: unknown[]
  models?: unknown
  modes?: unknown
  configRestoreWarnings?: ConfigRestoreWarning[]
}

export type PendingQuestion = {
  id: string
  requestId?: string
  sessionID: string
  kind?: "question" | "permission"
  questions: Array<{
    question: string
    header?: string
    options: Array<{ id?: string; label: string; description?: string; kind?: string }>
    multiple?: boolean
    blacklistRule?: string
  }>
  tool?: { messageID: string; callID: string }
}

export type PromptFile = { mime: string; url: string; filename?: string }

export type PromptOpts = { agent?: string; model?: string; variant?: string; files?: PromptFile[] }

export class RuntimeError extends Error {
  readonly status: number
  readonly body: string
  readonly runtimeId: string

  constructor(runtimeId: string, message: string, status: number, body: string) {
    super(message)
    this.name = "RuntimeError"
    this.runtimeId = runtimeId
    this.status = status
    this.body = body
  }
}

export interface CredentialWriter {
  read(): Promise<{ access?: string; refresh?: string; expires?: number } | undefined>
  write(token: { kind: "full"; refresh: string; access?: string; expires?: number }): Promise<void>
}

// How a runtime receives account credentials:
//   * "account-store" — the runtime reads the shared auth.json that auth-files
//     writes directly; credentials must NOT be pushed to it.
//   * "runtime-push" — the runtime owns a separate credential store and
//     receives tokens through its CredentialWriter.
//   * "external" — the runtime owns authentication end to end (official CLI
//     login/keyring); fourth-spark may perform read-only quota probes against
//     the CLI or its local credentials, but must never write, refresh, or push
//     credentials.
export type RuntimeCredentialChannel = "account-store" | "runtime-push" | "external"
