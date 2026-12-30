import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ClaudeCodeClient } from "../../../../src/runtimes/claude-code/client"

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function createFakeClaudeScript(dir: string): { scriptPath: string; logPath: string } {
  const scriptPath = join(dir, "fake-claude.ts")
  const logPath = join(dir, "invocations.jsonl")
  const script = `#!${process.execPath}
import { appendFileSync } from "node:fs"
import { createInterface } from "node:readline"

const args = process.argv.slice(2)
if (args.includes("--version")) {
  console.log("2.1.196 (Claude Code)")
  process.exit(0)
}

const logPath = ${JSON.stringify(logPath)}
appendFileSync(logPath, JSON.stringify({ args, cwd: process.cwd() }) + "\\n")

const resumeIdx = args.indexOf("--resume")
let sessionId = resumeIdx >= 0 && args[resumeIdx + 1] ? args[resumeIdx + 1] : "claude-sess-" + Math.random().toString(36).slice(2, 8)
let currentModel = "default"
let currentMode = "default"
let activeTurnTimer: ReturnType<typeof setTimeout> | null = null
const pendingControlResolvers = new Map<string, (resp: Record<string, unknown>) => void>()
let reqCounter = 0

function send(obj: Record<string, unknown>) {
  process.stdout.write(JSON.stringify(obj) + "\\n")
}

function requestControl(request: Record<string, unknown>): Promise<Record<string, unknown>> {
  const requestId = "cli-req-" + (++reqCounter)
  send({ type: "control_request", request_id: requestId, request })
  return new Promise((resolve) => {
    pendingControlResolvers.set(requestId, resolve)
  })
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })

rl.on("line", (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let msg: Record<string, unknown>
  try {
    msg = JSON.parse(trimmed) as Record<string, unknown>
  } catch {
    return
  }

  if (msg.type === "control_response") {
    const resp = (msg.response ?? {}) as Record<string, unknown>
    const reqId = String(resp.request_id ?? "")
    const resolver = pendingControlResolvers.get(reqId)
    if (resolver) {
      pendingControlResolvers.delete(reqId)
      resolver(resp)
    }
    return
  }

  if (msg.type === "control_request") {
    const reqId = String(msg.request_id ?? "")
    const req = (msg.request ?? {}) as Record<string, unknown>
    const subtype = String(req.subtype ?? "")

    if (subtype === "initialize") {
      if (process.env.FAKE_CLAUDE_FAIL_RESUME === "1" && resumeIdx >= 0) {
        send({
          type: "control_response",
          response: { subtype: "error", request_id: reqId, error: "session not found" },
        })
        return
      }
      send({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: reqId,
          response: {
            models: [
              {
                value: "default",
                displayName: "Default (Opus 4.7)",
                description: "Frontier coding model",
                supportsEffort: true,
                supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
              },
              {
                value: "sonnet",
                displayName: "Sonnet",
                description: "Fast balanced model",
                supportsEffort: true,
                supportedEffortLevels: ["low", "medium", "high"],
              },
            ],
            commands: [],
          },
        },
      })
      return
    }

    if (subtype === "set_model") {
      currentModel = String(req.model ?? currentModel)
      appendFileSync(logPath, JSON.stringify({ control: "set_model", model: currentModel }) + "\\n")
      send({ type: "control_response", response: { subtype: "success", request_id: reqId, response: {} } })
      return
    }

    if (subtype === "set_permission_mode") {
      currentMode = String(req.mode ?? currentMode)
      appendFileSync(logPath, JSON.stringify({ control: "set_permission_mode", mode: currentMode }) + "\\n")
      send({ type: "control_response", response: { subtype: "success", request_id: reqId, response: {} } })
      return
    }

    if (subtype === "apply_flag_settings") {
      appendFileSync(logPath, JSON.stringify({ control: "apply_flag_settings", settings: req.settings }) + "\\n")
      send({ type: "control_response", response: { subtype: "success", request_id: reqId, response: {} } })
      return
    }

    if (subtype === "interrupt") {
      appendFileSync(logPath, JSON.stringify({ control: "interrupt" }) + "\\n")
      if (activeTurnTimer) {
        clearTimeout(activeTurnTimer)
        activeTurnTimer = null
      }
      send({ type: "control_response", response: { subtype: "success", request_id: reqId, response: {} } })
      if (process.env.FAKE_CLAUDE_IGNORE_INTERRUPT !== "1") {
        send({
          type: "result",
          subtype: "interrupted",
          is_error: true,
          result: "Interrupted by user",
          session_id: sessionId,
        })
      }
      return
    }

    send({ type: "control_response", response: { subtype: "success", request_id: reqId, response: {} } })
    return
  }

  if (msg.type === "user") {
    const message = (msg.message ?? {}) as Record<string, unknown>
    const content = message.content
    let text = ""
    let hasImage = false
    if (typeof content === "string") {
      text = content
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && typeof block === "object") {
          const b = block as Record<string, unknown>
          if (b.type === "text" && typeof b.text === "string") text += b.text
          if (b.type === "image") hasImage = true
        }
      }
    }

    appendFileSync(logPath, JSON.stringify({ userPrompt: text, hasImage, model: currentModel, mode: currentMode }) + "\\n")

    send({
      type: "system",
      subtype: "init",
      session_id: sessionId,
      model: currentModel === "default" ? "claude-opus-4-7" : currentModel,
      permissionMode: currentMode,
    })

    if (text.includes("TRIGGER_PERM_SAFE")) {
      void (async () => {
        const resp = await requestControl({
          subtype: "can_use_tool",
          tool_name: "Bash",
          input: { command: "echo hello" },
          tool_use_id: "toolu_safe",
        })
        const inner = (resp.response ?? {}) as Record<string, unknown>
        const behavior = inner.behavior
        send({
          type: "stream_event",
          event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        })
        send({
          type: "stream_event",
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "PERM_RESULT:" + String(behavior) },
          },
        })
        send({
          type: "result",
          subtype: "success",
          is_error: false,
          session_id: sessionId,
          total_cost_usd: 0.01,
          usage: { input_tokens: 100, output_tokens: 20 },
        })
      })()
      return
    }

    if (text.includes("TRIGGER_PERM_DANGER")) {
      void (async () => {
        const resp = await requestControl({
          subtype: "can_use_tool",
          tool_name: "Bash",
          input: { command: "git push --force origin main" },
          tool_use_id: "toolu_danger",
        })
        const inner = (resp.response ?? {}) as Record<string, unknown>
        const behavior = inner.behavior
        send({
          type: "stream_event",
          event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        })
        send({
          type: "stream_event",
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "DANGER_RESULT:" + String(behavior) },
          },
        })
        send({
          type: "result",
          subtype: "success",
          is_error: false,
          session_id: sessionId,
        })
      })()
      return
    }

    if (text.includes("TRIGGER_ASK")) {
      void (async () => {
        const resp = await requestControl({
          subtype: "can_use_tool",
          tool_name: "AskUserQuestion",
          input: {
            questions: [
              {
                header: "Target",
                question: "Which environment?",
                options: [
                  { label: "staging", description: "Staging cluster" },
                  { label: "prod", description: "Production cluster" },
                ],
              },
            ],
          },
          tool_use_id: "toolu_ask",
        })
        const inner = (resp.response ?? {}) as Record<string, unknown>
        const updatedInput = (inner.updatedInput ?? {}) as Record<string, unknown>
        send({
          type: "stream_event",
          event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        })
        send({
          type: "stream_event",
          event: {
            type: "content_block_delta",
            index: 0,
            delta: {
              type: "text_delta",
              text: "ASK_RESULT:" + JSON.stringify(updatedInput.answers ?? {}),
            },
          },
        })
        send({
          type: "result",
          subtype: "success",
          is_error: false,
          session_id: sessionId,
        })
      })()
      return
    }

    if (text.includes("TRIGGER_SLOW")) {
      send({
        type: "stream_event",
        event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      })
      send({
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "working..." },
        },
      })
      activeTurnTimer = setTimeout(() => {
        activeTurnTimer = null
        send({
          type: "result",
          subtype: "success",
          is_error: false,
          session_id: sessionId,
        })
      }, 2000)
      return
    }

    // Default quick turn with TodoWrite + usage + cost
    send({
      type: "stream_event",
      event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    })
    send({
      type: "stream_event",
      event: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "Reply to: " + text + (hasImage ? " [image]" : "") },
      },
    })
    send({
      type: "assistant",
      message: {
        model: "claude-opus-4-7",
        content: [
          {
            type: "tool_use",
            id: "toolu_todo_1",
            name: "TodoWrite",
            input: { todos: [{ content: "Verify output", status: "completed" }] },
          },
        ],
      },
    })
    send({
      type: "result",
      subtype: "success",
      is_error: false,
      session_id: sessionId,
      total_cost_usd: 0.025,
      usage: { input_tokens: 500, output_tokens: 120, cache_read_input_tokens: 50 },
    })
  }
})
`
  writeFileSync(scriptPath, script)
  chmodSync(scriptPath, 0o755)
  return { scriptPath, logPath }
}

async function waitFor(condition: () => Promise<boolean> | boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await condition()) return
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
  throw new Error("Timed out waiting for condition")
}

describe("ClaudeCodeClient", () => {
  test("discovers live models, streams turns with inline --mcp-config, attachments, todos, and cost", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-client-basic-"))
    tempDirs.push(dir)
    const { scriptPath, logPath } = createFakeClaudeScript(dir)
    const cachePath = join(dir, "config-cache.json")

    const events: Array<{ sessionId: string; eventType: string }> = []
    const client = new ClaudeCodeClient(dir, {
      binary: scriptPath,
      configCachePath: cachePath,
      mcpServer: {
        name: "fourth-spark-git",
        urlForSession: (sid) => `http://127.0.0.1:4000/api/repos/repo-1/mcp/s/${sid}`,
      },
      onSseBlock: (sessionId, eventType) => {
        events.push({ sessionId, eventType })
      },
    })

    try {
      const defaults = await client.discoverDefaultConfig()
      expect(defaults?.configOptions.length).toBe(3)
      const configOpts = (defaults?.configOptions ?? []) as Array<{ id: string; options: Array<{ value: string }> }>
      const modelOpt = configOpts.find((o) => o.id === "model")
      expect(modelOpt?.options.map((o) => o.value)).toEqual(["default", "sonnet"])

      const session = await client.createSession({ title: "Demo" })
      expect(session.id).toBeTruthy()
      expect(session.model?.providerID).toBe("claude-code")

      await client.prompt(session.id, "Say hi", {
        files: [{ url: "data:image/png;base64,iVBORw0KGgo=", mime: "image/png", filename: "shot.png" }],
      })

      await waitFor(() => events.some((e) => e.sessionId === session.id && e.eventType === "session.idle"))

      const msgs = await client.getMessages(session.id)
      expect(msgs).toHaveLength(2)
      expect(msgs[1].parts?.find((p) => p.type === "text")?.content).toContain("Reply to: Say hi [image]")

      const todos = await client.getTodos(session.id)
      expect(todos).toHaveLength(1)
      expect(todos[0].content).toBe("Verify output")

      const updated = await client.getSession(session.id)
      expect(updated.cost).toBe(0.025)
      expect(updated.tokens?.input).toBe(500)

      // Verify inline --mcp-config was passed with per-session URL
      const logLines = readFileSync(logPath, "utf-8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>)
      const sessionSpawn = logLines.find((entry) => Array.isArray(entry.args) && entry.args.includes("--mcp-config"))
      expect(sessionSpawn).toBeTruthy()
      const spawnArgs = sessionSpawn?.args as string[]
      const mcpConfigRaw = spawnArgs[spawnArgs.indexOf("--mcp-config") + 1]
      const mcpConfig = JSON.parse(mcpConfigRaw) as { mcpServers: Record<string, { url: string }> }
      expect(mcpConfig.mcpServers["fourth-spark-git"].url).toBe(
        `http://127.0.0.1:4000/api/repos/repo-1/mcp/s/${session.id}`,
      )
    } finally {
      client.killAll()
    }
  })

  test("handles interactive tool permission, bypass auto-approve, high-risk blacklist, and AskUserQuestion", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-client-perm-"))
    tempDirs.push(dir)
    const { scriptPath } = createFakeClaudeScript(dir)
    const cachePath = join(dir, "config-cache.json")

    const events: Array<{ sessionId: string; eventType: string }> = []
    const client = new ClaudeCodeClient(dir, {
      binary: scriptPath,
      configCachePath: cachePath,
      loadCommandBlacklist: async () => ["git push --force"],
      onSseBlock: (sessionId, eventType) => {
        events.push({ sessionId, eventType })
      },
    })

    try {
      const session = await client.createSession({ title: "Perm test" })

      // 1. Default mode: interactive approval required
      await client.prompt(session.id, "TRIGGER_PERM_SAFE")
      await waitFor(async () => (await client.listQuestions()).length === 1)
      const q1 = (await client.listQuestions())[0]
      expect(q1.kind).toBe("permission")
      await client.replyQuestion(q1.id, [[q1.questions[0].options[0].label]])
      await waitFor(() => events.filter((e) => e.eventType === "session.idle").length === 1)

      let msgs = await client.getMessages(session.id)
      expect(msgs[msgs.length - 1].parts?.find((p) => p.type === "text")?.content).toContain("PERM_RESULT:allow")

      // 2. Switch to bypass mode: safe command auto-approved
      await client.setConfigOption(session.id, "mode", "bypass")
      await client.prompt(session.id, "TRIGGER_PERM_SAFE")
      await waitFor(() => events.filter((e) => e.eventType === "session.idle").length === 2)
      msgs = await client.getMessages(session.id)
      expect(msgs[msgs.length - 1].parts?.find((p) => p.type === "text")?.content).toContain("PERM_RESULT:allow")

      // 3. Bypass mode + high-risk blacklist: forces interactive popup and allows deny
      await client.prompt(session.id, "TRIGGER_PERM_DANGER")
      await waitFor(async () => (await client.listQuestions()).length === 1)
      const qDanger = (await client.listQuestions())[0]
      expect(qDanger.questions[0].question).toContain("高危命令拦截")
      await client.rejectQuestion(qDanger.id)
      await waitFor(() => events.filter((e) => e.eventType === "session.idle").length === 3)
      msgs = await client.getMessages(session.id)
      expect(msgs[msgs.length - 1].parts?.find((p) => p.type === "text")?.content).toContain("DANGER_RESULT:deny")

      // 4. AskUserQuestion interactive answer
      await client.prompt(session.id, "TRIGGER_ASK")
      await waitFor(async () => (await client.listQuestions()).length === 1)
      const qAsk = (await client.listQuestions())[0]
      expect(qAsk.kind).toBe("question")
      await client.replyQuestion(qAsk.id, [["staging"]])
      await waitFor(() => events.filter((e) => e.eventType === "session.idle").length === 4)
      msgs = await client.getMessages(session.id)
      expect(msgs[msgs.length - 1].parts?.find((p) => p.type === "text")?.content).toContain(
        '"Which environment?":"staging"',
      )
    } finally {
      client.killAll()
    }
  })

  test("enforces busy config rules (409 non-bypass, immediate bypass auto-approve) and aborts slow turns", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-client-busy-"))
    tempDirs.push(dir)
    const { scriptPath } = createFakeClaudeScript(dir)
    const cachePath = join(dir, "config-cache.json")

    const events: Array<{ sessionId: string; eventType: string }> = []
    const client = new ClaudeCodeClient(dir, {
      binary: scriptPath,
      configCachePath: cachePath,
      cancelSettleMs: 300,
      onSseBlock: (sessionId, eventType) => {
        events.push({ sessionId, eventType })
      },
    })

    try {
      const session = await client.createSession({ title: "Busy test" })

      // Start a slow turn
      await client.prompt(session.id, "TRIGGER_SLOW")
      await waitFor(() => events.some((e) => e.eventType === "message.part.updated"))

      // Non-bypass config change while busy must throw 409
      await expect(client.setConfigOption(session.id, "model", "sonnet")).rejects.toMatchObject({ status: 409 })

      // Queue a follow-up prompt while busy, then abort -> queued prompts cleared and turn interrupted
      await client.prompt(session.id, "Queued follow-up")
      await client.abort(session.id)

      await waitFor(() => events.some((e) => e.eventType === "session.idle"))
      const statuses = await client.getSessionStatus()
      expect(statuses[session.id]?.type).toBe("idle")

      // Live model switch while idle succeeds
      await client.setConfigOption(session.id, "model", "sonnet")
      const cfg = await client.getSessionConfig(session.id)
      const modelOpt = (cfg.configOptions as Array<{ id: string; currentValue: string }>).find((o) => o.id === "model")
      expect(modelOpt?.currentValue).toBe("sonnet")

      // Switching to bypass mid-turn while a safe permission is pending auto-approves immediately
      await client.setConfigOption(session.id, "mode", "default")
      await client.prompt(session.id, "TRIGGER_PERM_SAFE")
      await waitFor(async () => (await client.listQuestions()).length === 1)
      await client.setConfigOption(session.id, "mode", "bypass")
      await waitFor(() => events.filter((e) => e.eventType === "session.idle").length === 2)
      expect(await client.listQuestions()).toHaveLength(0)
    } finally {
      client.killAll()
    }
  })

  test("deduplicates concurrent loadSession (--resume) and merges persisted config", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-client-load-"))
    tempDirs.push(dir)
    const { scriptPath, logPath } = createFakeClaudeScript(dir)
    const cachePath = join(dir, "config-cache.json")

    const client = new ClaudeCodeClient(dir, {
      binary: scriptPath,
      configCachePath: cachePath,
      loadSessionConfig: async () => ({ model: "sonnet", thought_level: "high", mode: "acceptEdits" }),
    })

    try {
      const [s1, s2] = await Promise.all([
        client.loadSession("restored-1", { runtimeSessionId: "claude-orig-42", title: "Restored" }),
        client.loadSession("restored-1", { runtimeSessionId: "claude-orig-42", title: "Restored" }),
      ])
      expect(s1.id).toBe("restored-1")
      expect(s2.id).toBe("restored-1")

      const cfg = await client.getSessionConfig("restored-1")
      const byId = new Map(
        (cfg.configOptions as Array<{ id: string; currentValue: string }>).map((opt) => [opt.id, opt]),
      )
      expect(byId.get("model")?.currentValue).toBe("sonnet")
      expect(byId.get("thought_level")?.currentValue).toBe("high")
      expect(byId.get("mode")?.currentValue).toBe("acceptEdits")

      // Only one process should have been spawned with --resume claude-orig-42
      const logLines = readFileSync(logPath, "utf-8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>)
      const resumeSpawns = logLines.filter((entry) => Array.isArray(entry.args) && entry.args.includes("--resume"))
      expect(resumeSpawns).toHaveLength(1)
      const resumeArgs = resumeSpawns[0].args as string[]
      expect(resumeArgs[resumeArgs.indexOf("--resume") + 1]).toBe("claude-orig-42")
    } finally {
      client.killAll()
    }
  })

  test("enforces process cap without silent eviction and supports opt-in LRU eviction", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-client-cap-"))
    tempDirs.push(dir)
    const { scriptPath } = createFakeClaudeScript(dir)
    const cachePath = join(dir, "config-cache.json")

    const strictClient = new ClaudeCodeClient(dir, {
      binary: scriptPath,
      configCachePath: cachePath,
      maxLiveProcesses: 1,
      allowLruEviction: false,
    })
    try {
      await strictClient.createSession({ title: "s1" })
      await expect(strictClient.createSession({ title: "s2" })).rejects.toMatchObject({ status: 429 })
    } finally {
      strictClient.killAll()
    }

    const lruClient = new ClaudeCodeClient(dir, {
      binary: scriptPath,
      configCachePath: cachePath,
      maxLiveProcesses: 1,
      allowLruEviction: true,
    })
    try {
      const s1 = await lruClient.createSession({ title: "s1" })
      const s2 = await lruClient.createSession({ title: "s2" })
      expect(lruClient.liveProcessCount).toBe(1)
      expect(lruClient.hasLoadedSession(s1.id)).toBe(false)
      expect(lruClient.hasLoadedSession(s2.id)).toBe(true)
    } finally {
      lruClient.killAll()
    }
  })

  test("syncs thought_level via apply_flag_settings, defers busy bypass permissionMode sync, handles image-only prompt, syncs session_id, and cleans up failed loadSession", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-client-review-"))
    tempDirs.push(dir)
    const { scriptPath, logPath } = createFakeClaudeScript(dir)
    const cachePath = join(dir, "config-cache.json")

    const events: Array<{ sessionId: string; eventType: string }> = []
    const client = new ClaudeCodeClient(dir, {
      binary: scriptPath,
      configCachePath: cachePath,
      onSseBlock: (sessionId, eventType) => {
        events.push({ sessionId, eventType })
      },
    })

    try {
      const session = await client.createSession({ title: "Review fixes" })

      // 1. Live thought_level sends apply_flag_settings
      await client.setConfigOption(session.id, "thought_level", "max")
      // 2. Switching to sonnet (which only supports low/medium/high) clamps effort and sends apply_flag_settings
      await client.setConfigOption(session.id, "model", "sonnet")

      const cfgAfterModel = await client.getSessionConfig(session.id)
      const thoughtAfterModel = (cfgAfterModel.configOptions as Array<{ id: string; currentValue: string }>).find(
        (o) => o.id === "thought_level",
      )
      expect(thoughtAfterModel?.currentValue).toBe("low")

      // 3. Switch to plan mode, start a slow turn, switch to bypass mid-turn -> defers set_permission_mode("default") until turn ends
      await client.setConfigOption(session.id, "mode", "plan")
      await client.prompt(session.id, "TRIGGER_SLOW")
      await waitFor(() => events.some((e) => e.eventType === "message.part.updated"))
      await client.setConfigOption(session.id, "mode", "bypass")
      await client.abort(session.id)
      await waitFor(() => events.some((e) => e.eventType === "session.idle"))

      // 4. Image-only prompt sends non-empty fallback text block + image and syncs CLI session_id
      await client.prompt(session.id, "", {
        files: [{ url: "data:image/png;base64,iVBORw0KGgo=", mime: "image/png", filename: "only.png" }],
      })
      await waitFor(() => events.filter((e) => e.eventType === "session.idle").length === 2)

      const updated = await client.getSession(session.id)
      expect(updated.runtimeSessionId?.startsWith("claude-sess-")).toBe(true)

      const logLines = readFileSync(logPath, "utf-8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>)

      const effortControls = logLines.filter((e) => e.control === "apply_flag_settings")
      expect(effortControls.map((e) => (e.settings as { effortLevel?: string })?.effortLevel)).toEqual(["max", "low"])

      const modeControls = logLines.filter((e) => e.control === "set_permission_mode").map((e) => e.mode)
      expect(modeControls).toContain("plan")
      expect(modeControls[modeControls.length - 1]).toBe("default")

      const imagePromptLog = logLines.find((e) => e.hasImage === true)
      expect(imagePromptLog?.userPrompt).toBe("请查看附带的图片")

      // 5. Failed loadSession cleans up zombie state cleanly
      process.env.FAKE_CLAUDE_FAIL_RESUME = "1"
      try {
        await expect(
          client.loadSession("missing-sess", { runtimeSessionId: "missing-orig", title: "Missing" }),
        ).rejects.toThrow()
        expect(client.hasLoadedSession("missing-sess")).toBe(false)
      } finally {
        delete process.env.FAKE_CLAUDE_FAIL_RESUME
      }
    } finally {
      client.killAll()
    }
  })
})
