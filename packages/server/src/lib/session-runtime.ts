import { eq } from "drizzle-orm"
import type { RuntimeClient } from "../core/runtime-client"
import { RuntimeError } from "../core/runtime-types"
import { db } from "../db/index"
import { repos, sessions as sessionsTable, workspaces } from "../db/schema"
import { runtimeManager } from "./process-manager"

type SessionRuntimeMeta = {
  runtimeType?: string
  runtimeSessionId?: string
  cwd?: string
}

async function getSessionRuntimeMeta(sessionId: string, repoLocalPath: string): Promise<SessionRuntimeMeta> {
  const [row] = await db
    .select({
      runtimeType: sessionsTable.runtimeType,
      runtimeSessionId: sessionsTable.runtimeSessionId,
      directory: sessionsTable.directory,
      workspaceId: sessionsTable.workspaceId,
    })
    .from(sessionsTable)
    .where(eq(sessionsTable.id, sessionId))
  if (!row) return { cwd: repoLocalPath }

  let cwd = row.directory ?? undefined
  if (!cwd && row.workspaceId) {
    const [workspace] = await db
      .select({ localPath: workspaces.localPath })
      .from(workspaces)
      .where(eq(workspaces.id, row.workspaceId))
    cwd = workspace?.localPath ?? undefined
  }
  return {
    runtimeType: row.runtimeType ?? undefined,
    runtimeSessionId: row.runtimeSessionId ?? undefined,
    cwd: cwd ?? repoLocalPath,
  }
}

export async function getSessionRuntimeType(sessionId: string): Promise<string | undefined> {
  const [row] = await db
    .select({ runtimeType: sessionsTable.runtimeType })
    .from(sessionsTable)
    .where(eq(sessionsTable.id, sessionId))
  return row?.runtimeType
}

export async function getSessionClient(repoId: string | undefined, sessionId: string): Promise<RuntimeClient | null> {
  if (!repoId) return null
  const [repo] = await db
    .select({ localPath: repos.localPath, status: repos.status, runtimeType: repos.runtimeType })
    .from(repos)
    .where(eq(repos.id, repoId))
  if (!repo) return null

  const meta = await getSessionRuntimeMeta(sessionId, repo.localPath)
  const runtimeType = meta.runtimeType ?? repo.runtimeType ?? undefined
  const existing = runtimeManager.getClient(repoId, runtimeType)
  if (existing) {
    try {
      await existing.getSession(sessionId)
      return existing
    } catch {}
  }
  if (repo.status !== "active") return null

  let client = existing
  if (!client) {
    try {
      client = await runtimeManager.ensureRuntime(repoId, repo.localPath, runtimeType)
    } catch {
      return null
    }
  }

  if (client.loadSession) {
    try {
      await client.loadSession(sessionId, {
        runtimeSessionId: meta.runtimeSessionId,
        cwd: meta.cwd,
      })
      return client
    } catch {
      return null
    }
  }
  return client
}

export async function requireSessionClient(repoId: string | undefined, sessionId: string): Promise<RuntimeClient> {
  const client = await getSessionClient(repoId, sessionId)
  if (!client) {
    throw new RuntimeError("session-runtime", `Session ${sessionId} is not available`, 409, "")
  }
  return client
}
