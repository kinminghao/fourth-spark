import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { RuntimeError } from "../../../../src/core/runtime-types"
import { AntigravityClient } from "../../../../src/runtimes/antigravity/client"

const FAKE_SERVER = String.raw`
const mode = process.env.FAKE_ACP_MODE ?? "normal"
let buffer = ""
const decoder = new TextDecoder()
let promptId
let cancelTimer
const write = (message) => process.stdout.write(JSON.stringify(message) + "\n")
const sendText = (text) => write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "external-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } })
const sendPermission = () => write({ jsonrpc: "2.0", id: "perm-1", method: "session/request_permission", params: { sessionId: "external-1", toolCall: { toolCallId: "call-1", name: "run_command", title: "pwd" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] } })
const configOptions = (model) => [
  { id: "model", currentValue: model ?? "gemini-4-neon", type: "select" },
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
      write({ jsonrpc: "2.0", id: message.id, result: { sessionId: "external-1", models: { currentModelId: "gemini-4-neon-high" }, modes: { currentModeId: "default" }, configOptions: configOptions() } })
    } else if (message.method === "session/set_config_option") {
      write({ jsonrpc: "2.0", id: message.id, result: { configOptions: configOptions(message.params.value) } })
    } else if (message.method === "session/load") {
      if (mode === "no-load" || mode === "resume") {
        write({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "method not found" } })
      } else {
        sendText("loaded")
        write({ jsonrpc: "2.0", id: message.id, result: { sessionId: "external-1", models: { currentModelId: "gemini-4-neon-high" }, modes: { currentModeId: "default" }, configOptions: configOptions() } })
      }
    } else if (message.method === "session/resume") {
      if (mode === "resume") {
        sendText("resumed")
        write({ jsonrpc: "2.0", id: message.id, result: { sessionId: "external-1", models: { currentModelId: "gemini-4-neon-high" }, modes: { currentModeId: "default" }, configOptions: configOptions() } })
      } else {
        write({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "method not found" } })
      }
    } else if (message.method === "session/prompt") {
      promptId = message.id
      if (mode === "permission") {
        sendPermission()
      } else if (mode === "permission-end") {
        sendPermission()
        setTimeout(() => {
          if (promptId === undefined) return
          write({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } })
          promptId = undefined
        }, 30)
      } else if (mode === "permission-error") {
        sendPermission()
        setTimeout(() => {
          if (promptId === undefined) return
          write({ jsonrpc: "2.0", id: promptId, error: { code: -32000, message: "prompt failed while waiting for permission" } })
          promptId = undefined
        }, 30)
      } else if (mode === "cancel") {
        sendText("working")
        cancelTimer = setTimeout(() => {
          if (promptId !== undefined) {
            write({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } })
            promptId = undefined
          }
        }, 5000)
      } else {
        sendText("ok")
        write({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } })
      }
    } else if (message.id === "perm-1") {
      const optionId = message.result?.outcome?.optionId
      sendText(optionId === "allow" ? "allowed" : "denied")
      if (promptId !== undefined) {
        write({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } })
        promptId = undefined
      }
    } else if (message.method === "session/cancel") {
      if (cancelTimer) clearTimeout(cancelTimer)
      if (promptId !== undefined) {
        write({ jsonrpc: "2.0", id: promptId, result: { stopReason: "cancelled" } })
        promptId = undefined
      }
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
const originalTimeout = process.env.FOURTH_SPARK_AGY_PERMISSION_TIMEOUT_MS

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "antigravity-client-test-"))
  const server = join(dir, "fake-acp.ts")
  const wrapper = join(dir, "fake-agy")
  writeFileSync(server, FAKE_SERVER)
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${server}"\n`)
  chmodSync(wrapper, 0o755)
  process.env.FOURTH_SPARK_AGY_BIN = wrapper
  process.env.FAKE_ACP_MODE = "normal"
  delete process.env.FOURTH_SPARK_AGY_PERMISSION_TIMEOUT_MS
})

afterEach(() => {
  client?.killAllSync()
  client = undefined
  rmSync(dir, { recursive: true, force: true })
  if (originalBinary === undefined) delete process.env.FOURTH_SPARK_AGY_BIN
  else process.env.FOURTH_SPARK_AGY_BIN = originalBinary
  if (originalMode === undefined) delete process.env.FAKE_ACP_MODE
  else process.env.FAKE_ACP_MODE = originalMode
  if (originalTimeout === undefined) delete process.env.FOURTH_SPARK_AGY_PERMISSION_TIMEOUT_MS
  else process.env.FOURTH_SPARK_AGY_PERMISSION_TIMEOUT_MS = originalTimeout
})

async function waitFor<T>(fn: () => Promise<T | undefined>, timeoutMs = 5_000): Promise<T> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const value = await fn()
    if (value !== undefined) return value
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error("waitFor timeout")
}

async function waitIdle(target: AntigravityClient, sessionId: string): Promise<void> {
  await waitFor(async () => {
    const statuses = await target.getSessionStatus()
    return statuses[sessionId]?.type === "idle" ? true : undefined
  })
}

function allParts(messages: Awaited<ReturnType<AntigravityClient["getMessages"]>>) {
  return messages.flatMap((message) => message.parts ?? [])
}

describe("AntigravityClient permission and cancel", () => {
  test("permission allow resolves the ACP request and completes the question part", async () => {
    process.env.FAKE_ACP_MODE = "permission"
    client = new AntigravityClient(dir)
    const session = await client.createSession({ title: "permission" })
    await client.prompt(session.id, "run pwd")

    const questions = await waitFor(async () => {
      const pending = await client?.listQuestions()
      return pending && pending.length > 0 ? pending : undefined
    })
    expect(questions[0]).toMatchObject({ kind: "permission", sessionID: session.id })
    expect(questions[0].questions[0].options.map((option) => option.label)).toEqual([
      "Allow",
      "允许并加入 settings.json",
      "Deny",
    ])

    await client.replyQuestion(questions[0].id, [["Allow"]])
    await waitIdle(client, session.id)

    const parts = allParts(await client.getMessages(session.id))
    expect(parts.some((part) => part.content === "allowed")).toBe(true)
    const question = parts.find((part) => part.toolName === "question")
    expect(question?.state?.status).toBe("completed")
    expect(question?.state?.resolution).toBe("user")
    expect(question?.output).toEqual({ outcome: { outcome: "selected", optionId: "allow" } })
  })

  test("prompt completion keeps a pending permission answerable", async () => {
    process.env.FAKE_ACP_MODE = "permission-end"
    client = new AntigravityClient(dir)
    const session = await client.createSession({ title: "pending" })
    await client.prompt(session.id, "run pwd")
    await waitIdle(client, session.id)

    const pending = await client.listQuestions()
    expect(pending).toHaveLength(1)
    const question = allParts(await client.getMessages(session.id)).find((part) => part.toolName === "question")
    expect(question?.state?.status).toBe("pending")

    await expect(client.prompt(session.id, "another turn")).rejects.toMatchObject({ status: 409 })

    await client.replyQuestion(pending[0].id, [["Allow"]])
    const resolved = await waitFor(async () => {
      const part = allParts(await client!.getMessages(session.id)).find((item) => item.toolName === "question")
      return part?.state?.status === "completed" ? part : undefined
    })
    expect(resolved.state?.resolution).toBe("user")
    expect(resolved.output).toEqual({ outcome: { outcome: "selected", optionId: "allow" } })
  })

  test("prompt failure keeps a pending permission answerable", async () => {
    process.env.FAKE_ACP_MODE = "permission-error"
    client = new AntigravityClient(dir)
    const session = await client.createSession({ title: "failed" })
    await client.prompt(session.id, "run pwd")
    await waitFor(async () => {
      const statuses = await client?.getSessionStatus()
      return statuses?.[session.id]?.type === "error" ? true : undefined
    })

    const pending = await client.listQuestions()
    expect(pending).toHaveLength(1)
    const question = allParts(await client.getMessages(session.id)).find((part) => part.toolName === "question")
    expect(question?.state?.status).toBe("pending")

    await client.rejectQuestion(pending[0].id)
    const resolved = await waitFor(async () => {
      const part = allParts(await client!.getMessages(session.id)).find((item) => item.toolName === "question")
      return part?.state?.status === "completed" ? part : undefined
    })
    expect(resolved.state?.resolution).toBe("user")
    expect(resolved.output).toEqual({ outcome: { outcome: "selected", optionId: "deny" } })
  })

  test("reject selects the deny option", async () => {
    process.env.FAKE_ACP_MODE = "permission"
    client = new AntigravityClient(dir)
    const session = await client.createSession({ title: "deny" })
    await client.prompt(session.id, "run pwd")
    const questions = await waitFor(async () => {
      const pending = await client?.listQuestions()
      return pending && pending.length > 0 ? pending : undefined
    })

    await client.rejectQuestion(questions[0].id)
    await waitIdle(client, session.id)

    const parts = allParts(await client.getMessages(session.id))
    expect(parts.some((part) => part.content === "denied")).toBe(true)
    const question = parts.find((part) => part.toolName === "question")
    expect(question?.state?.resolution).toBe("user")
    expect(question?.output).toEqual({ outcome: { outcome: "selected", optionId: "deny" } })
  })

  test("permission timeout denies without a user reply", async () => {
    process.env.FAKE_ACP_MODE = "permission"
    process.env.FOURTH_SPARK_AGY_PERMISSION_TIMEOUT_MS = "150"
    client = new AntigravityClient(dir)
    const session = await client.createSession({ title: "timeout" })
    await client.prompt(session.id, "run pwd")
    await waitIdle(client, session.id)

    const parts = allParts(await client.getMessages(session.id))
    expect(parts.some((part) => part.content === "denied")).toBe(true)
    const question = parts.find((part) => part.toolName === "question")
    expect(question?.state?.status).toBe("completed")
    expect(question?.state?.resolution).toBe("timeout")
    expect(question?.output).toEqual({ outcome: { outcome: "selected", optionId: "deny" } })
  })

  test("abort sends a cancel notification and leaves the process alive", async () => {
    process.env.FAKE_ACP_MODE = "cancel"
    client = new AntigravityClient(dir)
    const session = await client.createSession({ title: "cancel" })
    await client.prompt(session.id, "count")
    await waitFor(async () => {
      const parts = allParts(await client!.getMessages(session.id))
      return parts.some((part) => part.content === "working") ? true : undefined
    })

    await client.abort(session.id)
    await waitIdle(client, session.id)
    expect((await client.getSessionStatus())[session.id]?.type).toBe("idle")
    await client.deleteSession(session.id)
  })

  test("setConfigOption updates the session catalog and is rejected while busy", async () => {
    process.env.FAKE_ACP_MODE = "cancel"
    client = new AntigravityClient(dir)
    const session = await client.createSession({ title: "config" })
    const before = await client.getSessionConfig(session.id)
    expect(before.configOptions).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "model", currentValue: "gemini-4-neon" })]),
    )

    const result = await client.setConfigOption(session.id, "model", "gemini-3.8-flash")
    expect(result).toMatchObject({ configOptions: expect.any(Array) })
    const after = await client.getSessionConfig(session.id)
    expect(after.configOptions).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "model", currentValue: "gemini-3.8-flash" })]),
    )

    await client.prompt(session.id, "count")
    await waitFor(async () => {
      const parts = allParts(await client!.getMessages(session.id))
      return parts.some((part) => part.content === "working") ? true : undefined
    })
    let error: unknown
    try {
      await client.setConfigOption(session.id, "model", "gemini-4-neon")
    } catch (err) {
      error = err
    }
    expect(error).toBeInstanceOf(RuntimeError)
    expect((error as RuntimeError).status).toBe(409)
    await client.abort(session.id)
  })

  test("loadSession restores history, config, and can prompt again", async () => {
    process.env.FAKE_ACP_MODE = "load"
    client = new AntigravityClient(dir)
    const session = await client.loadSession("internal-load", {
      runtimeSessionId: "external-1",
      cwd: dir,
    })
    expect(session.runtimeSessionId).toBe("external-1")

    const parts = allParts(await client.getMessages("internal-load"))
    expect(parts.some((part) => part.content === "loaded")).toBe(true)
    const config = await client.getSessionConfig("internal-load")
    expect(config.configOptions).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "model", currentValue: "gemini-4-neon" })]),
    )

    await client.prompt("internal-load", "again")
    await waitIdle(client, "internal-load")
    const after = allParts(await client.getMessages("internal-load"))
    expect(after.some((part) => part.content === "ok")).toBe(true)
  })

  test("loadSession falls back to session/resume", async () => {
    process.env.FAKE_ACP_MODE = "resume"
    client = new AntigravityClient(dir)
    const session = await client.loadSession("internal-resume", {
      runtimeSessionId: "external-1",
      cwd: dir,
    })
    expect(session.runtimeSessionId).toBe("external-1")
    const parts = allParts(await client.getMessages("internal-resume"))
    expect(parts.some((part) => part.content === "resumed")).toBe(true)
  })

  test("loadSession rejects with 409 when load and resume both fail", async () => {
    process.env.FAKE_ACP_MODE = "no-load"
    client = new AntigravityClient(dir)
    let error: unknown
    try {
      await client.loadSession("internal-missing", { runtimeSessionId: "external-1", cwd: dir })
    } catch (err) {
      error = err
    }
    expect(error).toBeInstanceOf(RuntimeError)
    expect((error as RuntimeError).status).toBe(409)
  })

  test("deleteSession is idempotent", async () => {
    client = new AntigravityClient(dir)
    const session = await client.createSession({ title: "close" })
    await client.deleteSession(session.id)
    await client.deleteSession(session.id)
  })
})
