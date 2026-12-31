import { McpServer } from "@modelcontextprotocol/server"
import type { McpToolProvider, ToolContext } from "../../core/types"
import { loadCollaboratorAgents, toAgentInstructionSummary } from "../../lib/agent-roster"
import { listRepoProfiles } from "../../lib/commander-repo-profile-service"
import { COMMANDER_WORKSPACE_ID, isCommanderSession } from "../../lib/commander-service"
import { listClusterNodes } from "../../lib/delegation-service"
import {
  type AgentInstructionSummary,
  buildCommanderFleetSummary,
  buildMcpInstructions,
  type ClusterNodeInstructionSummary,
  type CommanderFleetSummary,
} from "../../lib/repo-discovery"
import { logger } from "../../middleware/logger"
import { type CommanderProfileToolDeps, registerCommanderProfileTools } from "./commander-profile-tools"
import { registerCommanderTools } from "./commander-tools"
import { registerDelegationTools } from "./delegation-tools"
import { registerIssueTools } from "./issue-tools"
import { registerPrTools } from "./pr-tools"
import { loadRepoCatalog, type RepoToolDeps, registerRepoTools } from "./repo-tools"
import { registerScheduleTools, type ScheduleToolDeps } from "./schedule-tools"

export const gitToolProvider: McpToolProvider = {
  id: "fourth-spark-git",
  register(server, context: ToolContext) {
    registerRepoTools(server as McpServer, context.repoId, context.sessionId)
    registerIssueTools(server as McpServer, context.repoId, context.sessionId)
    registerPrTools(server as McpServer, context.repoId, context.sessionId)
    registerScheduleTools(server as McpServer, context.repoId, context.sessionId)
    registerDelegationTools(server as McpServer, context.repoId, context.sessionId, {
      isCommander: context.isCommander,
    })
    registerCommanderProfileTools(server as McpServer, context.repoId, context.sessionId)
  },
}

export interface BuildGitMcpServerOptions {
  /** Override repo tool dependencies (used in unit tests without a live DB). */
  repoDeps?: RepoToolDeps
  /** Override commander profile tool dependencies (used in unit tests without a live DB). */
  profileDeps?: CommanderProfileToolDeps
  /** Override cluster nodes for instructions (used in unit tests without a live DB). */
  clusterNodes?: readonly ClusterNodeInstructionSummary[]
  /** Override commander mode detection (used in unit tests without a live DB). */
  isCommander?: boolean
  /** Override Layer 0 fleet summary (used in unit tests without a live DB). */
  fleetSummary?: CommanderFleetSummary
  /** Override collaborator agent summaries injected into Commander instructions (used in unit tests without a live DB). */
  collaboratorAgents?: readonly AgentInstructionSummary[]
  /** Override schedule/agent tool dependencies (used in unit tests without a live DB). */
  scheduleDeps?: ScheduleToolDeps
}

export async function buildGitMcpServer(
  repoId: string,
  sessionId?: string,
  opts?: BuildGitMcpServerOptions,
): Promise<McpServer> {
  const isCommanderWorkspace = repoId === COMMANDER_WORKSPACE_ID
  const useIsolatedDeps = Boolean(opts?.repoDeps)

  let instructions: string | undefined
  let commanderMode = false
  try {
    const loadFleetSummary = async (): Promise<CommanderFleetSummary | undefined> => {
      if (opts?.fleetSummary) return opts.fleetSummary
      if (!isCommanderWorkspace) return undefined
      if (useIsolatedDeps) {
        if (!opts?.profileDeps) return undefined
        const profiles = await opts.profileDeps.listRepoProfiles()
        return buildCommanderFleetSummary(profiles)
      }
      const profiles = await (opts?.profileDeps?.listRepoProfiles ?? listRepoProfiles)()
      return buildCommanderFleetSummary(profiles)
    }

    const [catalog, clusterNodes, isCmd, fleetSummary] = await Promise.all([
      isCommanderWorkspace && !useIsolatedDeps ? Promise.resolve([]) : loadRepoCatalog(repoId, opts?.repoDeps),
      opts?.clusterNodes !== undefined
        ? Promise.resolve(opts.clusterNodes)
        : useIsolatedDeps
          ? Promise.resolve(undefined)
          : listClusterNodes().catch(() => undefined),
      opts?.isCommander !== undefined
        ? Promise.resolve(opts.isCommander)
        : useIsolatedDeps
          ? Promise.resolve(isCommanderWorkspace)
          : isCommanderSession(sessionId, repoId).catch(() => false),
      loadFleetSummary().catch(() => undefined),
    ])

    commanderMode = isCmd
    const collaboratorAgents =
      opts?.collaboratorAgents !== undefined
        ? opts.collaboratorAgents
        : commanderMode
          ? opts?.scheduleDeps?.listAgents
            ? await opts.scheduleDeps
                .listAgents()
                .then((rows) => rows.map(toAgentInstructionSummary))
                .catch(() => undefined)
            : useIsolatedDeps
              ? undefined
              : await loadCollaboratorAgents({ includeCommanders: false })
                  .then((rows) => rows.map(toAgentInstructionSummary))
                  .catch(() => undefined)
          : undefined

    instructions = buildMcpInstructions(repoId, catalog, clusterNodes, {
      isCommander: commanderMode,
      fleetSummary,
      collaboratorAgents,
    })
  } catch (err) {
    logger.warn({ err, repoId }, "MCP: failed to build dynamic repository instructions, falling back to static")
    instructions = buildMcpInstructions(repoId, [])
  }

  const server = new McpServer(
    {
      name: "fourth-spark-git",
      version: "1.0.0",
    },
    {
      instructions,
    },
  )

  if (useIsolatedDeps || opts?.profileDeps || opts?.scheduleDeps) {
    registerRepoTools(server, repoId, sessionId, opts?.repoDeps)
    registerIssueTools(server, repoId, sessionId)
    registerPrTools(server, repoId, sessionId)
    registerScheduleTools(server, repoId, sessionId, opts?.scheduleDeps)
    registerDelegationTools(server, repoId, sessionId, { isCommander: commanderMode })
    registerCommanderProfileTools(server, repoId, sessionId, opts?.profileDeps)
    if (commanderMode) {
      registerCommanderTools(server, repoId, sessionId)
    }
  } else {
    gitToolProvider.register(server, { repoId, sessionId, isCommander: commanderMode })
    if (commanderMode) {
      registerCommanderTools(server, repoId, sessionId)
    }
  }

  return server
}
