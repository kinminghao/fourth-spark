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
})
