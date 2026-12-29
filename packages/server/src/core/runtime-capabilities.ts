export type RuntimeCapabilities = {
  todo: boolean
  revert: boolean
  subSessions: boolean
  models: boolean
  mcp: boolean
  customAgents: boolean
  multiSession: boolean
  questions: boolean
  permission: boolean
  systemPrompt: boolean
  automation: boolean
  instructionFile: boolean
  attachments: boolean
  queueing: boolean
  sessionConfig: boolean
  costTracking: boolean
  issueContext: boolean
}

export type RuntimeInfo = {
  id: string
  name: string
  capabilities: RuntimeCapabilities
}

const OPENCODE: RuntimeCapabilities = {
  todo: true,
  revert: true,
  subSessions: true,
  models: true,
  mcp: true,
  customAgents: true,
  multiSession: true,
  questions: true,
  permission: true,
  systemPrompt: true,
  automation: true,
  instructionFile: true,
  attachments: true,
  queueing: true,
  sessionConfig: false,
  costTracking: true,
  issueContext: true,
}

const CLAUDE_CODE: RuntimeCapabilities = {
  todo: true,
  revert: false,
  subSessions: true,
  models: true,
  mcp: true,
  customAgents: true,
  multiSession: true,
  questions: false,
  permission: false,
  systemPrompt: true,
  automation: true,
  instructionFile: true,
  attachments: true,
  queueing: true,
  sessionConfig: false,
  costTracking: true,
  issueContext: true,
}

const ANTIGRAVITY: RuntimeCapabilities = {
  todo: false,
  revert: false,
  subSessions: false,
  models: true,
  mcp: false,
  customAgents: true,
  multiSession: true,
  questions: true,
  permission: true,
  systemPrompt: true,
  automation: false,
  instructionFile: false,
  attachments: true,
  queueing: true,
  sessionConfig: true,
  costTracking: false,
  issueContext: false,
}

const CODEX: RuntimeCapabilities = {
  todo: true,
  revert: true,
  subSessions: false,
  models: true,
  mcp: true,
  customAgents: true,
  multiSession: true,
  questions: true,
  permission: true,
  systemPrompt: true,
  automation: false,
  instructionFile: true,
  attachments: true,
  queueing: true,
  sessionConfig: true,
  costTracking: false,
  issueContext: true,
}

export const RUNTIME_INFO: RuntimeInfo[] = [
  { id: "opencode", name: "OpenCode", capabilities: OPENCODE },
  { id: "claude-code", name: "Claude Code", capabilities: CLAUDE_CODE },
  { id: "antigravity", name: "Antigravity", capabilities: ANTIGRAVITY },
  { id: "codex", name: "Codex", capabilities: CODEX },
]

export const RUNTIME_IDS = ["opencode", "claude-code", "antigravity", "codex"] as const

const BY_ID = new Map(RUNTIME_INFO.map((runtime) => [runtime.id, runtime]))

export function capabilitiesFor(runtimeType?: string | null): RuntimeCapabilities {
  return BY_ID.get(runtimeType ?? "opencode")?.capabilities ?? OPENCODE
}

export function isSessionConfigRuntime(runtimeType?: string | null): boolean {
  return capabilitiesFor(runtimeType).sessionConfig
}
