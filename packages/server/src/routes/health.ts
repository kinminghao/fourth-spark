import { Hono } from "hono"
import { APP_VERSION } from "../lib/config"
import { runtimeManager } from "../lib/process-manager"

const REPO = "kinminghao/fourth-spark"
const CACHE_TTL = 3600_000
const FAST_UPDATE_BUDGET_MS = 400

let cachedLatest: { version: string; fetchedAt: number } | null = null
let inflightRefresh: Promise<string | null> | null = null

function shouldSkipUpdateCheck(): boolean {
  return process.env.FOURTH_SPARK_NO_UPDATE_CHECK === "1" || process.env.FOURTH_SPARK_MANAGED_BY_DESKTOP === "1"
}

function refreshLatestVersion(): Promise<string | null> {
  if (inflightRefresh) return inflightRefresh
  inflightRefresh = (async () => {
    try {
      const res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
        headers: { "User-Agent": "fourth-spark" },
        signal: AbortSignal.timeout(5_000),
      })
      if (!res.ok) return cachedLatest?.version ?? null
      const data = (await res.json()) as { tag_name: string }
      const version = data.tag_name.replace(/^v/, "")
      cachedLatest = { version, fetchedAt: Date.now() }
      return version
    } catch {
      return cachedLatest?.version ?? null
    } finally {
      inflightRefresh = null
    }
  })()
  return inflightRefresh
}

async function getLatestVersion(fast = false): Promise<string | null> {
  if (fast || shouldSkipUpdateCheck()) {
    return cachedLatest?.version ?? null
  }
  if (cachedLatest && Date.now() - cachedLatest.fetchedAt < CACHE_TTL) {
    return cachedLatest.version
  }
  const refreshPromise = refreshLatestVersion()
  return Promise.race([
    refreshPromise,
    new Promise<string | null>((resolve) =>
      setTimeout(() => resolve(cachedLatest?.version ?? null), FAST_UPDATE_BUDGET_MS),
    ),
  ])
}

export const health = new Hono()

health.get("/", async (c) => {
  const fast = c.req.query("fast") === "1"
  const latestVersion = await getLatestVersion(fast)
  return c.json({ status: "ok", version: APP_VERSION, latestVersion })
})

// GET /api/repos/:repoId/health — reports whether the repo's runtime is reachable.
export interface RepoHealthDeps {
  getClient?: (repoId: string) => { directory: string } | undefined | null
  healthCheck?: (repoId: string) => Promise<{ reachable: boolean; details?: Record<string, unknown> }>
}

export function createRepoHealthRoute(deps: RepoHealthDeps = {}) {
  const getClient = deps.getClient ?? ((repoId: string) => runtimeManager.getClient(repoId))
  const healthCheck = deps.healthCheck ?? ((repoId: string) => runtimeManager.healthCheck(repoId))
  const app = new Hono()

  app.get("/", async (c) => {
    const repoId = c.req.param("repoId")
    if (!repoId) return c.json({ status: "not_running", repoId: null })
    const client = getClient(repoId)
    if (!client) {
      return c.json({ status: "not_running", repoId })
    }

    const result = await healthCheck(repoId)
    const port = typeof result.details?.port === "number" ? result.details.port : undefined
    const url = port !== undefined ? `http://127.0.0.1:${port}` : undefined

    return c.json({
      status: "ok",
      repoId,
      opencode: { url, reachable: result.reachable },
      workspace: client.directory,
    })
  })

  return app
}

export const repoHealth = createRepoHealthRoute()
