import { describe, expect, test } from "bun:test"
import type { RuntimeClient } from "../../../src/core/runtime-client"
import { createDefaultRuntimeManager } from "../../../src/core/runtime-manager"
import type { RuntimeProvider } from "../../../src/core/runtime-provider"

function stubClient(directory: string): RuntimeClient {
  let client: RuntimeClient
  client = {
    directory,
    automationAllowed: false,
    withDirectory: () => client,
    async listSessions() {
      return []
    },
    async createSession() {
      return { id: "session" }
    },
    async getSession() {
      return { id: "session" }
    },
    async deleteSession() {},
    async getMessages() {
      return []
    },
    async prompt() {},
    async abort() {},
    async getTodos() {
      return []
    },
    async getSessionStatus() {
      return {}
    },
    async eventStream() {
      return new Response("")
    },
    async listQuestions() {
      return []
    },
    async replyQuestion() {},
    async rejectQuestion() {},
    async listAgents() {
      return []
    },
    async getProviders() {
      return { all: [] }
    },
    async revert() {
      return { id: "session" }
    },
  }
  return client
}

function stubProvider(id: string, client: RuntimeClient): RuntimeProvider {
  let ready = false
  return {
    id,
    credentialWriter: {
      async read() {
        return undefined
      },
      async write() {},
    },
    credentialChannel: "external",
    automationAllowed: false,
    async initialize() {
      ready = true
    },
    async teardown() {
      ready = false
    },
    isReady() {
      return ready
    },
    getClient() {
      return ready ? client : null
    },
    async healthCheck() {
      return { reachable: ready }
    },
    injectMcp() {},
    removeMcp() {},
    killAllSync() {
      ready = false
    },
  }
}

describe("RuntimeManager multi-runtime routing", () => {
  test("keeps one runtime per (repo, runtime) and does not let lazy starts change the default", async () => {
    const manager = createDefaultRuntimeManager()
    const alphaClient = stubClient("/alpha")
    const betaClient = stubClient("/beta")
    manager.registerProvider(stubProvider("alpha", alphaClient))
    manager.registerProvider(stubProvider("beta", betaClient))

    await manager.start("repo-1", "/tmp/repo", "alpha")
    await manager.ensureRuntime("repo-1", "/tmp/repo", "beta")

    expect(manager.getClient("repo-1")).toBe(alphaClient)
    expect(manager.getClient("repo-1", "alpha")).toBe(alphaClient)
    expect(manager.getClient("repo-1", "beta")).toBe(betaClient)
    expect(manager.listClients("repo-1")).toEqual([alphaClient, betaClient])

    await manager.stop("repo-1", "beta")
    expect(manager.getClient("repo-1", "beta")).toBeNull()
    expect(manager.getClient("repo-1")).toBe(alphaClient)
  })

  test("start replaces the repo default while keeping the previous runtime available", async () => {
    const manager = createDefaultRuntimeManager()
    const alphaClient = stubClient("/alpha")
    const betaClient = stubClient("/beta")
    manager.registerProvider(stubProvider("alpha", alphaClient))
    manager.registerProvider(stubProvider("beta", betaClient))

    await manager.start("repo-2", "/tmp/repo", "alpha")
    await manager.start("repo-2", "/tmp/repo", "beta")

    expect(manager.getClient("repo-2")).toBe(betaClient)
    expect(manager.getClient("repo-2", "alpha")).toBe(alphaClient)

    await manager.stop("repo-2")
    expect(manager.getClient("repo-2", "alpha")).toBeNull()
    expect(manager.getClient("repo-2", "beta")).toBeNull()
  })

  test("notifies onClientStarted when a second runtime starts lazily without disturbing existing runtimes", async () => {
    const manager = createDefaultRuntimeManager()
    const alphaClient = stubClient("/alpha")
    const betaClient = stubClient("/beta")
    manager.registerProvider(stubProvider("alpha", alphaClient))
    manager.registerProvider(stubProvider("beta", betaClient))

    const started: string[] = []
    const unsubscribe = manager.onClientStarted?.((repoId, providerId) => {
      started.push(`${repoId}:${providerId}`)
    })

    await manager.start("repo-3", "/tmp/repo", "alpha")
    await manager.ensureRuntime("repo-3", "/tmp/repo", "beta")
    unsubscribe?.()

    expect(started).toEqual(["repo-3:alpha", "repo-3:beta"])
    expect(manager.listClients("repo-3")).toEqual([alphaClient, betaClient])
  })

  test("startCompanionRuntimes starts coexisting opencode and antigravity without failing primary", async () => {
    const manager = createDefaultRuntimeManager()
    const opencodeClient = stubClient("/oc")
    const antigravityClient = stubClient("/agy")
    manager.registerProvider(stubProvider("opencode", opencodeClient))
    manager.registerProvider(stubProvider("antigravity", antigravityClient))

    await manager.start("repo-4", "/tmp/repo", "opencode")
    const companions = await manager.startCompanionRuntimes("repo-4", "/tmp/repo", "opencode")

    expect(companions).toEqual(["antigravity"])
    expect(manager.listRunningRuntimes("repo-4").sort()).toEqual(["antigravity", "opencode"])
    expect(manager.isRunning("repo-4")).toBe(true)
    expect(manager.isRunning("repo-4", "opencode")).toBe(true)
    expect(manager.isRunning("repo-4", "antigravity")).toBe(true)
    expect(manager.isRunning("repo-4", "claude-code")).toBe(false)
    // Primary default remains opencode
    expect(manager.getClient("repo-4")).toBe(opencodeClient)

    // Stopping primary still reports repo as running because antigravity is active
    await manager.stop("repo-4", "opencode")
    expect(manager.isRunning("repo-4", "opencode")).toBe(false)
    expect(manager.isRunning("repo-4")).toBe(true)
    expect(manager.listRunningRuntimes("repo-4")).toEqual(["antigravity"])
  })

  test("startCompanionRuntimes tolerates a failing companion provider", async () => {
    const manager = createDefaultRuntimeManager()
    const opencodeClient = stubClient("/oc")
    const brokenAgy = stubProvider("antigravity", stubClient("/agy"))
    brokenAgy.initialize = async () => {
      throw new Error("agy binary missing")
    }
    manager.registerProvider(stubProvider("opencode", opencodeClient))
    manager.registerProvider(brokenAgy)

    await manager.start("repo-5", "/tmp/repo", "opencode")
    const companions = await manager.startCompanionRuntimes("repo-5", "/tmp/repo", "opencode")

    expect(companions).toEqual([])
    expect(manager.listRunningRuntimes("repo-5")).toEqual(["opencode"])
    expect(manager.isRunning("repo-5", "opencode")).toBe(true)
    expect(manager.isRunning("repo-5", "antigravity")).toBe(false)
  })

  test("startCompanionRuntimes skips runtimes reported unavailable by isRuntimeAvailable", async () => {
    const manager = createDefaultRuntimeManager({
      isRuntimeAvailable: (id) => id === "codex" || id === "opencode",
    })
    manager.registerProvider(stubProvider("opencode", stubClient("/oc")))
    manager.registerProvider(stubProvider("antigravity", stubClient("/agy")))
    manager.registerProvider(stubProvider("codex", stubClient("/cdx")))
    manager.registerProvider(stubProvider("claude-code", stubClient("/cc")))

    await manager.start("repo-6", "/tmp/repo", "opencode")
    const companions = await manager.startCompanionRuntimes("repo-6", "/tmp/repo", "opencode")

    expect(companions).toEqual(["codex"])
    expect(manager.isRunning("repo-6", "codex")).toBe(true)
    expect(manager.isRunning("repo-6", "antigravity")).toBe(false)
    expect(manager.isRunning("repo-6", "claude-code")).toBe(false)
  })

  test("injectMcp delegates to the resolved provider with the target working directory", () => {
    const manager = createDefaultRuntimeManager()
    const calls: Array<{ localPath: string; repoId: string; port: number; sessionId?: string }> = []
    const provider = stubProvider("opencode", stubClient("/oc"))
    provider.injectMcp = (localPath, repoId, port, sessionId) => {
      calls.push({ localPath, repoId, port, sessionId })
    }
    manager.registerProvider(provider)

    manager.injectMcp?.("/tmp/data/commander/system-commander", "__commander__", "opencode", "sess-1")
    expect(calls).toHaveLength(1)
    expect(calls[0].localPath).toBe("/tmp/data/commander/system-commander")
    expect(calls[0].repoId).toBe("__commander__")
    expect(calls[0].sessionId).toBe("sess-1")
    expect(calls[0].port).toBeGreaterThan(0)
  })
})
