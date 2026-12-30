import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CodexClient } from "../../../../src/runtimes/codex/client"
import { buildCodexSessionConfig, writeCodexConfigCache } from "../../../../src/runtimes/codex/config-cache"
import { mergeReplayedMessages } from "../../../../src/runtimes/codex/event-adapter"

const tempDirs: string[] = []

function createEdgeCaseCodexBinary(dir: string): { binPath: string; logPath: string } {
  const scriptPath = join(dir, "fake-codex-edge.ts")
  const binPath = join(dir, "fake-codex-edge.sh")
  const logPath = join(dir, "edge.log")

  writeFileSync(
    scriptPath,
    `
import { appendFileSync } from "node:fs"

const logPath = ${JSON.stringify(logPath)}
const log = (entry) => appendFileSync(logPath, JSON.stringify(entry) + "\\n")
log({ spawned: true, pid: process.pid })

const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n")
const pendingServerReqs = new Map()
let nextReqId = 500
let turnSeq = 0
let currentThreadId = ""

function askServer(method, params) {
  const id = nextReqId++
  write({ id, method, params })
  return new Promise((resolve) => pendingServerReqs.set(id, resolve))
}

async function runTurn(threadId, turnId, text) {
  write({ method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress" } } })

  if (text.includes("CRASH_PROCESS")) {
    setTimeout(() => process.exit(1), 40)
    return
  }

  if (text.includes("HANG_ON_INTERRUPT")) {
    // Deliberately ignore turn/interrupt to test cancelSettleMs force-kill fallback
    return
  }

  if (text.includes("AMENDMENT_APPROVAL")) {
    const res = await askServer("item/commandExecution/requestApproval", {
      threadId,
      turnId,
      itemId: "cmd-amend-1",
      command: "git status",
      cwd: process.cwd(),
      proposedExecpolicyAmendment: ["git", "status"],
      startedAtMs: Date.now(),
    })
    log({ amendmentApprovalResult: res })
    write({ method: "item/completed", params: { threadId, turnId, item: { id: "m1", type: "agentMessage", text: JSON.stringify(res) } } })
    write({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } })
    return
  }

  if (text.includes("HOLD_PERMISSION")) {
    const res = await askServer("item/commandExecution/requestApproval", {
      threadId,
      turnId,
      itemId: "cmd-hold-1",
      command: "echo ok",
      cwd: process.cwd(),
      startedAtMs: Date.now(),
    })
    log({ holdPermissionResult: res })
    write({ method: "item/completed", params: { threadId, turnId, item: { id: "m2", type: "agentMessage", text: "decision=" + res.decision } } })
    write({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } })
    return
  }

  if (text.includes("FAIL_TURN")) {
    write({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "failed", error: { message: "Upstream model failure" } } } })
    return
  }

  write({ method: "item/completed", params: { threadId, turnId, item: { id: "m-" + turnId, type: "agentMessage", text: "ok:" + text } } })
  write({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } })
}

const decoder = new TextDecoder()
let buffer = ""

for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true })
  const lines = buffer.split("\\n")
  buffer = lines.pop() ?? ""
  for (const line of lines) {
    if (!line.trim()) continue
    const msg = JSON.parse(line)
    if (msg.id !== undefined && msg.method === undefined && pendingServerReqs.has(msg.id)) {
      const resolve = pendingServerReqs.get(msg.id)
      pendingServerReqs.delete(msg.id)
      resolve(msg.result)
      continue
    }
    if (msg.method === "initialize") {
      write({ id: msg.id, result: { userAgent: "fake-codex/edge" } })
    } else if (msg.method === "model/list") {
      write({
        id: msg.id,
        result: {
          data: [
            {
              id: "gpt-5.5",
              model: "gpt-5.5",
              displayName: "GPT-5.5",
              isDefault: true,
              defaultReasoningEffort: "medium",
              supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }, { reasoningEffort: "high" }],
            },
          ],
        },
      })
    } else if (msg.method === "thread/start") {
      currentThreadId = "thr_" + Math.random().toString(36).slice(2, 10)
      write({
        id: msg.id,
        result: {
          thread: { id: currentThreadId, turns: [] },
          model: "gpt-5.5",
          modelProvider: "openai",
          cwd: msg.params?.cwd ?? process.cwd(),
          approvalPolicy: msg.params?.approvalPolicy ?? "on-request",
          approvalsReviewer: "user",
          sandbox: msg.params?.sandbox ?? "workspace-write",
          reasoningEffort: "medium",
        },
      })
    } else if (msg.method === "thread/resume") {
      if (msg.params?.threadId === "thr_missing_fail") {
        write({ id: msg.id, error: { code: -32000, message: "Thread not found" } })
        continue
      }
      currentThreadId = msg.params?.threadId
      log({ threadResume: msg.params })
      await new Promise((r) => setTimeout(r, 60))
      write({
        id: msg.id,
        result: {
          thread: { id: currentThreadId, turns: [] },
          model: msg.params?.model ?? "gpt-5.5",
          modelProvider: "openai",
          cwd: msg.params?.cwd ?? process.cwd(),
          approvalPolicy: msg.params?.approvalPolicy ?? "on-request",
          approvalsReviewer: "user",
          sandbox: msg.params?.sandbox ?? "workspace-write",
          reasoningEffort: "medium",
        },
      })
    } else if (msg.method === "turn/start") {
      turnSeq += 1
      const turnId = "turn-" + turnSeq
      const textBlock = (msg.params?.input ?? []).find((b) => b.type === "text")
      write({ id: msg.id, result: { turn: { id: turnId, status: "inProgress" } } })
      void runTurn(msg.params?.threadId ?? currentThreadId, turnId, textBlock?.text ?? "")
    } else if (msg.method === "turn/interrupt") {
      write({ id: msg.id, result: {} })
    } else if (msg.method === "thread/delete") {
      write({ id: msg.id, result: {} })
    }
  }
}
`,
  )
  writeFileSync(binPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`)
  chmodSync(binPath, 0o755)
  return { binPath, logPath }
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error("Timed out waiting for condition")
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("CodexClient calibrated parity with Antigravity", () => {
  test("P0-1: turn failure & process crash emit only session.error and keep error status", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-fail-"))
    tempDirs.push(dir)
    const { binPath } = createEdgeCaseCodexBinary(dir)
    const events: string[] = []
    const client = new CodexClient(dir, {
      binary: binPath,
      configCachePath: join(dir, "cache.json"),
      onSseBlock: (_sid, eventType) => {
        events.push(eventType)
      },
    })

    try {
      const s1 = await client.createSession({ cwd: dir })
      await client.prompt(s1.id, "FAIL_TURN")
      await waitFor(async () => (await client.getSessionStatus())[s1.id]?.type === "error")
      await client.flushPersistence(s1.id)

      expect((await client.getSessionStatus())[s1.id]).toMatchObject({
        type: "error",
        outcome: "failed",
        reason: "Upstream model failure",
      })
      expect(events.filter((e) => e === "session.error")).toHaveLength(1)
      expect(events.includes("session.idle")).toBe(false)

      // Process crash during active turn emits exactly one session.error
      const s2 = await client.createSession({ cwd: dir })
      events.length = 0
      await client.prompt(s2.id, "CRASH_PROCESS")
      await waitFor(async () => (await client.getSessionStatus())[s2.id]?.type === "error")
      await client.flushPersistence(s2.id)
      expect(events.filter((e) => e === "session.error")).toHaveLength(1)
      expect(events.includes("session.idle")).toBe(false)
    } finally {
      client.killAllSync()
    }
  })

  test("P0-2 & P1-6 & P2-9: rejects prompt & non-bypass config while pending/busy, allows busy bypass auto-approve, and returns 409 on stale reply", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-busy-"))
    tempDirs.push(dir)
    const { binPath } = createEdgeCaseCodexBinary(dir)
    const client = new CodexClient(dir, {
      binary: binPath,
      configCachePath: join(dir, "cache.json"),
    })

    try {
      const session = await client.createSession({ cwd: dir })
      await client.prompt(session.id, "HOLD_PERMISSION")
      await waitFor(async () => (await client.listQuestions()).length === 1)

      // Prompt while permission is pending -> 409
      await expect(client.prompt(session.id, "Should be blocked")).rejects.toMatchObject({ status: 409 })

      // Non-bypass config change while busy -> 409
      await expect(client.setConfigOption(session.id, "thought_level", "high")).rejects.toMatchObject({ status: 409 })

      // Switching to bypass while busy is allowed and auto-approves the pending permission
      await client.setConfigOption(session.id, "mode", "bypass")
      await waitFor(async () => (await client.getSessionStatus())[session.id]?.type === "idle")
      expect(await client.listQuestions()).toHaveLength(0)

      // Replying to a non-existent / already-resolved permission -> 409
      await expect(client.replyQuestion("codex-req:stale", [["accept"]])).rejects.toMatchObject({ status: 409 })
      await expect(client.rejectQuestion("codex-req:stale")).rejects.toMatchObject({ status: 409 })
    } finally {
      client.killAllSync()
    }
  })

  test("P2-9: surfaces proposedExecpolicyAmendment option and returns structured amendment decision", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-amend-"))
    tempDirs.push(dir)
    const { binPath, logPath } = createEdgeCaseCodexBinary(dir)
    const client = new CodexClient(dir, {
      binary: binPath,
      configCachePath: join(dir, "cache.json"),
    })

    try {
      const session = await client.createSession({ cwd: dir })
      await client.prompt(session.id, "AMENDMENT_APPROVAL")
      await waitFor(async () => (await client.listQuestions()).length === 1)
      const [pending] = await client.listQuestions()
      const optionIds = pending.questions[0].options.map((o) => o.id)
      expect(optionIds).toContain("acceptWithExecpolicyAmendment")

      await client.replyQuestion(pending.id, [["acceptWithExecpolicyAmendment"]])
      await waitFor(async () => (await client.getSessionStatus())[session.id]?.type === "idle")

      const entries = readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l))
      const resultEntry = entries.find((e) => e.amendmentApprovalResult)
      expect(resultEntry?.amendmentApprovalResult).toEqual({
        decision: {
          acceptWithExecpolicyAmendment: {
            execpolicy_amendment: ["git", "status"],
          },
        },
      })
    } finally {
      client.killAllSync()
    }
  })

  test("P0-3: discoverDefaultConfig reads disk cache first without spawning codex subprocess", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-cache-hit-"))
    tempDirs.push(dir)
    const cachePath = join(dir, "codex-config-cache.json")
    const seeded = buildCodexSessionConfig(
      [{ id: "gpt-5.5", model: "gpt-5.5", displayName: "GPT-5.5", isDefault: true, defaultReasoningEffort: "high" }],
      {},
    )
    await writeCodexConfigCache(seeded, cachePath)

    // Binary is deliberately broken; cache hit must succeed without spawning
    const client = new CodexClient(dir, {
      binary: "/nonexistent/codex-should-not-spawn",
      configCachePath: cachePath,
    })
    const cfg = await client.discoverDefaultConfig()
    expect(cfg?.configOptions.length).toBeGreaterThan(0)
  })

  test("P0-4: loadSession cleans up zombie state on failure, merges DB config, and deduplicates concurrent loads", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-restore-"))
    tempDirs.push(dir)
    const { binPath, logPath } = createEdgeCaseCodexBinary(dir)
    const client = new CodexClient(dir, {
      binary: binPath,
      configCachePath: join(dir, "cache.json"),
      loadSessionConfig: async () => ({ model: "gpt-5.5", thought_level: "high", mode: "bypass" }),
    })

    try {
      // Failed loadSession must not leave a zombie session entry
      await expect(
        client.loadSession("bad-session", { runtimeSessionId: "thr_missing_fail", cwd: dir }),
      ).rejects.toThrow()
      expect(client.hasLoadedSession("bad-session")).toBe(false)
      await expect(client.getSession("bad-session")).rejects.toMatchObject({ status: 404 })

      // Concurrent loadSession deduplicates into a single process spawn and merges DB + explicit config
      const [r1, r2] = await Promise.all([
        client.loadSession("dup-session", {
          runtimeSessionId: "thr_valid_1",
          cwd: dir,
          desiredConfig: { model: "gpt-5.5" }, // partial: mode/thought_level should still come from DB
        }),
        client.loadSession("dup-session", {
          runtimeSessionId: "thr_valid_1",
          cwd: dir,
          desiredConfig: { model: "gpt-5.5" },
        }),
      ])
      expect(r1.mode).toBe("bypass")
      expect(r1.model?.variant).toBe("high")
      expect(r2.runtimeSessionId).toBe("thr_valid_1")

      const spawnLogs = readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l))
        .filter((e) => e.spawned)
      // 1 spawn for bad-session + 1 deduplicated spawn for dup-session = 2 total
      expect(spawnLogs).toHaveLength(2)
    } finally {
      client.killAllSync()
    }
  })

  test("P1-5: abort timeout increments generation, force-kills process, and reports interrupted outcome", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-cancel-timeout-"))
    tempDirs.push(dir)
    const { binPath } = createEdgeCaseCodexBinary(dir)
    const events: Array<{ type: string; data: Record<string, unknown> }> = []
    const client = new CodexClient(dir, {
      binary: binPath,
      configCachePath: join(dir, "cache.json"),
      cancelSettleMs: 120,
      onSseBlock: (_sid, eventType, raw) => {
        events.push({ type: eventType, data: JSON.parse(raw) })
      },
    })

    try {
      const session = await client.createSession({ cwd: dir })
      await client.prompt(session.id, "HANG_ON_INTERRUPT")
      await waitFor(async () => (await client.getSessionStatus())[session.id]?.type === "busy")

      await client.abort(session.id)
      await waitFor(async () => (await client.getSessionStatus())[session.id]?.type === "idle")
      await client.flushPersistence(session.id)

      expect((await client.getSessionStatus())[session.id]).toMatchObject({
        type: "idle",
        outcome: "interrupted",
      })
      // Must NOT emit a spurious session.error from force-kill exit
      expect(events.some((e) => e.type === "session.error")).toBe(false)
      expect(events.some((e) => e.type === "session.idle")).toBe(true)
    } finally {
      client.killAllSync()
    }
  })

  test("P1-8: process cap forbids silent eviction by default, allows LRU eviction when opted in, and protects pending permissions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-lru-"))
    tempDirs.push(dir)
    const { binPath } = createEdgeCaseCodexBinary(dir)

    // Default: allowLruEviction=false -> 429 at cap
    const strictClient = new CodexClient(dir, {
      binary: binPath,
      configCachePath: join(dir, "cache1.json"),
      maxLiveProcesses: 1,
    })
    try {
      await strictClient.createSession({ cwd: dir })
      await expect(strictClient.createSession({ cwd: dir })).rejects.toMatchObject({ status: 429 })
    } finally {
      strictClient.killAllSync()
    }

    // Opt-in LRU eviction evicts oldest idle session, but refuses to evict session with pending permission
    const lruClient = new CodexClient(dir, {
      binary: binPath,
      configCachePath: join(dir, "cache2.json"),
      maxLiveProcesses: 1,
      allowLruEviction: true,
    })
    try {
      const s1 = await lruClient.createSession({ cwd: dir })
      const s2 = await lruClient.createSession({ cwd: dir })
      expect(lruClient.liveProcessCount).toBe(1)
      expect(lruClient.hasLoadedSession(s1.id)).toBe(false)
      expect(lruClient.hasLoadedSession(s2.id)).toBe(true)

      await lruClient.prompt(s2.id, "HOLD_PERMISSION")
      await waitFor(async () => (await lruClient.listQuestions()).length === 1)
      await expect(lruClient.createSession({ cwd: dir })).rejects.toMatchObject({ status: 429 })
    } finally {
      lruClient.killAllSync()
    }
  })

  test("P1-7: mergeReplayedMessages conservatively extends prefix text and upgrades non-terminal tool state", () => {
    const baseline = [
      { id: "codex-user-12345678-1", role: "user", parts: [{ id: "u1", type: "text", content: "Run check" }] },
      {
        id: "codex-assistant-12345678-1",
        role: "assistant",
        parts: [
          { id: "p-text", type: "text", content: "Running..." },
          {
            id: "p-tool",
            type: "tool-invocation",
            toolName: "bash",
            callID: "cmd-1",
            state: { status: "running" },
          },
        ],
      },
    ]
    const replayed = [
      { id: "codex-user-12345678-1", role: "user", parts: [{ id: "u1", type: "text", content: "Run check" }] },
      {
        id: "codex-assistant-12345678-1",
        role: "assistant",
        parts: [
          { id: "p-text", type: "text", content: "Running... all passed!" },
          {
            id: "p-tool",
            type: "tool-invocation",
            toolName: "bash",
            callID: "cmd-1",
            output: "ok",
            state: { status: "completed", output: "ok" },
          },
        ],
      },
    ]

    const merged = mergeReplayedMessages("12345678", baseline, replayed)
    expect(merged.changed).toHaveLength(1)
    expect(merged.messages[1].parts?.[0]?.content).toBe("Running... all passed!")
    expect(merged.messages[1].parts?.[1]?.state?.status).toBe("completed")
    expect(merged.messages[1].parts?.[1]?.output).toBe("ok")
  })

  test("discoverDefaultConfig invalidates stale CLI version cache, paginates model/list, and reads config/read defaults", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-version-refresh-"))
    tempDirs.push(dir)
    const cachePath = join(dir, "codex-config-cache.json")

    // Seed stale cache written by an older Codex CLI version (0.142.4)
    const stale = buildCodexSessionConfig(
      [{ id: "gpt-5.5", model: "gpt-5.5", displayName: "GPT-5.5", isDefault: true }],
      {},
    )
    await writeCodexConfigCache(stale, cachePath, { cliVersion: "0.142.4" })

    const scriptPath = join(dir, "fake-codex-0180.ts")
    const binPath = join(dir, "fake-codex-0180.sh")
    writeFileSync(
      scriptPath,
      `
if (process.argv.includes("--version")) {
  process.stdout.write("codex-cli 0.180.0\\n")
  process.exit(0)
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
      write({ id: msg.id, result: { userAgent: "fourth-spark/0.180.0 (Mac OS)" } })
    } else if (msg.method === "model/list") {
      if (!msg.params?.cursor) {
        write({
          id: msg.id,
          result: {
            nextCursor: "page-2",
            data: [
              {
                id: "gpt-6.3-astra",
                model: "gpt-6.3-astra",
                displayName: "GPT-6.3-Astra",
                isDefault: true,
                defaultReasoningEffort: "medium",
                supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }, { reasoningEffort: "ultra" }],
              },
            ],
          },
        })
      } else {
        write({
          id: msg.id,
          result: {
            nextCursor: null,
            data: [
              {
                id: "gpt-6.2-astra",
                model: "gpt-6.2-astra",
                displayName: "GPT-6.2-Astra",
                defaultReasoningEffort: "medium",
                supportedReasoningEfforts: [
                  { reasoningEffort: "low" },
                  { reasoningEffort: "high" },
                  { reasoningEffort: "max" },
                  { reasoningEffort: "ultra" },
                ],
              },
            ],
          },
        })
      }
    } else if (msg.method === "config/read") {
      write({
        id: msg.id,
        result: { config: { model: "gpt-6.2-astra", model_reasoning_effort: "high" } },
      })
    }
  }
}
`,
    )
    writeFileSync(binPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`)
    chmodSync(binPath, 0o755)

    const client = new CodexClient(dir, {
      binary: binPath,
      configCachePath: cachePath,
    })
    try {
      const cfg = await client.discoverDefaultConfig()
      const byId = new Map(
        (
          (cfg?.configOptions ?? []) as Array<{ id: string; currentValue: string; options: Array<{ value: string }> }>
        ).map((o) => [o.id, o]),
      )
      expect(byId.get("model")?.options.map((o) => o.value)).toEqual(["gpt-6.3-astra", "gpt-6.2-astra"])
      expect(byId.get("model")?.currentValue).toBe("gpt-6.2-astra")
      expect(byId.get("thought_level")?.currentValue).toBe("high")
      expect(byId.get("thought_level")?.options.map((o) => o.value)).toEqual(["low", "high", "max", "ultra"])
    } finally {
      client.killAllSync()
    }
  })
})
