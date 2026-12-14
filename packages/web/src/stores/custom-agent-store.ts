import { create } from "zustand"
import type { CustomAgent } from "../lib/api-client"
import * as api from "../lib/api-client"
import { ApiError } from "../lib/api-client"
import { notify } from "./notifications"

/**
 * `isSystem` semantics (matches server `system-agents.ts`):
 * - 0: user-created collaborator agent
 * - 1: interactive system collaborator (e.g. 默认助手)
 * - 2: internal utility agent (评论助手 / Issue 润色助手)
 * - 3: internal background agent (记忆提炼助手 / 记忆整理助手)
 *
 * Only `isSystem < 2` agents should appear as interactive collaborators on
 * `/agents`, task dispatch modals, command palette, PR/Issue assignment, etc.
 */
export function isCollaboratorAgent(agent: { isSystem: number }): boolean {
  return agent.isSystem < 2
}

/** Monotonic version counter for stale-response discarding. */
let _loadVersion = 0

interface CustomAgentState {
  agents: CustomAgent[]
  loaded: boolean
  /** Loads all global custom agents (repoId arg kept optional for backward compatibility). */
  loadAgents: (_repoId?: string | null) => Promise<void>
}

export const useCustomAgentStore = create<CustomAgentState>((set) => ({
  agents: [],
  loaded: false,

  loadAgents: async () => {
    const version = ++_loadVersion
    try {
      const agents = await api.listGlobalCustomAgents()
      if (_loadVersion !== version) return
      set({ agents, loaded: true })
    } catch (err) {
      if (_loadVersion !== version) return
      set({ loaded: true })
      let message = "加载 Agent 列表失败"
      if (err instanceof ApiError) {
        try {
          const body = JSON.parse(err.message)
          if (body.error) message = body.error
        } catch {
          if (err.message) message = err.message
        }
      }
      notify(message, "error")
    }
  },
}))
