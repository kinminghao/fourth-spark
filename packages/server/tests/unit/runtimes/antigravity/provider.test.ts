import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createAntigravityProvider } from "../../../../src/runtimes/antigravity/provider"

const originalBinary = process.env.FOURTH_SPARK_AGY_BIN
const originalLog = process.env.FAKE_AGY_MCP_LOG
const tempDirs: string[] = []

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
        result: {
          protocolVersion: 1,
          agentCapabilities: { mcpCapabilities: { http: true } },
        },
      })
    } else if (msg.method === "session/new") {
      if (logPath) appendFileSync(logPath, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n")
      write({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "ext-provider-1" } })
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
  if (originalBinary === undefined) delete process.env.FOURTH_SPARK_AGY_BIN
  else process.env.FOURTH_SPARK_AGY_BIN = originalBinary
  if (originalLog === undefined) delete process.env.FAKE_AGY_MCP_LOG
  else process.env.FAKE_AGY_MCP_LOG = originalLog
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("AntigravityProvider", () => {
  test("declares an external credential channel and disables automation", () => {
    const provider = createAntigravityProvider()
    expect(provider.id).toBe("antigravity")
    expect(provider.credentialChannel).toBe("external")
    expect(provider.automationAllowed).toBe(false)
  })

  test("initialize fails clearly when agy is unavailable", async () => {
    process.env.FOURTH_SPARK_AGY_BIN = "/nonexistent/fourth-spark-agy-test"
    const provider = createAntigravityProvider()
    let error: unknown
    try {
      await provider.initialize("repo", "/tmp")
    } catch (err) {
      error = err
    }
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain("Antigravity CLI (agy) is not installed")
  })

  test("wires fourth-spark-git per-session HTTP MCP server using serverPort", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fs-agy-provider-mcp-"))
    tempDirs.push(dir)
    const { binPath, logPath } = createFakeAgy(dir)
    process.env.FOURTH_SPARK_AGY_BIN = binPath
    process.env.FAKE_AGY_MCP_LOG = logPath

    const provider = createAntigravityProvider(4321)
    try {
      await provider.initialize("repo-42", dir)
      const client = provider.getClient("repo-42")
      expect(client).not.toBeNull()
      if (!client) return

      const session = await client.createSession({ title: "mcp-check" })
      const requests = readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { method: string; params: Record<string, unknown> })

      expect(requests).toEqual([
        {
          method: "session/new",
          params: {
            cwd: dir,
            mcpServers: [
              {
                type: "http",
                name: "fourth-spark-git",
                url: `http://127.0.0.1:4321/api/repos/repo-42/mcp/s/${session.id}`,
                headers: [],
              },
            ],
          },
        },
      ])
    } finally {
      provider.killAllSync()
    }
  })
})
