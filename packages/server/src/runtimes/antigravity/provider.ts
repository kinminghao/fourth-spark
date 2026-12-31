import { execFileSync } from "node:child_process"
import type { RuntimeProvider } from "../../core/runtime-provider"
import { getMessagesFromDB, getSessionFromDB } from "../../db/query"
import { syncSseEvent } from "../../db/sync"
import { isCommanderSession } from "../../lib/commander-service"
import { getServerPort } from "../../lib/config"
import { getGlobalCommandBlacklist } from "./blacklist"
import { AntigravityClient } from "./client"
import { noopCredentialWriter } from "./credential"

export function createAntigravityProvider(serverPort: number | (() => number) = getServerPort): RuntimeProvider {
  const resolveServerPort = typeof serverPort === "function" ? serverPort : () => serverPort
  const clients = new Map<string, AntigravityClient>()

  return {
    id: "antigravity",
    credentialWriter: noopCredentialWriter,
    credentialChannel: "external",
    automationAllowed: false,

    async initialize(repoId: string, localPath: string): Promise<void> {
      ensureAgyAvailable()
      clients.set(
        repoId,
        new AntigravityClient(localPath, {
          allowLruEviction: process.env.FOURTH_SPARK_AGY_ALLOW_LRU_EVICTION !== "0",
          onSseBlock: (sessionId, eventType, raw) => syncSseEvent(sessionId, eventType, raw),
          loadMessages: (sessionId) => getMessagesFromDB(sessionId),
          loadCommandBlacklist: () => getGlobalCommandBlacklist(),
          mcpServer: {
            name: "fourth-spark-git",
            urlForSession: (sessionId, opts) =>
              `http://127.0.0.1:${resolveServerPort()}/api/repos/${repoId}/mcp/s/${sessionId}${opts?.isCommander ? "?commander=1" : ""}`,
          },
          resolveIsCommander: (sessionId) => isCommanderSession(sessionId, repoId),
          loadSessionConfig: async (sessionId) => {
            const row = await getSessionFromDB(sessionId)
            if (!row) return null
            const target: { model?: string; thought_level?: string; mode?: string } = {}
            if (row.model?.modelID) target.model = row.model.modelID
            if (row.model?.variant) target.thought_level = row.model.variant
            const mode = row.mode ?? row.model?.mode
            if (mode) target.mode = mode
            return Object.keys(target).length > 0 ? target : null
          },
        }),
      )
    },

    async teardown(repoId: string): Promise<void> {
      clients.get(repoId)?.killAllSync()
      clients.delete(repoId)
    },

    isReady(repoId: string): boolean {
      return clients.has(repoId)
    },

    getClient(repoId: string) {
      return clients.get(repoId) ?? null
    },

    async healthCheck() {
      try {
        ensureAgyAvailable()
        return { reachable: true }
      } catch (err) {
        return {
          reachable: false,
          details: { error: err instanceof Error ? err.message : String(err) },
        }
      }
    },

    injectMcp() {},

    removeMcp() {},

    killAllSync(): void {
      for (const client of clients.values()) client.killAllSync()
      clients.clear()
    },
  }
}

function ensureAgyAvailable(): void {
  const binary = process.env.FOURTH_SPARK_AGY_BIN ?? "agy"
  try {
    execFileSync(binary, ["--version"], { stdio: "pipe" })
  } catch {
    throw new Error("Antigravity CLI (agy) is not installed or not on PATH")
  }
}
