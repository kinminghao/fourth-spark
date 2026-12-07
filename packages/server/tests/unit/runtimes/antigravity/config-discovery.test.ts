import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AntigravityClient } from "../../../../src/runtimes/antigravity/client"
import {
  mergePersistedSessionConfig,
  readAntigravityConfigCache,
} from "../../../../src/runtimes/antigravity/config-cache"

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "fs-agy-cfg-discover-"))
  tempDirs.push(dir)
  return dir
}

const FAKE_DISCOVER_ACP = `
import { appendFileSync } from "node:fs"
const decoder = new TextDecoder()
let buffer = ""
const logFile = process.env.FAKE_DISCOVER_LOG || ""
function send(msg) { process.stdout.write(JSON.stringify(msg) + "\\n") }

process.stdin.on("data", (chunk) => {
  buffer += decoder.decode(chunk, { stream: true })
  const lines = buffer.split("\\n")
  buffer = lines.pop() ?? ""
  for (const line of lines) {
    if (!line.trim()) continue
    const msg = JSON.parse(line)
    if (logFile) appendFileSync(logFile, msg.method + "\\n")
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } })
    } else if (msg.method === "session/new") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: "ext-probe-1",
          configOptions: [
            {
              id: "model",
              name: "Model",
              currentValue: "gemini-4-neon",
              options: [
                { value: "gemini-4-neon", name: "Gemini 4 Neon" },
                { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
              ],
            },
            {
              id: "mode",
              name: "Mode",
              currentValue: "default",
              options: [
                { value: "default", name: "Default" },
                { value: "auto", name: "Auto" },
                { value: "plan", name: "Plan" },
              ],
            },
          ],
          models: { currentModelId: "gemini-4-neon" },
          modes: { currentModeId: "default" },
        },
      })
    } else if (msg.method === "session/set_config_option") {
      const { configId, value } = msg.params
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          configOptions: [
            {
              id: "model",
              name: "Model",
              currentValue: configId === "model" ? value : "gemini-4-neon",
              options: [
                { value: "gemini-4-neon", name: "Gemini 4 Neon" },
                { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
              ],
            },
            {
              id: "mode",
              name: "Mode",
              currentValue: configId === "mode" ? value : "default",
              options: [
                { value: "default", name: "Default" },
                { value: "auto", name: "Auto" },
                { value: "plan", name: "Plan" },
              ],
            },
          ],
        },
      })
    } else if (msg.method === "session/close") {
      send({ jsonrpc: "2.0", id: msg.id, result: {} })
    }
  }
})
`

describe("Antigravity default config discovery and unloaded session merge", () => {
  const origBin = process.env.FOURTH_SPARK_AGY_BIN
  const origLog = process.env.FAKE_DISCOVER_LOG

  afterEach(async () => {
    if (origBin === undefined) delete process.env.FOURTH_SPARK_AGY_BIN
    else process.env.FOURTH_SPARK_AGY_BIN = origBin
    if (origLog === undefined) delete process.env.FAKE_DISCOVER_LOG
    else process.env.FAKE_DISCOVER_LOG = origLog
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("mergePersistedSessionConfig overlays persisted values onto cached dropdown choices", () => {
    const defaults = {
      configOptions: [
        {
          id: "model",
          name: "Model",
          currentValue: "gemini-4-neon",
          options: [
            { value: "gemini-4-neon", name: "Gemini 4 Neon" },
            { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
          ],
        },
        {
          id: "mode",
          name: "Mode",
          currentValue: "default",
          options: [
            { value: "default", name: "Default" },
            { value: "auto", name: "Auto" },
          ],
        },
      ],
      models: { currentModelId: "gemini-4-neon" },
      modes: { currentModeId: "default" },
    }

    const merged = mergePersistedSessionConfig(
      { modelId: "claude-opus-5-5", mode: "auto", thoughtLevel: "high" },
      defaults,
    )
    expect(merged.configOptions).toEqual([
      expect.objectContaining({
        id: "model",
        currentValue: "claude-opus-5-5",
        options: expect.arrayContaining([expect.objectContaining({ value: "claude-opus-5-5" })]),
      }),
      expect.objectContaining({
        id: "mode",
        currentValue: "auto",
        options: expect.arrayContaining([expect.objectContaining({ value: "auto" })]),
      }),
      {
        id: "thought_level",
        name: "Thinking",
        currentValue: "high",
        options: [],
      },
    ])
    expect(merged.models).toEqual({ currentModelId: "claude-opus-5-5" })
    expect(merged.modes).toEqual({ currentModeId: "auto" })
  })

  test("discovers config once via ACP probe, persists to disk, and reuses disk cache on fresh client", async () => {
    const dir = await makeTempDir()
    const cachePath = join(dir, "config-cache.json")
    const logPath = join(dir, "rpc.log")
    const scriptPath = join(dir, "fake-discover.mjs")
    const binPath = join(dir, "fake-agy")
    await writeFile(scriptPath, FAKE_DISCOVER_ACP, "utf8")
    await writeFile(binPath, `#!/bin/sh\nexec bun "${scriptPath}" "$@"\n`, { mode: 0o755 })
    process.env.FOURTH_SPARK_AGY_BIN = binPath
    process.env.FAKE_DISCOVER_LOG = logPath

    const client1 = new AntigravityClient(dir, { configCachePath: cachePath })
    try {
      // Concurrent cold calls share a single ACP probe
      const [a, b] = await Promise.all([client1.discoverDefaultConfig(), client1.discoverDefaultConfig()])
      expect(a?.configOptions).toHaveLength(2)
      expect(b?.configOptions).toHaveLength(2)

      const logLines = (await readFile(logPath, "utf8")).trim().split("\n")
      expect(logLines).toEqual(["initialize", "session/new", "session/close"])

      // Wait briefly for best-effort disk write
      await Bun.sleep(30)
      const onDisk = await readAntigravityConfigCache(cachePath)
      expect(onDisk?.configOptions).toHaveLength(2)
    } finally {
      client1.killAllSync()
    }

    // Fresh client (simulating server restart) loads instantly from disk without spawning ACP
    const client2 = new AntigravityClient(dir, { configCachePath: cachePath })
    try {
      const cached = await client2.discoverDefaultConfig()
      expect(cached?.configOptions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "mode", currentValue: "default" }),
          expect.objectContaining({ id: "model", currentValue: "gemini-4-neon" }),
        ]),
      )
      const logLinesAfter = (await readFile(logPath, "utf8")).trim().split("\n")
      expect(logLinesAfter).toEqual(["initialize", "session/new", "session/close"])
    } finally {
      client2.killAllSync()
    }
  })
})
