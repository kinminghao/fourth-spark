import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { RuntimeError } from "../../../../src/core/runtime-types"
import { CodexClient } from "../../../../src/runtimes/codex/client"

const originalBinary = process.env.FOURTH_SPARK_CODEX_BIN
const tempDirs: string[] = []

function createFakeCodexBinary(dir: string): { binPath: string; logPath: string } {
  const scriptPath = join(dir, "fake-codex.ts")
  const binPath = join(dir, "fake-codex.sh")
  const logPath = join(dir, "codex-rpc.log")

  writeFileSync(
    scriptPath,
    `
import { appendFileSync } from "node:fs"

const logPath = ${JSON.stringify(logPath)}
const log = (entry) => appendFileSync(logPath, JSON.stringify(entry) + "\\n")
log({ argv: process.argv.slice(2) })

if (process.argv.includes("--version")) {
  process.stdout.write("codex-cli 0.142.4-fake\\n")
  process.exit(0)
}

const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n")
const pendingServerReqs = new Map()
let nextServerReqId = 100
let turnSeq = 0
let currentThreadId = ""
const storedTurns = []

function sendServerRequest(method, params) {
  const id = nextServerReqId++
  write({ id, method, params })
  return new Promise((resolve) => pendingServerReqs.set(id, resolve))
}

async function runTurn(threadId, turnId, inputText) {
  write({ method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress" } } })

  if (inputText.includes("NEEDS_CMD_APPROVAL")) {
    const cmd = inputText.includes("BLACKLISTED") ? "rm -rf /" : "ls -la"
    const res = await sendServerRequest("item/commandExecution/requestApproval", {
      threadId,
      turnId,
      itemId: "cmd-approval-1",
      command: cmd,
      cwd: process.cwd(),
      reason: "Check directory",
      startedAtMs: Date.now(),
    })
    log({ approvalResult: res })
    write({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "m-app", delta: "decision=" + res.decision } })
    write({ method: "item/completed", params: { threadId, turnId, item: { id: "m-app", type: "agentMessage", text: "decision=" + res.decision } } })
    write({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } })
    return
  }

  if (inputText.includes("NEEDS_USER_INPUT")) {
    const res = await sendServerRequest("item/tool/requestUserInput", {
      threadId,
      turnId,
      itemId: "ask-1",
      questions: [
        {
          id: "env",
          header: "Environment",
          question: "Target environment?",
          options: [
            { label: "staging", description: "Staging env" },
            { label: "prod", description: "Production env" },
          ],
        },
      ],
    })
    log({ userInputResult: res })
    const picked = res?.answers?.env?.answers?.[0] ?? "none"
    write({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "m-ask", delta: "env=" + picked } })
    write({ method: "item/completed", params: { threadId, turnId, item: { id: "m-ask", type: "agentMessage", text: "env=" + picked } } })
    write({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } })
    return
  }

  if (inputText.includes("SLOW_TURN")) {
    write({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "m-slow", delta: "working..." } })
    // Wait until turn/interrupt or 200ms timer
    await new Promise((r) => setTimeout(r, 150))
    if (interruptedTurns.has(turnId)) {
      write({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "interrupted" } } })
      return
    }
    write({ method: "item/completed", params: { threadId, turnId, item: { id: "m-slow", type: "agentMessage", text: "working...done:" + inputText } } })
    write({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } })
    return
  }

  // Standard turn with plan + command + text + token usage
  write({
    method: "turn/plan/updated",
    params: { threadId, turnId, plan: [{ step: "Analyze", status: "completed" }, { step: "Answer", status: "inProgress" }] },
  })
  write({
    method: "item/started",
    params: { threadId, turnId, item: { id: "cmd-1", type: "commandExecution", command: "echo hi", status: "inProgress" } },
  })
  write({
    method: "item/completed",
    params: { threadId, turnId, item: { id: "cmd-1", type: "commandExecution", command: "echo hi", aggregatedOutput: "hi", exitCode: 0, status: "completed" } },
  })
  const replyText = "Echo: " + inputText
  write({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "msg-" + turnId, delta: replyText } })
  write({ method: "item/completed", params: { threadId, turnId, item: { id: "msg-" + turnId, type: "agentMessage", text: replyText } } })
  write({
    method: "thread/tokenUsage/updated",
    params: {
      threadId,
      turnId,
      tokenUsage: {
        last: { inputTokens: 100, outputTokens: 25, reasoningOutputTokens: 5, cachedInputTokens: 20, totalTokens: 125 },
        total: { inputTokens: 100, outputTokens: 25, reasoningOutputTokens: 5, cachedInputTokens: 20, totalTokens: 125 },
      },
    },
  })
  storedTurns.push({
    id: turnId,
    items: [
      { id: "u-" + turnId, type: "userMessage", content: [{ type: "text", text: inputText }] },
      { id: "msg-" + turnId, type: "agentMessage", text: replyText },
    ],
  })
  write({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } })
}

const interruptedTurns = new Set()
const decoder = new TextDecoder()
let buffer = ""

for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true })
  const lines = buffer.split("\\n")
  buffer = lines.pop() ?? ""
  for (const line of lines) {
    if (!line.trim()) continue
    const msg = JSON.parse(line)

    // Response to server-initiated request
    if (msg.id !== undefined && msg.method === undefined && pendingServerReqs.has(msg.id)) {
      const resolve = pendingServerReqs.get(msg.id)
      pendingServerReqs.delete(msg.id)
      resolve(msg.result)
      continue
    }

    if (msg.method === "initialize") {
      write({ id: msg.id, result: { userAgent: "fake-codex/0.142.4" } })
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
              supportedReasoningEfforts: [
                { reasoningEffort: "low" },
                { reasoningEffort: "medium" },
                { reasoningEffort: "high" },
              ],
            },
            {
              id: "gpt-5.4-mini",
              model: "gpt-5.4-mini",
              displayName: "GPT-5.4 Mini",
              defaultReasoningEffort: "low",
              supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }],
            },
          ],
        },
      })
    } else if (msg.method === "thread/start") {
      currentThreadId = "thr_" + Math.random().toString(36).slice(2, 10)
      log({ threadStart: msg.params })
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
      currentThreadId = msg.params?.threadId ?? "thr_resumed"
      log({ threadResume: msg.params })
      write({
        id: msg.id,
        result: {
          thread: {
            id: currentThreadId,
            name: "Resumed Thread",
            turns: [
              {
                id: "turn-old-1",
                items: [
                  { id: "u-old-1", type: "userMessage", content: [{ type: "text", text: "Earlier prompt" }] },
                  { id: "a-old-1", type: "agentMessage", text: "Earlier reply" },
                ],
              },
            ],
          },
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
      log({ turnStart: msg.params })
      const textBlock = (msg.params?.input ?? []).find((b) => b.type === "text")
      const inputText = textBlock?.text ?? ""
      write({ id: msg.id, result: { turn: { id: turnId, status: "inProgress" } } })
      void runTurn(msg.params?.threadId ?? currentThreadId, turnId, inputText)
    } else if (msg.method === "turn/interrupt") {
      interruptedTurns.add(msg.params?.turnId)
      log({ turnInterrupt: msg.params })
      write({ id: msg.id, result: {} })
    } else if (msg.method === "thread/rollback") {
      const n = msg.params?.numTurns ?? 1
      log({ threadRollback: msg.params })
      storedTurns.splice(Math.max(0, storedTurns.length - n), n)
      write({ id: msg.id, result: { thread: { id: currentThreadId, turns: storedTurns } } })
    } else if (msg.method === "thread/delete") {
      log({ threadDelete: msg.params })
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
  if (originalBinary === undefined) delete process.env.FOURTH_SPARK_CODEX_BIN
  else process.env.FOURTH_SPARK_CODEX_BIN = originalBinary
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("CodexClient", () => {
  test("returns clear 503 when codex binary is missing", async () => {
    const client = new CodexClient("/tmp", { binary: "/nonexistent/fourth-spark-codex-test" })
    expect(client.automationAllowed).toBe(false)

    let error: unknown
    try {
      await client.createSession({ title: "missing" })
    } catch (err) {
      error = err
    }
    expect(error).toBeInstanceOf(RuntimeError)
    expect((error as RuntimeError).status).toBe(503)
    expect((error as RuntimeError).message).toContain("Failed to start Codex CLI")
  })

  test("creates session with MCP injection, runs turn with todos/tools/tokens, and reverts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-client-test-"))
    tempDirs.push(dir)
    const { binPath, logPath } = createFakeCodexBinary(dir)
    const persistedEvents: Array<{ sessionId: string; eventType: string }> = []
    const prunedKeepSets: Array<{ sessionId: string; keepIds: string[] }> = []

    const client = new CodexClient(dir, {
      binary: binPath,
      configCachePath: join(dir, "cache.json"),
      mcpServer: {
        name: "fourth-spark-git",
        urlForSession: (sid) => `http://127.0.0.1:4321/api/repos/r1/mcp/s/${sid}`,
      },
      onSseBlock: (sessionId, eventType) => {
        persistedEvents.push({ sessionId, eventType })
      },
      pruneMessages: async (sessionId, keepIds) => {
        prunedKeepSets.push({ sessionId, keepIds })
      },
    })

    try {
      const session = await client.createSession({ title: "Hello Codex", cwd: dir })
      expect(session.id).toBeTruthy()
      expect(session.runtimeSessionId).toMatch(/^thr_/)

      // Verify MCP server flag passed on CLI
      const logLines = readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l))
      const spawnArgv: string[] = logLines[0].argv
      expect(spawnArgv).toContain("app-server")
      expect(spawnArgv).toContain("--stdio")
      expect(
        spawnArgv.some((arg) =>
          arg.includes(`mcp_servers.fourth-spark-git.url="http://127.0.0.1:4321/api/repos/r1/mcp/s/${session.id}"`),
        ),
      ).toBe(true)

      // Update config before turn
      const updatedCfg = await client.setConfigOption(session.id, "thought_level", "high")
      const byId = new Map(
        (updatedCfg.configOptions as Array<{ id: string; currentValue: string }>).map((o) => [o.id, o]),
      )
      expect(byId.get("thought_level")?.currentValue).toBe("high")

      // Run turn 1
      await client.prompt(session.id, "Hello world")
      await waitFor(async () => (await client.getSessionStatus())[session.id]?.type === "idle")

      const msgs1 = await client.getMessages(session.id)
      expect(msgs1).toHaveLength(2)
      expect(msgs1[1].parts?.some((p) => p.type === "text" && p.content === "Echo: Hello world")).toBe(true)
      expect(msgs1[1].parts?.some((p) => p.type === "tool-invocation" && p.toolName === "bash")).toBe(true)

      const todos = await client.getTodos(session.id)
      expect(todos).toEqual([
        { id: "codex-todo-1", content: "Analyze", status: "completed" },
        { id: "codex-todo-2", content: "Answer", status: "in_progress" },
      ])

      await client.flushPersistence(session.id)
      expect(persistedEvents.some((e) => e.eventType === "todo.updated")).toBe(true)
      expect(persistedEvents.some((e) => e.eventType === "session.idle")).toBe(true)

      // Run turn 2 and then revert turn 2
      await client.prompt(session.id, "Second turn")
      await waitFor(async () => {
        const msgs = await client.getMessages(session.id)
        return (await client.getSessionStatus())[session.id]?.type === "idle" && msgs.length === 4
      })
      const msgsBeforeRevert = await client.getMessages(session.id)
      await client.revert(session.id, msgsBeforeRevert[2].id)
      const msgsAfterRevert = await client.getMessages(session.id)
      expect(msgsAfterRevert).toHaveLength(2)
      expect(prunedKeepSets).toHaveLength(1)
      expect(prunedKeepSets[0]).toEqual({
        sessionId: session.id,
        keepIds: msgsAfterRevert.map((m) => m.id),
      })
    } finally {
      client.killAllSync()
    }
  })

  test("handles interactive command approval, bypass mode, and high-risk blacklist", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-perm-test-"))
    tempDirs.push(dir)
    const { binPath } = createFakeCodexBinary(dir)
    const client = new CodexClient(dir, {
      binary: binPath,
      configCachePath: join(dir, "cache.json"),
      loadCommandBlacklist: () => ["rm -rf /"],
    })

    try {
      const session = await client.createSession({ cwd: dir })

      // 1. Standard mode prompts for command approval
      await client.prompt(session.id, "NEEDS_CMD_APPROVAL")
      await waitFor(async () => (await client.listQuestions()).length === 1)
      const pending = await client.listQuestions()
      expect(pending[0].kind).toBe("permission")
      expect(pending[0].questions[0].question).toContain("ls -la")

      await client.replyQuestion(pending[0].id, [["accept"]])
      await waitFor(async () => (await client.getSessionStatus())[session.id]?.type === "idle")
      const msgs = await client.getMessages(session.id)
      expect(msgs[msgs.length - 1].parts?.some((p) => p.content === "decision=accept")).toBe(true)

      // 2. Switch to bypass mode -> safe command auto-approves without prompting
      await client.setConfigOption(session.id, "mode", "bypass")
      await client.prompt(session.id, "NEEDS_CMD_APPROVAL safe")
      await waitFor(async () => {
        const list = await client.getMessages(session.id)
        return (await client.getSessionStatus())[session.id]?.type === "idle" && list.length === 4
      })
      expect(await client.listQuestions()).toHaveLength(0)
      const msgsAfterBypass = await client.getMessages(session.id)
      expect(msgsAfterBypass[msgsAfterBypass.length - 1].parts?.some((p) => p.content === "decision=accept")).toBe(true)

      // 3. Bypass mode STILL blocks blacklisted high-risk command
      await client.prompt(session.id, "NEEDS_CMD_APPROVAL BLACKLISTED")
      await waitFor(async () => (await client.listQuestions()).length === 1)
      const blocked = await client.listQuestions()
      expect(blocked[0].questions[0].question).toContain("[高危命令拦截]")
      expect(blocked[0].questions[0].question).toContain("rm -rf /")

      await client.rejectQuestion(blocked[0].id)
      await waitFor(async () => (await client.getSessionStatus())[session.id]?.type === "idle")
      const msgsAfterReject = await client.getMessages(session.id)
      expect(msgsAfterReject[msgsAfterReject.length - 1].parts?.some((p) => p.content === "decision=decline")).toBe(
        true,
      )
    } finally {
      client.killAllSync()
    }
  })

  test("handles structured user input questions, prompt queueing, abort, and loadSession", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-flow-test-"))
    tempDirs.push(dir)
    const { binPath } = createFakeCodexBinary(dir)
    const client = new CodexClient(dir, {
      binary: binPath,
      configCachePath: join(dir, "cache.json"),
    })

    try {
      const session = await client.createSession({ cwd: dir })

      // Structured user input question
      await client.prompt(session.id, "NEEDS_USER_INPUT")
      await waitFor(async () => (await client.listQuestions()).length === 1)
      const qs = await client.listQuestions()
      expect(qs[0].kind).toBe("question")
      await client.replyQuestion(qs[0].id, [["staging"]])
      await waitFor(async () => (await client.getSessionStatus())[session.id]?.type === "idle")
      const msgs = await client.getMessages(session.id)
      expect(msgs[msgs.length - 1].parts?.some((p) => p.content === "env=staging")).toBe(true)

      // Prompt queueing while busy
      await client.prompt(session.id, "SLOW_TURN first")
      await client.prompt(session.id, "Queued second")
      await waitFor(async () => {
        const list = await client.getMessages(session.id)
        return (
          (await client.getSessionStatus())[session.id]?.type === "idle" &&
          list.some((m) => m.parts?.some((p) => p.content === "Echo: Queued second"))
        )
      })

      // Abort mid-turn via turn/interrupt
      await client.prompt(session.id, "SLOW_TURN abort-me")
      await waitFor(async () => (await client.getSessionStatus())[session.id]?.type === "busy")
      await client.abort(session.id)
      await waitFor(async () => (await client.getSessionStatus())[session.id]?.type === "idle")
      expect((await client.getSessionStatus())[session.id]?.outcome).toBe("cancelled")

      // loadSession restores thread from runtimeSessionId
      const freshClient = new CodexClient(dir, {
        binary: binPath,
        configCachePath: join(dir, "cache.json"),
      })
      try {
        const restored = await freshClient.loadSession("restored-id", {
          runtimeSessionId: "thr_existing",
          cwd: dir,
          desiredConfig: { model: "gpt-5.4-mini", thought_level: "low", mode: "read-only" },
        })
        expect(restored.runtimeSessionId).toBe("thr_existing")
        expect(restored.mode).toBe("read-only")
        expect(restored.model?.modelID).toBe("gpt-5.4-mini")
        const restoredMsgs = await freshClient.getMessages("restored-id")
        expect(restoredMsgs).toHaveLength(2)
        expect(restoredMsgs[1].parts?.[0]?.content).toBe("Earlier reply")
      } finally {
        freshClient.killAllSync()
      }
    } finally {
      client.killAllSync()
    }
  })
})
