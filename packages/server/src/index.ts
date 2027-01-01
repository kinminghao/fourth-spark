import { execSync } from "node:child_process"
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { apiReference } from "@scalar/hono-api-reference"
import { Hono } from "hono"
import { getDataDir } from "./cli/log-path"
import { clearRuntimeState, type RuntimeDbMode, resolveConnectHost, writeRuntimeState } from "./cli/runtime-state"
import { initRegistry } from "./core/registry"
import { type EmbeddedPgProgressEvent, type EmbeddedPostgresHandle, startEmbeddedPostgres } from "./db/embedded-pg"
import { closeDb, initDb } from "./db/index"
import { DatabaseDowngradeError, runMigrations } from "./db/migrate"
import { ensureCommanderWorkspace } from "./lib/commander-service"
import { APP_VERSION, getBindHost, getServerPort, resetBindHost, setBindHost, setServerPort } from "./lib/config"
import { startDelegationMonitor, stopDelegationMonitor } from "./lib/delegation-service"
import {
  attachDesktopStdinController,
  classifyDesktopErrorCode,
  type DesktopEventPayload,
  type DesktopStdinController,
  emitDesktopEvent,
  mapEmbeddedPgProgressToDesktopEvent,
} from "./lib/desktop-protocol"
import { acquireInstanceLock, type InstanceLock } from "./lib/instance-lock"
import { qualifyRemoteRepoPayload } from "./lib/peers/federation"
import { isPeerForwardedRequest, peerManager } from "./lib/peers/peer-manager"
import { flushPendingAssetPush, initAssetSyncHooks } from "./lib/peers/sync-engine"
import { parseQualifiedId } from "./lib/peers/types"
import { initRuntimeProviders, runtimeManager } from "./lib/process-manager"
import { runtimeDeepProbe } from "./lib/runtime-deep-probe"
import { startScheduledTaskEngine, stopScheduledTaskEngine } from "./lib/scheduled-task-service"
import { resolveStaticAssetSource, serveStaticRequest } from "./lib/static-assets"
import { startSyncScheduler, stopSyncScheduler } from "./lib/sync-scheduler"
import { seedSystemAgents } from "./lib/system-agents"
import { corsMiddleware } from "./middleware/cors"
import { onError } from "./middleware/errors"
import { logger, reconfigureLogger, requestLogger } from "./middleware/logger"
import { generateOpenApiSpec } from "./openapi/index"
import { agentMemoryRoutes, agentSessionRoutes } from "./routes/agent-memories"
import { agents } from "./routes/agents"
import { globalAgentsMd, repoAgentsMd } from "./routes/agents-md"
import { analyticsRoutes } from "./routes/analytics"
import { baseAgents } from "./routes/base-agents"
import { boardRoutes } from "./routes/board"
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
import { usageRoutes } from "./routes/usage"
import { workRoutes } from "./routes/work"
import { workspaceRoutes } from "./routes/workspaces"

export interface StartServerOptions {
  port?: number
  host?: string
  dataDir?: string
  databaseUrl?: string
  managedByDesktop?: boolean
  noUpdateCheck?: boolean
  skipSignalHandlers?: boolean
  onPgProgress?: (event: EmbeddedPgProgressEvent) => void
  desktopStdin?: NodeJS.ReadableStream
  desktopStdout?: (line: string) => void
  /** @internal Test hook to override embedded PG launcher (Phase 1B / 1C tests). */
  startEmbeddedPg?: typeof startEmbeddedPostgres
  startEmbeddedPostgresFn?: typeof startEmbeddedPostgres
}

export interface RunningServer {
  port: number
  host?: string
  dbMode: RuntimeDbMode
  pgPort?: number
  pgPid?: number
  databaseUrl: string
  stop: (signal?: string) => Promise<void>
}

function parsePgUrlHostPort(urlStr: string): { host: string | null; port: number | null } {
  try {
    const parsed = new URL(urlStr)
    const host = parsed.hostname || null
    const port = parsed.port ? Number.parseInt(parsed.port, 10) : 5432
    return { host, port: Number.isInteger(port) ? port : null }
  } catch {
    return { host: null, port: null }
  }
}

export function createApp(): Hono {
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
      rewrittenPath = rewrittenPath.replace(
        `/api/repos/${rawRepoId}`,
        `/api/repos/${encodeURIComponent(parsed.innerId)}`,
      )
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
      pageTitle: "Vianes API",
      favicon: "/favicon.svg",
      theme: "kepler",
      customCss: `
.light-mode {
  --scalar-color-1: #101115;
  --scalar-color-2: #393e49;
  --scalar-color-3: #565b68;
  --scalar-color-accent: #c34718;
  --scalar-background-1: #ffffff;
  --scalar-background-2: #f7f7f9;
  --scalar-background-3: #edeef1;
  --scalar-background-accent: #fff1e7;
  --scalar-border-color: #dddfe4;
  --scalar-button-1: #c34718;
  --scalar-button-1-color: #ffffff;
  --scalar-button-1-hover: #9f3817;
}
.dark-mode {
  --scalar-color-1: #f7f7f9;
  --scalar-color-2: #dddfe4;
  --scalar-color-3: #a1a5b0;
  --scalar-color-accent: #ffad69;
  --scalar-background-1: #17181c;
  --scalar-background-2: #101115;
  --scalar-background-3: #1e2025;
  --scalar-background-accent: #282a32;
  --scalar-border-color: #393e49;
  --scalar-button-1: #ffad69;
  --scalar-button-1-color: #101115;
  --scalar-button-1-hover: #ffc79a;
  --scalar-color-green: #61d69d;
  --scalar-color-red: #ff87a1;
  --scalar-color-yellow: #f2d253;
  --scalar-color-blue: #86bdff;
  --scalar-color-purple: #bba6ff;
}
`,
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
  app.route("/api/analytics", analyticsRoutes)
  app.route("/api/inbox", inboxRoutes)
  app.route("/api/work", workRoutes)
  app.route("/api/dev", devRoutes)
  app.route("/api/run", runRoutes)
  app.route("/api/board", boardRoutes)
  app.route("/api/scheduled-tasks", scheduledTaskRoutes)
  app.route("/api/search", searchRoutes)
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
  const staticSource = resolveStaticAssetSource({
    onWarn: (message, meta) => logger.warn(meta ?? {}, message),
  })

  if (staticSource.mode !== "none") {
    if (staticSource.mode === "embedded") {
      logger.info({ mode: "embedded", assets: Object.keys(staticSource.assets).length }, "serving static frontend")
    } else {
      logger.info({ mode: "disk", dir: staticSource.dir, reason: staticSource.reason }, "serving static frontend")
    }

    app.get("*", async (c) => {
      const response = await serveStaticRequest(staticSource, new URL(c.req.url).pathname)
      return response ?? c.notFound()
    })
  } else {
    app.get("/", (c) => c.json({ name: "fourth-spark server", status: "ok" }))
  }

  return app
}

/**
 * Start the Fourth Spark server following strict initialization order:
 * 1. Acquire single-instance lock (prevents concurrent dual embedded PG on same $PGDATA)
 * 2. Resolve DB mode: external DATABASE_URL or managed embedded PG 16
 * 3. initDb(effectiveUrl) -> runMigrations(effectiveUrl) (blocks on DatabaseDowngradeError)
 * 4. seedSystemAgents(), ensureCommanderWorkspace(), initRegistry()
 * 5. Bun.serve -> setServerPort(actualPort) -> initRuntimeProviders(actualPort) -> write runtime.json & update lock
 * 6. runtimeManager.startAll(), schedulers, peerManager.start() -> emit desktop ready frame
 *
 * Shutdown executes in exact reverse order, terminating embedded PG via SIGINT (Fast Shutdown)
 * and removing runtime.json.
 */
export async function startServer(options: StartServerOptions = {}): Promise<RunningServer> {
  const startedAt = Date.now()
  const managedByDesktop = Boolean(options.managedByDesktop || process.env.FOURTH_SPARK_MANAGED_BY_DESKTOP === "1")

  if (options.dataDir) {
    process.env.FOURTH_SPARK_DATA_DIR = resolve(options.dataDir)
    reconfigureLogger()
  }
  if (managedByDesktop) {
    process.env.FOURTH_SPARK_MANAGED_BY_DESKTOP = "1"
    reconfigureLogger()
  }
  if (options.noUpdateCheck || managedByDesktop) {
    process.env.FOURTH_SPARK_NO_UPDATE_CHECK = "1"
  }
  if (options.databaseUrl) {
    process.env.DATABASE_URL = options.databaseUrl
  }

  const requestedPort = options.port ?? getServerPort()
  const bindHost = options.host ?? getBindHost()
  const dataDir = getDataDir()
  const runtimeEnv: Record<string, string | undefined> = { ...process.env, FOURTH_SPARK_DATA_DIR: dataDir }

  let errorEmitted = false
  let stoppingEmitted = false

  const emitDesktop = (event: DesktopEventPayload): void => {
    if (!managedByDesktop) return
    emitDesktopEvent(event, options.desktopStdout)
  }

  const emitFatalDesktopError = (err: unknown): void => {
    if (!managedByDesktop || errorEmitted || shutdownPromise || stoppingEmitted) return
    errorEmitted = true
    emitDesktop({
      type: "error",
      code: classifyDesktopErrorCode(err),
      fatal: true,
      message: err instanceof Error ? err.message : String(err),
    })
  }

  let embeddedPg: EmbeddedPostgresHandle | null = null
  let pgStartPromise: Promise<EmbeddedPostgresHandle> | null = null
  let httpServer: ReturnType<typeof Bun.serve<WsClientData>> | null = null
  let runtimesStarted = false
  let shutdownPromise: Promise<void> | null = null
  let desktopStdinController: DesktopStdinController | null = null
  const startupAbortController = new AbortController()

  let onSigInt: (() => void) | null = null
  let onSigTerm: (() => void) | null = null
  let onSigHup: (() => void) | null = null

  const detachSignalHandlers = () => {
    if (onSigInt) {
      process.off("SIGINT", onSigInt)
      onSigInt = null
    }
    if (onSigTerm) {
      process.off("SIGTERM", onSigTerm)
      onSigTerm = null
    }
    if (onSigHup) {
      process.off("SIGHUP", onSigHup)
      onSigHup = null
    }
  }

  // Step 1: Acquire single-instance lock BEFORE starting embedded PostgreSQL.
  let instanceLock: InstanceLock
  try {
    instanceLock = await acquireInstanceLock("serve", {
      port: requestedPort,
      ...(bindHost ? { host: bindHost } : {}),
    })
  } catch (err) {
    logger.fatal({ err }, "startup blocked by instance lock")
    emitFatalDesktopError(err)
    throw err
  }

  const stopAll = async (signal = "STOP", keepOpencode = false): Promise<void> => {
    if (shutdownPromise) return shutdownPromise
    shutdownPromise = (async () => {
      detachSignalHandlers()
      logger.info({ signal }, "shutting down fourth-spark server")
      startupAbortController.abort()

      if (managedByDesktop && !stoppingEmitted && signal !== "STARTUP_FAILED") {
        stoppingEmitted = true
        emitDesktop({ type: "stopping", reason: signal })
      }

      if (desktopStdinController) {
        desktopStdinController.detach()
        desktopStdinController = null
      }

      // Idempotently stop all schedulers & peer federation even on partial startup failure.
      stopSyncScheduler()
      stopScheduledTaskEngine()
      stopDelegationMonitor()
      runtimeDeepProbe.stop()
      peerManager.stop()

      eventWsHub.closeAll()

      if (runtimesStarted && !keepOpencode) {
        await Promise.race([runtimeManager.stopAll(), new Promise<void>((r) => setTimeout(r, 10_000))])
      }

      if (httpServer) {
        httpServer.stop(true)
        httpServer = null
        resetBindHost()
      }

      await closeDb().catch((err) => {
        logger.warn({ err }, "error while closing database pool")
      })

      if (pgStartPromise) {
        const latePg = await pgStartPromise.catch(() => null)
        pgStartPromise = null
        if (latePg && latePg !== embeddedPg) {
          logger.info(
            { pid: latePg.pid, port: latePg.port },
            "stopping late-arriving embedded PostgreSQL during shutdown",
          )
          await latePg.stop().catch((err) => {
            logger.warn({ err }, "error while stopping late-arriving embedded PostgreSQL")
          })
        }
      }

      if (embeddedPg) {
        logger.info(
          { pid: embeddedPg.pid, port: embeddedPg.port },
          "stopping embedded PostgreSQL (SIGINT fast shutdown)",
        )
        await embeddedPg.stop().catch((err) => {
          logger.warn({ err }, "error while stopping embedded PostgreSQL")
        })
        embeddedPg = null
      }

      clearRuntimeState(process.pid, runtimeEnv)
      await instanceLock.release().catch(() => undefined)
    })()
    return shutdownPromise
  }

  const returnAbortedHandle = async (dbMode: RuntimeDbMode, databaseUrl: string): Promise<RunningServer> => {
    if (shutdownPromise) {
      await shutdownPromise.catch(() => undefined)
    }
    return {
      port: 0,
      ...(bindHost ? { host: bindHost } : {}),
      dbMode,
      databaseUrl,
      stop: (signal?: string) => stopAll(signal),
    }
  }

  if (managedByDesktop && (options.desktopStdin || !options.skipSignalHandlers)) {
    desktopStdinController = attachDesktopStdinController({
      stdin: options.desktopStdin,
      onShutdown: (reason) => {
        void stopAll(reason).finally(() => {
          if (!options.skipSignalHandlers) {
            process.exit(0)
          }
        })
      },
      onInvalidLine: (line) => {
        logger.debug({ line }, "ignoring unrecognized desktop stdin message")
      },
    })
  }

  if (!options.skipSignalHandlers) {
    const handleSignal = (signal: string) => {
      void stopAll(signal).finally(() => process.exit(0))
    }
    onSigInt = () => handleSignal("SIGINT")
    onSigTerm = () => handleSignal("SIGTERM")
    onSigHup = () => {
      logger.info("SIGHUP received (bun --watch) — keeping opencode processes alive")
      void stopAll("SIGHUP", true).finally(() => process.exit(0))
    }
    process.once("SIGINT", onSigInt)
    process.once("SIGTERM", onSigTerm)
    process.once("SIGHUP", onSigHup)
  }

  const explicitUrl = options.databaseUrl?.trim() || process.env.DATABASE_URL?.trim()
  const resolvedDbMode: RuntimeDbMode = explicitUrl
    ? process.env.FOURTH_SPARK_DB_MODE === "docker"
      ? "docker"
      : "external"
    : "embedded"

  try {
    logger.info({ requestedPort, dataDir, managedByDesktop }, "fourth-spark server starting")
    if (shutdownPromise) return returnAbortedHandle(resolvedDbMode, explicitUrl ?? "")

    // Step 2: Resolve database mode (external/docker DATABASE_URL vs managed embedded PG 16).
    const dbMode: RuntimeDbMode = resolvedDbMode
    let effectiveUrl: string
    let pgPort: number | undefined
    let dbHost: string | null = null
    let dbVersion: string | null = null

    if (explicitUrl) {
      effectiveUrl = explicitUrl
      const parsedDb = parsePgUrlHostPort(explicitUrl)
      dbHost = parsedDb.host
      if (parsedDb.port !== null) pgPort = parsedDb.port
      logger.info({ dbMode }, "using external PostgreSQL from DATABASE_URL")
    } else {
      const startPg = options.startEmbeddedPg ?? options.startEmbeddedPostgresFn ?? startEmbeddedPostgres
      const pendingPg = startPg({
        dataDir,
        signal: startupAbortController.signal,
        onProgress: (ev) => {
          options.onPgProgress?.(ev)
          if (managedByDesktop && !shutdownPromise) {
            const desktopPhase = mapEmbeddedPgProgressToDesktopEvent(ev)
            if (desktopPhase) emitDesktop(desktopPhase)
          }
        },
      })
      pgStartPromise = pendingPg
      const pgHandle = await pendingPg
      pgStartPromise = null

      if (shutdownPromise) {
        await pgHandle.stop().catch((err) => {
          logger.warn({ err }, "error while stopping late-arriving embedded PostgreSQL")
        })
        return returnAbortedHandle(dbMode, pgHandle.connectionUrl)
      }

      embeddedPg = pgHandle
      pgPort = embeddedPg.port
      dbHost = embeddedPg.host
      dbVersion = embeddedPg.version
      effectiveUrl = embeddedPg.connectionUrl
      process.env.DATABASE_URL = effectiveUrl
      logger.info({ dbMode, pgPort, pgPid: embeddedPg.pid }, "embedded PostgreSQL started")
    }

    if (shutdownPromise) return returnAbortedHandle(dbMode, effectiveUrl)

    // Step 3: Initialize DB pool & apply schema migrations.
    emitDesktop({ type: "phase", phase: "migrate", message: "Applying database migrations..." })
    initDb(effectiveUrl)

    const drizzleConfigPath = resolve("./drizzle.config.ts")
    if (existsSync(drizzleConfigPath) && process.env.FOURTH_SPARK_FORCE_MIGRATIONS !== "1") {
      try {
        execSync("bunx drizzle-kit push --force", {
          cwd: resolve("./"),
          stdio: "pipe",
          timeout: 30_000,
          env: { ...process.env, DATABASE_URL: effectiveUrl },
        })
        logger.info("database schema synced (dev mode)")
      } catch (err) {
        logger.warn({ err }, "schema push failed — continuing with existing schema")
      }
    } else {
      try {
        const ran = await runMigrations(effectiveUrl, {
          pgBinDir: embeddedPg?.binDir,
          dataDir,
        })
        if (ran) logger.info("database migrations applied")
      } catch (err) {
        if (err instanceof DatabaseDowngradeError) {
          throw err
        }
        logger.warn({ err }, "migration failed — continuing with existing schema")
      }
    }

    if (shutdownPromise) return returnAbortedHandle(dbMode, effectiveUrl)

    // Step 4: Core DB seeds & registry initialization.
    initRegistry()

    try {
      await seedSystemAgents()
      logger.info("system agents seeded")
    } catch (err) {
      logger.error({ err }, "failed to seed system agents after retries — continuing")
    }

    if (shutdownPromise) return returnAbortedHandle(dbMode, effectiveUrl)

    try {
      await ensureCommanderWorkspace()
      logger.info("commander control room workspace ready")
    } catch (err) {
      logger.warn({ err }, "failed to initialize commander workspace — will retry on demand")
    }

    if (shutdownPromise) return returnAbortedHandle(dbMode, effectiveUrl)

    // Step 5: Bind HTTP server, obtain actual port, wire runtime providers & persist runtime.json.
    emitDesktop({ type: "phase", phase: "http_start", message: "Starting HTTP server..." })
    const app = createApp()
    httpServer = Bun.serve<WsClientData>({
      port: requestedPort,
      ...(bindHost ? { hostname: bindHost } : {}),
      idleTimeout: 0,
      async fetch(req, server) {
        const url = new URL(req.url)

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

    if (shutdownPromise) {
      httpServer.stop(true)
      httpServer = null
      return returnAbortedHandle(dbMode, effectiveUrl)
    }

    const actualPort = httpServer.port ?? requestedPort
    setServerPort(actualPort)
    setBindHost(bindHost)
    initRuntimeProviders(actualPort)
    await instanceLock.updateInfo({
      port: actualPort,
      ...(bindHost ? { host: bindHost } : {}),
    })

    if (shutdownPromise) return returnAbortedHandle(dbMode, effectiveUrl)

    const storedHost = bindHost ?? "0.0.0.0"
    writeRuntimeState(
      {
        pid: process.pid,
        port: actualPort,
        host: storedHost,
        version: APP_VERSION,
        dbMode,
        pgPort: pgPort ?? null,
        pgPid: embeddedPg?.pid ?? null,
        startedAt,
      },
      runtimeEnv,
    )

    logger.info({ port: actualPort, dbMode, ...(pgPort ? { pgPort } : {}) }, "HTTP server ready")

    // Step 6: Start runtime processes, schedulers, and peer federation.
    // Mark runtimesStarted BEFORE startAll() so partial failures still clean up
    // any runtimes spawned before an error occurred.
    if (!shutdownPromise) {
      runtimesStarted = true
      await runtimeManager.startAll()
      logger.info("all repos initialized")
    }

    if (!shutdownPromise) {
      startSyncScheduler()
      startScheduledTaskEngine()
      startDelegationMonitor()
      initAssetSyncHooks()
      await peerManager.start()
      runtimeDeepProbe.start()
    }

    if (shutdownPromise) return returnAbortedHandle(dbMode, effectiveUrl)

    if (managedByDesktop) {
      const connectHost = resolveConnectHost(bindHost)
      emitDesktop({
        type: "ready",
        version: APP_VERSION,
        pid: process.pid,
        host: connectHost,
        port: actualPort,
        url: `http://${connectHost}:${actualPort}`,
        db: {
          mode: dbMode,
          host: dbHost,
          port: pgPort ?? null,
          version: dbVersion,
        },
      })
    }

    return {
      port: actualPort,
      ...(bindHost ? { host: bindHost } : {}),
      dbMode,
      ...(pgPort !== undefined ? { pgPort } : {}),
      ...(embeddedPg ? { pgPid: embeddedPg.pid } : {}),
      databaseUrl: effectiveUrl,
      stop: (signal?: string) => stopAll(signal),
    }
  } catch (err) {
    if (shutdownPromise) {
      return returnAbortedHandle(resolvedDbMode, explicitUrl ?? "")
    }
    emitFatalDesktopError(err)
    await stopAll("STARTUP_FAILED").catch(() => undefined)
    throw err
  }
}

if (import.meta.main) {
  void startServer().catch((err) => {
    logger.fatal({ err }, "startup failed")
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
