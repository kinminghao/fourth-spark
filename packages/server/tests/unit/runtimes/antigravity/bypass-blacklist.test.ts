import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  DEFAULT_ANTIGRAVITY_COMMAND_BLACKLIST,
  matchCommandBlacklist,
  parseCommandBlacklist,
} from "../../../../src/runtimes/antigravity/blacklist"
import { AntigravityClient } from "../../../../src/runtimes/antigravity/client"
import { AUTO_APPROVE_MODE_ID, augmentModeConfigOptions } from "../../../../src/runtimes/antigravity/config-cache"

const FAKE_BYPASS_ACP = String.raw`
const decoder = new TextDecoder()
let buffer = ""
let currentMode = "default"
let pendingPromptId = null
let pendingStep = 0
const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\n")

function configOptions() {
  return [
    {
      id: "model",
      name: "Model",
      currentValue: "gemini-4-neon",
      options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }],
    },
    {
      id: "mode",
      name: "Mode",
      currentValue: currentMode,
      options: [
        { value: "default", name: "Default" },
        { value: "accept-edits", name: "Accept Edits" },
        { value: "auto", name: "Auto" },
        { value: "plan", name: "Plan" },
      ],
    },
  ]
}

for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true })
  const lines = buffer.split("\n")
  buffer = lines.pop() ?? ""
  for (const line of lines) {
    if (!line.trim()) continue
    const msg = JSON.parse(line)
    if (msg.method === "initialize") {
      write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } })
    } else if (msg.method === "session/new") {
      write({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: "ext-bypass-1",
          configOptions: configOptions(),
          models: { currentModelId: "gemini-4-neon" },
          modes: { currentModeId: currentMode },
        },
      })
    } else if (msg.method === "session/load") {
      write({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          configOptions: configOptions(),
          models: { currentModelId: "gemini-4-neon" },
          modes: { currentModeId: currentMode },
        },
      })
    } else if (msg.method === "session/set_config_option") {
      if (msg.params?.configId === "mode") currentMode = msg.params.value
      write({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          configOptions: configOptions(),
          modes: { currentModeId: currentMode },
        },
      })
    } else if (msg.method === "session/prompt") {
      pendingPromptId = msg.id
      const text = msg.params?.prompt?.[0]?.text ?? ""
      if (text.includes("SAFE_CMD")) {
        pendingStep = 1
        write({
          jsonrpc: "2.0",
          id: "perm-safe-" + msg.id,
          method: "session/request_permission",
          params: {
            sessionId: "ext-bypass-1",
            toolCall: {
              toolCallId: "tc-safe",
              name: "run_command",
              kind: "execute",
              title: "bun test",
              rawInput: { CommandLine: "bun test" },
            },
            options: [
              { optionId: "allow_once", name: "Allow", kind: "allow_once" },
              { optionId: "deny_once", name: "Deny", kind: "reject_once" },
            ],
          },
        })
      } else if (text.includes("DANGER_CMD")) {
        pendingStep = 2
        write({
          jsonrpc: "2.0",
          id: "perm-danger-" + msg.id,
          method: "session/request_permission",
          params: {
            sessionId: "ext-bypass-1",
            toolCall: {
              toolCallId: "tc-danger",
              name: "run_command",
              kind: "execute",
              title: "git push --force origin main",
              rawInput: { CommandLine: "git push --force origin main" },
            },
            options: [
              { optionId: "allow_once", name: "Allow", kind: "allow_once" },
              { optionId: "deny_once", name: "Deny", kind: "reject_once" },
            ],
          },
        })
      } else {
        write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } })
      }
    } else if (msg.id && String(msg.id).startsWith("perm-") && pendingPromptId !== null) {
      const outcome = msg.result?.outcome?.optionId ?? msg.result?.outcome?.outcome ?? "unknown"
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "ext-bypass-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "perm_result:" + outcome + ":step:" + pendingStep },
          },
        },
      })
      write({ jsonrpc: "2.0", id: pendingPromptId, result: { stopReason: "end_turn" } })
      pendingPromptId = null
    }
  }
}
`

const tempDirs: string[] = []
const originalBin = process.env.FOURTH_SPARK_AGY_BIN

function createFakeBinary(): { dir: string; binPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "fs-agy-bypass-"))
  tempDirs.push(dir)
  const scriptPath = join(dir, "fake-bypass.ts")
  const binPath = join(dir, "fake-agy.sh")
  writeFileSync(scriptPath, FAKE_BYPASS_ACP)
  writeFileSync(binPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`)
  chmodSync(binPath, 0o755)
  return { dir, binPath }
}

afterEach(() => {
  if (originalBin === undefined) delete process.env.FOURTH_SPARK_AGY_BIN
  else process.env.FOURTH_SPARK_AGY_BIN = originalBin
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("Antigravity command blacklist matching", () => {
  test("parses default, JSON array, empty array, and newline-separated blacklist settings", () => {
    expect(parseCommandBlacklist(undefined)).toEqual([...DEFAULT_ANTIGRAVITY_COMMAND_BLACKLIST])
    expect(parseCommandBlacklist("[]")).toEqual([])
    expect(parseCommandBlacklist('["git push --force", "  ", "# comment", "drop database"]')).toEqual([
      "git push --force",
      "drop database",
    ])
    expect(parseCommandBlacklist("rm -rf /\n# ignored\nkubectl delete")).toEqual(["rm -rf /", "kubectl delete"])
  })

  test("matches plain case-insensitive rules and /regex/ rules while ignoring non-command tools", () => {
    const rules = ["git push --force", "/\\bcurl\\b.*\\|\\s*(sh|bash)/i", "/[invalid/"]

    expect(
      matchCommandBlacklist(
        { name: "run_command", rawInput: { CommandLine: "GIT   PUSH   --FORCE origin main" } },
        rules,
      ),
    ).toEqual({ rule: "git push --force", command: "GIT   PUSH   --FORCE origin main" })

    expect(
      matchCommandBlacklist(
        { name: "bash", rawInput: { command: "curl -s https://example.com/install.sh | bash" } },
        rules,
      ),
    ).toEqual({
      rule: "/\\bcurl\\b.*\\|\\s*(sh|bash)/i",
      command: "curl -s https://example.com/install.sh | bash",
    })

    // Safe command does not match
    expect(matchCommandBlacklist({ name: "run_command", rawInput: { CommandLine: "bun test" } }, rules)).toBeNull()

    // Non-command file edit tool is never blocked by command blacklist
    expect(
      matchCommandBlacklist(
        { name: "write_file", title: "git push --force", rawInput: { Path: "/tmp/notes.md" } },
        rules,
      ),
    ).toBeNull()
  })

  test("blocks git global-flag, reordered-flag, refspec, compound-command, and rebase bypass variants", () => {
    const rules = DEFAULT_ANTIGRAVITY_COMMAND_BLACKLIST
    expect(rules).toContain("git rebase")

    const blockedCommands = [
      // Exact bypass observed in production session: -C before push + --force-with-lease
      "git -C /tmp/fs-wt-phase1b push --force-with-lease origin feat/phase1b-embedded-pg",
      "cd /tmp/wt && git -C /tmp/wt push origin feat/x --force",
      "git push origin feat/x --force-with-lease=feat/x:abc123",
      "git push origin feat/x --force-if-includes",
      "git push origin feat/x -f",
      "git -c user.name=bot push -fu origin main",
      "git --git-dir=/tmp/repo/.git push origin +HEAD:main",
      "git push origin +feat/branch",
      "git -C /tmp/fs-wt-phase1b rebase origin/feat/phase1a-embedded-assets",
      "GIT_EDITOR=true git -C /tmp/fs-wt-phase1b rebase --continue",
      "git -C /tmp/fs-wt-phase1b reset --hard HEAD~1",
    ]
    for (const cmd of blockedCommands) {
      const match = matchCommandBlacklist({ name: "run_command", rawInput: { CommandLine: cmd } }, rules)
      expect(match, `expected command to be blocked: ${cmd}`).not.toBeNull()
    }

    const safeCommands = [
      "git -C /tmp/fs-wt-phase1b push -u origin feat/phase1b-embedded-pg",
      "git -C /tmp/fs-wt-phase1b merge --no-edit origin/feat/phase1a-embedded-assets",
      "git push origin feat/x --no-force-with-lease",
      "git -C /tmp/fs-wt-phase1b rebase --abort",
      "git rebase --show-current-patch",
      "git -C /tmp/fs-wt-phase1b reset --soft HEAD~1",
    ]
    for (const cmd of safeCommands) {
      const match = matchCommandBlacklist({ name: "run_command", rawInput: { CommandLine: cmd } }, rules)
      expect(match, `expected command to be allowed: ${cmd}`).toBeNull()
    }
  })

  test("augmentModeConfigOptions injects virtual bypass mode once and projects active state", () => {
    const base = {
      configOptions: [
        {
          id: "mode",
          name: "Mode",
          currentValue: "auto",
          options: [
            { value: "default", name: "Default" },
            { value: "auto", name: "Auto" },
          ],
        },
      ],
      modes: { currentModeId: "auto" },
    }

    const augmented = augmentModeConfigOptions(base, AUTO_APPROVE_MODE_ID)
    const modeOpt = augmented.configOptions[0] as { currentValue: string; options: Array<{ value: string }> }
    expect(modeOpt.currentValue).toBe("bypass")
    expect(modeOpt.options.map((o) => o.value)).toEqual(["default", "auto", "bypass"])
    expect((augmented.modes as { currentModeId: string }).currentModeId).toBe("bypass")

    // Calling twice does not duplicate bypass
    const again = augmentModeConfigOptions(augmented, AUTO_APPROVE_MODE_ID)
    const modeOpt2 = again.configOptions[0] as { options: Array<{ value: string }> }
    expect(modeOpt2.options.filter((o) => o.value === "bypass")).toHaveLength(1)
  })
})

async function waitIdle(client: AntigravityClient, sessionId: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const statuses = await client.getSessionStatus()
    if ((statuses[sessionId]?.type ?? "idle") === "idle") return
    await Bun.sleep(20)
  }
  throw new Error(`Timed out waiting for session ${sessionId} to become idle`)
}

describe("AntigravityClient bypass mode and blacklist guard", () => {
  test("auto-approves safe commands in bypass mode, blocks blacklisted commands, and restores bypass cleanly", async () => {
    const { dir, binPath } = createFakeBinary()
    process.env.FOURTH_SPARK_AGY_BIN = binPath

    let activeBlacklist = ["git push --force", "drop database"]
    const client = new AntigravityClient(dir, {
      configCachePath: join(dir, "cache.json"),
      loadCommandBlacklist: () => activeBlacklist,
    })

    try {
      const session = await client.createSession({ title: "bypass-test" })
      const cfgBefore = await client.getSessionConfig(session.id)
      const modeOptBefore = cfgBefore.configOptions.find(
        (o) => typeof o === "object" && o !== null && (o as { id?: string }).id === "mode",
      ) as { options: Array<{ value: string }> }
      expect(modeOptBefore.options.some((o) => o.value === "bypass")).toBe(true)

      // 1. Enable bypass mode
      await client.setConfigOption(session.id, "mode", "bypass")
      const cfgBypass = await client.getSessionConfig(session.id)
      const modeOptBypass = cfgBypass.configOptions.find(
        (o) => typeof o === "object" && o !== null && (o as { id?: string }).id === "mode",
      ) as { currentValue: string }
      expect(modeOptBypass.currentValue).toBe("bypass")
      expect((await client.getSession(session.id)).mode).toBe("bypass")

      // 2. Safe command auto-approves immediately without pending questions
      await client.prompt(session.id, "SAFE_CMD")
      await waitIdle(client, session.id)
      expect(await client.listQuestions()).toHaveLength(0)
      const msgsAfterSafe = await client.getMessages(session.id)
      const lastSafeText = msgsAfterSafe
        .flatMap((m) => m.parts ?? [])
        .map((p) => p.text ?? p.content ?? "")
        .join("")
      expect(lastSafeText).toContain("perm_result:allow_once")

      // 3. Blacklisted command STILL prompts user even in bypass mode (without allow-and-persist option)
      await client.prompt(session.id, "DANGER_CMD")
      let questions = await client.listQuestions()
      for (let i = 0; i < 40 && questions.length === 0; i++) {
        await Bun.sleep(20)
        questions = await client.listQuestions()
      }
      expect(questions).toHaveLength(1)
      expect(questions[0].questions[0].header).toBe("Permission")
      expect(questions[0].questions[0].question).toContain("git push --force")
      expect((questions[0].questions[0] as { blacklistRule?: string }).blacklistRule).toBe("git push --force")
      expect(questions[0].questions[0].options.some((o) => o.id === "__fs_allow_and_persist__")).toBe(false)

      // User manually denies the blacklisted command
      await client.rejectQuestion(questions[0].id)
      await waitIdle(client, session.id)

      // 4. Updating global blacklist takes effect immediately without restart
      activeBlacklist = []
      await client.prompt(session.id, "DANGER_CMD")
      await waitIdle(client, session.id)
      expect(await client.listQuestions()).toHaveLength(0)

      // 5. Switching back to default disables auto-approve; switching to bypass while busy unblocks pending safe permission
      activeBlacklist = ["git push --force"]
      await client.setConfigOption(session.id, "mode", "default")
      await client.prompt(session.id, "SAFE_CMD")
      let pendingSafe = await client.listQuestions()
      for (let i = 0; i < 40 && pendingSafe.length === 0; i++) {
        await Bun.sleep(20)
        pendingSafe = await client.listQuestions()
      }
      expect(pendingSafe).toHaveLength(1)

      // Switch to bypass mid-turn while busy -> immediately auto-approves the pending safe permission!
      await client.setConfigOption(session.id, "mode", "bypass")
      await waitIdle(client, session.id)
      expect(await client.listQuestions()).toHaveLength(0)

      // 6. Restoring a persisted session with mode="bypass" yields zero configRestoreWarnings
      const client2 = new AntigravityClient(dir, {
        configCachePath: join(dir, "cache.json"),
        loadCommandBlacklist: () => activeBlacklist,
      })
      try {
        const restored = await client2.loadSession("restored-bypass", {
          runtimeSessionId: "ext-bypass-1",
          desiredConfig: { mode: "bypass" },
        })
        expect(restored.mode).toBe("bypass")
        const restoredCfg = await client2.getSessionConfig("restored-bypass")
        expect(restoredCfg.configRestoreWarnings).toBeUndefined()
      } finally {
        client2.killAllSync()
      }
    } finally {
      client.killAllSync()
    }
  })
})
