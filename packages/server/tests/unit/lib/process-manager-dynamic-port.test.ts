import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  assertValidDockerContainerName,
  buildDockerDumpArgs,
  buildPgRestoreArgs,
  formatMigrationVerificationReport,
  parseMigrateFromDockerArgs,
} from "../../../src/cli/db"
import { getDataDir, getLogDir, getLogFile } from "../../../src/cli/log-path"
import type { EmbeddedPostgresHandle } from "../../../src/db/embedded-pg"
import { startServer } from "../../../src/index"
import { getBindHost, getServerPort, resetServerPort, setServerPort } from "../../../src/lib/config"
import { closeRotatingLog } from "../../../src/lib/log-rotate"
import { detectTailscaleUrls } from "../../../src/lib/peers/identity"
import { initRuntimeProviders, runtimeManager } from "../../../src/lib/process-manager"
import { isAllowedCorsOrigin } from "../../../src/middleware/cors"
import { logger, reconfigureLogger } from "../../../src/middleware/logger"
import { createAntigravityProvider } from "../../../src/runtimes/antigravity/provider"

const tempDirs: string[] = []
const originalEnv = {
  PORT: process.env.PORT,
  FOURTH_SPARK_HOST: process.env.FOURTH_SPARK_HOST,
  FOURTH_SPARK_DATA_DIR: process.env.FOURTH_SPARK_DATA_DIR,
  FOURTH_SPARK_LOG_FILE: process.env.FOURTH_SPARK_LOG_FILE,
  FOURTH_SPARK_MANAGED_BY_DESKTOP: process.env.FOURTH_SPARK_MANAGED_BY_DESKTOP,
  FOURTH_SPARK_AGY_BIN: process.env.FOURTH_SPARK_AGY_BIN,
  FAKE_AGY_MCP_LOG: process.env.FAKE_AGY_MCP_LOG,
  FRONTEND_ORIGIN: process.env.FRONTEND_ORIGIN,
  EXTRA_ORIGINS: process.env.EXTRA_ORIGINS,
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createFakeAgy(dir: string): { binPath: string; logPath: string } {
  const scriptPath = join(dir, "fake-agy.ts")
  const binPath = join(dir, "fake-agy.sh")
  const logPath = join(dir, "requests.log")

  writeFileSync(
    scriptPath,
    `
import { appendFileSync } from "node:fs"
if (process.argv.includes("--version")) {
  process.stdout.write("1.5.27\\n")
  process.exit(0)
}
const logPath = process.env.FAKE_AGY_MCP_LOG
const decoder = new TextDecoder()
let buffer = ""
const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n")
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true })
  const lines = buffer.split("\\n")
  buffer = lines.pop() ?? ""
  for (const line of lines) {
    if (!line.trim()) continue
    const msg = JSON.parse(line)
    if (msg.method === "initialize") {
      write({
        jsonrpc: "2.0",
        id: msg.id,
        result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
      })
    } else if (msg.method === "session/new") {
      if (logPath) appendFileSync(logPath, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n")
      write({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "dyn-port-session" } })
    }
  }
}
`,
  )
  writeFileSync(binPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`)
  chmodSync(binPath, 0o755)
  return { binPath, logPath }
}

afterEach(() => {
  resetServerPort()
  initRuntimeProviders(getServerPort)
  closeRotatingLog()

  for (const [key, val] of Object.entries(originalEnv)) {
    if (val === undefined) delete process.env[key]
    else process.env[key] = val
  }

  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("dynamic config, paths, CORS, and logger", () => {
  test("getServerPort / setServerPort / getBindHost resolve dynamically", () => {
    delete process.env.PORT
    expect(getServerPort()).toBe(3000)

    process.env.PORT = "4123"
    expect(getServerPort()).toBe(4123)

    setServerPort(54321)
    expect(getServerPort()).toBe(54321)

    process.env.FOURTH_SPARK_HOST = "127.0.0.1"
    expect(getBindHost()).toBe("127.0.0.1")
  })

  test("getDataDir / getLogDir / getLogFile respond to FOURTH_SPARK_DATA_DIR", () => {
    const custom = "/tmp/fs-custom-data-dir"
    expect(getDataDir({ FOURTH_SPARK_DATA_DIR: custom })).toBe(custom)
    expect(getLogDir({ FOURTH_SPARK_DATA_DIR: custom })).toBe(join(custom, "logs"))
    expect(getLogFile({ FOURTH_SPARK_DATA_DIR: custom })).toBe(join(custom, "logs", "server.log"))
  })

  test("CORS dynamically accepts bound server port, extra origins, and Electron/Capacitor origins", () => {
    setServerPort(51999)
    expect(isAllowedCorsOrigin("http://127.0.0.1:51999")).toBe(true)
    expect(isAllowedCorsOrigin("http://localhost:51999")).toBe(true)
    expect(isAllowedCorsOrigin("http://127.0.0.1:3000")).toBe(false)

    expect(isAllowedCorsOrigin("capacitor://localhost")).toBe(true)
    expect(isAllowedCorsOrigin("app://localhost")).toBe(true)
    expect(isAllowedCorsOrigin("app://.")).toBe(true)
    expect(isAllowedCorsOrigin("https://evil.example")).toBe(false)

    process.env.EXTRA_ORIGINS = "https://staging.example.com"
    expect(isAllowedCorsOrigin("https://staging.example.com")).toBe(true)
  })

  test("logger binds lazily to FOURTH_SPARK_DATA_DIR after reconfigureLogger", () => {
    const dataDir = makeTempDir("fs-logger-lazy-")
    process.env.FOURTH_SPARK_DATA_DIR = dataDir
    delete process.env.FOURTH_SPARK_LOG_FILE
    reconfigureLogger()

    const expectedLog = join(dataDir, "logs", "server.log")
    expect(existsSync(expectedLog)).toBe(false)

    logger.info({ test: "lazy-bind" }, "hello dynamic log dir")
    expect(existsSync(expectedLog)).toBe(true)
    const content = readFileSync(expectedLog, "utf-8")
    expect(content).toContain("hello dynamic log dir")
  })

  test("logger emits ZERO stdout bytes when LOG_PRETTY=1 and desktop mode is enabled after import", () => {
    const dataDir = makeTempDir("fs-logger-desktop-")
    const scriptPath = join(dataDir, "verify-desktop-logger.ts")
    const loggerModPath = join(import.meta.dir, "../../../src/middleware/logger.ts")

    writeFileSync(
      scriptPath,
      `
import { logger, reconfigureLogger } from ${JSON.stringify(loggerModPath)}
// Simulate LOG_PRETTY=1 present before desktop mode flag is applied at startup
process.env.FOURTH_SPARK_DATA_DIR = ${JSON.stringify(dataDir)}
process.env.FOURTH_SPARK_MANAGED_BY_DESKTOP = "1"
reconfigureLogger()
logger.info({ phase: "boot" }, "desktop-safe log line")
`,
    )

    const proc = Bun.spawnSync([process.execPath, "run", scriptPath], {
      env: { ...process.env, LOG_PRETTY: "1", FOURTH_SPARK_DATA_DIR: dataDir },
      stdout: "pipe",
      stderr: "pipe",
    })

    expect(proc.exitCode).toBe(0)
    expect(proc.stdout.toString("utf-8")).toBe("")
    expect(proc.stderr.toString("utf-8")).toContain("desktop-safe log line")
    const logContent = readFileSync(join(dataDir, "logs", "server.log"), "utf-8")
    expect(logContent).toContain("desktop-safe log line")
  })

  test("detectTailscaleUrls uses dynamic getServerPort() rather than static startup PORT", () => {
    setServerPort(51987)
    const urls = detectTailscaleUrls()
    expect(urls.length).toBeGreaterThan(0)
    for (const u of urls) {
      expect(u).toEndWith(":51987")
    }
  })
})

describe("startServer startup rollback cleanup", () => {
  test("stops embedded PG and releases server.lock when startup fails after PG starts", async () => {
    const dataDir = makeTempDir("fs-start-rollback-")
    const prevDbUrl = process.env.DATABASE_URL
    delete process.env.DATABASE_URL

    let pgStopCount = 0
    const fakePgHandle: EmbeddedPostgresHandle = {
      pid: 98765,
      port: 54999,
      host: "127.0.0.1",
      user: "fourth_spark",
      database: "fourth_spark",
      version: "16.16.0",
      binDir: "/tmp/fake-pg-bin",
      pgDataDir: join(dataDir, "pg", "data", "16"),
      logFile: join(dataDir, "logs", "postgres.log"),
      // Empty URL forces initDb("") to throw right after embedded PG starts
      connectionUrl: "",
      stop: async () => {
        pgStopCount++
      },
    }

    try {
      await expect(
        startServer({
          dataDir,
          port: 0,
          host: "127.0.0.1",
          skipSignalHandlers: true,
          startEmbeddedPg: async () => fakePgHandle,
        }),
      ).rejects.toThrow("initDb requires a non-empty PostgreSQL connection URL")

      expect(pgStopCount).toBe(1)
      expect(existsSync(join(dataDir, "server.lock"))).toBe(false)
    } finally {
      if (prevDbUrl === undefined) delete process.env.DATABASE_URL
      else process.env.DATABASE_URL = prevDbUrl
    }
  })
})

describe("process-manager dynamic MCP port resolution", () => {
  test("provider with getter picks up port updated AFTER provider creation", async () => {
    const dir = makeTempDir("fs-dyn-port-mcp-")
    const { binPath, logPath } = createFakeAgy(dir)
    process.env.FOURTH_SPARK_AGY_BIN = binPath
    process.env.FAKE_AGY_MCP_LOG = logPath

    setServerPort(3000)
    const provider = createAntigravityProvider(() => getServerPort())

    // Simulate Bun.serve({ port: 0 }) allocating an ephemeral port AFTER provider construction
    setServerPort(48912)

    try {
      await provider.initialize("repo-dyn", dir)
      const client = provider.getClient("repo-dyn")
      expect(client).not.toBeNull()
      if (!client) return

      const session = await client.createSession({ title: "dynamic-port-check" })
      const req = JSON.parse(readFileSync(logPath, "utf-8").trim()) as {
        params: { mcpServers: Array<{ url: string }> }
      }
      expect(req.params.mcpServers[0]?.url).toBe(`http://127.0.0.1:48912/api/repos/repo-dyn/mcp/s/${session.id}`)
    } finally {
      provider.killAllSync()
    }
  })

  test("initRuntimeProviders registers all 4 providers and updates server port", () => {
    initRuntimeProviders(51234)
    expect(getServerPort()).toBe(51234)
    const ids = runtimeManager
      .listProviders()
      .map((p) => p.id)
      .sort()
    expect(ids).toEqual(["antigravity", "claude-code", "codex", "opencode"])
  })
})

describe("cli/db migrate-from-docker helpers", () => {
  test("validates Docker container names to prevent option injection", () => {
    expect(assertValidDockerContainerName("fourth-spark-db")).toBe("fourth-spark-db")
    expect(assertValidDockerContainerName("pg_16.prod-1")).toBe("pg_16.prod-1")
    expect(() => assertValidDockerContainerName("--privileged")).toThrow("Invalid Docker container name")
    expect(() => assertValidDockerContainerName("-it")).toThrow("Invalid Docker container name")
    expect(() => assertValidDockerContainerName("bad name")).toThrow("Invalid Docker container name")
    expect(() => parseMigrateFromDockerArgs(["--container", "-bad"])).toThrow("Invalid Docker container name")
  })

  test("parses args, builds docker/pg_restore commands, and formats non-destructive report", () => {
    const parsed = parseMigrateFromDockerArgs(["--container", "custom-pg", "--data-dir", "/tmp/my-data"])
    expect(parsed).toEqual({
      container: "custom-pg",
      containerExplicit: true,
      dataDir: "/tmp/my-data",
      dockerUser: "fourth_spark",
      dockerDb: "fourth_spark",
      json: false,
    })

    expect(buildDockerDumpArgs("fourth-spark-db", "fourth_spark", "fourth_spark")).toEqual([
      "exec",
      "fourth-spark-db",
      "pg_dump",
      "-U",
      "fourth_spark",
      "-Fc",
      "fourth_spark",
    ])

    expect(buildPgRestoreArgs("postgresql://fourth_spark@127.0.0.1:5499/fourth_spark", "/tmp/a.dump")).toEqual([
      "--no-owner",
      "--no-privileges",
      "-d",
      "postgresql://fourth_spark@127.0.0.1:5499/fourth_spark",
      "/tmp/a.dump",
    ])

    const report = formatMigrationVerificationReport({
      container: "fourth-spark-db",
      dumpPath: "/tmp/a.dump",
      sourceTables: ["repos", "sessions"],
      targetTables: ["repos", "sessions"],
      missingTables: [],
    })
    expect(report).toContain("Source tables:     2")
    expect(report).toContain("Restored tables:   2")
    expect(report).toContain("NOT modified or removed")
  })
})
