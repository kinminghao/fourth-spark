import { eq } from "drizzle-orm"
import type { RuntimeClient, SessionConfigTarget } from "../core/runtime-client"
import { RuntimeError } from "../core/runtime-types"
import { db } from "../db/index"
import { repos, sessions as sessionsTable, workspaces } from "../db/schema"
import { isCommanderSession } from "./commander-service"
import { runtimeManager } from "./process-manager"

type SessionRuntimeMeta = {
  repoId?: string
  runtimeType?: string
  runtimeSessionId?: string
  cwd?: string
  desiredConfig?: SessionConfigTarget
}

async function getSessionRuntimeMeta(sessionId: string, repoLocalPath: string): Promise<SessionRuntimeMeta> {
  const [row] = await db
    .select({
      repoId: sessionsTable.repoId,
      runtimeType: sessionsTable.runtimeType,
      runtimeSessionId: sessionsTable.runtimeSessionId,
      directory: sessionsTable.directory,
      workspaceId: sessionsTable.workspaceId,
      model: sessionsTable.model,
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
  const desiredConfig: SessionConfigTarget = {}
  if (row.model?.modelID) desiredConfig.model = row.model.modelID
  if (row.model?.variant) desiredConfig.thought_level = row.model.variant
  if (row.model?.mode) desiredConfig.mode = row.model.mode
  return {
    repoId: row.repoId ?? undefined,
    runtimeType: row.runtimeType ?? undefined,
    runtimeSessionId: row.runtimeSessionId ?? undefined,
    cwd: cwd ?? repoLocalPath,
    ...(Object.keys(desiredConfig).length > 0 ? { desiredConfig } : {}),
  }
}

export async function getSessionRuntimeType(sessionId: string): Promise<string | undefined> {
  const [row] = await db
    .select({ runtimeType: sessionsTable.runtimeType })
    .from(sessionsTable)
    .where(eq(sessionsTable.id, sessionId))
  return row?.runtimeType
}

export type GetSessionClientOptions = {
  /** When false, never start an inactive runtime or invoke client.loadSession()
   *  (prevents read-only requests and abort/permission checks from spawning
   *  new per-session processes). Defaults to true. */
  load?: boolean
}

export async function getSessionClient(
  repoId: string | undefined,
  sessionId: string,
  options: GetSessionClientOptions = {},
): Promise<RuntimeClient | null> {
  if (!repoId) return null
  const [repo] = await db
    .select({ localPath: repos.localPath, status: repos.status, runtimeType: repos.runtimeType })
    .from(repos)
    .where(eq(repos.id, repoId))
  if (!repo) return null

  const meta = await getSessionRuntimeMeta(sessionId, repo.localPath)
  const effectiveRepoId = meta.repoId && meta.repoId !== repoId ? meta.repoId : repoId
  let effectiveRepo = repo
  if (effectiveRepoId !== repoId) {
    const [actualRepo] = await db
      .select({ localPath: repos.localPath, status: repos.status, runtimeType: repos.runtimeType })
      .from(repos)
      .where(eq(repos.id, effectiveRepoId))
    if (actualRepo) effectiveRepo = actualRepo
  }

  const runtimeType = meta.runtimeType ?? effectiveRepo.runtimeType ?? undefined
  const candidateRepoIds = effectiveRepoId !== repoId ? [effectiveRepoId, repoId] : [repoId]
  let existing: RuntimeClient | undefined
  for (const candidateRepoId of candidateRepoIds) {
    const clientCandidate = runtimeManager.getClient(candidateRepoId, runtimeType)
    if (!clientCandidate) continue
    if (clientCandidate.hasLoadedSession) {
      if (clientCandidate.hasLoadedSession(sessionId)) return clientCandidate
      if (candidateRepoId === effectiveRepoId) existing = clientCandidate
    } else {
      const scoped =
        meta.cwd && meta.cwd !== clientCandidate.directory ? clientCandidate.withDirectory(meta.cwd) : clientCandidate
      try {
        await scoped.getSession(sessionId)
        return scoped
      } catch {}
      if (scoped !== clientCandidate) {
        try {
          await clientCandidate.getSession(sessionId)
          return clientCandidate
        } catch {}
      }
      if (candidateRepoId === effectiveRepoId) existing = clientCandidate
    }
  }
  if (options.load === false) return null

  let client = existing
  if (!client) {
    try {
      client = await runtimeManager.ensureRuntime(effectiveRepoId, effectiveRepo.localPath, runtimeType)
      if (effectiveRepo.status !== "active") {
        await db.update(repos).set({ status: "active", updatedAt: Date.now() }).where(eq(repos.id, effectiveRepoId))
      }
    } catch {
      return null
    }
  }

  if (client.loadSession) {
    try {
      await client.loadSession(sessionId, {
        runtimeSessionId: meta.runtimeSessionId,
        cwd: meta.cwd,
        ...(meta.desiredConfig ? { desiredConfig: meta.desiredConfig } : {}),
      })
      return client
    } catch {
      return null
    }
  }
  if (meta.cwd && meta.cwd !== client.directory) {
    if (repoId === "__commander__" || (await isCommanderSession(sessionId, repoId).catch(() => false))) {
      runtimeManager.injectMcp?.(meta.cwd, repoId, runtimeType, undefined, { isCommander: true })
    }
    return client.withDirectory(meta.cwd)
  }
  return client
}

export async function getSessionRuntimeClientNoLoad(
  repoId: string | undefined,
  sessionId: string,
): Promise<RuntimeClient | null> {
  if (!repoId) return null
  const [repo] = await db
    .select({ localPath: repos.localPath, runtimeType: repos.runtimeType })
    .from(repos)
    .where(eq(repos.id, repoId))
  if (!repo) return null
  const meta = await getSessionRuntimeMeta(sessionId, repo.localPath)
  const runtimeType = meta.runtimeType ?? repo.runtimeType ?? undefined
  const client = runtimeManager.getClient(repoId, runtimeType)
  if (client && !client.hasLoadedSession && meta.cwd && meta.cwd !== client.directory) {
    return client.withDirectory(meta.cwd)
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
