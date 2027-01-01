import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AcpError, AcpProcess } from "../../../../src/runtimes/antigravity/acp-process"

const FAKE_SERVER = String.raw`
let buffer = ""
const decoder = new TextDecoder()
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
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1 } }) + "\n")
    } else if (message.method === "session/new") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { sessionId: "external-1" } }) + "\n")
    } else if (message.method === "session/prompt") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "external-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } } } }) + "\n")
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } }) + "\n")
    }
  }
}
`

const FAKE_PERMISSION_SERVER = String.raw`
let buffer = ""
const decoder = new TextDecoder()
let promptId
const write = (message) => process.stdout.write(JSON.stringify(message) + "\n")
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
      write({ jsonrpc: "2.0", id: message.id, result: { sessionId: "external-1" } })
    } else if (message.method === "session/prompt") {
      promptId = message.id
      write({ jsonrpc: "2.0", id: "perm-1", method: "session/request_permission", params: { sessionId: "external-1", options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }] } })
    } else if (message.id === "perm-1" && message.result?.outcome?.outcome === "cancelled" && promptId !== undefined) {
      write({ jsonrpc: "2.0", id: promptId, result: { stopReason: "cancelled" } })
    }
  }
}
`

let dir: string | undefined

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = undefined
})

describe("AcpProcess", () => {
  test("frames JSON-RPC over stdio and dispatches notifications", async () => {
    dir = mkdtempSync(join(tmpdir(), "acp-process-test-"))
    const script = join(dir, "fake-acp.ts")
    writeFileSync(script, FAKE_SERVER)

    const notifications: Array<{ method: string; params: unknown }> = []
    const proc = new AcpProcess({
      cwd: dir,
      binary: process.execPath,
      args: [script],
      onNotification: (method, params) => notifications.push({ method, params }),
    })

    await proc.start()
    const init = await proc.request<{ protocolVersion: number }>("initialize", { protocolVersion: 1 })
    expect(init.protocolVersion).toBe(1)

    const session = await proc.request<{ sessionId: string }>("session/new", {
      cwd: dir,
      mcpServers: [],
    })
    expect(session.sessionId).toBe("external-1")

    const result = await proc.request<{ stopReason: string }>("session/prompt", {
      sessionId: "external-1",
      prompt: [{ type: "text", text: "hi" }],
    })
    expect(result.stopReason).toBe("end_turn")
    expect(notifications).toHaveLength(1)
    expect(notifications[0].method).toBe("session/update")

    proc.kill()
  })

  test("responds to server requests with string ids", async () => {
    dir = mkdtempSync(join(tmpdir(), "acp-process-test-"))
    const script = join(dir, "fake-acp-permission.ts")
    writeFileSync(script, FAKE_PERMISSION_SERVER)

    const requests: Array<{ method: string; params: unknown }> = []
    const proc = new AcpProcess({
      cwd: dir,
      binary: process.execPath,
      args: [script],
      onRequest: (method, params) => {
        requests.push({ method, params })
        return { outcome: { outcome: "cancelled" } }
      },
    })

    await proc.start()
    await proc.request("initialize", { protocolVersion: 1 })
    await proc.request("session/new", { cwd: dir, mcpServers: [] })

    const result = await proc.request<{ stopReason: string }>(
      "session/prompt",
      { sessionId: "external-1", prompt: [{ type: "text", text: "hi" }] },
      5_000,
    )
    expect(result.stopReason).toBe("cancelled")
    expect(requests).toHaveLength(1)
    expect(requests[0].method).toBe("session/request_permission")

    proc.kill()
  })

  test("timeout rejects with AcpError(-32001) including timeoutMs and stderrTail", async () => {
    dir = mkdtempSync(join(tmpdir(), "acp-process-timeout-"))
    const script = join(dir, "fake-acp-hang.ts")
    writeFileSync(
      script,
      `
const decoder = new TextDecoder()
let buffer = ""
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true })
  let boundary = buffer.indexOf("\\n")
  while (boundary >= 0) {
    const line = buffer.slice(0, boundary)
    buffer = buffer.slice(boundary + 1)
    boundary = buffer.indexOf("\\n")
    if (!line.trim()) continue
    const msg = JSON.parse(line)
    if (msg.method === "session/new") {
      process.stderr.write("dial tcp 100.127.174.242:443: i/o timeout\\n")
    }
  }
}
`,
    )

    const proc = new AcpProcess({
      cwd: dir,
      binary: process.execPath,
      args: [script],
    })

    await proc.start()
    try {
      let caught: unknown
      try {
        await proc.request("session/new", { cwd: dir, mcpServers: [] }, 180)
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(AcpError)
      const acpErr = caught as AcpError
      expect(acpErr.code).toBe(-32001)
      expect(acpErr.message).toContain("180ms")
      expect(acpErr.message).toContain("session/new")
      expect(acpErr.message).toContain("dial tcp 100.127.174.242:443: i/o timeout")
      expect(acpErr.data).toMatchObject({
        method: "session/new",
        timeoutMs: 180,
        stderrTail: expect.stringContaining("dial tcp 100.127.174.242:443: i/o timeout"),
      })
    } finally {
      proc.kill()
    }
  })
})
