import { execFileSync } from "node:child_process"
import type { RuntimeProvider } from "../../core/runtime-provider"
import { getMessagesFromDB } from "../../db/query"
import { syncSseEvent } from "../../db/sync"
import { AntigravityClient } from "./client"
import { noopCredentialWriter } from "./credential"

export function createAntigravityProvider(): RuntimeProvider {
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
          onSseBlock: (sessionId, eventType, raw) => syncSseEvent(sessionId, eventType, raw),
          loadMessages: (sessionId) => getMessagesFromDB(sessionId),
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
