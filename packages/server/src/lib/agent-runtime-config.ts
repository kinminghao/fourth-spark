import { isSessionConfigRuntime, RUNTIME_IDS } from "../core/runtime-capabilities"
import type { AgentRuntimeConfig, AgentRuntimeConfigs } from "../db/schema"
import { BUILTIN_BASE_AGENTS } from "./base-agents"

const KNOWN_RUNTIMES = new Set<string>(RUNTIME_IDS)
const OPENCODE_LEGACY_BASE_AGENTS = new Set<string>(BUILTIN_BASE_AGENTS.map((a) => a.name))

/**
 * Default per-runtime execution profiles for Commander agents.
 * Commanders run inside an isolated control room (`~/.fourth-spark/commander`) with no business
 * source code and govern high-risk actions via Human Approval Gates (`request_human_approval`),
 * so SessionConfig runtimes default to Fourth Spark's blacklist-protected `bypass` mode.
 */
export const DEFAULT_COMMANDER_RUNTIME_CONFIGS: AgentRuntimeConfigs = {
  codex: { mode: "bypass" },
  "claude-code": { mode: "bypass" },
  antigravity: { mode: "bypass" },
}

function cleanStr(val: string | null | undefined): string | undefined {
  if (typeof val !== "string") return undefined
  const trimmed = val.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

export function normalizeRuntimeConfigs(raw: AgentRuntimeConfigs | null | undefined): AgentRuntimeConfigs {
  if (!raw || typeof raw !== "object") return {}
  const out: AgentRuntimeConfigs = {}
  for (const [rt, cfg] of Object.entries(raw)) {
    if (!KNOWN_RUNTIMES.has(rt) || !cfg || typeof cfg !== "object") continue
    const cleaned: AgentRuntimeConfig = {}
    const baseAgent = cleanStr(cfg.baseAgent)
    const model = cleanStr(cfg.model)
    const variant = cleanStr(cfg.variant)
    const mode = cleanStr(cfg.mode)
    if (baseAgent) cleaned.baseAgent = baseAgent
    if (model) cleaned.model = model
    if (variant) cleaned.variant = variant
    if (mode) cleaned.mode = mode
    if (Object.keys(cleaned).length > 0) {
      out[rt] = cleaned
    }
  }
  return out
}

export interface AgentProfileSource {
  role?: string | null
  runtimeType?: string | null
  baseAgent?: string | null
  model?: string | null
  variant?: string | null
  mode?: string | null
  runtimeConfigs?: AgentRuntimeConfigs | null
}

/**
 * Synchronize legacy single-runtime columns (`runtimeType`, `baseAgent`, `model`, `variant`, `mode`)
 * with the multi-runtime `runtimeConfigs` map so old UI/peers and new per-runtime profiles stay aligned.
 */
export function mergeAgentRuntimeConfigs(
  existing: AgentRuntimeConfigs | null | undefined,
  patch: {
    runtimeConfigs?: AgentRuntimeConfigs | null
    runtimeType?: string | null
    baseAgent?: string | null
    model?: string | null
    variant?: string | null
    mode?: string | null
  },
): AgentRuntimeConfigs {
  const merged = normalizeRuntimeConfigs(patch.runtimeConfigs !== undefined ? patch.runtimeConfigs : existing)

  const targetRt = cleanStr(patch.runtimeType)
  if (targetRt && KNOWN_RUNTIMES.has(targetRt) && patch.runtimeConfigs === undefined) {
    const current = { ...(merged[targetRt] ?? {}) }
    if (patch.baseAgent !== undefined) {
      const v = cleanStr(patch.baseAgent)
      if (v) current.baseAgent = v
      else delete current.baseAgent
    }
    if (patch.model !== undefined) {
      const v = cleanStr(patch.model)
      if (v) current.model = v
      else delete current.model
    }
    if (patch.variant !== undefined) {
      const v = cleanStr(patch.variant)
      if (v) current.variant = v
      else delete current.variant
    }
    if (patch.mode !== undefined) {
      const v = cleanStr(patch.mode)
      if (v) current.mode = v
      else delete current.mode
    }
    if (Object.keys(current).length > 0) merged[targetRt] = current
    else delete merged[targetRt]
  }

  return merged
}

export interface ResolvedAgentRuntimeProfile {
  baseAgent?: string
  model?: string
  variant?: string
  mode?: string
}

/**
 * Resolve effective execution parameters for an agent on a specific `runtimeType`.
 *
 * Precedence (lowest to highest; explicit per-request `configOptions` override on top):
 * 1. Role / workflow safe defaults (`mode = "bypass"` for Commander or delegated background tasks
 *    on SessionConfig runtimes: Codex / Claude Code / Antigravity)
 * 2. Legacy single-runtime columns when `agent.runtimeType === runtimeType` (or OpenCode default)
 * 3. Per-runtime profile `agent.runtimeConfigs[runtimeType]`
 */
export function resolveAgentConfigForRuntime(params: {
  agent?: AgentProfileSource | null
  runtimeType: string
  isCommanderWorkspace?: boolean
  isDelegatedTask?: boolean
}): ResolvedAgentRuntimeProfile {
  const { agent, runtimeType, isCommanderWorkspace = false, isDelegatedTask = false } = params
  const usesSessionConfig = isSessionConfigRuntime(runtimeType)
  const isCommander = isCommanderWorkspace || agent?.role === "commander"

  const resolved: ResolvedAgentRuntimeProfile = {}

  // 1. Safe role/delegation defaults for SessionConfig runtimes (bypass + global command blacklist)
  if (usesSessionConfig && (isCommander || isDelegatedTask)) {
    resolved.mode = "bypass"
  }

  // 2. Legacy flat fields fallback when matching the active runtime
  if (agent) {
    if (usesSessionConfig) {
      if (agent.runtimeType === runtimeType) {
        const legacyBaseAgent = cleanStr(agent.baseAgent)
        const canFallbackAntigravityBaseAgent =
          runtimeType === "antigravity" &&
          Boolean(legacyBaseAgent) &&
          !agent.runtimeConfigs?.antigravity &&
          !OPENCODE_LEGACY_BASE_AGENTS.has(legacyBaseAgent as string)
        if (legacyBaseAgent && (runtimeType === "claude-code" || canFallbackAntigravityBaseAgent)) {
          resolved.baseAgent = legacyBaseAgent
        }
        if (cleanStr(agent.model)) resolved.model = cleanStr(agent.model)
        if (cleanStr(agent.variant)) resolved.variant = cleanStr(agent.variant)
        if (cleanStr(agent.mode)) resolved.mode = cleanStr(agent.mode)
      }
    } else {
      // OpenCode legacy fallback
      if (cleanStr(agent.baseAgent)) resolved.baseAgent = cleanStr(agent.baseAgent)
      if (!isSessionConfigRuntime(agent.runtimeType)) {
        if (cleanStr(agent.model)) resolved.model = cleanStr(agent.model)
        if (cleanStr(agent.variant)) resolved.variant = cleanStr(agent.variant)
      }
    }

    // 3. Explicit per-runtime profile wins over legacy flat fields and role defaults
    const perRuntime = agent.runtimeConfigs?.[runtimeType]
    if (perRuntime && typeof perRuntime === "object") {
      const baseAgent = cleanStr(perRuntime.baseAgent)
      const model = cleanStr(perRuntime.model)
      const variant = cleanStr(perRuntime.variant)
      const mode = cleanStr(perRuntime.mode)
      if (baseAgent && runtimeType !== "codex") resolved.baseAgent = baseAgent
      if (model) resolved.model = model
      if (variant) resolved.variant = variant
      if (mode && usesSessionConfig) resolved.mode = mode
    }
  }

  return resolved
}
