import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AntigravityClient } from "../../../../src/runtimes/antigravity/client"

const FAKE_SERVER = String.raw`
import { appendFileSync, writeFileSync } from "node:fs"
const mode = process.env.FAKE_ACP_MODE ?? "normal"
const spawnLog = process.env.FAKE_SPAWN_LOG
const childPidFile = process.env.FAKE_CHILD_PID_FILE
if (spawnLog) appendFileSync(spawnLog, "spawn:" + process.pid + "\n")
let buffer = ""
const decoder = new TextDecoder()
let promptId
const resolvedPerms = {}
const write = (message) => process.stdout.write(JSON.stringify(message) + "\n")
const sendUpdate = (update) => write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "ext-1", update } })
const configOptions = [
  { id: "model", currentValue: "gemini-4-neon", type: "select" },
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
      write({ jsonrpc: "2.0", id: message.id, result: { sessionId: "ext-" + process.pid, configOptions } })
    } else if (message.method === "session/load") {
      if (mode === "slow-load") {
        await new Promise((r) => setTimeout(r, 150))
      }
      sendUpdate({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "loaded-user" } })
      sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "loaded-reply" } })
      write({ jsonrpc: "2.0", id: message.id, result: { sessionId: message.params.sessionId, configOptions } })
    } else if (message.method === "session/prompt") {
      promptId = message.id
      if (mode === "crash-on-prompt") {
        sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "before crash" } })
        setTimeout(() => process.exit(2), 30)
      } else if (mode === "hang-cancel-with-child") {
        const sub = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" })
        if (childPidFile) writeFileSync(childPidFile, String(sub.pid))
        sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "running child" } })
        // Intentionally ignore session/cancel to trigger force-kill timeout
      } else if (mode === "multi-permission") {
        write({
          jsonrpc: "2.0",
          id: "perm-a",
          method: "session/request_permission",
          params: {
            sessionId: "ext-1",
            toolCall: { toolCallId: "call-a", name: "read_file", title: "a.txt" },
            options: [
              { optionId: "allow-a", name: "Allow A", kind: "allow_once" },
              { optionId: "deny-a", name: "Deny A", kind: "reject_once" },
            ],
          },
        })
        write({
          jsonrpc: "2.0",
          id: "perm-b",
          method: "session/request_permission",
          params: {
            sessionId: "ext-1",
            toolCall: { toolCallId: "call-b", name: "write_file", title: "b.txt" },
            options: [
              { optionId: "allow-b", name: "Allow B", kind: "allow_once" },
              { optionId: "deny-b", name: "Deny B", kind: "reject_once" },
            ],
          },
        })
      } else if (mode === "hold-busy") {
        sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "still busy" } })
      } else {
        sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } })
        write({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } })
      }
    } else if (message.id === "perm-a" || message.id === "perm-b") {
      resolvedPerms[message.id] = message.result?.outcome?.optionId
      if (resolvedPerms["perm-a"] && resolvedPerms["perm-b"] && promptId !== undefined) {
        sendUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "a=" + resolvedPerms["perm-a"] + ",b=" + resolvedPerms["perm-b"] },
        })
        write({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } })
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
const originalSpawnLog = process.env.FAKE_SPAWN_LOG
const originalChildPidFile = process.env.FAKE_CHILD_PID_FILE

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "antigravity-p2-test-"))
  const server = join(dir, "fake-acp.ts")
  const wrapper = join(dir, "fake-agy")
  writeFileSync(server, FAKE_SERVER)
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${server}"\n`)
  chmodSync(wrapper, 0o755)
  process.env.FOURTH_SPARK_AGY_BIN = wrapper
  process.env.FAKE_ACP_MODE = "normal"
  process.env.FAKE_SPAWN_LOG = join(dir, "spawns.log")
  process.env.FAKE_CHILD_PID_FILE = join(dir, "child.pid")
})

afterEach(() => {
  client?.killAllSync()
  client = undefined
  rmSync(dir, { recursive: true, force: true })
  if (originalBinary === undefined) delete process.env.FOURTH_SPARK_AGY_BIN
  else process.env.FOURTH_SPARK_AGY_BIN = originalBinary
  if (originalMode === undefined) delete process.env.FAKE_ACP_MODE
  else process.env.FAKE_ACP_MODE = originalMode
  if (originalSpawnLog === undefined) delete process.env.FAKE_SPAWN_LOG
  else process.env.FAKE_SPAWN_LOG = originalSpawnLog
  if (originalChildPidFile === undefined) delete process.env.FAKE_CHILD_PID_FILE
  else process.env.FAKE_CHILD_PID_FILE = originalChildPidFile
})

async function waitFor<T>(fn: () => Promise<T | undefined> | T | undefined, timeoutMs = 5_000): Promise<T> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const value = await fn()
    if (value !== undefined) return value
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error("waitFor timeout")
}

function readSseEvents(res: Response, collected: Array<{ event: string; data: Record<string, unknown> }>) {
  const reader = res.body?.getReader()
  if (!reader) return
  const decoder = new TextDecoder()
  let buf = ""
  void (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buf += decoder.decode(value, { stream: true })
        let idx = buf.indexOf("\n\n")
        while (idx >= 0) {
          const block = buf.slice(0, idx)
          buf = buf.slice(idx + 2)
          const event = /^event: (.+)$/m.exec(block)?.[1] ?? ""
          const raw = /^data: (.+)$/m.exec(block)?.[1] ?? "{}"
          collected.push({ event, data: JSON.parse(raw) as Record<string, unknown> })
          idx = buf.indexOf("\n\n")
        }
      }
    } catch {}
  })()
}

describe("Phase 2: FIX-05/06/07 lifecycle, cancel, crash & exact permissions", () => {
  test("FIX-05: concurrent loadSession deduplicates into a single ACP process spawn", async () => {
    process.env.FAKE_ACP_MODE = "slow-load"
    client = new AntigravityClient(dir)
    const [a, b, c] = await Promise.all([
      client.loadSession("ses-dedup", { runtimeSessionId: "ext-dedup", cwd: dir }),
      client.loadSession("ses-dedup", { runtimeSessionId: "ext-dedup", cwd: dir }),
      client.loadSession("ses-dedup", { runtimeSessionId: "ext-dedup", cwd: dir }),
    ])
    expect(a.id).toBe("ses-dedup")
    expect(b.id).toBe("ses-dedup")
    expect(c.id).toBe("ses-dedup")
    expect(client.liveProcessCount).toBe(1)
    const spawns = readFileSync(process.env.FAKE_SPAWN_LOG!, "utf-8").trim().split("\n")
    expect(spawns).toHaveLength(1)
  })

  test("FIX-05: process cap evicts oldest idle process and idle reaper protects busy/permission/persisting sessions", async () => {
    let releasePersist: (() => void) | undefined
    const blockPersist = new Promise<void>((resolve) => {
      releasePersist = resolve
    })
    let shouldHoldPersist = false

    client = new AntigravityClient(dir, {
      maxLiveProcesses: 2,
      idleTtlMs: 80,
      onSseBlock: async () => {
        if (shouldHoldPersist) await blockPersist
      },
    })

    // Create 2 idle sessions
    const s1 = await client.createSession({ title: "s1", cwd: dir })
    const s2 = await client.createSession({ title: "s2", cwd: dir })
    expect(client.liveProcessCount).toBe(2)

    // Creating a 3rd session evicts oldest idle process (s1) to stay within maxLiveProcesses=2
    const s3 = await client.createSession({ title: "s3", cwd: dir })
    expect(client.liveProcessCount).toBe(2)
    expect(client.hasLoadedSession(s1.id)).toBe(false)
    expect(client.hasLoadedSession(s2.id)).toBe(true)
    expect(client.hasLoadedSession(s3.id)).toBe(true)

    // Hold persistence on s3 so it cannot be reaped while persist is pending
    shouldHoldPersist = true
    await client.prompt(s3.id, "persist hold")
    await waitFor(async () => ((await client!.getSessionStatus())[s3.id]?.type === "idle" ? true : undefined))

    // Wait past idleTtlMs: s2 is idle & evictable, s3 has unfinished persistence and MUST NOT be reaped
    const reaped = await client.reapIdleSessions(Date.now() + 200)
    expect(reaped).toContain(s2.id)
    expect(reaped).not.toContain(s3.id)
    expect(client.hasLoadedSession(s3.id)).toBe(true)

    // Once persistence finishes, s3 becomes evictable and transparently restores on next prompt
    shouldHoldPersist = false
    releasePersist?.()
    await client.flushPersistence(s3.id)
    const reapedAfter = await client.reapIdleSessions(Date.now() + 500)
    expect(reapedAfter).toContain(s3.id)
    expect(client.liveProcessCount).toBe(0)

    await client.prompt(s3.id, "after reap")
    await waitFor(async () => ((await client!.getSessionStatus())[s3.id]?.type === "idle" ? true : undefined))
    expect(client.liveProcessCount).toBe(1)
  })

  test("FIX-05: idle reaper refuses to evict sessions with pending permissions", async () => {
    process.env.FAKE_ACP_MODE = "multi-permission"
    client = new AntigravityClient(dir, { idleTtlMs: 50 })
    const s = await client.createSession({ title: "perm-protect", cwd: dir })
    await client.prompt(s.id, "ask")
    await waitFor(async () => ((await client!.listQuestions()).length === 2 ? true : undefined))

    const reaped = await client.reapIdleSessions(Date.now() + 10_000)
    expect(reaped).toEqual([])
    expect(client.liveProcessCount).toBe(1)
  })

  test("FIX-06: process crash emits exactly one session.error and preserves error status without retrying prompt", async () => {
    process.env.FAKE_ACP_MODE = "crash-on-prompt"
    client = new AntigravityClient(dir)
    const events: Array<{ event: string; data: Record<string, unknown> }> = []
    const ac = new AbortController()
    readSseEvents(await client.eventStream(ac.signal), events)

    const s = await client.createSession({ title: "crash", cwd: dir })
    await client.prompt(s.id, "trigger crash")

    await waitFor(async () => ((await client!.getSessionStatus())[s.id]?.type === "error" ? true : undefined))
    await new Promise((r) => setTimeout(r, 120))
    ac.abort()

    const errorEvents = events.filter((e) => e.event === "session.error")
    expect(errorEvents).toHaveLength(1)
    const status = (await client.getSessionStatus())[s.id]
    expect(status?.type).toBe("error")
    expect(status?.outcome).toBe("failed")
    expect(status?.reason).toContain("exited")
    // Verify no automatic respawn / prompt retry happened
    expect(client.liveProcessCount).toBe(0)
  })

  test("FIX-06: cancel timeout force-kills entire POSIX process group and reports interrupted outcome", async () => {
    process.env.FAKE_ACP_MODE = "hang-cancel-with-child"
    client = new AntigravityClient(dir)
    const events: Array<{ event: string; data: Record<string, unknown> }> = []
    const ac = new AbortController()
    readSseEvents(await client.eventStream(ac.signal), events)

    const s = await client.createSession({ title: "hang-cancel", cwd: dir })
    await client.prompt(s.id, "spawn child")

    const childPid = await waitFor(() => {
      try {
        const raw = readFileSync(process.env.FAKE_CHILD_PID_FILE!, "utf-8").trim()
        const parsed = Number(raw)
        return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
      } catch {
        return undefined
      }
    })

    await client.abort(s.id)
    const idleEvent = await waitFor(() => events.find((e) => e.event === "session.idle"), 5_000)
    ac.abort()

    expect((idleEvent.data.properties as Record<string, unknown>).outcome).toBe("interrupted")
    const status = (await client.getSessionStatus())[s.id]
    expect(status?.type).toBe("idle")
    expect(status?.outcome).toBe("interrupted")

    // Verify grandchild sleep process was killed along with the ACP process group
    await new Promise((r) => setTimeout(r, 100))
    let childAlive = true
    try {
      process.kill(childPid, 0)
    } catch {
      childAlive = false
    }
    expect(childAlive).toBe(false)
  })

  test("FIX-07: concurrent permission requests resolve independently by exact requestId and reject duplicates/late replies", async () => {
    process.env.FAKE_ACP_MODE = "multi-permission"
    client = new AntigravityClient(dir)
    const s = await client.createSession({ title: "multi-perm", cwd: dir })
    await client.prompt(s.id, "two perms")

    const pending = await waitFor(async () => {
      const list = await client!.listQuestions()
      return list.length === 2 ? list : undefined
    })

    const permA = pending.find((q) => q.requestId === "perm-a")
    const permB = pending.find((q) => q.requestId === "perm-b")
    expect(permA).toBeDefined()
    expect(permB).toBeDefined()

    // Answer second request (perm-b) first — must NOT resolve perm-a!
    await client.replyQuestion(permB!.id, [["Deny B"]])
    const remaining = await client.listQuestions()
    expect(remaining).toHaveLength(1)
    expect(remaining[0].requestId).toBe("perm-a")

    // Duplicate reply to perm-b rejects with 409 and leaves perm-a untouched
    await expect(client.replyQuestion(permB!.id, [["Allow B"]])).rejects.toMatchObject({ status: 409 })
    expect((await client.listQuestions())[0].requestId).toBe("perm-a")

    // Now answer perm-a
    await client.replyQuestion(permA!.id, [["Allow A"]])
    await waitFor(async () => ((await client!.getSessionStatus())[s.id]?.type === "idle" ? true : undefined))

    const msgs = await client.getMessages(s.id)
    const textParts = msgs.flatMap((m) => m.parts ?? []).filter((p) => p.type === "text")
    expect(textParts.some((p) => p.content === "a=allow-a,b=deny-b")).toBe(true)

    // Late reply after completion rejects with 409
    await expect(client.rejectQuestion(permA!.id)).rejects.toMatchObject({ status: 409 })
  })
})
