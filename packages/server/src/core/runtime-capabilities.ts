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
  shortLabel: string
  description: string
  installUrl: string
  minVersion?: string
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
  {
    id: "opencode",
    name: "OpenCode",
    shortLabel: "OC",
    description: "开源终端 AI 编程代理，支持多模型聚合、子会话与插件扩展",
    installUrl: "https://opencode.ai/docs",
    minVersion: "1.4.0",
    capabilities: OPENCODE,
  },
  {
    id: "claude-code",
    name: "Claude Code",
    shortLabel: "CC",
    description: "Anthropic 官方终端编程代理，支持原生工具审批、Thinking 档位与费用统计",
    installUrl: "https://docs.anthropic.com/en/docs/claude-code/overview",
    capabilities: CLAUDE_CODE,
  },
  {
    id: "antigravity",
    name: "Antigravity",
    shortLabel: "AGY",
    description: "Google Antigravity CLI，支持实时会话配置与思考档位切换",
    installUrl: "https://antigravity.google/docs/cli/",
    capabilities: ANTIGRAVITY,
  },
  {
    id: "codex",
    name: "Codex",
    shortLabel: "CDX",
    description: "OpenAI Codex CLI，支持沙箱审批、会话回退与多线程恢复",
    installUrl: "https://github.com/openai/codex",
    capabilities: CODEX,
  },
]

export const RUNTIME_IDS = ["opencode", "claude-code", "antigravity", "codex"] as const

const BY_ID = new Map(RUNTIME_INFO.map((runtime) => [runtime.id, runtime]))

export function getRuntimeInfo(runtimeType: string): RuntimeInfo | undefined {
  return BY_ID.get(runtimeType)
}

export function capabilitiesFor(runtimeType?: string | null): RuntimeCapabilities {
  return BY_ID.get(runtimeType ?? "opencode")?.capabilities ?? OPENCODE
}

export function isSessionConfigRuntime(runtimeType?: string | null): boolean {
  return capabilitiesFor(runtimeType).sessionConfig
}
