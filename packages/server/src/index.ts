import { execSync } from "node:child_process"
import { existsSync, realpathSync, unlinkSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { apiReference } from "@scalar/hono-api-reference"
import { Hono } from "hono"
import { initRegistry } from "./core/registry"
import { runMigrations } from "./db/migrate"
import { ensureCommanderWorkspace } from "./lib/commander-service"
import { BIND_HOST, HTTPS_PORT, initWorkerConfig, isAccountPoolMaster, PORT } from "./lib/config"
import { startDelegationMonitor, stopDelegationMonitor } from "./lib/delegation-service"
import { acquireInstanceLock } from "./lib/instance-lock"
import { qualifyRemoteRepoPayload } from "./lib/peers/federation"
import { isPeerForwardedRequest, peerManager, shouldBypassLanHttpsRedirect } from "./lib/peers/peer-manager"
import { flushPendingAssetPush, initAssetSyncHooks } from "./lib/peers/sync-engine"
import { parseQualifiedId } from "./lib/peers/types"
import { runtimeManager } from "./lib/process-manager"
import { startScheduledTaskEngine, stopScheduledTaskEngine } from "./lib/scheduled-task-service"
import { ensureSenseVoice } from "./lib/sensevoice-manager"
import { startSyncScheduler, stopSyncScheduler } from "./lib/sync-scheduler"
import { seedSystemAgents } from "./lib/system-agents"
import { ensureTlsCert, getLocalIPs, getTlsPaths, isLocalClient } from "./lib/tls-manager"
import { corsMiddleware } from "./middleware/cors"
import { onError } from "./middleware/errors"
import { logger, requestLogger } from "./middleware/logger"
import { generateOpenApiSpec } from "./openapi/index"
import { agentMemoryRoutes, agentSessionRoutes } from "./routes/agent-memories"
import { agents } from "./routes/agents"
import { globalAgentsMd, repoAgentsMd } from "./routes/agents-md"
import { analyticsRoutes } from "./routes/analytics"
import { baseAgents } from "./routes/base-agents"
import { boardRoutes } from "./routes/board"
import { cloudRoutes } from "./routes/cloud"
import { commanderRoutes } from "./routes/commander"
import { globalCustomAgents, repoCustomAgents } from "./routes/custom-agents"
import { delegationRoutes } from "./routes/delegations"
import { devRoutes } from "./routes/dev"
import { events, globalEvents } from "./routes/events"
import { eventWsHub, type WsClientData } from "./routes/events-ws"
import { fsRoutes } from "./routes/fs"
import { gitHostRoutes } from "./routes/git-hosts"
import { health, repoHealth } from "./routes/health"
import { inboxRoutes } from "./routes/inbox"
import { issueRoutes } from "./routes/issues"
import { mcpRoute } from "./routes/mcp"
import { milestoneRoutes } from "./routes/milestones"
import { modelRoutes } from "./routes/models"
import { peerRoutes } from "./routes/peers"
import { globalFragments, repoFragments } from "./routes/prompt-fragments"
import { pullRoutes } from "./routes/pulls"
import { repoRoutes } from "./routes/repos"
import { runRoutes } from "./routes/run"
import { runtimeRoutes } from "./routes/runtimes"
import { scheduledTaskRoutes } from "./routes/scheduled-tasks"
import { searchRoutes } from "./routes/search"
import { sessions } from "./routes/sessions"
import { settingsRoutes } from "./routes/settings"
import { tagRoutes } from "./routes/tags"
import { transcribeRoute } from "./routes/transcribe"
import { usageRoutes } from "./routes/usage"
import { workRoutes } from "./routes/work"
import { workspaceRoutes } from "./routes/workspaces"
import "./db/index"

const app = new Hono()

app.use("*", corsMiddleware)
app.use("*", requestLogger)
app.onError(onError)

// Authenticate peer-to-peer forwarded requests (except handshake which verifies body.token).
app.use("/api/*", async (c, next) => {
  if (!isPeerForwardedRequest(c.req.raw)) return next()
  const path = new URL(c.req.url).pathname
  if (path === "/api/peers/handshake") return next()
  const auth = await peerManager.verifyIncomingPeerAuth(c.req.raw)
  if (!auth.ok) {
    return c.json({ error: "Unauthorized peer request" }, 401)
  }
  return next()
})

// Transparently proxy per-repo routes targeting a remote peer (repoId = peer~<peerId>~<remoteRepoId>).
async function proxyQualifiedRepoMiddleware(
  c: { req: { param: (name: string) => string; raw: Request; url: string } },
  next: () => Promise<void>,
) {
  const rawRepoId = c.req.param("repoId")
  const parsed = parseQualifiedId(rawRepoId)
  if (!parsed) return next()
  const reqUrl = new URL(c.req.url)
  const encodedRaw = encodeURIComponent(rawRepoId)
  let rewrittenPath = reqUrl.pathname
  if (rewrittenPath.includes(`/api/repos/${encodedRaw}`)) {
    rewrittenPath = rewrittenPath.replace(
      `/api/repos/${encodedRaw}`,
      `/api/repos/${encodeURIComponent(parsed.innerId)}`,
    )
  } else {
    rewrittenPath = rewrittenPath.replace(`/api/repos/${rawRepoId}`, `/api/repos/${encodeURIComponent(parsed.innerId)}`)
  }
  // Ensure freshly created/updated Custom Agents are pushed before creating a remote session
  if (c.req.raw.method.toUpperCase() === "POST" && rewrittenPath.endsWith("/sessions")) {
    await flushPendingAssetPush()
  }
  return peerManager.proxyRequestToPeer(parsed.peerId, `${rewrittenPath}${reqUrl.search}`, c.req.raw, (json, peer) =>
    qualifyRemoteRepoPayload(json, peer.id, peer.name, rawRepoId, parsed.innerId),
  )
}
app.use("/api/repos/:repoId", proxyQualifiedRepoMiddleware)
app.use("/api/repos/:repoId/*", proxyQualifiedRepoMiddleware)

if (isAccountPoolMaster()) {
  logger.fatal("ACCOUNT_POOL_MASTER is reserved for `fourth-spark account serve`; refusing to start the full server")
  console.error("Use `fourth-spark account serve` to run the pool-only account master.")
  process.exit(1)
}

// ---------------------------------------------------------------------------
// OpenAPI documentation
// ---------------------------------------------------------------------------
let cachedSpec: ReturnType<typeof generateOpenApiSpec> | null = null
app.get("/api/doc.json", (c) => {
  if (!cachedSpec) cachedSpec = generateOpenApiSpec()
  return c.json(cachedSpec as unknown as Record<string, unknown>)
})
app.get(
  "/api/doc",
  apiReference({
    spec: { url: "/api/doc.json" },
    pageTitle: "Fourth Spark API",
    theme: "kepler",
  }),
)

// ---------------------------------------------------------------------------
// Global routes
// ---------------------------------------------------------------------------
app.route("/api/repos", repoRoutes)
app.route("/api/peers", peerRoutes)
app.route("/api/commander", commanderRoutes)
app.route("/api/delegations", delegationRoutes)
app.route("/api/runtimes", runtimeRoutes)
app.route("/api/fs", fsRoutes)
app.route("/api/settings", settingsRoutes)
app.route("/api/git-hosts", gitHostRoutes)
app.route("/api/health", health)
app.route("/api/usage", usageRoutes)
app.route("/api/cloud", cloudRoutes)
app.route("/api/analytics", analyticsRoutes)
app.route("/api/inbox", inboxRoutes)
app.route("/api/work", workRoutes)
app.route("/api/dev", devRoutes)
app.route("/api/run", runRoutes)
app.route("/api/board", boardRoutes)
app.route("/api/scheduled-tasks", scheduledTaskRoutes)
app.route("/api/search", searchRoutes)
app.route("/api/transcribe", transcribeRoute)
app.route("/api/agents-md", globalAgentsMd)
app.route("/api/base-agents", baseAgents)
app.route("/api/custom-agents", globalCustomAgents)
app.route("/api/custom-agents/:agentId/memories", agentMemoryRoutes)
app.route("/api/custom-agents/:agentId/sessions", agentSessionRoutes)
app.route("/api/prompt-fragments", globalFragments)
app.route("/api/repos", repoAgentsMd)

// ---------------------------------------------------------------------------
// Per-repo routes — all nested under /api/repos/:repoId/
// ---------------------------------------------------------------------------
const repoScoped = new Hono()

// Sessions + events share the sessions base path (events owns /:id/events).
repoScoped.route("/sessions", sessions)
repoScoped.route("/sessions", events)
repoScoped.route("/events", globalEvents)
repoScoped.route("/agents", agents)
repoScoped.route("/custom-agents", repoCustomAgents)
repoScoped.route("/prompt-fragments", repoFragments)
repoScoped.route("/models", modelRoutes)
repoScoped.route("/issues", issueRoutes)
repoScoped.route("/tags", tagRoutes)
repoScoped.route("/milestones", milestoneRoutes)
repoScoped.route("/pulls", pullRoutes)
repoScoped.route("/mcp", mcpRoute)
repoScoped.route("/health", repoHealth)
repoScoped.route("/workspaces", workspaceRoutes)

app.route("/api/repos/:repoId", repoScoped)

// ---------------------------------------------------------------------------
// Static file serving (production build)
// ---------------------------------------------------------------------------
const ASSETS_DIR = (() => {
  const fromEnv = process.env.FOURTH_SPARK_ASSETS_DIR?.trim()
  if (fromEnv) return resolve(fromEnv)
  try {
    return dirname(realpathSync(process.execPath))
  } catch {
    return process.cwd()
  }
})()

const STATIC_DIR = resolve(process.env.STATIC_DIR ?? join(ASSETS_DIR, "public"))

if (existsSync(join(STATIC_DIR, "index.html"))) {
  logger.info({ dir: STATIC_DIR }, "serving static frontend")

  app.get("*", async (c) => {
    const urlPath = new URL(c.req.url).pathname
    const filePath = resolve(join(STATIC_DIR, urlPath))

    // Prevent path traversal
    if (!filePath.startsWith(STATIC_DIR)) {
      return c.notFound()
    }

    const file = Bun.file(filePath)
    if (await file.exists()) {
      const headers: Record<string, string> = {}
      if (urlPath.startsWith("/assets/")) {
        headers["Cache-Control"] = "public, max-age=31536000, immutable"
      }
      return new Response(file, { headers })
    }

    // SPA fallback — return index.html for client-side routing
    return new Response(Bun.file(join(STATIC_DIR, "index.html")), {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-cache",
      },
    })
  })
} else {
  app.get("/", (c) => c.json({ name: "fourth-spark server", status: "ok" }))
}

// ---------------------------------------------------------------------------
// Startup — sync database schema, then spawn opencode for all repos
// ---------------------------------------------------------------------------
const _registry = initRegistry()
const instanceLock = await acquireInstanceLock("serve", {
  port: PORT,
  ...(BIND_HOST ? { host: BIND_HOST } : {}),
}).catch((err) => {
  logger.fatal({ err }, "startup blocked by instance lock")
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})
const localIPs = getLocalIPs()
let httpsReady = false

logger.info({ port: PORT }, "fourth-spark server starting")

import { eq } from "drizzle-orm"
import { db } from "./db/index"
import { settings } from "./db/schema"

async function getSetting(key: string): Promise<string | undefined> {
  const rows = await db.select().from(settings).where(eq(settings.key, key))
  return rows[0]?.value
}

// Ordered startup: migrations MUST complete before any DB queries.
async function startup() {
  // 1. Sync database schema — dev mode pushes directly, prod applies SQL migrations.
  const drizzleConfigPath = resolve("./drizzle.config.ts")
  if (existsSync(drizzleConfigPath)) {
    try {
      execSync("bunx drizzle-kit push --force", {
        cwd: resolve("./"),
        stdio: "pipe",
        timeout: 30_000,
      })
      logger.info("database schema synced (dev mode)")
    } catch (err) {
      logger.warn({ err }, "schema push failed — continuing with existing schema")
    }
  } else {
    try {
      const ran = await runMigrations()
      if (ran) logger.info("database migrations applied")
    } catch (err) {
      logger.warn({ err }, "migration failed — continuing with existing schema")
    }
  }

  try {
    await seedSystemAgents()
    logger.info("system agents seeded")
  } catch (err) {
    logger.error({ err }, "failed to seed system agents after retries — continuing")
  }

  try {
    await ensureCommanderWorkspace()
    logger.info("commander control room workspace ready")
  } catch (err) {
    logger.warn({ err }, "failed to initialize commander workspace — will retry on demand")
  }

  try {
    await ensureSenseVoice()
  } catch (err) {
    logger.warn({ err }, "SenseVoice model download failed — speech-to-text will be unavailable")
  }

  try {
    httpsReady = await ensureTlsCert(localIPs)
  } catch (err) {
    logger.warn({ err }, "TLS certificate setup failed — HTTPS disabled")
  }

  await initWorkerConfig(getSetting)
  await runtimeManager.startAll()
  logger.info("all repos initialized")

  startSyncScheduler()
  startScheduledTaskEngine()
  startDelegationMonitor()
  initAssetSyncHooks()
  await peerManager.start()

  // Start HTTP/HTTPS servers only after all initialization is complete.
  // This prevents clients from hitting 500s during the startup window.
  if (httpsReady) {
    const tls = getTlsPaths()
    try {
      Bun.serve<WsClientData>({
        port: HTTPS_PORT,
        ...(BIND_HOST ? { hostname: BIND_HOST } : {}),
        idleTimeout: 0,
        tls: {
          cert: Bun.file(tls.cert),
          key: Bun.file(tls.key),
        },
        async fetch(req, server) {
          const reqUrl = new URL(req.url)
          if (reqUrl.pathname === "/api/ws" && (reqUrl.searchParams.has("peerId") || isPeerForwardedRequest(req))) {
            const auth = await peerManager.verifyIncomingPeerAuth(req)
            if (!auth.ok) return Response.json({ error: "Unauthorized peer WebSocket" }, { status: 401 })
          }
          const upgraded = eventWsHub.handleUpgrade(req, server)
          if (upgraded !== null) return upgraded
          return app.fetch(req)
        },
        websocket: eventWsHub.websocketHandler,
      })
      logger.info({ port: HTTPS_PORT, ips: [...localIPs] }, "HTTPS server started for LAN access")
    } catch (err) {
      logger.warn({ err }, "HTTPS server failed to start (bad TLS cert?) — removing cert and falling back to HTTP-only")
      try {
        unlinkSync(tls.cert)
      } catch {}
      try {
        unlinkSync(tls.key)
      } catch {}
    }
  }

  Bun.serve<WsClientData>({
    port: PORT,
    ...(BIND_HOST ? { hostname: BIND_HOST } : {}),
    idleTimeout: 0,
    async fetch(req, server) {
      const url = new URL(req.url)
      const hostname = url.hostname

      if (
        !shouldBypassLanHttpsRedirect(req, url) &&
        hostname !== "localhost" &&
        hostname !== "127.0.0.1" &&
        hostname !== "::1" &&
        localIPs.has(hostname)
      ) {
        const clientAddr = server.requestIP(req)?.address
        if (isLocalClient(clientAddr, localIPs)) {
          return Response.redirect(`http://localhost:${PORT}${url.pathname}${url.search}`, 302)
        }
        if (httpsReady) {
          return Response.redirect(`https://${hostname}:${HTTPS_PORT}${url.pathname}${url.search}`, 302)
        }
      }

      if (url.pathname === "/api/ws" && (url.searchParams.has("peerId") || isPeerForwardedRequest(req))) {
        const auth = await peerManager.verifyIncomingPeerAuth(req)
        if (!auth.ok) return Response.json({ error: "Unauthorized peer WebSocket" }, { status: 401 })
      }

      const upgraded = eventWsHub.handleUpgrade(req, server)
      if (upgraded !== null) return upgraded

      return app.fetch(req)
    },
    websocket: eventWsHub.websocketHandler,
  })

  logger.info({ port: PORT }, "HTTP server ready")
}

startup().catch(async (err) => {
  logger.fatal({ err }, "startup failed")
  await instanceLock.release().catch(() => undefined)
  process.exit(1)
})

// ---------------------------------------------------------------------------
// Graceful shutdown — covers SIGINT (Ctrl-C), SIGTERM (kill), SIGHUP (bun --watch)
// ---------------------------------------------------------------------------
async function gracefulShutdown(signal: string) {
  logger.info({ signal }, "shutting down — stopping all opencode processes")
  stopSyncScheduler()
  stopScheduledTaskEngine()
  stopDelegationMonitor()
  peerManager.stop()
  eventWsHub.closeAll()
  await Promise.race([runtimeManager.stopAll(), new Promise<void>((resolve) => setTimeout(resolve, 10_000))])
  await instanceLock.release().catch(() => undefined)
  process.exit(0)
}

process.on("SIGINT", () => gracefulShutdown("SIGINT"))
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"))
process.on("SIGHUP", () => {
  logger.info("SIGHUP received (bun --watch) — keeping opencode processes alive")
  void instanceLock.release().finally(() => process.exit(0))
})
