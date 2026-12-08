import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { RuntimeError } from "../../../../src/core/runtime-types"
import { AntigravityClient, buildAcpPromptBlocks } from "../../../../src/runtimes/antigravity/client"

const originalBinary = process.env.FOURTH_SPARK_AGY_BIN
const originalArgLog = process.env.FAKE_AGY_ARG_LOG
const tempDirs: string[] = []

function createFakeAgyBinary(dir: string): { binPath: string; logPath: string } {
  const scriptPath = join(dir, "fake-agy.ts")
  const binPath = join(dir, "fake-agy.sh")
  const logPath = join(dir, "argv.log")

  writeFileSync(
    scriptPath,
    `
import { appendFileSync } from "node:fs"
const logPath = process.env.FAKE_AGY_ARG_LOG
if (logPath) appendFileSync(logPath, JSON.stringify(process.argv.slice(2)) + "\\n")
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
      write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } })
    } else if (msg.method === "session/new") {
      write({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "ext-" + Math.random().toString(36).slice(2) } })
    } else if (msg.method === "session/prompt") {
      if (logPath) appendFileSync(logPath, JSON.stringify({ prompt: msg.params?.prompt }) + "\\n")
      write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } })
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
  if (originalArgLog === undefined) delete process.env.FAKE_AGY_ARG_LOG
  else process.env.FAKE_AGY_ARG_LOG = originalArgLog
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("AntigravityClient", () => {
  test("is human-driven-only and exposes empty capability surfaces", async () => {
    const client = new AntigravityClient("/tmp")
    expect(client.automationAllowed).toBe(false)
    expect(await client.getTodos("missing")).toEqual([])
    expect(await client.listAgents()).toEqual([])
    expect(await client.getProviders()).toEqual({ all: [] })
    expect(await client.listQuestions()).toEqual([])
  })

  test("returns a clear 503 when the agy binary is missing", async () => {
    process.env.FOURTH_SPARK_AGY_BIN = "/nonexistent/fourth-spark-agy-test"
    const client = new AntigravityClient("/tmp")

    let error: unknown
    try {
      await client.createSession({ title: "test" })
    } catch (err) {
      error = err
    }

    expect(error).toBeInstanceOf(RuntimeError)
    expect((error as RuntimeError).status).toBe(503)
    expect((error as RuntimeError).message).toContain("Failed to start Antigravity CLI")
  })

  test("rejects revert with 501", async () => {
    const client = new AntigravityClient("/tmp")
    let error: unknown
    try {
      await client.revert("session", "message")
    } catch (err) {
      error = err
    }
    expect(error).toBeInstanceOf(RuntimeError)
    expect((error as RuntimeError).status).toBe(501)
  })

  test("forwards --agent <name> to agy acp only when agent is provided", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fs-agy-agent-arg-"))
    tempDirs.push(dir)
    const { binPath, logPath } = createFakeAgyBinary(dir)
    process.env.FOURTH_SPARK_AGY_BIN = binPath
    process.env.FAKE_AGY_ARG_LOG = logPath

    const client = new AntigravityClient(dir)
    try {
      const withAgent = await client.createSession({ title: "with-agent", agent: "review-bot" })
      expect(withAgent.agent).toBe("review-bot")

      const withoutAgent = await client.createSession({ title: "plain" })
      expect(withoutAgent.agent).toBeUndefined()

      const invocations = readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[])
      expect(invocations).toEqual([["acp", "--agent", "review-bot"], ["acp"]])
    } finally {
      client.killAllSync()
    }
  })

  test("converts PromptFile data URLs into ACP image blocks and records user file parts", async () => {
    const sampleDataUrl = "data:image/png;base64,iVBORw0KGgo="
    expect(
      buildAcpPromptBlocks("look at this", [{ mime: "image/png", url: sampleDataUrl, filename: "shot.png" }]),
    ).toEqual([
      { type: "text", text: "look at this" },
      { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
    ])
    expect(buildAcpPromptBlocks("", [{ mime: "image/png", url: sampleDataUrl }])).toEqual([
      { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
    ])
    expect(() => buildAcpPromptBlocks("bad", [{ mime: "image/png", url: "https://example.com/a.png" }])).toThrow(
      RuntimeError,
    )

    const dir = mkdtempSync(join(tmpdir(), "fs-agy-img-"))
    tempDirs.push(dir)
    const { binPath, logPath } = createFakeAgyBinary(dir)
    process.env.FOURTH_SPARK_AGY_BIN = binPath
    process.env.FAKE_AGY_ARG_LOG = logPath

    const client = new AntigravityClient(dir)
    try {
      const session = await client.createSession({ title: "img-test" })
      await client.prompt(session.id, "请分析这张截图", {
        files: [{ mime: "image/png", url: sampleDataUrl, filename: "shot.png" }],
      })
      for (let i = 0; i < 40; i++) {
        const statuses = await client.getSessionStatus()
        if ((statuses[session.id]?.type ?? "idle") === "idle") break
        await Bun.sleep(20)
      }

      const logLines = readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as unknown)
      const promptEntry = logLines.find(
        (entry): entry is { prompt: Array<Record<string, unknown>> } =>
          typeof entry === "object" && entry !== null && "prompt" in entry,
      )
      expect(promptEntry?.prompt).toEqual([
        { type: "text", text: "请分析这张截图" },
        { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
      ])

      const messages = await client.getMessages(session.id)
      const userParts = messages[0]?.parts ?? []
      expect(userParts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "text", content: "请分析这张截图" }),
          expect.objectContaining({ type: "file", mime: "image/png", url: sampleDataUrl, filename: "shot.png" }),
        ]),
      )
    } finally {
      client.killAllSync()
    }
  })
})
