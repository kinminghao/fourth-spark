import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseServeCliArgs } from "../../../src/cli"
import { getRuntimeStatePath, writeRuntimeState } from "../../../src/cli/runtime-state"
import { buildServeSpawnCommand, parseStartArgs } from "../../../src/cli/start"
import { collectStatus, formatStatusReport } from "../../../src/cli/status"
import { stopServerInstance } from "../../../src/cli/stop"

describe("cli status / stop / arg parsing", () => {
  let tempDir: string
  let env: Record<string, string | undefined>

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "fs-cli-status-stop-test-"))
    env = { FOURTH_SPARK_DATA_DIR: tempDir }
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  test("parseServeCliArgs parses --port 0, --host, --data-dir, --managed-by-desktop, --no-update-check", () => {
    const parsed = parseServeCliArgs([
      "--port",
      "0",
      "--host=127.0.0.1",
      "--data-dir",
      "/tmp/custom-data",
      "--managed-by-desktop",
      "--no-update-check",
    ])
    expect(parsed).toEqual({
      serverOptions: {
        port: 0,
        host: "127.0.0.1",
        dataDir: "/tmp/custom-data",
        managedByDesktop: true,
        noUpdateCheck: true,
      },
      noUpdateCheck: true,
    })
  })

  test("parseStartArgs supports --port 0 and buildServeSpawnCommand distinguishes bun dev vs compiled binary", () => {
    expect(parseStartArgs(["--port", "0", "--host", "127.0.0.1", "--data-dir=/tmp/d"])).toEqual({
      port: 0,
      host: "127.0.0.1",
      dataDir: "/tmp/d",
      noUpdateCheck: false,
    })

    // Compiled standalone binary
    expect(
      buildServeSpawnCommand(["--port", "0"], "/usr/local/bin/fourth-spark", [
        "bun",
        "/$bunfs/root/fourth-spark",
        "start",
      ]),
    ).toEqual({
      command: "/usr/local/bin/fourth-spark",
      args: ["serve", "--port", "0"],
    })

    // Dev mode: `bun run src/cli.ts start`
    const fakeScript = join(tempDir, "cli.ts")
    writeFileSync(fakeScript, "// cli")
    expect(buildServeSpawnCommand(["--port", "3000"], "/opt/homebrew/bin/bun", ["bun", fakeScript, "start"])).toEqual({
      command: "/opt/homebrew/bin/bun",
      args: [fakeScript, "serve", "--port", "3000"],
    })
  })

  test("collectStatus probes real port from runtime.json and checks embedded PG", async () => {
    writeRuntimeState(
      {
        pid: 1001,
        port: 49152,
        host: "0.0.0.0",
        version: "0.9.5",
        dbMode: "embedded",
        pgPort: 54999,
        pgPid: 1002,
        startedAt: Date.now(),
      },
      env,
    )

    const fetchedUrls: string[] = []
    const fakeFetch = (async (input: string | URL | Request) => {
      fetchedUrls.push(String(input))
      return new Response(JSON.stringify({ status: "ok", version: "0.9.5" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }) as typeof fetch

    const report = await collectStatus({
      env,
      isAlive: (pid) => pid === 1001 || pid === 1002,
      fetchFn: fakeFetch,
      checkPgTcp: async (_host, port) => port === 54999,
      checkPgIsReady: () => false,
    })

    expect(fetchedUrls).toEqual(["http://127.0.0.1:49152/api/health?fast=1"])
    expect(report.server.running).toBe(true)
    expect(report.server.port).toBe(49152)
    expect(report.api.reachable).toBe(true)
    expect(report.database.mode).toBe("embedded")
    expect(report.database.running).toBe(true)
    expect(report.database.detail).toContain("PID 1002")
    expect(report.database.detail).toContain("54999")

    const text = formatStatusReport(report)
    expect(text).toContain("http://127.0.0.1:49152")
    expect(text).toContain("reachable (0.9.5)")
    expect(text).toContain("embedded (running")
  })

  test("collectStatus reports external DATABASE_URL mode accurately", async () => {
    const extEnv = { ...env, DATABASE_URL: "postgresql://user:pw@db.internal:5432/fs" }
    writeRuntimeState(
      {
        pid: 2001,
        port: 3100,
        host: "127.0.0.1",
        version: "0.9.5",
        dbMode: "external",
        pgPort: 5432,
        pgPid: null,
        startedAt: Date.now(),
      },
      extEnv,
    )

    const report = await collectStatus({
      env: extEnv,
      isAlive: (pid) => pid === 2001,
      fetchFn: (async () =>
        new Response(JSON.stringify({ status: "ok", version: "0.9.5" }), { status: 200 })) as typeof fetch,
    })

    expect(report.database.mode).toBe("external")
    expect(report.database.running).toBe(true)
    expect(report.database.detail).toBe("external (connected, port 5432)")
  })

  test("stopServerInstance sends SIGTERM, cleans orphan pgPid via SIGINT, and skips docker for embedded mode", async () => {
    writeRuntimeState(
      {
        pid: 5001,
        port: 41000,
        host: "127.0.0.1",
        version: "0.9.5",
        dbMode: "embedded",
        pgPort: 54321,
        pgPid: 5002,
        startedAt: Date.now(),
      },
      env,
    )

    const alive = new Set([5001, 5002])
    const signals: Array<{ pid: number; signal: NodeJS.Signals }> = []
    let dockerDownCalled = false

    const result = await stopServerInstance({
      env,
      isAlive: (pid) => alive.has(pid),
      sendSignal: (pid, signal) => {
        signals.push({ pid, signal })
        if (pid === 5001 && signal === "SIGTERM") alive.delete(5001)
        if (pid === 5002 && signal === "SIGINT") alive.delete(5002)
      },
      sleep: async () => {},
      runDockerDown: () => {
        dockerDownCalled = true
      },
      log: () => {},
      gracefulTimeoutMs: 50,
      pgFastTimeoutMs: 50,
      pollIntervalMs: 5,
    })

    expect(signals).toEqual([
      { pid: 5001, signal: "SIGTERM" },
      { pid: 5002, signal: "SIGINT" },
    ])
    expect(result.serverStopped).toBe(true)
    expect(result.serverForceKilled).toBe(false)
    expect(result.orphanPgPid).toBe(5002)
    expect(result.orphanPgStopped).toBe(true)
    expect(result.dockerDownRan).toBe(false)
    expect(dockerDownCalled).toBe(false)
    expect(existsSync(getRuntimeStatePath(env))).toBe(false)
  })

  test("stopServerInstance escalates to SIGKILL on timeout and invokes docker down only in docker mode", async () => {
    writeRuntimeState(
      {
        pid: 6001,
        port: 3000,
        host: "127.0.0.1",
        version: "0.9.5",
        dbMode: "docker",
        pgPort: 5460,
        pgPid: null,
        startedAt: Date.now(),
      },
      env,
    )

    const alive = new Set([6001])
    const signals: Array<{ pid: number; signal: NodeJS.Signals }> = []
    let dockerDownCalled = false

    const result = await stopServerInstance({
      env,
      isAlive: (pid) => alive.has(pid),
      sendSignal: (pid, signal) => {
        signals.push({ pid, signal })
        if (signal === "SIGKILL") alive.delete(pid)
      },
      sleep: async (ms) => {
        await new Promise((r) => setTimeout(r, ms))
      },
      runDockerDown: () => {
        dockerDownCalled = true
      },
      log: () => {},
      gracefulTimeoutMs: 25,
      pollIntervalMs: 5,
    })

    expect(signals).toEqual([
      { pid: 6001, signal: "SIGTERM" },
      { pid: 6001, signal: "SIGKILL" },
    ])
    expect(result.serverForceKilled).toBe(true)
    expect(result.serverStopped).toBe(true)
    expect(result.dockerDownRan).toBe(true)
    expect(dockerDownCalled).toBe(true)
  })
})
