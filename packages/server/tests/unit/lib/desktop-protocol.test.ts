import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { getRuntimeStatePath } from "../../../src/cli/runtime-state"
import { EmbeddedPgError, type EmbeddedPostgresHandle } from "../../../src/db/embedded-pg"
import { DatabaseDowngradeError } from "../../../src/db/migrate"
import { startServer } from "../../../src/index"
import {
  attachDesktopStdinController,
  classifyDesktopErrorCode,
  DESKTOP_EVENT_PREFIX,
  DESKTOP_PROTOCOL_VERSION,
  type DesktopShutdownReason,
  emitDesktopEvent,
  formatDesktopEvent,
  mapEmbeddedPgProgressToDesktopEvent,
  parseDesktopEventLine,
} from "../../../src/lib/desktop-protocol"
import { InstanceLockError } from "../../../src/lib/instance-lock"
import { logger, reconfigureLogger } from "../../../src/middleware/logger"

describe("desktop handshake protocol", () => {
  const tempDirs: string[] = []
  const savedEnv: Record<string, string | undefined> = {}

  function trackEnv(keys: string[]): void {
    for (const key of keys) {
      if (!(key in savedEnv)) {
        savedEnv[key] = process.env[key]
      }
    }
  }

  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
      delete savedEnv[key]
    }
    reconfigureLogger()
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("formats, emits, and parses phase/ready/error/stopping frames", () => {
    const emitted: string[] = []
    const writer = (line: string) => emitted.push(line)

    emitDesktopEvent({ type: "phase", phase: "pg_download", progress: 42, message: "Downloading PG..." }, writer)
    emitDesktopEvent(
      {
        type: "ready",
        version: "0.9.0",
        pid: 1234,
        host: "127.0.0.1",
        port: 51234,
        url: "http://127.0.0.1:51234",
        db: { mode: "embedded", host: "127.0.0.1", port: 54321, version: "16.16.0" },
      },
      writer,
    )
    emitDesktopEvent({ type: "error", code: "PG_INIT_FAILED", fatal: true, message: "boom" }, writer)
    emitDesktopEvent({ type: "stopping", reason: "DESKTOP_SHUTDOWN" }, writer)

    expect(emitted).toHaveLength(4)
    for (const line of emitted) {
      expect(line.startsWith(DESKTOP_EVENT_PREFIX)).toBe(true)
      expect(line.endsWith("\n")).toBe(true)
      const parsed = parseDesktopEventLine(line)
      expect(parsed).not.toBeNull()
      expect(parsed?.protocol).toBe(DESKTOP_PROTOCOL_VERSION)
    }

    const ready = parseDesktopEventLine(emitted[1])
    expect(ready).toEqual({
      protocol: 1,
      type: "ready",
      version: "0.9.0",
      pid: 1234,
      host: "127.0.0.1",
      port: 51234,
      url: "http://127.0.0.1:51234",
      db: { mode: "embedded", host: "127.0.0.1", port: 54321, version: "16.16.0" },
    })

    expect(parseDesktopEventLine("random log noise\n")).toBeNull()
    expect(parseDesktopEventLine(`${DESKTOP_EVENT_PREFIX}{invalid\n`)).toBeNull()
    expect(formatDesktopEvent({ type: "phase", phase: "migrate" })).toBe(
      `${DESKTOP_EVENT_PREFIX}{"protocol":1,"type":"phase","phase":"migrate"}\n`,
    )
  })

  test("maps embedded PG progress events to desktop phase events", () => {
    expect(mapEmbeddedPgProgressToDesktopEvent({ phase: "pg_download", message: "dl", progress: 120 })).toEqual({
      type: "phase",
      phase: "pg_download",
      progress: 100,
      message: "dl",
    })
    expect(mapEmbeddedPgProgressToDesktopEvent({ phase: "pg_extract", message: "extract" })).toEqual({
      type: "phase",
      phase: "pg_init",
      message: "extract",
    })
    expect(mapEmbeddedPgProgressToDesktopEvent({ phase: "pg_initdb", message: "initdb" })).toEqual({
      type: "phase",
      phase: "pg_init",
      message: "initdb",
    })
    expect(mapEmbeddedPgProgressToDesktopEvent({ phase: "pg_start", message: "start" })).toEqual({
      type: "phase",
      phase: "pg_start",
      message: "start",
    })
    expect(mapEmbeddedPgProgressToDesktopEvent({ phase: "pg_ready", message: "ready" })).toBeNull()
  })

  test("classifies structured error codes", () => {
    expect(classifyDesktopErrorCode(new EmbeddedPgError("ROOT_NOT_ALLOWED", "no root"))).toBe("ROOT_NOT_ALLOWED")
    expect(
      classifyDesktopErrorCode(new InstanceLockError({ pid: 1, token: "t", startedAt: 0, role: "serve", at: 0 })),
    ).toBe("INSTANCE_LOCKED")
    expect(classifyDesktopErrorCode(new DatabaseDowngradeError(["0024_newer"], "0023_current"))).toBe(
      "DATABASE_DOWNGRADE",
    )
    expect(classifyDesktopErrorCode(new Error("generic"))).toBe("STARTUP_FAILED")
  })

  test("stdin controller triggers DESKTOP_SHUTDOWN on chunked JSON command (at most once)", async () => {
    const stream = new PassThrough()
    const reasons: DesktopShutdownReason[] = []
    const invalid: string[] = []

    const controller = attachDesktopStdinController({
      stdin: stream,
      onShutdown: (reason) => reasons.push(reason),
      onInvalidLine: (line) => invalid.push(line),
    })

    stream.write("not-json\n")
    stream.write('{"type":"ping"}\n')
    stream.write('{"type":')
    stream.write('"shutdown"}\n')
    // Subsequent EOF must not trigger a second shutdown
    stream.end()

    await new Promise((r) => setTimeout(r, 20))
    controller.detach()

    expect(invalid).toEqual(["not-json", '{"type":"ping"}'])
    expect(reasons).toEqual(["DESKTOP_SHUTDOWN"])
  })

  test("stdin EOF watchdog triggers PARENT_DISCONNECTED when parent closes stdin", async () => {
    const stream = new PassThrough()
    const reasons: DesktopShutdownReason[] = []

    const controller = attachDesktopStdinController({
      stdin: stream,
      onShutdown: (reason) => reasons.push(reason),
    })

    stream.end()
    await new Promise((r) => setTimeout(r, 20))
    controller.detach()

    expect(reasons).toEqual(["PARENT_DISCONNECTED"])
  })

  test("detach prevents further shutdown callbacks on EOF", async () => {
    const stream = new PassThrough()
    const reasons: DesktopShutdownReason[] = []

    const controller = attachDesktopStdinController({
      stdin: stream,
      onShutdown: (reason) => reasons.push(reason),
    })

    controller.detach()
    stream.write('{"type":"shutdown"}\n')
    stream.end()
    await new Promise((r) => setTimeout(r, 20))

    expect(reasons).toEqual([])
  })

  test("P1 startup shutdown race: shutdown during PG startup emits stopping without error frame and stops late PG", async () => {
    trackEnv([
      "FOURTH_SPARK_DATA_DIR",
      "FOURTH_SPARK_MANAGED_BY_DESKTOP",
      "FOURTH_SPARK_NO_UPDATE_CHECK",
      "DATABASE_URL",
    ])
    delete process.env.DATABASE_URL

    const dataDir = mkdtempSync(join(tmpdir(), "fs-startup-race-test-"))
    tempDirs.push(dataDir)

    const stdin = new PassThrough()
    const emitted: string[] = []
    let latePgStopCalls = 0
    let abortObserved = false

    const server = await startServer({
      port: 0,
      host: "127.0.0.1",
      dataDir,
      managedByDesktop: true,
      skipSignalHandlers: true,
      desktopStdin: stdin,
      desktopStdout: (line) => emitted.push(line),
      startEmbeddedPostgresFn: async (opts) => {
        // Trigger desktop shutdown while embedded PG is still starting up
        opts?.signal?.addEventListener("abort", () => {
          abortObserved = true
        })
        stdin.write('{"type":"shutdown"}\n')
        await new Promise((r) => setTimeout(r, 30))

        // Even if a handle resolves late after shutdown began, startServer must stop it!
        const fakeHandle: EmbeddedPostgresHandle = {
          pid: 999999,
          port: 54399,
          host: "127.0.0.1",
          user: "fourth_spark",
          database: "fourth_spark",
          version: "16.16.0",
          binDir: "/tmp/fake-pg/bin",
          pgDataDir: join(dataDir, "pg", "data", "16"),
          logFile: join(dataDir, "logs", "postgres.log"),
          connectionUrl: "postgresql://fourth_spark@127.0.0.1:54399/fourth_spark",
          stop: async () => {
            latePgStopCalls += 1
          },
        }
        return fakeHandle
      },
    })

    expect(server.port).toBe(0)
    expect(abortObserved).toBe(true)
    expect(latePgStopCalls).toBeGreaterThanOrEqual(1)

    const frames = emitted.map((line) => parseDesktopEventLine(line))
    expect(frames.some((f) => f?.type === "stopping" && f.reason === "DESKTOP_SHUTDOWN")).toBe(true)
    expect(frames.some((f) => f?.type === "error")).toBe(false)
    expect(frames.some((f) => f?.type === "ready")).toBe(false)
    expect(existsSync(getRuntimeStatePath({ FOURTH_SPARK_DATA_DIR: dataDir }))).toBe(false)
  })

  test("P1 startup shutdown race: aborted PG startup throwing START_ABORTED never emits error frame after stopping", async () => {
    trackEnv([
      "FOURTH_SPARK_DATA_DIR",
      "FOURTH_SPARK_MANAGED_BY_DESKTOP",
      "FOURTH_SPARK_NO_UPDATE_CHECK",
      "DATABASE_URL",
    ])
    delete process.env.DATABASE_URL

    const dataDir = mkdtempSync(join(tmpdir(), "fs-startup-abort-test-"))
    tempDirs.push(dataDir)

    const stdin = new PassThrough()
    const emitted: string[] = []

    const server = await startServer({
      port: 0,
      host: "127.0.0.1",
      dataDir,
      managedByDesktop: true,
      skipSignalHandlers: true,
      desktopStdin: stdin,
      desktopStdout: (line) => emitted.push(line),
      startEmbeddedPostgresFn: async (opts) => {
        return new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener("abort", () => {
            reject(new EmbeddedPgError("START_ABORTED", "aborted"))
          })
          // Simulate parent process disconnecting mid-startup
          stdin.end()
        })
      },
    })

    expect(server.port).toBe(0)
    const frames = emitted.map((line) => parseDesktopEventLine(line))
    expect(frames.some((f) => f?.type === "stopping" && f.reason === "PARENT_DISCONNECTED")).toBe(true)
    expect(frames.some((f) => f?.type === "error")).toBe(false)
  })

  test("P2 logger reconfigureLogger dynamically switches away from stdout when desktop mode activates with LOG_PRETTY=1", () => {
    trackEnv(["FOURTH_SPARK_DATA_DIR", "FOURTH_SPARK_MANAGED_BY_DESKTOP", "LOG_PRETTY"])
    const dataDir = mkdtempSync(join(tmpdir(), "fs-logger-reconfig-test-"))
    tempDirs.push(dataDir)

    process.env.FOURTH_SPARK_DATA_DIR = dataDir
    process.env.LOG_PRETTY = "1"
    process.env.FOURTH_SPARK_MANAGED_BY_DESKTOP = "1"
    reconfigureLogger()

    const stdoutChunks: string[] = []
    const origStdoutWrite = process.stdout.write.bind(process.stdout)
    const origStderrWrite = process.stderr.write.bind(process.stderr)
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdoutChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf-8"))
      return true
    }) as typeof process.stdout.write
    process.stderr.write = (() => true) as typeof process.stderr.write

    try {
      logger.info({ test: true }, "desktop-mode-log-check")
    } finally {
      process.stdout.write = origStdoutWrite
      process.stderr.write = origStderrWrite
    }

    expect(stdoutChunks).toEqual([])
    const logContent = readFileSync(join(dataDir, "logs", "server.log"), "utf-8")
    expect(logContent).toContain("desktop-mode-log-check")
  })
})
