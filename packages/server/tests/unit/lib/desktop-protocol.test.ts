import { describe, expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { EmbeddedPgError } from "../../../src/db/embedded-pg"
import { DatabaseDowngradeError } from "../../../src/db/migrate"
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

describe("desktop handshake protocol", () => {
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
})
