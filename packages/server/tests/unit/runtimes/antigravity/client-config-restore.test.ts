import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AntigravityClient } from "../../../../src/runtimes/antigravity/client"

const FAKE_ACP = `
import readline from "node:readline";
import { appendFileSync } from "node:fs";

const rl = readline.createInterface({ input: process.stdin });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
const mode = process.env.FAKE_CFG_MODE || "reset-thought";
const logFile = process.env.FAKE_RPC_LOG || "";
const record = (entry) => { if (logFile) appendFileSync(logFile, JSON.stringify(entry) + "\\n"); };

let currentModel = "model-alpha";
let currentThought = "high";
let currentMode = "default";

const buildConfigOptions = () => {
  const opts = [
    {
      id: "model",
      name: "Model",
      currentValue: currentModel,
      options: [
        { value: "model-alpha", name: "Model Alpha" },
        { value: "model-beta", name: "Model Beta" },
      ],
    },
    {
      id: "thought_level",
      name: "Thinking",
      currentValue: currentThought,
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    },
  ];
  if (mode !== "unsupported-mode") {
    opts.push({
      id: "mode",
      name: "Mode",
      currentValue: currentMode,
      options: [
        { value: "default", name: "Default" },
        { value: "plan", name: "Plan" },
      ],
    });
  }
  return opts;
};

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    return;
  }
  if (msg.method === "session/load") {
    record({ method: "session/load", sessionId: msg.params.sessionId });
    if (mode === "already-matching") {
      currentModel = "model-beta";
      currentThought = "low";
      currentMode = "plan";
    } else {
      // Simulate real agy 1.5.22 behavior: thought_level & mode reset to defaults
      currentModel = "model-alpha";
      currentThought = "high";
      currentMode = "default";
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: msg.params.sessionId,
        configOptions: buildConfigOptions(),
        models: { currentModelId: currentModel },
        modes: { currentModeId: currentMode },
      },
    });
    return;
  }
  if (msg.method === "session/set_config_option") {
    record({ method: "session/set_config_option", configId: msg.params.configId, value: msg.params.value });
    if (mode === "reject-thought" && msg.params.configId === "thought_level") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "thought_level rejected" } });
      return;
    }
    // Simulate slight async delay to prove session/prompt waits for config restore completion
    setTimeout(() => {
      if (msg.params.configId === "model") currentModel = msg.params.value;
      if (msg.params.configId === "thought_level") currentThought = msg.params.value;
      if (msg.params.configId === "mode") currentMode = msg.params.value;
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          configOptions: buildConfigOptions(),
          models: { currentModelId: currentModel },
          modes: { currentModeId: currentMode },
        },
      });
    }, 30);
    return;
  }
  if (msg.method === "session/prompt") {
    record({
      method: "session/prompt",
      activeConfig: { model: currentModel, thought_level: currentThought, mode: currentMode },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }
  if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
`

let dir = ""
let client: AntigravityClient | undefined
const origBin = process.env.FOURTH_SPARK_AGY_BIN
const origMode = process.env.FAKE_CFG_MODE
const origLog = process.env.FAKE_RPC_LOG

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "antigravity-fix12-"))
  const script = join(dir, "fake-acp.mjs")
  const wrapper = join(dir, "fake-agy")
  const rpcLog = join(dir, "rpc.jsonl")
  writeFileSync(script, FAKE_ACP, "utf-8")
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${script}"\n`, "utf-8")
  chmodSync(wrapper, 0o755)
  process.env.FOURTH_SPARK_AGY_BIN = wrapper
  process.env.FAKE_RPC_LOG = rpcLog
  delete process.env.FAKE_CFG_MODE
})

afterEach(() => {
  client?.killAllSync()
  client = undefined
  if (origBin === undefined) delete process.env.FOURTH_SPARK_AGY_BIN
  else process.env.FOURTH_SPARK_AGY_BIN = origBin
  if (origMode === undefined) delete process.env.FAKE_CFG_MODE
  else process.env.FAKE_CFG_MODE = origMode
  if (origLog === undefined) delete process.env.FAKE_RPC_LOG
  else process.env.FAKE_RPC_LOG = origLog
  rmSync(dir, { recursive: true, force: true })
})

function readRpcLog(): Array<Record<string, unknown>> {
  const logPath = process.env.FAKE_RPC_LOG ?? ""
  try {
    return readFileSync(logPath, "utf-8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>)
  } catch {
    return []
  }
}

async function waitFor<T>(fn: () => Promise<T | undefined> | T | undefined, timeoutMs = 4_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await fn()
    if (val !== undefined) return val
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error(`Timed out after ${timeoutMs}ms`)
}

function collectSse(res: Response, out: Array<{ event: string; data: Record<string, unknown> }>): void {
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
        while (idx !== -1) {
          const block = buf.slice(0, idx)
          buf = buf.slice(idx + 2)
          const ev = /^event: (.+)$/m.exec(block)?.[1]?.trim() ?? ""
          const raw = /^data: (.+)$/m.exec(block)?.[1] ?? "{}"
          try {
            out.push({ event: ev, data: JSON.parse(raw) as Record<string, unknown> })
          } catch {}
          idx = buf.indexOf("\n\n")
        }
      }
    } catch {}
  })()
}

describe("FIX-12: session config consistency across restore", () => {
  test("reconciles only mismatched model/thought_level/mode via session/set_config_option before allowing prompt", async () => {
    process.env.FAKE_CFG_MODE = "reset-thought"
    const agy = new AntigravityClient(dir, {
      loadSessionConfig: async () => ({ model: "model-alpha", thought_level: "low", mode: "plan" }),
    })
    client = agy

    const session = await agy.loadSession("ses-fix12-1", {
      runtimeSessionId: "ext-1",
      cwd: dir,
    })
    expect(session.model).toEqual({
      providerID: "antigravity",
      modelID: "model-alpha",
      variant: "low",
      mode: "plan",
    })
    expect(session.mode).toBe("plan")

    const cfg = await agy.getSessionConfig("ses-fix12-1")
    expect(cfg.configRestoreWarnings).toBeUndefined()

    // Now send a prompt — config must ALREADY be reconciled before session/prompt runs
    await agy.prompt("ses-fix12-1", "hello")
    await waitFor(async () => ((await agy.getSessionStatus())["ses-fix12-1"]?.type === "idle" ? true : undefined))

    const log = readRpcLog()
    const setCalls = log.filter((e) => e.method === "session/set_config_option")
    // model already matched ("model-alpha"), so ONLY thought_level and mode were sent!
    expect(setCalls).toEqual([
      { method: "session/set_config_option", configId: "thought_level", value: "low" },
      { method: "session/set_config_option", configId: "mode", value: "plan" },
    ])
    const promptCall = log.find((e) => e.method === "session/prompt")
    expect(promptCall?.activeConfig).toEqual({
      model: "model-alpha",
      thought_level: "low",
      mode: "plan",
    })
    // Strict ordering: every set_config_option happened BEFORE session/prompt
    const lastSetIdx = log.map((e) => e.method).lastIndexOf("session/set_config_option")
    const promptIdx = log.findIndex((e) => e.method === "session/prompt")
    expect(lastSetIdx).toBeLessThan(promptIdx)
  })

  test("skips session/set_config_option completely when restored ACP config already matches desired config", async () => {
    process.env.FAKE_CFG_MODE = "already-matching"
    const agy = new AntigravityClient(dir)
    client = agy

    await agy.loadSession("ses-fix12-2", {
      runtimeSessionId: "ext-2",
      cwd: dir,
      desiredConfig: { model: "model-beta", thought_level: "low", mode: "plan" },
    })

    const log = readRpcLog()
    expect(log.filter((e) => e.method === "session/set_config_option")).toHaveLength(0)
    const cfg = await agy.getSessionConfig("ses-fix12-2")
    expect(cfg.configRestoreWarnings).toBeUndefined()
  })

  test("surfaces explicit warnings and true active config when option restore is rejected, unsupported, or unavailable", async () => {
    process.env.FAKE_CFG_MODE = "reject-thought"
    const agy = new AntigravityClient(dir)
    client = agy

    const sseEvents: Array<{ event: string; data: Record<string, unknown> }> = []
    const ac = new AbortController()
    collectSse(await agy.eventStream(ac.signal), sseEvents)

    const session = await agy.loadSession("ses-fix12-3", {
      runtimeSessionId: "ext-3",
      cwd: dir,
      desiredConfig: { model: "nonexistent-model", thought_level: "low", mode: "plan" },
    })
    ac.abort()

    // mode succeeded ("plan"), model was unavailable ("model-alpha"), thought_level was rejected ("high")
    expect(session.model).toEqual({
      providerID: "antigravity",
      modelID: "model-alpha",
      variant: "high",
      mode: "plan",
    })
    const cfg = await agy.getSessionConfig("ses-fix12-3")
    expect(cfg.configRestoreWarnings).toHaveLength(2)
    expect(cfg.configRestoreWarnings?.[0]).toMatchObject({
      configId: "model",
      desired: "nonexistent-model",
      actual: "model-alpha",
    })
    expect(cfg.configRestoreWarnings?.[1]).toMatchObject({
      configId: "thought_level",
      desired: "low",
      actual: "high",
    })
    expect(sseEvents.some((e) => e.event === "session.config.warning")).toBe(true)
  })

  test("reports unsupported config option explicitly without calling set_config_option", async () => {
    process.env.FAKE_CFG_MODE = "unsupported-mode"
    const agy = new AntigravityClient(dir)
    client = agy

    await agy.loadSession("ses-fix12-4", {
      runtimeSessionId: "ext-4",
      cwd: dir,
      desiredConfig: { mode: "plan" },
    })

    const log = readRpcLog()
    expect(log.filter((e) => e.method === "session/set_config_option")).toHaveLength(0)
    const cfg = await agy.getSessionConfig("ses-fix12-4")
    expect(cfg.configRestoreWarnings).toHaveLength(1)
    expect(cfg.configRestoreWarnings?.[0]).toMatchObject({
      configId: "mode",
      desired: "plan",
    })
  })
})
