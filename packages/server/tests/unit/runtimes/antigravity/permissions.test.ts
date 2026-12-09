import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AntigravityClient } from "../../../../src/runtimes/antigravity/client"
import {
  ALLOW_AND_PERSIST_OPTION_ID,
  ALLOW_AND_PERSIST_OPTION_LABEL,
  deriveAntigravityPermissionRules,
  deriveCommandRuleTarget,
  persistAntigravityAllowRules,
} from "../../../../src/runtimes/antigravity/permissions"

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "fs-agy-perm-test-"))
  tempDirs.push(dir)
  return dir
}

async function waitFor<T>(fn: () => Promise<T> | T, predicate: (value: T) => boolean, timeoutMs = 4_000): Promise<T> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const value = await fn()
    if (predicate(value)) return value
    await Bun.sleep(20)
  }
  throw new Error("Timed out waiting for condition")
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe("Antigravity permission rule derivation", () => {
  test("generalizes subcommand CLIs safely and preserves exact commands for others", () => {
    expect(deriveCommandRuleTarget("git push origin main")).toBe("git push")
    expect(deriveCommandRuleTarget("FOO=1 BAR=2 bun test packages/server")).toBe("bun test")
    expect(deriveCommandRuleTarget("npm run build --watch")).toBe("npm run build")
    expect(deriveCommandRuleTarget("docker compose up -d")).toBe("docker compose up")
    expect(deriveCommandRuleTarget("rm -rf /tmp/demo")).toBe("rm -rf /tmp/demo")
    expect(deriveCommandRuleTarget("pwd")).toBe("pwd")
  })

  test("rejects chained or syntactically unsafe commands from auto-rule derivation", () => {
    expect(deriveCommandRuleTarget("git add . && git push origin main")).toBeUndefined()
    expect(deriveCommandRuleTarget("echo $(whoami)")).toBeUndefined()
    expect(deriveCommandRuleTarget("ls; rm -rf /")).toBeUndefined()
    expect(deriveCommandRuleTarget("cat a | grep b")).toBeUndefined()
    expect(deriveCommandRuleTarget("echo a\necho b")).toBeUndefined()
  })

  test("derives command + unsandboxed rules for run_command and action rules for file/url tools", () => {
    expect(
      deriveAntigravityPermissionRules({
        name: "run_command",
        title: "git push origin main",
      }),
    ).toEqual({
      action: "command",
      target: "git push",
      rules: ["command(git push)", "unsandboxed(git push)"],
    })

    expect(
      deriveAntigravityPermissionRules({
        name: "read_file",
        title: "/tmp/example.txt",
      }),
    ).toEqual({
      action: "read_file",
      target: "/tmp/example.txt",
      rules: ["read_file(/tmp/example.txt)"],
    })

    expect(
      deriveAntigravityPermissionRules({
        name: "write_file",
        rawInput: { Path: "src/app.ts" },
      }),
    ).toEqual({
      action: "write_file",
      target: "src/app.ts",
      rules: ["write_file(src/app.ts)"],
    })

    expect(
      deriveAntigravityPermissionRules({
        name: "read_url",
        rawInput: { url: "https://example.com/docs" },
      }),
    ).toEqual({
      action: "read_url",
      target: "https://example.com/docs",
      rules: ["read_url(https://example.com/docs)"],
    })
  })
})

describe("persistAntigravityAllowRules", () => {
  test("creates settings.json, preserves existing fields, deduplicates, and serializes concurrent writes", async () => {
    const dir = await makeTempDir()
    const settingsPath = join(dir, "nested", "settings.json")

    const first = await persistAntigravityAllowRules(["command(git push)", "unsandboxed(git push)"], { settingsPath })
    expect(first.added).toEqual(["command(git push)", "unsandboxed(git push)"])

    // Seed extra keys and verify they are preserved across subsequent writes
    await writeFile(
      settingsPath,
      JSON.stringify(
        {
          enableTerminalSandbox: true,
          theme: "dark",
          permissions: {
            deny: ["command(rm -rf /)"],
            ask: ["command(sudo)"],
            allow: ["command(git push)", "unsandboxed(git push)"],
          },
        },
        null,
        2,
      ),
      "utf8",
    )

    const [a, b] = await Promise.all([
      persistAntigravityAllowRules(["command(git push)", "command(bun test)"], { settingsPath }),
      persistAntigravityAllowRules(["unsandboxed(bun test)"], { settingsPath }),
    ])
    expect(a.added).toEqual(["command(bun test)"])
    expect(b.added).toEqual(["unsandboxed(bun test)"])

    const saved = JSON.parse(await readFile(settingsPath, "utf8")) as Record<string, unknown>
    expect(saved.enableTerminalSandbox).toBe(true)
    expect(saved.theme).toBe("dark")
    expect(saved.permissions).toEqual({
      deny: ["command(rm -rf /)"],
      ask: ["command(sudo)"],
      allow: ["command(git push)", "unsandboxed(git push)", "command(bun test)", "unsandboxed(bun test)"],
    })
  })

  test("refuses to overwrite corrupt JSON settings file", async () => {
    const dir = await makeTempDir()
    const settingsPath = join(dir, "settings.json")
    await writeFile(settingsPath, "{ invalid json", "utf8")

    await expect(persistAntigravityAllowRules(["command(git push)"], { settingsPath })).rejects.toThrow(/invalid JSON/i)
    expect(await readFile(settingsPath, "utf8")).toBe("{ invalid json")
  })
})

const FAKE_ACP_SCRIPT = `
const decoder = new TextDecoder()
let buffer = ""
let promptId = null
function send(msg) { process.stdout.write(JSON.stringify(msg) + "\\n") }

process.stdin.on("data", (chunk) => {
  buffer += decoder.decode(chunk, { stream: true })
  const lines = buffer.split("\\n")
  buffer = lines.pop() ?? ""
  for (const line of lines) {
    if (!line.trim()) continue
    const msg = JSON.parse(line)
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } })
    } else if (msg.method === "session/new") {
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "ext-perm-1" } })
    } else if (msg.method === "session/prompt") {
      promptId = msg.id
      send({
        jsonrpc: "2.0",
        id: "perm-push",
        method: "session/request_permission",
        params: {
          sessionId: "ext-perm-1",
          toolCall: { toolCallId: "call-push", name: "run_command", title: "git push origin main" },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        },
      })
    } else if (msg.id === "perm-push" && msg.result) {
      const selected = msg.result?.outcome?.optionId ?? "none"
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "ext-perm-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "selected:" + selected },
          },
        },
      })
      if (promptId !== null) {
        send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } })
        promptId = null
      }
    }
  }
})
`

describe("AntigravityClient allow-and-persist permission flow", () => {
  const origBin = process.env.FOURTH_SPARK_AGY_BIN

  afterEach(() => {
    if (origBin === undefined) delete process.env.FOURTH_SPARK_AGY_BIN
    else process.env.FOURTH_SPARK_AGY_BIN = origBin
  })

  async function spawnFakeBinary(dir: string): Promise<string> {
    const scriptPath = join(dir, "fake-agy.mjs")
    const wrapperPath = join(dir, "fake-agy")
    await writeFile(scriptPath, FAKE_ACP_SCRIPT, "utf8")
    await writeFile(wrapperPath, `#!/bin/sh\nexec bun "${scriptPath}" "$@"\n`, { mode: 0o755 })
    return wrapperPath
  }

  test("persists allow rules to settings.json and resolves ACP with the real allow option", async () => {
    const dir = await makeTempDir()
    const settingsPath = join(dir, "settings.json")
    process.env.FOURTH_SPARK_AGY_BIN = await spawnFakeBinary(dir)

    const client = new AntigravityClient(dir, {
      persistAllowRules: (rules) => persistAntigravityAllowRules(rules, { settingsPath }),
    })

    try {
      const session = await client.createSession({ cwd: dir })
      await client.prompt(session.id, "push main")

      const pending = await waitFor(
        () => client.listQuestions(),
        (list) => list.length === 1,
      )
      const options = pending[0].questions[0].options
      expect(options.map((o) => o.label)).toEqual(["Allow", ALLOW_AND_PERSIST_OPTION_LABEL, "Deny"])
      const persistOpt = options.find((o) => o.id === ALLOW_AND_PERSIST_OPTION_ID)
      expect(persistOpt?.description).toBe("写入 settings.json：git push")

      await client.replyQuestion(pending[0].id, [[ALLOW_AND_PERSIST_OPTION_LABEL]])

      await waitFor(
        () => client.getSessionStatus(),
        (statuses) => !statuses[session.id] || statuses[session.id].type === "idle",
      )

      const saved = JSON.parse(await readFile(settingsPath, "utf8")) as {
        permissions: { allow: string[] }
      }
      expect(saved.permissions.allow).toEqual(["command(git push)", "unsandboxed(git push)"])

      const msgs = await client.getMessages(session.id)
      const assistant = msgs.find((m) => m.role === "assistant")
      const permPart = assistant?.parts?.find((p) => p.toolName === "question")
      expect(permPart?.output).toMatchObject({
        outcome: { outcome: "selected", optionId: "allow" },
        persistedToSettings: true,
        persistedTarget: "git push",
        persistedRules: ["command(git push)", "unsandboxed(git push)"],
      })
      const textPart = assistant?.parts?.find((p) => p.type === "text")
      expect(textPart?.content).toBe("selected:allow")
    } finally {
      client.killAllSync()
    }
  })

  test("keeps permission pending when writing settings.json fails so user can still Allow or Deny", async () => {
    const dir = await makeTempDir()
    process.env.FOURTH_SPARK_AGY_BIN = await spawnFakeBinary(dir)

    const client = new AntigravityClient(dir, {
      persistAllowRules: async () => {
        throw new Error("disk full")
      },
    })

    try {
      const session = await client.createSession({ cwd: dir })
      await client.prompt(session.id, "push main")

      const pending = await waitFor(
        () => client.listQuestions(),
        (list) => list.length === 1,
      )

      await expect(client.replyQuestion(pending[0].id, [[ALLOW_AND_PERSIST_OPTION_LABEL]])).rejects.toThrow(
        /写入 settings\.json 失败：disk full/,
      )

      // Permission must remain pending so user can fall back to plain Allow
      expect((await client.listQuestions()).length).toBe(1)
      await client.replyQuestion(pending[0].id, [["Allow"]])
      await waitFor(
        () => client.getSessionStatus(),
        (statuses) => !statuses[session.id] || statuses[session.id].type === "idle",
      )
    } finally {
      client.killAllSync()
    }
  })
})
