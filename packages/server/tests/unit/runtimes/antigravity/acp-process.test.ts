import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AcpProcess } from "../../../../src/runtimes/antigravity/acp-process"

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
})
