import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AntigravityClient } from "../../../../src/runtimes/antigravity/client"

const FAKE_QUEUE_ACP = String.raw`
import { appendFileSync } from "node:fs"
const decoder = new TextDecoder()
let buffer = ""
const logPath = process.env.FAKE_QUEUE_LOG || ""
let inflightPromptId = null
let activeTimer = null
let maxConcurrent = 0
let currentConcurrent = 0
const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\n")
const log = (obj) => {
  if (logPath) appendFileSync(logPath, JSON.stringify(obj) + "\n")
}

for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true })
  const lines = buffer.split("\n")
  buffer = lines.pop() ?? ""
  for (const line of lines) {
    if (!line.trim()) continue
    const msg = JSON.parse(line)
    if (msg.method === "initialize") {
      write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } })
    } else if (msg.method === "session/new") {
      write({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "ext-queue-1" } })
    } else if (msg.method === "session/cancel") {
      if (activeTimer) {
        clearTimeout(activeTimer)
        activeTimer = null
      }
      if (inflightPromptId !== null) {
        const id = inflightPromptId
        inflightPromptId = null
        currentConcurrent = Math.max(0, currentConcurrent - 1)
        write({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } })
      }
    } else if (msg.method === "session/prompt") {
      currentConcurrent += 1
      if (currentConcurrent > maxConcurrent) maxConcurrent = currentConcurrent
      const prompt = msg.params?.prompt ?? []
      const text = prompt.find((p) => p.type === "text")?.text ?? ""
      const hasImage = prompt.some((p) => p.type === "image")
      log({ event: "prompt_start", text, hasImage, concurrent: currentConcurrent, maxConcurrent })
      inflightPromptId = msg.id

      if (text.includes("FAIL_ME")) {
        activeTimer = setTimeout(() => {
          activeTimer = null
          inflightPromptId = null
          currentConcurrent = Math.max(0, currentConcurrent - 1)
          write({ jsonrpc: "2.0", id: msg.id, error: { code: -32001, message: "simulated turn failure" } })
        }, 120)
        continue
      }

      const delay = text.includes("SLOW") ? 200 : 80
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "ext-queue-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "reply:" + text + (hasImage ? "+img" : "") },
          },
        },
      })
      activeTimer = setTimeout(() => {
        activeTimer = null
        inflightPromptId = null
        currentConcurrent = Math.max(0, currentConcurrent - 1)
        write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } })
      }, delay)
    }
  }
}
`

const tempDirs: string[] = []
const originalBin = process.env.FOURTH_SPARK_AGY_BIN
const originalLog = process.env.FAKE_QUEUE_LOG

function setupFakeAgy(): { dir: string; binPath: string; logPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "fs-agy-queue-"))
  tempDirs.push(dir)
  const scriptPath = join(dir, "fake-queue.ts")
  const binPath = join(dir, "fake-agy.sh")
  const logPath = join(dir, "queue.log")
  writeFileSync(scriptPath, FAKE_QUEUE_ACP)
  writeFileSync(binPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`)
  chmodSync(binPath, 0o755)
  process.env.FOURTH_SPARK_AGY_BIN = binPath
  process.env.FAKE_QUEUE_LOG = logPath
  return { dir, binPath, logPath }
}

async function waitStatus(client: AntigravityClient, sessionId: string, expected: "idle" | "error"): Promise<void> {
  for (let i = 0; i < 150; i++) {
    const statuses = await client.getSessionStatus()
    if ((statuses[sessionId]?.type ?? "idle") === expected) return
    await Bun.sleep(20)
  }
  throw new Error(`Timed out waiting for session ${sessionId} to reach ${expected}`)
}

afterEach(() => {
  if (originalBin === undefined) delete process.env.FOURTH_SPARK_AGY_BIN
  else process.env.FOURTH_SPARK_AGY_BIN = originalBin
  if (originalLog === undefined) delete process.env.FAKE_QUEUE_LOG
  else process.env.FAKE_QUEUE_LOG = originalLog
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("AntigravityClient prompt queueing", () => {
  test("executes queued prompts strictly in FIFO order, preserves Turn 1 streaming, supports images, and emits session.idle only once at the end", async () => {
    const { dir, logPath } = setupFakeAgy()
    const sseEvents: Array<{ eventType: string; raw: string }> = []
    const client = new AntigravityClient(dir, {
      onSseBlock: (_sid, eventType, raw) => {
        sseEvents.push({ eventType, raw })
      },
    })

    const ac = new AbortController()
    const streamRes = await client.eventStream(ac.signal)
    const idleCountPromise = (async () => {
      let count = 0
      const reader = streamRes.body?.getReader()
      if (!reader) return 0
      const decoder = new TextDecoder()
      let buf = ""
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buf += decoder.decode(value, { stream: true })
        while (buf.includes("\n\n")) {
          const idx = buf.indexOf("\n\n")
          const block = buf.slice(0, idx)
          buf = buf.slice(idx + 2)
          if (block.startsWith("event: session.idle\n")) count += 1
        }
      }
      return count
    })()

    try {
      const session = await client.createSession({ title: "queue-fifo" })
      const sampleImg = "data:image/png;base64,iVBORw0KGgo="

      await client.prompt(session.id, "SLOW_1")
      await client.prompt(session.id, "SECOND_2", {
        files: [{ mime: "image/png", url: sampleImg, filename: "p2.png" }],
      })
      await client.prompt(session.id, "THIRD_3")

      expect(client.getQueuedCount(session.id)).toBe(2)

      // Queued user messages are already visible in transcript while Turn 1 is still running
      const midMessages = await client.getMessages(session.id)
      expect(midMessages.filter((m) => m.role === "user").map((m) => m.id)).toEqual([
        `antigravity-user-${session.id.slice(0, 8)}-1`,
        `antigravity-user-${session.id.slice(0, 8)}-2`,
        `antigravity-user-${session.id.slice(0, 8)}-3`,
      ])

      await waitStatus(client, session.id, "idle")
      expect(client.getQueuedCount(session.id)).toBe(0)

      // Verify ACP received strictly serial FIFO prompts (never concurrent!)
      const logEntries = readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { text: string; hasImage: boolean; maxConcurrent: number })
      expect(logEntries.map((e) => e.text)).toEqual(["SLOW_1", "SECOND_2", "THIRD_3"])
      expect(logEntries[1]?.hasImage).toBe(true)
      expect(Math.max(...logEntries.map((e) => e.maxConcurrent))).toBe(1)

      // Final transcript contains all 3 user messages + 3 assistant replies with no duplicates
      const finalMessages = await client.getMessages(session.id)
      expect(finalMessages).toHaveLength(6)
      const assistantTexts = finalMessages
        .filter((m) => m.role === "assistant")
        .map((m) => (m.parts ?? []).map((p) => p.content ?? p.text ?? "").join(""))
      expect(assistantTexts).toEqual(["reply:SLOW_1", "reply:SECOND_2+img", "reply:THIRD_3"])

      // Only 1 session.idle emitted after the entire queue finished
      ac.abort()
      const idleCount = await idleCountPromise
      expect(idleCount).toBe(1)
      expect(sseEvents.some((e) => e.eventType === "message.updated")).toBe(true)
    } finally {
      ac.abort()
      client.killAllSync()
    }
  })

  test("abort() clears queued prompts so they never run, and failure stops draining the queue", async () => {
    const { dir, logPath } = setupFakeAgy()
    const client = new AntigravityClient(dir, { maxQueuedPrompts: 2 })
    try {
      const s1 = await client.createSession({ title: "queue-abort" })
      await client.prompt(s1.id, "SLOW_ABORT")
      await client.prompt(s1.id, "NEVER_RUN_1")
      await client.prompt(s1.id, "NEVER_RUN_2")
      // Queue cap of 2 rejects 3rd queued prompt cleanly with 429
      await expect(client.prompt(s1.id, "OVERFLOW")).rejects.toMatchObject({ status: 429 })

      await client.abort(s1.id)
      await waitStatus(client, s1.id, "idle")
      expect(client.getQueuedCount(s1.id)).toBe(0)

      // Failure in Turn 1 also stops draining queue
      const s2 = await client.createSession({ title: "queue-fail" })
      await client.prompt(s2.id, "FAIL_ME")
      await client.prompt(s2.id, "NEVER_AFTER_FAIL")
      await waitStatus(client, s2.id, "error")
      expect(client.getQueuedCount(s2.id)).toBe(0)

      await Bun.sleep(100)
      const logEntries = readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { text: string })
      expect(logEntries.map((e) => e.text)).toEqual(["SLOW_ABORT", "FAIL_ME"])
    } finally {
      client.killAllSync()
    }
  })
})
