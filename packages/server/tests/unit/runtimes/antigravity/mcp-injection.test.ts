import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { RuntimeError } from "../../../../src/core/runtime-types"
import { AntigravityClient } from "../../../../src/runtimes/antigravity/client"

const originalBinary = process.env.FOURTH_SPARK_AGY_BIN
const originalMode = process.env.FAKE_ACP_MCP_MODE
const originalLog = process.env.FAKE_ACP_MCP_LOG
const tempDirs: string[] = []

type LoggedRequest = {
  method: string
  params: Record<string, unknown>
}

function createFakeAcp(dir: string): { binPath: string; logPath: string } {
  const scriptPath = join(dir, "fake-agy-mcp.ts")
  const binPath = join(dir, "fake-agy-mcp.sh")
  const logPath = join(dir, "acp-requests.log")

  writeFileSync(
    scriptPath,
    `
import { appendFileSync } from "node:fs"
const mode = process.env.FAKE_ACP_MCP_MODE ?? "http-camel"
const logPath = process.env.FAKE_ACP_MCP_LOG
const record = (method, params) => {
  if (logPath) appendFileSync(logPath, JSON.stringify({ method, params }) + "\\n")
}
const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n")
const decoder = new TextDecoder()
let buffer = ""

for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true })
  const lines = buffer.split("\\n")
  buffer = lines.pop() ?? ""
  for (const line of lines) {
    if (!line.trim()) continue
    const msg = JSON.parse(line)
    if (msg.method === "initialize") {
      const agentCapabilities =
        mode === "no-http"
          ? { loadSession: true }
          : mode === "http-snake"
            ? { loadSession: true, mcp_capabilities: { http: true } }
            : { loadSession: true, mcpCapabilities: { http: true } }
      write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities } })
      continue
    }

    if (msg.method === "session/new") {
      record(msg.method, msg.params)
      const mcpServers = Array.isArray(msg.params?.mcpServers) ? msg.params.mcpServers : []
      if (mode === "auth-error") {
        write({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Authentication required" } })
        continue
      }
      if (mode === "timeout-new") {
        process.stderr.write("Post https://daily-cloudcode-pa.googleapis.com: i/o timeout\\n")
        continue
      }
      if (mode === "reject-mcp" && mcpServers.length > 0) {
        write({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Invalid mcpServers config" } })
        continue
      }
      write({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: "ext-new-1",
          configOptions: [{ id: "model", currentValue: "gemini-4-neon", type: "select" }],
        },
      })
      continue
    }

    if (msg.method === "session/load") {
      record(msg.method, msg.params)
      if (mode === "load-unsupported") {
        write({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found: session/load" } })
        continue
      }
      write({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId } })
      continue
    }

    if (msg.method === "session/resume") {
      record(msg.method, msg.params)
      write({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId } })
      continue
    }

    if (msg.method === "session/close") {
      write({ jsonrpc: "2.0", id: msg.id, result: {} })
    }
  }
}
`,
  )
  writeFileSync(binPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`)
  chmodSync(binPath, 0o755)
  return { binPath, logPath }
}

function readLog(logPath: string): LoggedRequest[] {
  return readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LoggedRequest)
}

function makeClient(dir: string) {
  return new AntigravityClient(dir, {
    configCachePath: join(dir, "config-cache.json"),
    mcpServer: {
      name: "fourth-spark-git",
      urlForSession: (sessionId) => `http://127.0.0.1:3000/api/repos/repo-1/mcp/s/${sessionId}`,
    },
  })
}

afterEach(() => {
  if (originalBinary === undefined) delete process.env.FOURTH_SPARK_AGY_BIN
  else process.env.FOURTH_SPARK_AGY_BIN = originalBinary
  if (originalMode === undefined) delete process.env.FAKE_ACP_MCP_MODE
  else process.env.FAKE_ACP_MCP_MODE = originalMode
  if (originalLog === undefined) delete process.env.FAKE_ACP_MCP_LOG
  else process.env.FAKE_ACP_MCP_LOG = originalLog
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("AntigravityClient MCP injection", () => {
  test("injects session-scoped HTTP MCP server on session/new and session/load", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fs-agy-mcp-new-load-"))
    tempDirs.push(dir)
    const { binPath, logPath } = createFakeAcp(dir)
    process.env.FOURTH_SPARK_AGY_BIN = binPath
    process.env.FAKE_ACP_MCP_MODE = "http-camel"
    process.env.FAKE_ACP_MCP_LOG = logPath

    const client = makeClient(dir)
    try {
      const created = await client.createSession({ title: "new-session" })
      const restored = await client.loadSession("session-restored-1", {
        runtimeSessionId: "ext-restored-1",
        cwd: dir,
      })

      expect(restored.id).toBe("session-restored-1")
      const requests = readLog(logPath)
      expect(requests).toEqual([
        {
          method: "session/new",
          params: {
            cwd: dir,
            mcpServers: [
              {
                type: "http",
                name: "fourth-spark-git",
                url: `http://127.0.0.1:3000/api/repos/repo-1/mcp/s/${created.id}`,
                headers: [],
              },
            ],
          },
        },
        {
          method: "session/load",
          params: {
            sessionId: "ext-restored-1",
            cwd: dir,
            mcpServers: [
              {
                type: "http",
                name: "fourth-spark-git",
                url: "http://127.0.0.1:3000/api/repos/repo-1/mcp/s/session-restored-1",
                headers: [],
              },
            ],
          },
        },
      ])
    } finally {
      client.killAllSync()
    }
  })

  test("recognizes snake_case mcp_capabilities.http during initialize", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fs-agy-mcp-snake-"))
    tempDirs.push(dir)
    const { binPath, logPath } = createFakeAcp(dir)
    process.env.FOURTH_SPARK_AGY_BIN = binPath
    process.env.FAKE_ACP_MCP_MODE = "http-snake"
    process.env.FAKE_ACP_MCP_LOG = logPath

    const client = makeClient(dir)
    try {
      const created = await client.createSession({ title: "snake-caps" })
      const requests = readLog(logPath)
      expect(requests[0]?.params.mcpServers).toEqual([
        {
          type: "http",
          name: "fourth-spark-git",
          url: `http://127.0.0.1:3000/api/repos/repo-1/mcp/s/${created.id}`,
          headers: [],
        },
      ])
    } finally {
      client.killAllSync()
    }
  })

  test("sends empty mcpServers when ACP agent does not advertise HTTP MCP support", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fs-agy-mcp-nocap-"))
    tempDirs.push(dir)
    const { binPath, logPath } = createFakeAcp(dir)
    process.env.FOURTH_SPARK_AGY_BIN = binPath
    process.env.FAKE_ACP_MCP_MODE = "no-http"
    process.env.FAKE_ACP_MCP_LOG = logPath

    const client = makeClient(dir)
    try {
      await client.createSession({ title: "no-http" })
      const requests = readLog(logPath)
      expect(requests[0]?.params.mcpServers).toEqual([])
    } finally {
      client.killAllSync()
    }
  })

  test("passes mcpServers to session/resume without retrying session/load on -32601", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fs-agy-mcp-resume-"))
    tempDirs.push(dir)
    const { binPath, logPath } = createFakeAcp(dir)
    process.env.FOURTH_SPARK_AGY_BIN = binPath
    process.env.FAKE_ACP_MCP_MODE = "load-unsupported"
    process.env.FAKE_ACP_MCP_LOG = logPath

    const client = makeClient(dir)
    try {
      await client.loadSession("session-resume-1", {
        runtimeSessionId: "ext-resume-1",
        cwd: dir,
      })

      const expectedMcp = [
        {
          type: "http",
          name: "fourth-spark-git",
          url: "http://127.0.0.1:3000/api/repos/repo-1/mcp/s/session-resume-1",
          headers: [],
        },
      ]
      const requests = readLog(logPath)
      expect(requests).toEqual([
        {
          method: "session/load",
          params: { sessionId: "ext-resume-1", cwd: dir, mcpServers: expectedMcp },
        },
        {
          method: "session/resume",
          params: { sessionId: "ext-resume-1", cwd: dir, mcpServers: expectedMcp },
        },
      ])
    } finally {
      client.killAllSync()
    }
  })

  test("falls back to empty mcpServers when ACP rejects mcpServers with invalid params", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fs-agy-mcp-fallback-"))
    tempDirs.push(dir)
    const { binPath, logPath } = createFakeAcp(dir)
    process.env.FOURTH_SPARK_AGY_BIN = binPath
    process.env.FAKE_ACP_MCP_MODE = "reject-mcp"
    process.env.FAKE_ACP_MCP_LOG = logPath

    const client = makeClient(dir)
    try {
      const created = await client.createSession({ title: "fallback" })
      expect(created.runtimeSessionId).toBe("ext-new-1")
      const requests = readLog(logPath)
      expect(requests).toHaveLength(2)
      expect(requests[0]?.params.mcpServers).toHaveLength(1)
      expect(requests[1]?.params.mcpServers).toEqual([])
    } finally {
      client.killAllSync()
    }
  })

  test("does not retry with empty mcpServers on authentication required errors", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fs-agy-mcp-auth-"))
    tempDirs.push(dir)
    const { binPath, logPath } = createFakeAcp(dir)
    process.env.FOURTH_SPARK_AGY_BIN = binPath
    process.env.FAKE_ACP_MCP_MODE = "auth-error"
    process.env.FAKE_ACP_MCP_LOG = logPath

    const client = makeClient(dir)
    try {
      let error: unknown
      try {
        await client.createSession({ title: "auth-fail" })
      } catch (err) {
        error = err
      }
      expect(error).toBeInstanceOf(RuntimeError)
      expect((error as RuntimeError).status).toBe(401)
      expect(readLog(logPath)).toHaveLength(1)
    } finally {
      client.killAllSync()
    }
  })

  test("keeps mcpServers empty during default config discovery probe", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fs-agy-mcp-probe-"))
    tempDirs.push(dir)
    const { binPath, logPath } = createFakeAcp(dir)
    process.env.FOURTH_SPARK_AGY_BIN = binPath
    process.env.FAKE_ACP_MCP_MODE = "http-camel"
    process.env.FAKE_ACP_MCP_LOG = logPath

    const client = makeClient(dir)
    try {
      const cfg = await client.discoverDefaultConfig()
      expect(cfg).not.toBeNull()
      const requests = readLog(logPath)
      expect(requests).toEqual([
        {
          method: "session/new",
          params: { cwd: dir, mcpServers: [] },
        },
      ])
    } finally {
      client.killAllSync()
    }
  })

  test("restores isCommander flag via resolveIsCommander during session/load so commander=1 is preserved after restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fs-agy-mcp-cmd-restore-"))
    tempDirs.push(dir)
    const { binPath, logPath } = createFakeAcp(dir)
    process.env.FOURTH_SPARK_AGY_BIN = binPath
    process.env.FAKE_ACP_MCP_MODE = "http-camel"
    process.env.FAKE_ACP_MCP_LOG = logPath

    const client = new AntigravityClient(dir, {
      configCachePath: join(dir, "config-cache.json"),
      mcpServer: {
        name: "fourth-spark-git",
        urlForSession: (sessionId, opts) =>
          `http://127.0.0.1:3000/api/repos/repo-dophine/mcp/s/${sessionId}${opts?.isCommander ? "?commander=1" : ""}`,
      },
      resolveIsCommander: async (sid) => sid === "session-cmd-restored",
    })
    try {
      await client.loadSession("session-cmd-restored", {
        runtimeSessionId: "ext-cmd-1",
        cwd: dir,
      })
      const requests = readLog(logPath)
      expect(requests).toHaveLength(1)
      expect(requests[0].method).toBe("session/load")
      expect(requests[0].params.mcpServers).toEqual([
        {
          type: "http",
          name: "fourth-spark-git",
          url: "http://127.0.0.1:3000/api/repos/repo-dophine/mcp/s/session-cmd-restored?commander=1",
          headers: [],
        },
      ])
    } finally {
      client.killAllSync()
    }
  })

  test("does not retry with empty mcpServers on session/new timeout (-32001) and surfaces diagnostic hints", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fs-agy-mcp-timeout-"))
    tempDirs.push(dir)
    const { binPath, logPath } = createFakeAcp(dir)
    process.env.FOURTH_SPARK_AGY_BIN = binPath
    process.env.FAKE_ACP_MCP_MODE = "timeout-new"
    process.env.FAKE_ACP_MCP_LOG = logPath

    const client = new AntigravityClient(dir, {
      configCachePath: join(dir, "config-cache.json"),
      sessionNewTimeoutMs: 180,
      mcpServer: {
        name: "fourth-spark-git",
        urlForSession: (sessionId) => `http://127.0.0.1:3000/api/repos/repo-1/mcp/s/${sessionId}`,
      },
    })
    try {
      let error: unknown
      try {
        await client.createSession({ title: "timeout-session" })
      } catch (err) {
        error = err
      }
      expect(error).toBeInstanceOf(RuntimeError)
      const runtimeErr = error as RuntimeError
      expect(runtimeErr.status).toBe(500)
      expect(runtimeErr.message).toContain("180ms")
      expect(runtimeErr.message).toContain("daily-cloudcode-pa.googleapis.com")
      expect(runtimeErr.message).toContain("~/.gemini/antigravity-cli/log/acp-server-*.log")
      expect(runtimeErr.message).toContain("i/o timeout")
      // Timeout must NOT trigger a second retry with empty mcpServers
      const requests = readLog(logPath)
      expect(requests).toHaveLength(1)
      expect(requests[0]?.params.mcpServers).toHaveLength(1)
    } finally {
      client.killAllSync()
    }
  })
})
