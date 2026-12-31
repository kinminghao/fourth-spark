import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// auth-files resolves HOME/XDG paths when its module is first loaded, and the
// bun test runner shares one module registry across files, so this suite runs
// the real modules in an isolated child process with HOME pointed at a temp dir.
const SRC = join(import.meta.dir, "../../../src")
const workDir = mkdtempSync(join(tmpdir(), "auth-files-test-"))
const home = join(workDir, "home")
const xdg = join(workDir, "xdg")

const FIXTURE = `
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  loadAccounts,
  readApiKeyEntry,
  readAuthAnthropic,
  readAuthEntry,
  removeAuthEntry,
  saveAccounts,
  writeApiKeyEntry,
  writeAuthAnthropic,
  writeAuthEntry,
} from ${JSON.stringify(join(SRC, "lib/auth-files"))}
import { switchToAccount } from ${JSON.stringify(join(SRC, "lib/account-switcher"))}
import { removeAccount } from ${JSON.stringify(join(SRC, "lib/account-store"))}

const home = process.env.HOME
const xdg = process.env.XDG_DATA_HOME
const authPath = join(xdg, "opencode", "auth.json")
const accountsPath = join(home, ".config", "opencode", "claude-accounts.json")
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"))

const result = {}

await writeAuthEntry("anthropic", { kind: "full", refresh: "r1", access: "a1", expires: 111 })
const expectedBytes = JSON.stringify({ anthropic: { type: "oauth", access: "a1", refresh: "r1", expires: 111 } }, null, 2)
result.expectedByteEqual = readFileSync(authPath, "utf8") === expectedBytes

await writeAuthAnthropic({ refresh: "r1", access: "a1", expires: 111 })
result.wrapperBareByteEqual = readFileSync(authPath, "utf8") === expectedBytes

result.entryRead = await readAuthEntry("anthropic")
result.anthropicRead = await readAuthAnthropic()
result.missingEntry = (await readAuthEntry("does-not-exist")) ?? null

await writeApiKeyEntry("opencode-go", "oc_sk_key1")
const expectedApiBytes = JSON.stringify(
  {
    anthropic: { type: "oauth", access: "a1", refresh: "r1", expires: 111 },
    "opencode-go": { type: "api", key: "oc_sk_key1" },
  },
  null,
  2,
)
result.apiKeyByteEqual = readFileSync(authPath, "utf8") === expectedApiBytes
result.apiKeyRead = (await readApiKeyEntry("opencode-go")) ?? null
result.apiKeyMissing = (await readApiKeyEntry("does-not-exist")) ?? null
await removeAuthEntry("opencode-go")
const afterRemoveAuth = readJson(authPath)
result.removeAuthEntry = {
  openCodeGoGone: afterRemoveAuth["opencode-go"] === undefined,
  anthropicIntact: afterRemoveAuth.anthropic?.refresh === "r1",
}

mkdirSync(join(home, ".config", "opencode"), { recursive: true })
writeFileSync(
  accountsPath,
  JSON.stringify({
    version: 1,
    activeId: "acc-a",
    accounts: [
      { id: "acc-a", label: "A", refresh: "rA" },
      { id: "acc-go-1", label: "Go 1", refresh: "oc_sk_1", access: "oc_sk_1", provider: "opencode-go" },
    ],
  }),
)
const migrated = await loadAccounts()
result.migration = migrated.activeIds

writeFileSync(accountsPath, JSON.stringify({ version: 1, activeId: "acc-old", activeIds: { anthropic: "acc-new" }, accounts: [] }))
result.newWins = (await loadAccounts()).activeIds

await saveAccounts(migrated)
const saved = readJson(accountsPath)
result.savedShape = {
  activeIds: saved.activeIds,
  hasActiveId: "activeId" in saved,
  hasOpenaiActiveId: "openaiActiveId" in saved,
}

writeFileSync(
  accountsPath,
  JSON.stringify({
    version: 1,
    activeIds: { "opencode-go": "go-1" },
    accounts: [
      { id: "go-1", label: "Go 1", refresh: "oc_sk_1", access: "oc_sk_1", provider: "opencode-go" },
      { id: "go-2", label: "Go 2", refresh: "oc_sk_2", access: "oc_sk_2", provider: "opencode-go" },
      { id: "acc-legacy", label: "Legacy", refresh: "rA" },
    ],
  }),
)
writeFileSync(authPath, JSON.stringify({ "opencode-go": { type: "api", key: "oc_sk_1" } }))

const switched = await switchToAccount("opencode-go", "go-2")
const afterAccounts = readJson(accountsPath)
const afterAuth = readJson(authPath)
result.switch = {
  returnedId: switched.id,
  activeIdAfter: afterAccounts.activeIds["opencode-go"],
  authKey: afterAuth["opencode-go"].key,
}

try {
  await switchToAccount("opencode-go", "acc-legacy")
  result.mismatchError = null
} catch (err) {
  result.mismatchError = String(err.message)
}

result.removeActive = await removeAccount("go-2")

console.log("FIXTURE_RESULT:" + JSON.stringify(result))
`

type FixtureResult = {
  expectedByteEqual: boolean
  wrapperBareByteEqual: boolean
  entryRead: { access?: string; refresh?: string; expires?: number } | null
  anthropicRead: { access?: string; refresh?: string; expires?: number } | null
  missingEntry: unknown
  apiKeyByteEqual: boolean
  apiKeyRead: string | null
  apiKeyMissing: string | null
  removeAuthEntry: { openCodeGoGone: boolean; anthropicIntact: boolean }
  migration: Record<string, string>
  newWins: Record<string, string>
  savedShape: { activeIds: Record<string, string>; hasActiveId: boolean; hasOpenaiActiveId: boolean }
  switch: {
    returnedId: string
    activeIdAfter: string
    authKey: string
  }
  mismatchError: string | null
  removeActive: { ok: true; label: string } | { ok: false; reason: string }
}

let result: FixtureResult

describe("auth-files and account switching in an isolated process", () => {
  beforeAll(() => {
    mkdirSync(home, { recursive: true })
    mkdirSync(xdg, { recursive: true })
    const scriptPath = join(workDir, "fixture.ts")
    writeFileSync(scriptPath, FIXTURE)
    const proc = Bun.spawnSync([process.execPath, scriptPath], {
      cwd: join(SRC, ".."),
      env: { ...process.env, HOME: home, XDG_DATA_HOME: xdg },
      stdout: "pipe",
      stderr: "pipe",
    })
    const stdout = proc.stdout.toString()
    const line = stdout.split("\n").find((l) => l.startsWith("FIXTURE_RESULT:"))
    if (!proc.success || !line) {
      throw new Error(`fixture failed (exit ${proc.exitCode})\nstdout:\n${stdout}\nstderr:\n${proc.stderr.toString()}`)
    }
    result = JSON.parse(line.slice("FIXTURE_RESULT:".length)) as FixtureResult
  })

  afterAll(() => {
    rmSync(workDir, { recursive: true, force: true })
  })

  test("writeAuthEntry matches the auth.json bytes", () => {
    expect(result.expectedByteEqual).toBe(true)
    expect(result.wrapperBareByteEqual).toBe(true)
  })

  test("readAuthEntry reads stored oauth entry and ignores missing keys", () => {
    expect(result.entryRead).toEqual({ access: "a1", refresh: "r1", expires: 111 })
    expect(result.anthropicRead).toEqual({ access: "a1", refresh: "r1", expires: 111 })
    expect(result.missingEntry).toBeNull()
  })

  test("writeApiKeyEntry preserves existing entries and matches auth.json bytes", () => {
    expect(result.apiKeyByteEqual).toBe(true)
  })

  test("readApiKeyEntry round-trips and returns null for missing keys", () => {
    expect(result.apiKeyRead).toBe("oc_sk_key1")
    expect(result.apiKeyMissing).toBeNull()
  })

  test("removeAuthEntry removes only the api-key entry", () => {
    expect(result.removeAuthEntry).toEqual({ openCodeGoGone: true, anthropicIntact: true })
  })

  test("loadAccounts migrates legacy activeId fields into activeIds", () => {
    expect(result.migration).toEqual({ anthropic: "acc-a" })
  })

  test("activeIds override legacy fields when both are present", () => {
    expect(result.newWins).toEqual({ anthropic: "acc-new" })
  })

  test("saveAccounts writes the activeIds shape without legacy fields", () => {
    expect(result.savedShape.activeIds).toEqual({ anthropic: "acc-a" })
    expect(result.savedShape.hasActiveId).toBe(false)
    expect(result.savedShape.hasOpenaiActiveId).toBe(false)
  })

  test("switchToAccount writes the target opencode-go key to auth.json", () => {
    expect(result.switch.returnedId).toBe("go-2")
    expect(result.switch.activeIdAfter).toBe("go-2")
    expect(result.switch.authKey).toBe("oc_sk_2")
  })

  test("switchToAccount rejects accounts of a different provider", () => {
    expect(result.mismatchError).toBe("该账号与目标 provider 不一致，拒绝切换")
  })

  test("removeAccount allows removing the active opencode-go account", () => {
    expect(result.removeActive).toEqual({ ok: true, label: "Go 2" })
  })
})
