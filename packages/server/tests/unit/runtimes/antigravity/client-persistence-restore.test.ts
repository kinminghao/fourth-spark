import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Message } from "../../../../src/core/runtime-types"
import { buildSessionUpsert } from "../../../../src/db/sync"
import { AntigravityClient } from "../../../../src/runtimes/antigravity/client"

const FAKE_SERVER = String.raw`
const mode = process.env.FAKE_ACP_MODE ?? "normal"
let buffer = ""
const decoder = new TextDecoder()
let turnCount = 0
const write = (message) => process.stdout.write(JSON.stringify(message) + "\n")
const sendUpdate = (update) => write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "ext-1", update } })
const configOptions = [
  { id: "model", currentValue: "gemini-4-neon", type: "select" },
  { id: "thought_level", currentValue: "high", type: "select" },
  { id: "mode", currentValue: "default", type: "select" },
]

for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true })
  let boundary = buffer.indexOf("\n")
  while (boundary >= 0) {
    const line = buffer.slice(0, boundary)
    buffer = buffer.slice(boundary + 1)
    boundary = buffer.indexOf("\n")
    if (!line.trim()) continue
    const message = JSON.parse(line)
    if (message.method === "initialize") {
      write({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1 } })
    } else if (message.method === "session/new") {
      write({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          sessionId: "ext-1",
          models: { currentModelId: "gemini-4-neon-high" },
          modes: { currentModeId: "default" },
          configOptions,
        },
      })
    } else if (message.method === "session/load") {
      if (mode === "resume-empty") {
        write({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "load unsupported" } })
      } else if (mode === "partial-replay-fail") {
        sendUpdate({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "CORRUPT_PARTIAL" } })
        write({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "replay interrupted" } })
      } else if (mode === "chunked-user-replay") {
        sendUpdate({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "Hello " } })
        sendUpdate({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "chunked " } })
        sendUpdate({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "world" } })
        sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "replayed answer" } })
        write({ jsonrpc: "2.0", id: message.id, result: { sessionId: "ext-1", configOptions } })
      } else {
        sendUpdate({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "first prompt" } })
        sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "first reply" } })
        write({ jsonrpc: "2.0", id: message.id, result: { sessionId: "ext-1", configOptions } })
      }
    } else if (message.method === "session/resume") {
      if (mode === "resume-empty") {
        write({ jsonrpc: "2.0", id: message.id, result: { sessionId: "ext-1", configOptions } })
      } else {
        write({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "resume unsupported" } })
      }
    } else if (message.method === "session/prompt") {
      turnCount += 1
      const promptText = message.params?.prompt?.[0]?.text ?? ""
      sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "reply:" + promptText + "#" + turnCount } })
      sendUpdate({ sessionUpdate: "usage_update", usage: { inputTokens: 200, outputTokens: 50 } })
      write({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } })
    } else if (message.method === "session/close") {
      write({ jsonrpc: "2.0", id: message.id, result: {} })
    }
  }
}
`

let dir: string
let client: AntigravityClient | undefined
const originalBinary = process.env.FOURTH_SPARK_AGY_BIN
const originalMode = process.env.FAKE_ACP_MODE

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "antigravity-p1-test-"))
  const server = join(dir, "fake-acp.ts")
  const wrapper = join(dir, "fake-agy")
  writeFileSync(server, FAKE_SERVER)
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${server}"\n`)
  chmodSync(wrapper, 0o755)
  process.env.FOURTH_SPARK_AGY_BIN = wrapper
  process.env.FAKE_ACP_MODE = "normal"
})

afterEach(() => {
  client?.killAllSync()
  client = undefined
  rmSync(dir, { recursive: true, force: true })
  if (originalBinary === undefined) delete process.env.FOURTH_SPARK_AGY_BIN
  else process.env.FOURTH_SPARK_AGY_BIN = originalBinary
  if (originalMode === undefined) delete process.env.FAKE_ACP_MODE
  else process.env.FAKE_ACP_MODE = originalMode
})

async function waitIdle(target: AntigravityClient, sessionId: string): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < 5_000) {
    if ((await target.getSessionStatus())[sessionId]?.type === "idle") return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error("waitIdle timeout")
}

describe("Phase 1: FIX-01/02/03 persistence, metadata & restore protection", () => {
  test("FIX-01: toSession includes directory, time, and model without zeroing tokens", async () => {
    client = new AntigravityClient(dir)
    const created = await client.createSession({ title: "meta", cwd: dir })
    expect(created.directory).toBe(dir)
    expect(created.time).toEqual({
      created: expect.any(Number),
      updated: expect.any(Number),
    })
    expect(created.model).toEqual({
      providerID: "antigravity",
      modelID: "gemini-4-neon",
      variant: "high",
      mode: "default",
    })

    const listed = await client.listSessions()
    const { updateSet } = buildSessionUpsert(listed[0] as unknown as Record<string, unknown>)
    expect(updateSet.directory).toBe(dir)
    expect(updateSet.timeUpdated).toBe(created.time?.updated)
    expect("tokensInput" in updateSet).toBe(false)
    expect("cost" in updateSet).toBe(false)
  })

  test("FIX-02: server persists events independently without any browser SSE subscribers and recovers from sink error", async () => {
    const persisted: Array<{ sessionId: string; eventType: string; raw: string }> = []
    let failOnce = true
    client = new AntigravityClient(dir, {
      onSseBlock: async (sessionId, eventType, raw) => {
        // Artificial delay on first event to verify strict sequential ordering
        if (persisted.length === 0) await new Promise((resolve) => setTimeout(resolve, 25))
        if (failOnce && eventType === "message.part.updated") {
          failOnce = false
          throw new Error("transient db error")
        }
        persisted.push({ sessionId, eventType, raw })
      },
    })
    expect(client.selfPersistsEvents).toBe(true)

    const session = await client.createSession({ title: "headless-persist", cwd: dir })
    await client.prompt(session.id, "persist me")
    await waitIdle(client, session.id)
    await client.flushPersistence(session.id)

    const eventTypes = persisted.map((item) => item.eventType)
    expect(eventTypes).toContain("message.updated")
    expect(eventTypes).toContain("message.part.updated")
    expect(eventTypes).toContain("session.updated")
    // Verify message.part.delta is not sent to DB sink
    expect(eventTypes).not.toContain("message.part.delta")

    // Reconnecting an SSE stream does NOT replay historical deltas or cause extra sink writes
    const countBeforeSse = persisted.length
    const abortController = new AbortController()
    const streamRes = await client.eventStream(abortController.signal)
    const reader = streamRes.body!.getReader()
    const race = await Promise.race([
      reader.read().then(() => "got-chunk"),
      new Promise<string>((resolve) => setTimeout(() => resolve("no-replay"), 80)),
    ])
    abortController.abort()
    expect(race).toBe("no-replay")
    expect(persisted.length).toBe(countBeforeSse)
  })

  test("FIX-03: session/load failure + empty session/resume preserves persisted history and avoids turnIndex collision", async () => {
    process.env.FAKE_ACP_MODE = "resume-empty"
    const sessionId = "11111111-2222-3333-4444-555555555555"
    const short = sessionId.slice(0, 8)
    const persistedHistory: Message[] = [
      { id: `antigravity-user-${short}-1`, role: "user", parts: [{ id: "p-u1", type: "text", content: "old q1" }] },
      {
        id: `antigravity-assistant-${short}-1`,
        role: "assistant",
        parts: [{ id: "p-a1", type: "text", content: "old a1" }],
      },
    ]

    client = new AntigravityClient(dir, {
      loadMessages: async () => persistedHistory,
    })

    await client.loadSession(sessionId, { runtimeSessionId: "ext-1", cwd: dir })
    const afterResume = await client.getMessages(sessionId)
    expect(afterResume.map((m) => m.id)).toEqual([`antigravity-user-${short}-1`, `antigravity-assistant-${short}-1`])

    // Sending a new prompt MUST use turn 2, never colliding with turn 1
    await client.prompt(sessionId, "follow up")
    await waitIdle(client, sessionId)
    const afterPrompt = await client.getMessages(sessionId)
    expect(afterPrompt.map((m) => m.id)).toEqual([
      `antigravity-user-${short}-1`,
      `antigravity-assistant-${short}-1`,
      `antigravity-user-${short}-2`,
      `antigravity-assistant-${short}-2`,
    ])
    expect(afterPrompt[0].parts?.[0]?.content).toBe("old q1")
    expect(afterPrompt[2].parts?.[0]?.content).toBe("follow up")
  })

  test("FIX-03: mid-replay failure discards partial replay and does not overwrite persisted history or DB", async () => {
    process.env.FAKE_ACP_MODE = "partial-replay-fail"
    const sessionId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
    const short = sessionId.slice(0, 8)
    const persistedHistory: Message[] = [
      {
        id: `antigravity-user-${short}-1`,
        role: "user",
        parts: [{ id: "p-u1", type: "text", content: "safe history" }],
      },
    ]
    const sinkCalls: string[] = []
    client = new AntigravityClient(dir, {
      loadMessages: async () => persistedHistory,
      onSseBlock: (_sid, eventType, raw) => {
        sinkCalls.push(`${eventType}:${raw}`)
      },
    })

    await expect(client.loadSession(sessionId, { runtimeSessionId: "ext-1", cwd: dir })).rejects.toMatchObject({
      status: 409,
    })
    await client.flushPersistence()
    // Partial corrupt chunk must never leak to DB sink
    expect(sinkCalls.some((entry) => entry.includes("CORRUPT_PARTIAL"))).toBe(false)
    // Persisted history remains completely intact
    const msgs = await client.getMessages(sessionId)
    expect(msgs).toHaveLength(1)
    expect(msgs[0].parts?.[0]?.content).toBe("safe history")
  })

  test("FIX-03: chunked user_message_chunk replay merges cleanly and survives consecutive process restarts", async () => {
    process.env.FAKE_ACP_MODE = "chunked-user-replay"
    const sessionId = "99999999-8888-7777-6666-555555555555"
    const short = sessionId.slice(0, 8)
    let storedMessages: Message[] = []

    const makeClient = () =>
      new AntigravityClient(dir, {
        loadMessages: async () => storedMessages,
      })

    // First cold load (replays chunked user message)
    client = makeClient()
    await client.loadSession(sessionId, { runtimeSessionId: "ext-1", cwd: dir })
    storedMessages = await client.getMessages(sessionId)
    expect(storedMessages).toHaveLength(2)
    expect(storedMessages[0].parts?.[0]?.content).toBe("Hello chunked world")

    // Continue with turn 2
    await client.prompt(sessionId, "turn two")
    await waitIdle(client, sessionId)
    storedMessages = await client.getMessages(sessionId)
    expect(storedMessages.map((m) => m.id)).toEqual([
      `antigravity-user-${short}-1`,
      `antigravity-assistant-${short}-1`,
      `antigravity-user-${short}-2`,
      `antigravity-assistant-${short}-2`,
    ])

    // Simulate process restart #1
    client.killAllSync()
    process.env.FAKE_ACP_MODE = "normal"
    client = makeClient()
    await client.loadSession(sessionId, { runtimeSessionId: "ext-1", cwd: dir })
    await client.prompt(sessionId, "turn three")
    await waitIdle(client, sessionId)
    storedMessages = await client.getMessages(sessionId)
    expect(storedMessages.map((m) => m.id)).toEqual([
      `antigravity-user-${short}-1`,
      `antigravity-assistant-${short}-1`,
      `antigravity-user-${short}-2`,
      `antigravity-assistant-${short}-2`,
      `antigravity-user-${short}-3`,
      `antigravity-assistant-${short}-3`,
    ])

    // Simulate process restart #2 with empty resume
    client.killAllSync()
    process.env.FAKE_ACP_MODE = "resume-empty"
    client = makeClient()
    await client.loadSession(sessionId, { runtimeSessionId: "ext-1", cwd: dir })
    await client.prompt(sessionId, "turn four")
    await waitIdle(client, sessionId)
    storedMessages = await client.getMessages(sessionId)
    expect(storedMessages.map((m) => m.id)).toEqual([
      `antigravity-user-${short}-1`,
      `antigravity-assistant-${short}-1`,
      `antigravity-user-${short}-2`,
      `antigravity-assistant-${short}-2`,
      `antigravity-user-${short}-3`,
      `antigravity-assistant-${short}-3`,
      `antigravity-user-${short}-4`,
      `antigravity-assistant-${short}-4`,
    ])
  })
})
