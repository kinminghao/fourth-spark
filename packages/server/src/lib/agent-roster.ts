import { asc, eq, isNull, lt, sql } from "drizzle-orm"
import { db } from "../db/index"
import {
  type AgentRuntimeConfigs,
  agentMemories,
  customAgentFragments,
  customAgents,
  promptFragments,
} from "../db/schema"
import { normalizeRuntimeConfigs } from "./agent-runtime-config"
import type { AgentInstructionSummary } from "./repo-discovery"
import { DEFAULT_AGENT_ID } from "./system-agents"

export const AGENT_SYSTEM_PROMPT_PREVIEW_LEN = 280

export interface CollaboratorAgentDetail {
  id: string
  name: string
  description: string
  role: "worker" | "commander"
  isSystem: number
  isDefault: boolean
  canDispatchAsWorker: boolean
  runtimeType: string | null
  baseAgent: string
  model: string | null
  variant: string | null
  mode: string | null
  runtimeConfigs: AgentRuntimeConfigs
  repoId: string | null
  memoryEnabled: boolean
  activeMemoryCount: number
  fragmentNames: string[]
  hasSystemPrompt: boolean
  systemPromptPreview: string | null
}

export function summarizeAgentSystemPrompt(
  prompt: string | null | undefined,
  maxLen = AGENT_SYSTEM_PROMPT_PREVIEW_LEN,
): string | null {
  if (typeof prompt !== "string") return null
  const compact = prompt.replace(/\s+/g, " ").trim()
  if (!compact) return null
  if (compact.length <= maxLen) return compact
  return `${compact.slice(0, Math.max(1, maxLen - 1))}…`
}

export function toAgentInstructionSummary(agent: CollaboratorAgentDetail): AgentInstructionSummary {
  return {
    id: agent.id,
    name: agent.name,
    description: agent.description,
    role: agent.role,
    isDefault: agent.isDefault,
    runtimeType: agent.runtimeType,
    model: agent.model,
    mode: agent.mode,
    runtimeConfigs: agent.runtimeConfigs,
    repoId: agent.repoId,
    memoryEnabled: agent.memoryEnabled,
    activeMemoryCount: agent.activeMemoryCount,
    fragmentNames: agent.fragmentNames,
    hasSystemPrompt: agent.hasSystemPrompt,
    systemPromptPreview: agent.systemPromptPreview,
  }
}

export async function loadCollaboratorAgents(opts?: {
  includeCommanders?: boolean
}): Promise<CollaboratorAgentDetail[]> {
  const includeCommanders = opts?.includeCommanders ?? true

  const [rows, fragRows, memRows] = await Promise.all([
    db
      .select()
      .from(customAgents)
      .where(lt(customAgents.isSystem, 2))
      .orderBy(asc(customAgents.sortOrder), asc(customAgents.createdAt), asc(customAgents.name)),
    db
      .select({
        customAgentId: customAgentFragments.customAgentId,
        fragmentName: promptFragments.name,
      })
      .from(customAgentFragments)
      .innerJoin(promptFragments, eq(customAgentFragments.fragmentId, promptFragments.id))
      .orderBy(asc(customAgentFragments.position)),
    db
      .select({
        customAgentId: agentMemories.customAgentId,
        count: sql<number>`count(*)::int`,
      })
      .from(agentMemories)
      .where(isNull(agentMemories.supersededBy))
      .groupBy(agentMemories.customAgentId),
  ])

  const fragmentsByAgent = new Map<string, string[]>()
  for (const fr of fragRows) {
    const list = fragmentsByAgent.get(fr.customAgentId) ?? []
    if (fr.fragmentName.trim()) {
      list.push(fr.fragmentName.trim())
    }
    fragmentsByAgent.set(fr.customAgentId, list)
  }

  const memoryCountByAgent = new Map<string, number>()
  for (const mr of memRows) {
    memoryCountByAgent.set(mr.customAgentId, Number(mr.count) || 0)
  }

  const details: CollaboratorAgentDetail[] = []
  for (const row of rows) {
    const role: "worker" | "commander" = row.role === "commander" ? "commander" : "worker"
    if (!includeCommanders && role === "commander") continue

    const promptPreview = summarizeAgentSystemPrompt(row.systemPrompt)
    details.push({
      id: row.id,
      name: row.name,
      description: row.description ?? "",
      role,
      isSystem: row.isSystem ?? 0,
      isDefault: row.id === DEFAULT_AGENT_ID,
      canDispatchAsWorker: role !== "commander",
      runtimeType: row.runtimeType ?? null,
      baseAgent: row.baseAgent,
      model: row.model ?? null,
      variant: row.variant ?? null,
      mode: row.mode ?? null,
      runtimeConfigs: normalizeRuntimeConfigs(row.runtimeConfigs),
      repoId: row.repoId ?? null,
      memoryEnabled: (row.memoryEnabled ?? 1) === 1,
      activeMemoryCount: memoryCountByAgent.get(row.id) ?? 0,
      fragmentNames: fragmentsByAgent.get(row.id) ?? [],
      hasSystemPrompt: Boolean(promptPreview),
      systemPromptPreview: promptPreview,
    })
  }

  return details
}
