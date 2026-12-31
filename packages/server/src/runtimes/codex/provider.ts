import { execFileSync } from "node:child_process"
import { and, eq, notInArray } from "drizzle-orm"
import type { RuntimeProvider } from "../../core/runtime-provider"
import { db } from "../../db/index"
import { getMessagesFromDB, getSessionFromDB, getTodosFromDB } from "../../db/query"
import { messages as messagesTable, parts as partsTable } from "../../db/schema"
import { syncSseEvent } from "../../db/sync"
import { isCommanderSession } from "../../lib/commander-service"
import { getServerPort } from "../../lib/config"
import { getGlobalCommandBlacklist } from "../antigravity/blacklist"
import { CodexClient } from "./client"
import { noopCredentialWriter } from "./credential"

export function createCodexProvider(serverPort: number | (() => number) = getServerPort): RuntimeProvider {
  const resolveServerPort = typeof serverPort === "function" ? serverPort : () => serverPort
  const clients = new Map<string, CodexClient>()

  return {
    id: "codex",
    credentialWriter: noopCredentialWriter,
    credentialChannel: "external",
    automationAllowed: false,

    async initialize(repoId: string, localPath: string): Promise<void> {
      ensureCodexAvailable()
      clients.set(
        repoId,
        new CodexClient(localPath, {
          allowLruEviction: process.env.FOURTH_SPARK_CODEX_ALLOW_LRU_EVICTION !== "0",
          onSseBlock: (sessionId, eventType, raw) => syncSseEvent(sessionId, eventType, raw),
          loadMessages: (sessionId) => getMessagesFromDB(sessionId),
          pruneMessages: async (sessionId, keepMessageIds) => {
            await db.transaction(async (tx) => {
              if (keepMessageIds.length === 0) {
                await tx.delete(partsTable).where(eq(partsTable.sessionId, sessionId))
                await tx.delete(messagesTable).where(eq(messagesTable.sessionId, sessionId))
              } else {
                await tx
                  .delete(partsTable)
                  .where(and(eq(partsTable.sessionId, sessionId), notInArray(partsTable.messageId, keepMessageIds)))
                await tx
                  .delete(messagesTable)
                  .where(and(eq(messagesTable.sessionId, sessionId), notInArray(messagesTable.id, keepMessageIds)))
              }
            })
          },
          loadTodos: async (sessionId) => {
            const rows = await getTodosFromDB(sessionId)
            return rows.map((r, i) => ({ id: `codex-todo-${i + 1}`, ...r }))
          },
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
        const version = ensureCodexAvailable()
        return {
          reachable: true,
          ...(version ? { details: { version } } : {}),
        }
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

function ensureCodexAvailable(): string | undefined {
  const binary = process.env.FOURTH_SPARK_CODEX_BIN ?? "codex"
  try {
    const out = execFileSync(binary, ["--version"], { stdio: "pipe" }).toString().trim()
    return out || undefined
  } catch {
    throw new Error("Codex CLI (codex) is not installed or not on PATH")
  }
}
