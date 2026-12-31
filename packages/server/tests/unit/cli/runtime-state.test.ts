import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  clearRuntimeState,
  getRuntimeStatePath,
  type RuntimeState,
  readLiveRuntimeState,
  readRuntimeState,
  resolveConnectHost,
  writeRuntimeState,
} from "../../../src/cli/runtime-state"

describe("cli runtime-state", () => {
  let tempDir: string
  let env: Record<string, string | undefined>

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "fs-runtime-state-test-"))
    env = { FOURTH_SPARK_DATA_DIR: tempDir }
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  test("writes and reads runtime.json atomically", () => {
    const state: RuntimeState = {
      pid: process.pid,
      port: 41234,
      host: "127.0.0.1",
      version: "0.9.0",
      dbMode: "embedded",
      pgPort: 54321,
      pgPid: 99999,
      startedAt: 1735620000000,
    }

    const writtenPath = writeRuntimeState(state, env)
    expect(writtenPath).toBe(getRuntimeStatePath(env))
    expect(existsSync(writtenPath)).toBe(true)
    expect(readRuntimeState(env)).toEqual(state)
  })

  test("readLiveRuntimeState validates pid liveness and filters stale state", () => {
    const state: RuntimeState = {
      pid: 424242,
      port: 3000,
      host: "0.0.0.0",
      version: "0.9.0",
      dbMode: "external",
      pgPort: 5432,
      pgPid: null,
      startedAt: Date.now(),
    }
    writeRuntimeState(state, env)

    expect(readLiveRuntimeState(env, (pid) => pid === 424242)).toEqual(state)
    expect(readLiveRuntimeState(env, () => false)).toBeNull()
  })

  test("readRuntimeState returns null for missing or malformed files", () => {
    expect(readRuntimeState(env)).toBeNull()

    writeFileSync(getRuntimeStatePath(env), "{invalid json")
    expect(readRuntimeState(env)).toBeNull()

    writeFileSync(getRuntimeStatePath(env), JSON.stringify({ pid: -1, port: 3000 }))
    expect(readRuntimeState(env)).toBeNull()
  })

  test("clearRuntimeState honors expectedPid guard", () => {
    const state: RuntimeState = {
      pid: 12345,
      port: 3001,
      host: "127.0.0.1",
      version: "0.9.0",
      dbMode: "embedded",
      pgPort: 5461,
      pgPid: 12346,
      startedAt: Date.now(),
    }
    writeRuntimeState(state, env)

    // Mismatched PID must NOT clobber newer instance's runtime.json
    expect(clearRuntimeState(99999, env)).toBe(false)
    expect(existsSync(getRuntimeStatePath(env))).toBe(true)

    // Matching PID removes runtime.json
    expect(clearRuntimeState(12345, env)).toBe(true)
    expect(existsSync(getRuntimeStatePath(env))).toBe(false)
  })

  test("resolveConnectHost maps wildcard bind addresses to 127.0.0.1", () => {
    expect(resolveConnectHost(undefined)).toBe("127.0.0.1")
    expect(resolveConnectHost("")).toBe("127.0.0.1")
    expect(resolveConnectHost("0.0.0.0")).toBe("127.0.0.1")
    expect(resolveConnectHost("::")).toBe("127.0.0.1")
    expect(resolveConnectHost("127.0.0.1")).toBe("127.0.0.1")
    expect(resolveConnectHost("10.0.0.5")).toBe("10.0.0.5")
  })
})
