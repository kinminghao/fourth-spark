import { describe, expect, test } from "bun:test"
import {
  DESKTOP_EVENT_PREFIX,
  type DesktopEventEnvelope,
  DesktopProtocolLineParser,
  formatDesktopShutdownCommand,
  MIGRATE_EVENT_PREFIX,
  type MigrateEventEnvelope,
  MigrateProtocolLineParser,
  parseDesktopEventLine,
  parseMigrateEventLine,
} from "../../src/shared/desktop-protocol"

describe("desktop-protocol", () => {
  test("parses valid phase, ready, error, and stopping frames", () => {
    const phase = parseDesktopEventLine(
      `${DESKTOP_EVENT_PREFIX}${JSON.stringify({
        protocol: 1,
        type: "phase",
        phase: "pg_download",
        progress: 62.7,
        message: "Downloading PostgreSQL 16",
      })}\n`,
    )
    expect(phase).toEqual({
      protocol: 1,
      type: "phase",
      phase: "pg_download",
      progress: 63,
      message: "Downloading PostgreSQL 16",
    })

    const ready = parseDesktopEventLine(
      `${DESKTOP_EVENT_PREFIX}${JSON.stringify({
        protocol: 1,
        type: "ready",
        version: "0.21.0",
        pid: 4321,
        host: "127.0.0.1",
        port: 3000,
        url: "http://127.0.0.1:3000",
        db: { mode: "embedded", host: "127.0.0.1", port: 55432, version: "16.16.0" },
      })}`,
    )
    expect(ready).toEqual({
      protocol: 1,
      type: "ready",
      version: "0.21.0",
      pid: 4321,
      host: "127.0.0.1",
      port: 3000,
      url: "http://127.0.0.1:3000",
      db: { mode: "embedded", host: "127.0.0.1", port: 55432, version: "16.16.0" },
    })

    const err = parseDesktopEventLine(
      `${DESKTOP_EVENT_PREFIX}${JSON.stringify({
        protocol: 1,
        type: "error",
        code: "INSTANCE_LOCKED",
        fatal: true,
        message: "Another instance is already running",
      })}`,
    )
    expect(err).toEqual({
      protocol: 1,
      type: "error",
      code: "INSTANCE_LOCKED",
      fatal: true,
      message: "Another instance is already running",
    })

    const stopping = parseDesktopEventLine(
      `${DESKTOP_EVENT_PREFIX}${JSON.stringify({
        protocol: 1,
        type: "stopping",
        reason: "DESKTOP_SHUTDOWN",
      })}`,
    )
    expect(stopping).toEqual({
      protocol: 1,
      type: "stopping",
      reason: "DESKTOP_SHUTDOWN",
    })
  })

  test("clamps progress into 0..100 and rejects malformed or wrong-version frames", () => {
    const clamped = parseDesktopEventLine(
      `${DESKTOP_EVENT_PREFIX}${JSON.stringify({ protocol: 1, type: "phase", phase: "pg_download", progress: 150 })}`,
    )
    expect(clamped?.type === "phase" && clamped.progress).toBe(100)

    expect(parseDesktopEventLine("plain log line")).toBeNull()
    expect(parseDesktopEventLine(`${DESKTOP_EVENT_PREFIX}{not-json`)).toBeNull()
    expect(
      parseDesktopEventLine(`${DESKTOP_EVENT_PREFIX}${JSON.stringify({ protocol: 2, type: "stopping", reason: "x" })}`),
    ).toBeNull()
    expect(
      parseDesktopEventLine(`${DESKTOP_EVENT_PREFIX}${JSON.stringify({ protocol: 1, type: "unknown" })}`),
    ).toBeNull()
    expect(
      parseDesktopEventLine(`${DESKTOP_EVENT_PREFIX}${JSON.stringify({ protocol: 1, type: "phase", phase: "bad" })}`),
    ).toBeNull()
  })

  test("DesktopProtocolLineParser handles half-packets, sticky packets, CRLF, and noise lines", () => {
    const events: DesktopEventEnvelope[] = []
    const noise: string[] = []
    const parser = new DesktopProtocolLineParser({
      onEvent: (ev) => events.push(ev),
      onNoiseLine: (line) => noise.push(line),
    })

    const frame1 = `${DESKTOP_EVENT_PREFIX}${JSON.stringify({ protocol: 1, type: "phase", phase: "pg_init" })}`
    const frame2 = `${DESKTOP_EVENT_PREFIX}${JSON.stringify({ protocol: 1, type: "phase", phase: "pg_start" })}`
    const frame3 = `${DESKTOP_EVENT_PREFIX}${JSON.stringify({ protocol: 1, type: "stopping", reason: "EOF" })}`

    // Split frame1 in half + sticky packet with noise and frame2 + trailing frame3 without newline
    parser.feed(frame1.slice(0, 25))
    expect(events).toHaveLength(0)

    parser.feed(`${frame1.slice(25)}\r\nrandom stdout noise\n${frame2}\n${frame3}`)
    expect(events).toHaveLength(2)
    expect(noise).toEqual(["random stdout noise"])

    parser.flush()
    expect(events).toHaveLength(3)
    expect(events[0].type).toBe("phase")
    expect(events[1].type).toBe("phase")
    expect(events[2]).toEqual({ protocol: 1, type: "stopping", reason: "EOF" })
  })

  test("formatDesktopShutdownCommand returns NDJSON shutdown command", () => {
    expect(formatDesktopShutdownCommand()).toBe('{"type":"shutdown"}\n')
  })

  test("parseMigrateEventLine and MigrateProtocolLineParser handle progress, done, error, half-packets, and noise", () => {
    const events: MigrateEventEnvelope[] = []
    const noise: string[] = []
    const parser = new MigrateProtocolLineParser({
      onEvent: (ev) => events.push(ev),
      onNoiseLine: (line) => noise.push(line),
    })

    const progressLine = `${MIGRATE_EVENT_PREFIX}${JSON.stringify({
      protocol: 1,
      type: "progress",
      step: "docker_start",
      message: "Starting stopped container",
    })}`
    const doneLine = `${MIGRATE_EVENT_PREFIX}${JSON.stringify({
      protocol: 1,
      type: "done",
      step: "done",
      message: "Done",
      report: {
        container: "fourth-spark-db",
        dumpPath: "/tmp/a.dump",
        sourceTables: ["users"],
        targetTables: ["users"],
        missingTables: [],
      },
    })}`
    const errorLine = `${MIGRATE_EVENT_PREFIX}${JSON.stringify({
      protocol: 1,
      type: "error",
      errorCode: "DOCKER_UNAVAILABLE",
      message: "Docker not running",
    })}`

    parser.feed(progressLine.slice(0, 30))
    expect(events).toHaveLength(0)

    parser.feed(`${progressLine.slice(30)}\r\nrandom noise\n${doneLine}\n${errorLine}`)
    parser.flush()

    expect(noise).toEqual(["random noise"])
    expect(events).toHaveLength(3)
    expect(events[0]).toEqual({
      protocol: 1,
      type: "progress",
      step: "docker_start",
      message: "Starting stopped container",
    })
    expect(events[1].type).toBe("done")
    expect(events[1].report?.sourceTables).toEqual(["users"])
    expect(events[2]).toEqual({
      protocol: 1,
      type: "error",
      errorCode: "DOCKER_UNAVAILABLE",
      message: "Docker not running",
    })

    // Reject done frame without valid report or wrong protocol version
    expect(
      parseMigrateEventLine(
        `${MIGRATE_EVENT_PREFIX}${JSON.stringify({ protocol: 1, type: "done", message: "no report" })}`,
      ),
    ).toBeNull()
    expect(
      parseMigrateEventLine(
        `${MIGRATE_EVENT_PREFIX}${JSON.stringify({ protocol: 99, type: "progress", message: "x" })}`,
      ),
    ).toBeNull()
  })

  test("parseMigrateEventLine preserves optional sourceVolume and usedEphemeralContainer fields while staying backward compatible", () => {
    const withVolume = parseMigrateEventLine(
      `${MIGRATE_EVENT_PREFIX}${JSON.stringify({
        protocol: 1,
        type: "done",
        step: "done",
        message: "Done from volume",
        report: {
          container: "fourth-spark-migrate-tmp-123-1700000000000",
          dumpPath: "/tmp/a.dump",
          sourceTables: ["users", "sessions"],
          targetTables: ["users", "sessions"],
          missingTables: [],
          sourceVolume: "fourth-spark_pgdata",
          usedEphemeralContainer: true,
        },
      })}`,
    )

    expect(withVolume?.type).toBe("done")
    expect(withVolume?.report).toEqual({
      container: "fourth-spark-migrate-tmp-123-1700000000000",
      dumpPath: "/tmp/a.dump",
      sourceTables: ["users", "sessions"],
      targetTables: ["users", "sessions"],
      missingTables: [],
      sourceVolume: "fourth-spark_pgdata",
      usedEphemeralContainer: true,
    })

    // Invalid optional field types are safely omitted without breaking report parsing
    const withBadOptionalTypes = parseMigrateEventLine(
      `${MIGRATE_EVENT_PREFIX}${JSON.stringify({
        protocol: 1,
        type: "done",
        message: "Done legacy",
        report: {
          container: "fourth-spark-db",
          dumpPath: "/tmp/b.dump",
          sourceTables: ["users"],
          targetTables: ["users"],
          missingTables: [],
          sourceVolume: "",
          usedEphemeralContainer: "yes",
        },
      })}`,
    )
    expect(withBadOptionalTypes?.type).toBe("done")
    expect(withBadOptionalTypes?.report).toEqual({
      container: "fourth-spark-db",
      dumpPath: "/tmp/b.dump",
      sourceTables: ["users"],
      targetTables: ["users"],
      missingTables: [],
    })
  })
})
