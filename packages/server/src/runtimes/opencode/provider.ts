// ---------------------------------------------------------------------------
// OpenCodeProvider — RuntimeProvider implementation that spawns and manages
// one `opencode serve` process per repo. Extracted from lib/process-manager.ts.
//
// Owns:
//   * per-provider PID file (survives bun --watch restarts, orphans cleaned)
//   * port allocation inside [PORT_BASE, PORT_MAX]
//   * MCP config injection into the repo's opencode.json
//   * initial session/message sync into Postgres
//
// Does NOT own (delegated elsewhere):
//   * session monitoring / notifications (RuntimeManager will wire these up)
//   * cloud lease keeper lifecycle (RuntimeManager owns the pool switch)
// ---------------------------------------------------------------------------

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { eq, inArray } from "drizzle-orm"
import type { RuntimeClient } from "../../core/runtime-client"
import type { RuntimeHealth, RuntimeProvider } from "../../core/runtime-provider"
import { db } from "../../db/index"
import { repos, sessions } from "../../db/schema"
import { syncMessagesList, syncSessionsList } from "../../db/sync"
import { childEnv } from "../../lib/child-env"
import {
  getServerPort,
  OPENCODE_POLL_INTERVAL_MS,
  OPENCODE_POLL_TIMEOUT_MS,
  OPENCODE_PORT_BASE,
  OPENCODE_PORT_MAX,
  OPENCODE_READY_TIMEOUT_MS,
  TMP_BASE_DIR,
} from "../../lib/config"
import { getRotatingLogFd } from "../../lib/log-rotate"
import { logger } from "../../middleware/logger"
import { HttpRuntimeClient } from "./client"
import { openCodeCredentialWriter } from "./credential"
import { injectMcpConfig, removeMcpConfig } from "./mcp"

const RUNTIME_ID = "opencode"

// ---------------------------------------------------------------------------
// PID file — one file per runtime so multiple runtimes never step on each
// other's tracked processes.
// ---------------------------------------------------------------------------

const PID_DIR = TMP_BASE_DIR
const PID_FILE = join(PID_DIR, "pid-map.opencode.json")

interface PidRecord {
  pid: number
  port: number
  repoId: string
}

interface ProcessHandle {
  pid: number
  kill(): void
}

interface ManagedRepo {
  id: string
  localPath: string
  port: number
  process: ProcessHandle
  client: HttpRuntimeClient
}

// ---------------------------------------------------------------------------
// Stateless helpers (do not touch the per-instance `managed` map)
// ---------------------------------------------------------------------------

async function isPortFree(port: number): Promise<boolean> {
  try {
    await fetch(`http://127.0.0.1:${port}`, {
      signal: AbortSignal.timeout(300),
    })
    // Something is already listening — not free.
    return false
  } catch {
    return true
  }
}

function killPid(pid: number): boolean {
  try {
    process.kill(pid, "SIGTERM")
    return true
  } catch {
    return false // already dead
  }
}

async function isProcessAlive(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function verifyOpenCodeIdentity(port: number, expectedDir: string): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/session?directory=${encodeURIComponent(expectedDir)}`, {
      signal: AbortSignal.timeout(2000),
    })
    return res.ok
  } catch {
    return false
  }
}

async function waitForReady(port: number, timeoutMs = OPENCODE_READY_TIMEOUT_MS): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/agent`, {
        signal: AbortSignal.timeout(OPENCODE_POLL_TIMEOUT_MS),
      })
      if (res.ok) return true
    } catch {
      // Not ready yet.
    }
    await new Promise((r) => setTimeout(r, OPENCODE_POLL_INTERVAL_MS))
  }
  return false
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createOpenCodeProvider(serverPort: number | (() => number) = getServerPort): RuntimeProvider {
  const resolveServerPort = typeof serverPort === "function" ? serverPort : () => serverPort
  const managed = new Map<string, ManagedRepo>()
  const startingLocks = new Map<string, Promise<RuntimeClient>>()
  let adoptionPromise: Promise<Map<string, PidRecord>> | undefined

  function readPidFile(): PidRecord[] {
    try {
      if (!existsSync(PID_FILE)) return []
      const raw = readFileSync(PID_FILE, "utf-8")
      return JSON.parse(raw) as PidRecord[]
    } catch {
      return []
    }
  }

  function writePidFile(): void {
    try {
      mkdirSync(PID_DIR, { recursive: true })
      const records: PidRecord[] = []
      for (const entry of managed.values()) {
        records.push({ pid: entry.process.pid, port: entry.port, repoId: entry.id })
      }
      const tmp = `${PID_FILE}.tmp-${process.pid}`
      writeFileSync(tmp, JSON.stringify(records, null, 2))
      renameSync(tmp, PID_FILE)
    } catch (err) {
      logger.warn({ err }, "failed to write PID file")
    }
  }

  function clearPidFile(): void {
    try {
      if (existsSync(PID_FILE)) unlinkSync(PID_FILE)
    } catch {
      // best-effort
    }
  }

  /** Persist a PID record to disk immediately after spawn, before any async
   *  work (waitForReady etc.). This closes the window where a crash between
   *  spawn and the later `writePidFile()` would leave an unrecoverable orphan.
   *  Deduplicates by repoId so a stale entry for the same repo is replaced. */
  function persistPidEarly(pid: number, port: number, repoId: string): void {
    try {
      mkdirSync(PID_DIR, { recursive: true })
      const records = readPidFile().filter((r) => r.repoId !== repoId)
      records.push({ pid, port, repoId })
      const tmp = `${PID_FILE}.tmp-${process.pid}`
      writeFileSync(tmp, JSON.stringify(records, null, 2))
      renameSync(tmp, PID_FILE)
    } catch (err) {
      logger.warn({ err }, "failed to write early PID record")
    }
  }

  async function adoptOrphans(): Promise<Map<string, PidRecord>> {
    const adopted = new Map<string, PidRecord>()
    const oldRecords = readPidFile()
    if (oldRecords.length === 0) return adopted

    const allRepos = await db.select().from(repos)
    const repoPathMap = new Map(allRepos.map((r) => [r.id, r.localPath]))

    for (const record of oldRecords) {
      const alive = await isProcessAlive(record.pid)
      if (!alive) {
        logger.info({ pid: record.pid, repoId: record.repoId }, "orphan process already dead, skipping")
        continue
      }

      const expectedDir = repoPathMap.get(record.repoId)
      if (!expectedDir) {
        killPid(record.pid)
        logger.info({ pid: record.pid, repoId: record.repoId }, "orphan repo no longer in DB, killed")
        continue
      }

      const verified = await verifyOpenCodeIdentity(record.port, expectedDir)
      if (verified) {
        adopted.set(record.repoId, record)
        logger.info({ pid: record.pid, port: record.port, repoId: record.repoId }, "adopted live orphan process")
      } else {
        killPid(record.pid)
        logger.info({ pid: record.pid, repoId: record.repoId }, "orphan identity verification failed, killed")
      }
    }

    if (adopted.size > 0) {
      logger.info({ count: adopted.size }, "adopted live opencode processes from previous run")
    }

    return adopted
  }

  function ensureAdoption(): Promise<Map<string, PidRecord>> {
    if (!adoptionPromise) {
      adoptionPromise = adoptOrphans()
    }
    return adoptionPromise
  }

  function usedPorts(): Set<number> {
    const set = new Set<number>()
    for (const entry of managed.values()) set.add(entry.port)
    return set
  }

  async function allocatePort(): Promise<number> {
    const used = usedPorts()
    for (let port = OPENCODE_PORT_BASE; port <= OPENCODE_PORT_MAX; port++) {
      if (used.has(port)) continue
      if (await isPortFree(port)) return port
    }
    throw new Error(`No free port in range ${OPENCODE_PORT_BASE}–${OPENCODE_PORT_MAX}`)
  }

  async function initialSync(client: RuntimeClient, repoId: string): Promise<void> {
    const sessionList = await client.listSessions()
    const remoteIds = sessionList
      .map((s: Record<string, unknown>) => (typeof s.id === "string" ? s.id : ""))
      .filter(Boolean)

    if (remoteIds.length === 0) {
      logger.info({ repoId }, "initial sync: no sessions from runtime, skipping")
      return
    }

    // Query DB for existing session IDs to avoid redundant writes
    const existing = await db.select({ id: sessions.id }).from(sessions).where(inArray(sessions.id, remoteIds))
    const existingIds = new Set(existing.map((r) => r.id))

    const newSessions = sessionList.filter(
      (s: Record<string, unknown>) => typeof s.id === "string" && !existingIds.has(s.id),
    )

    if (newSessions.length === 0) {
      logger.info({ repoId, total: remoteIds.length }, "initial sync: all sessions already in DB, skipping")
      return
    }

    await syncSessionsList(newSessions)
    logger.info({ repoId, total: remoteIds.length, synced: newSessions.length }, "initial sync: new sessions synced")

    // Message details for new sessions — fire-and-forget, not blocking startup
    const syncMessages = async () => {
      for (const session of newSessions) {
        const sid = (session as Record<string, unknown>).id as string
        try {
          const msgs = await client.getMessages(sid)
          await syncMessagesList(sid, msgs)
        } catch (err) {
          logger.warn({ err, repoId, sessionId: sid }, "background message sync failed for session")
        }
      }
      logger.info({ repoId, count: newSessions.length }, "background message sync complete")
    }
    syncMessages().catch((err) => {
      logger.error({ err, repoId }, "background message sync aborted")
    })
  }

  async function spawnOpenCode(repoId: string, localPath: string, port: number): Promise<ManagedRepo> {
    logger.info({ repoId, localPath, port }, "spawning opencode serve")

    injectMcpConfig(localPath, repoId, resolveServerPort())

    mkdirSync(PID_DIR, { recursive: true })
    const logFd = getRotatingLogFd()

    const proc = Bun.spawn(
      ["opencode", "serve", "--port", String(port), "--hostname", "127.0.0.1", "--print-logs", "--log-level", "DEBUG"],
      {
        cwd: localPath,
        stdout: logFd,
        stderr: logFd,
        detached: true,
        env: childEnv({ PORT: String(port) }),
      },
    )
    proc.unref()
    persistPidEarly(proc.pid, port, repoId)

    const baseUrl = `http://127.0.0.1:${port}`
    const client = new HttpRuntimeClient(baseUrl, localPath)

    const ready = await waitForReady(port)
    if (!ready) {
      proc.kill()
      throw new Error(`opencode serve did not become ready on port ${port} for repo ${repoId}`)
    }

    logger.info({ repoId, port }, "opencode serve ready")

    await db.update(repos).set({ port, status: "active", updatedAt: Date.now() }).where(eq(repos.id, repoId))

    const entry: ManagedRepo = { id: repoId, localPath, port, process: proc, client }
    managed.set(repoId, entry)
    writePidFile()

    initialSync(client, repoId).catch((err) => {
      logger.error({ err, repoId }, "initial sync failed")
    })

    return entry
  }

  async function startRepo(repoId: string, localPath: string): Promise<RuntimeClient> {
    const existing = managed.get(repoId)
    if (existing) return existing.client

    const inflight = startingLocks.get(repoId)
    if (inflight) return inflight

    const promise = (async () => {
      try {
        const adopted = await ensureAdoption()
        const record = adopted.get(repoId)
        if (record) {
          const baseUrl = `http://127.0.0.1:${record.port}`
          const client = new HttpRuntimeClient(baseUrl, localPath)
          const fakeProc: ProcessHandle = { pid: record.pid, kill: () => killPid(record.pid) }
          const entry: ManagedRepo = { id: repoId, localPath, port: record.port, process: fakeProc, client }
          managed.set(repoId, entry)
          writePidFile()
          logger.info({ repoId, port: record.port, pid: record.pid }, "reusing adopted opencode process")
          return client
        }

        const port = await allocatePort()
        const entry = await spawnOpenCode(repoId, localPath, port)
        return entry.client
      } finally {
        startingLocks.delete(repoId)
      }
    })()

    // Safe: steps ②–④ (check startingLocks → create IIFE → set startingLocks)
    // run in one synchronous frame — the IIFE suspends at its first `await`
    // and returns control HERE, so no other call can interleave before the set.
    startingLocks.set(repoId, promise)
    return promise
  }

  async function stopRepo(repoId: string): Promise<void> {
    const entry = managed.get(repoId)
    if (!entry) return
    logger.info({ repoId, port: entry.port }, "stopping opencode serve")
    entry.process.kill()
    managed.delete(repoId)
    writePidFile()
    removeMcpConfig(entry.localPath)
    await db.update(repos).set({ port: null, status: "inactive", updatedAt: Date.now() }).where(eq(repos.id, repoId))
  }

  return {
    id: RUNTIME_ID,
    credentialWriter: openCodeCredentialWriter,
    credentialChannel: "account-store",

    async initialize(repoId: string, localPath: string): Promise<void> {
      await startRepo(repoId, localPath)
    },

    async attachExisting(repoId: string, localPath: string): Promise<boolean> {
      if (managed.has(repoId)) return true
      const adopted = await ensureAdoption()
      const record = adopted.get(repoId)
      if (!record) return false
      const baseUrl = `http://127.0.0.1:${record.port}`
      const client = new HttpRuntimeClient(baseUrl, localPath)
      const fakeProc: ProcessHandle = { pid: record.pid, kill: () => killPid(record.pid) }
      const entry: ManagedRepo = { id: repoId, localPath, port: record.port, process: fakeProc, client }
      managed.set(repoId, entry)
      writePidFile()
      logger.info({ repoId, port: record.port, pid: record.pid }, "attached existing live opencode process")
      return true
    },

    async teardown(repoId: string): Promise<void> {
      await stopRepo(repoId)
    },

    isReady(repoId: string): boolean {
      return managed.has(repoId)
    },

    getClient(repoId: string): RuntimeClient | null {
      return managed.get(repoId)?.client ?? null
    },

    async healthCheck(repoId: string): Promise<RuntimeHealth> {
      const entry = managed.get(repoId)
      if (!entry) return { reachable: false }
      const ok = await verifyOpenCodeIdentity(entry.port, entry.localPath)
      return {
        reachable: ok,
        details: { port: entry.port, pid: entry.process.pid, localPath: entry.localPath },
      }
    },

    async refreshCredentials(): Promise<void> {
      await Promise.all(
        [...managed.values()].map(async (entry) => {
          try {
            await entry.client.disposeInstance()
          } catch (err) {
            logger.warn({ err, repoId: entry.id }, "failed to refresh opencode instance credentials")
          }
        }),
      )
    },

    injectMcp(
      localPath: string,
      repoId: string,
      port: number,
      sessionId?: string,
      opts?: { isCommander?: boolean },
    ): void {
      injectMcpConfig(localPath, repoId, port, sessionId, opts)
    },

    removeMcp(localPath: string): void {
      removeMcpConfig(localPath)
    },

    killAllSync(): void {
      for (const entry of managed.values()) {
        try {
          process.kill(entry.process.pid, "SIGKILL")
        } catch {
          // already dead
        }
      }
      managed.clear()
      clearPidFile()
    },
  }
}
