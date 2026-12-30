import { McpServer } from "@modelcontextprotocol/server"
import type { McpToolProvider, ToolContext } from "../../core/types"
import { isCommanderSession } from "../../lib/commander-service"
import { listClusterNodes } from "../../lib/delegation-service"
import { buildMcpInstructions } from "../../lib/repo-discovery"
import { logger } from "../../middleware/logger"
import { registerCommanderTools } from "./commander-tools"
import { registerDelegationTools } from "./delegation-tools"
import { registerIssueTools } from "./issue-tools"
import { registerPrTools } from "./pr-tools"
import { loadRepoCatalog, type RepoToolDeps, registerRepoTools } from "./repo-tools"
import { registerScheduleTools } from "./schedule-tools"

export const gitToolProvider: McpToolProvider = {
  id: "fourth-spark-git",
  register(server, context: ToolContext) {
    registerRepoTools(server as McpServer, context.repoId, context.sessionId)
    registerIssueTools(server as McpServer, context.repoId, context.sessionId)
    registerPrTools(server as McpServer, context.repoId, context.sessionId)
    registerScheduleTools(server as McpServer, context.repoId, context.sessionId)
    registerDelegationTools(server as McpServer, context.repoId, context.sessionId)
  },
}

export interface BuildGitMcpServerOptions {
  /** Override repo tool dependencies (used in unit tests without a live DB). */
  repoDeps?: RepoToolDeps
}

export async function buildGitMcpServer(
  repoId: string,
  sessionId?: string,
  opts?: BuildGitMcpServerOptions,
): Promise<McpServer> {
  let instructions: string | undefined
  let commanderMode = false
  try {
    const [catalog, clusterNodes, isCmd] = await Promise.all([
      loadRepoCatalog(repoId, opts?.repoDeps),
      opts?.repoDeps ? Promise.resolve(undefined) : listClusterNodes().catch(() => undefined),
      opts?.repoDeps ? Promise.resolve(false) : isCommanderSession(sessionId, repoId).catch(() => false),
    ])
    commanderMode = isCmd
    instructions = buildMcpInstructions(repoId, catalog, clusterNodes, { isCommander: commanderMode })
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

  if (opts?.repoDeps) {
    registerRepoTools(server, repoId, sessionId, opts.repoDeps)
    registerIssueTools(server, repoId, sessionId)
    registerPrTools(server, repoId, sessionId)
    registerScheduleTools(server, repoId, sessionId)
    registerDelegationTools(server, repoId, sessionId)
  } else {
    gitToolProvider.register(server, { repoId, sessionId })
    if (commanderMode) {
      registerCommanderTools(server, repoId, sessionId)
    }
  }

  return server
}
