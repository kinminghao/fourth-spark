import { eq } from "drizzle-orm"
import type { RuntimeClient } from "../core/runtime-client"
import { db } from "../db/index"
import { repos, sessions as sessionsTable } from "../db/schema"
import { runtimeManager } from "./process-manager"

export async function getSessionRuntimeType(sessionId: string): Promise<string | undefined> {
  const [row] = await db
    .select({ runtimeType: sessionsTable.runtimeType })
    .from(sessionsTable)
    .where(eq(sessionsTable.id, sessionId))
  return row?.runtimeType
}

export async function getSessionClient(repoId: string | undefined, sessionId: string): Promise<RuntimeClient | null> {
  if (!repoId) return null
  const runtimeType = await getSessionRuntimeType(sessionId)
  const client = runtimeManager.getClient(repoId, runtimeType)
  if (client) return client

  const [repo] = await db
    .select({ localPath: repos.localPath, status: repos.status })
    .from(repos)
    .where(eq(repos.id, repoId))
  if (!repo) return null
  if (repo.status !== "active") return null

  try {
    return await runtimeManager.ensureRuntime(repoId, repo.localPath, runtimeType)
  } catch {
    return null
  }
}

export async function requireSessionClient(repoId: string | undefined, sessionId: string): Promise<RuntimeClient> {
  const client = await getSessionClient(repoId, sessionId)
  if (!client) throw new Error(`Session ${sessionId} is not running`)
  return client
}
