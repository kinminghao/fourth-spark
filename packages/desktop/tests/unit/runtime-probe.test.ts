import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  probeExistingLocalInstance,
  readLocalRuntimeState,
  resolveRuntimeConnectHost,
} from "../../src/engine/runtime-probe"

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "fs-runtime-probe-test-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("runtime-probe", () => {
  test("resolveRuntimeConnectHost maps wildcard bind addresses to 127.0.0.1", () => {
    expect(resolveRuntimeConnectHost("0.0.0.0")).toBe("127.0.0.1")
    expect(resolveRuntimeConnectHost("::")).toBe("127.0.0.1")
    expect(resolveRuntimeConnectHost("[::]")).toBe("127.0.0.1")
    expect(resolveRuntimeConnectHost("")).toBe("127.0.0.1")
    expect(resolveRuntimeConnectHost("127.0.0.1")).toBe("127.0.0.1")
  })

  test("probes a live and healthy runtime.json instance", async () => {
    const dataDir = makeTempDir()
    writeFileSync(
      join(dataDir, "runtime.json"),
      JSON.stringify({
        pid: process.pid,
        port: 3123,
        host: "0.0.0.0",
        version: "0.21.0",
        dbMode: "embedded",
        pgPort: 55432,
        pgPid: 9876,
        startedAt: Date.now(),
      }),
    )

    expect(readLocalRuntimeState(dataDir)?.port).toBe(3123)

    const probed = await probeExistingLocalInstance({
      dataDir,
      checkPidAlive: () => true,
      fetchFn: (async (url: string | URL | Request) => {
        expect(String(url)).toBe("http://127.0.0.1:3123/api/health?fast=1")
        return new Response(JSON.stringify({ status: "ok", version: "0.21.0" }), { status: 200 })
      }) as unknown as typeof fetch,
    })

    expect(probed).toEqual({
      url: "http://127.0.0.1:3123",
      host: "127.0.0.1",
      port: 3123,
      pid: process.pid,
      version: "0.21.0",
      dbMode: "embedded",
      pgPort: 55432,
    })
  })

  test("returns null when PID is dead or health check fails", async () => {
    const dataDir = makeTempDir()
    writeFileSync(
      join(dataDir, "runtime.json"),
      JSON.stringify({
        pid: 999999,
        port: 3123,
        host: "127.0.0.1",
        version: "0.21.0",
        dbMode: "embedded",
        pgPort: null,
        pgPid: null,
        startedAt: Date.now(),
      }),
    )

    expect(await probeExistingLocalInstance({ dataDir, checkPidAlive: () => false })).toBeNull()
    expect(
      await probeExistingLocalInstance({
        dataDir,
        checkPidAlive: () => true,
        fetchFn: (async () => new Response("error", { status: 503 })) as unknown as typeof fetch,
      }),
    ).toBeNull()
  })
})
