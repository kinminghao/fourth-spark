import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { execSync } from "node:child_process"
import { eq } from "drizzle-orm"
import type { LoadSessionOpts, RuntimeClient } from "../../../src/core/runtime-client"
import type { RuntimeProvider } from "../../../src/core/runtime-provider"
import {
  type Agent,
  type Message,
  type PendingQuestion,
  type PromptOpts,
  type ProviderListResponse,
  RuntimeError,
  type Session,
  type SessionStatus,
  type Todo,
} from "../../../src/core/runtime-types"
import { repos, sessions } from "../../../src/db/schema"
import { runtimeManager } from "../../../src/lib/process-manager"
import { getSessionClient, requireSessionClient } from "../../../src/lib/session-runtime"
import { getTestDb, truncateAll } from "../../helpers/db"

class StubClient implements RuntimeClient {
  readonly directory = "/tmp/repo"
  readonly automationAllowed = false
  loadCalls: Array<{ sessionId: string; opts: LoadSessionOpts }> = []
  loadError: Error | undefined

  withDirectory(): RuntimeClient {
    return this
  }
  async listSessions(): Promise<Session[]> {
    return []
  }
  async createSession(): Promise<Session> {
    return { id: "session" }
  }
  async loadSession(sessionId: string, opts: LoadSessionOpts): Promise<Session> {
    this.loadCalls.push({ sessionId, opts })
    if (this.loadError) throw this.loadError
    return { id: sessionId, runtimeSessionId: opts.runtimeSessionId }
  }
  async getSession(): Promise<Session> {
    throw new Error("not loaded")
  }
  async deleteSession(): Promise<void> {}
  async getMessages(): Promise<Message[]> {
    return []
  }
  async prompt(): Promise<void> {}
  async abort(): Promise<void> {}
  async getTodos(): Promise<Todo[]> {
    return []
  }
  async getSessionStatus(): Promise<Record<string, SessionStatus>> {
    return {}
  }
  async eventStream(): Promise<Response> {
    return new Response("")
  }
  async listQuestions(): Promise<PendingQuestion[]> {
    return []
  }
  async replyQuestion(): Promise<void> {}
  async rejectQuestion(): Promise<void> {}
  async listAgents(): Promise<Agent[]> {
    return []
  }
  async getProviders(): Promise<ProviderListResponse> {
    return { all: [] }
  }
  async revert(): Promise<Session> {
    return { id: "session" }
  }
}

let sharedClient = new StubClient()
const startedRepos = new Set<string>()

const provider: RuntimeProvider = {
  id: "test-session-runtime",
  credentialWriter: {
    async read() {
      return undefined
    },
    async write() {},
  },
  credentialChannel: "external",
  automationAllowed: false,
  async initialize(repoId) {
    startedRepos.add(repoId)
  },
  async teardown(repoId) {
    startedRepos.delete(repoId)
  },
  isReady(repoId) {
    return startedRepos.has(repoId)
  },
  getClient(repoId) {
    return startedRepos.has(repoId) ? sharedClient : null
  },
  async healthCheck() {
    return { reachable: true }
  },
  injectMcp() {},
  removeMcp() {},
  killAllSync() {
    startedRepos.clear()
  },
}

runtimeManager.registerProvider(provider)
const testDb = getTestDb()

beforeAll(() => {
  execSync("bunx drizzle-kit push --force", {
    cwd: new URL("../../../", import.meta.url).pathname,
    env: { ...process.env },
    stdio: "pipe",
  })
})

beforeEach(async () => {
  await truncateAll(testDb)
  startedRepos.clear()
  sharedClient = new StubClient()
  await testDb.insert(repos).values({
    id: "repo-test",
    name: "Test",
    gitUrl: "git@example.com:test.git",
    localPath: "/tmp/repo",
    runtimeType: "test-session-runtime",
    status: "active",
    worktreeEnabled: 0,
    createdAt: 1,
    updatedAt: 1,
  })
  await testDb.insert(sessions).values({
    id: "sess-test",
    repoId: "repo-test",
    runtimeType: "test-session-runtime",
    runtimeSessionId: "external-1",
    directory: "/tmp/worktree",
    timeCreated: 1,
    timeUpdated: 1,
  })
})

afterEach(async () => {
  await runtimeManager.stop("repo-test", "test-session-runtime")
})

describe("session runtime lazy load", () => {
  test("loads an existing session with DB runtime id and cwd", async () => {
    const client = await getSessionClient("repo-test", "sess-test")
    expect(client).toBe(sharedClient)
    expect(sharedClient.loadCalls).toEqual([
      { sessionId: "sess-test", opts: { runtimeSessionId: "external-1", cwd: "/tmp/worktree" } },
    ])
  })

  test("returns null when the runtime cannot restore the session", async () => {
    sharedClient.loadError = new Error("restore failed")
    expect(await getSessionClient("repo-test", "sess-test")).toBeNull()

    let error: unknown
    try {
      await requireSessionClient("repo-test", "sess-test")
    } catch (err) {
      error = err
    }
    expect(error).toBeInstanceOf(RuntimeError)
    expect((error as RuntimeError).status).toBe(409)
  })

  test("starts a runtime on demand for an inactive repo and marks it active", async () => {
    await testDb.update(repos).set({ status: "inactive" }).where(eq(repos.id, "repo-test"))

    // Read-only lookup still never starts an inactive repo
    expect(await getSessionClient("repo-test", "sess-test", { load: false })).toBeNull()
    expect(sharedClient.loadCalls).toEqual([])

    const client = await getSessionClient("repo-test", "sess-test")
    expect(client).toBe(sharedClient)
    expect(sharedClient.loadCalls).toHaveLength(1)

    const [updatedRepo] = await testDb.select({ status: repos.status }).from(repos).where(eq(repos.id, "repo-test"))
    expect(updatedRepo?.status).toBe("active")
  })

  test("loads an unloaded session when its runtime is already running even if DB repo status is stale", async () => {
    await testDb.update(repos).set({ status: "inactive" }).where(eq(repos.id, "repo-test"))
    await runtimeManager.start("repo-test", "/tmp/repo", "test-session-runtime")
    const client = await getSessionClient("repo-test", "sess-test")
    expect(client).toBe(sharedClient)
    expect(sharedClient.loadCalls).toHaveLength(1)
  })

  test("FIX-05: read-only lookup ({ load: false }) never invokes loadSession for unloaded sessions", async () => {
    expect(await getSessionClient("repo-test", "sess-test", { load: false })).toBeNull()
    expect(sharedClient.loadCalls).toEqual([])
  })

  test("FIX-12: passes persisted model, variant (thought_level), and mode as desiredConfig into loadSession", async () => {
    await testDb
      .update(sessions)
      .set({ model: { providerID: "antigravity", modelID: "model-x", variant: "low", mode: "plan" } })
      .where(eq(sessions.id, "sess-test"))

    const client = await getSessionClient("repo-test", "sess-test")
    expect(client).toBe(sharedClient)
    expect(sharedClient.loadCalls).toEqual([
      {
        sessionId: "sess-test",
        opts: {
          runtimeSessionId: "external-1",
          cwd: "/tmp/worktree",
          desiredConfig: { model: "model-x", thought_level: "low", mode: "plan" },
        },
      },
    ])
  })
})
