import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  buildDockerDumpArgs,
  buildPgRestoreArgs,
  formatMigrationVerificationReport,
  parseMigrateFromDockerArgs,
} from "../../../src/cli/db"
import { getDataDir, getLogDir, getLogFile } from "../../../src/cli/log-path"
import { getBindHost, getServerPort, resetServerPort, setServerPort } from "../../../src/lib/config"
import { closeRotatingLog } from "../../../src/lib/log-rotate"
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
  test("parses args, builds docker/pg_restore commands, and formats non-destructive report", () => {
    const parsed = parseMigrateFromDockerArgs(["--container", "custom-pg", "--data-dir", "/tmp/my-data"])
    expect(parsed).toEqual({
      container: "custom-pg",
      dataDir: "/tmp/my-data",
      dockerUser: "fourth_spark",
      dockerDb: "fourth_spark",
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
      "--clean",
      "--if-exists",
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
