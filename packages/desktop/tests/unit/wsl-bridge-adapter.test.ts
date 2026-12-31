import { afterEach, describe, expect, test } from "bun:test"
import type { ChildProcess, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { EventEmitter } from "node:events"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { PassThrough } from "node:stream"
import { fileURLToPath } from "node:url"
import {
  STATIC_WSL_CLI_INSTALL_SCRIPT,
  STATIC_WSL_IP_SCRIPT,
  STATIC_WSL_LOG_PATH_SCRIPT,
  STATIC_WSL_PID_CHECK_SCRIPT,
  STATIC_WSL_PROBE_SCRIPT,
  STATIC_WSL_RUNTIME_READ_SCRIPT,
  STATIC_WSL_SERVE_SCRIPT,
  STATIC_WSL_SYNC_SCRIPT,
  WslBridgeAdapter,
} from "../../src/engine/wsl-bridge-adapter"
import type { ExecWslFn } from "../../src/engine/wsl-detector"
import type { EngineStatusSnapshot, WslPreflightResult } from "../../src/shared/engine-types"

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "fs-wsl-adapter-test-"))
  tempDirs.push(dir)
  return dir
}

function makeFakeBinary(dir: string, content = Buffer.alloc(64 * 1024, 0x42)): { path: string; sha256: string } {
  const filePath = join(dir, "fourth-spark-linux-x64")
  writeFileSync(filePath, content)
  const sha256 = createHash("sha256").update(content).digest("hex")
  return { path: filePath, sha256 }
}

function makeReadyPreflight(distro = "Ubuntu-24.04"): WslPreflightResult {
  const info = { name: distro, state: "Running", version: 2 as const, isDefault: true, isSystem: false }
  return {
    code: "WSL_READY",
    selectedDistro: distro,
    allDistros: [info],
    userDistros: [info],
    wsl2Distros: [info],
    wsl1Distros: [],
  }
}

interface FakeChild extends EventEmitter {
  stdin: PassThrough
  stdout: PassThrough
  stderr: PassThrough
  killed: boolean
  killCalls: number
  kill: (signal?: NodeJS.Signals | number) => boolean
  emitClose: (code: number | null, signal?: NodeJS.Signals | null) => void
}

function createFakeChild(options?: { autoExitOnKill?: boolean }): FakeChild {
  const emitter = new EventEmitter() as FakeChild
  emitter.stdin = new PassThrough()
  emitter.stdout = new PassThrough()
  emitter.stderr = new PassThrough()
  emitter.killed = false
  emitter.killCalls = 0
  let closed = false

  emitter.emitClose = (code, signal = null) => {
    if (closed) return
    closed = true
    emitter.emit("close", code, signal)
  }

  emitter.kill = () => {
    emitter.killed = true
    emitter.killCalls++
    if (options?.autoExitOnKill !== false) {
      queueMicrotask(() => emitter.emitClose(null, "SIGKILL"))
    }
    return true
  }

  return emitter
}

function emitProtocolFrame(child: FakeChild, payload: Record<string, unknown>): void {
  child.stdout.write(`__FOURTH_SPARK_EVENT__ ${JSON.stringify({ protocol: 1, ...payload })}\n`)
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("WslBridgeAdapter", () => {
  test("propagates preflight failures with structured wslPreflight metadata", async () => {
    const scenarios: Array<{ preflight: WslPreflightResult; expectedCode: string }> = [
      {
        preflight: {
          code: "WSL_NOT_INSTALLED",
          reason: "missing_binary",
          selectedDistro: null,
          allDistros: [],
          userDistros: [],
          wsl2Distros: [],
          wsl1Distros: [],
          recommendedCommand: "wsl --install -d Ubuntu",
        },
        expectedCode: "WSL_NOT_INSTALLED",
      },
      {
        preflight: {
          code: "WSL_NO_DISTRO",
          selectedDistro: null,
          allDistros: [{ name: "docker-desktop", state: "Running", version: 2, isDefault: true, isSystem: true }],
          userDistros: [],
          wsl2Distros: [],
          wsl1Distros: [],
          recommendedCommand: "wsl --install -d Ubuntu-24.04",
        },
        expectedCode: "WSL_NO_DISTRO",
      },
      {
        preflight: {
          code: "WSL_VERSION_1_ONLY",
          selectedDistro: null,
          allDistros: [{ name: "Ubuntu", state: "Stopped", version: 1, isDefault: true, isSystem: false }],
          userDistros: [{ name: "Ubuntu", state: "Stopped", version: 1, isDefault: true, isSystem: false }],
          wsl2Distros: [],
          wsl1Distros: [{ name: "Ubuntu", state: "Stopped", version: 1, isDefault: true, isSystem: false }],
          recommendedCommand: "wsl --set-version Ubuntu 2",
        },
        expectedCode: "WSL_VERSION_1_ONLY",
      },
    ]

    for (const { preflight, expectedCode } of scenarios) {
      const adapter = new WslBridgeAdapter({
        detectWslFn: async () => preflight,
      })
      await expect(adapter.start()).rejects.toThrow()
      const status = adapter.getStatus()
      expect(status.state).toBe("error")
      expect(status.error?.code).toBe(expectedCode)
      expect(status.error?.wslPreflight?.code).toBe(preflight.code)
      expect(status.error?.wslPreflight?.recommendedCommand).toBe(preflight.recommendedCommand)
    }
  })

  test("rejects unsupported WSL architecture (aarch64) and root user (uid=0)", async () => {
    const dir = makeTempDir()
    const bin = makeFakeBinary(dir)

    // aarch64 without arm64 bundled binary -> WSL_ARCH_UNSUPPORTED
    const armAdapter = new WslBridgeAdapter({
      resourcesPath: dir, // no bin/fourth-spark-linux-arm64
      detectWslFn: async () => makeReadyPreflight(),
      execWslFn: async () => ({
        stdout: "__FS_WSL_PROBE__\taarch64\t1000\t\n",
        stderr: "",
        exitCode: 0,
      }),
    })
    await expect(armAdapter.start()).rejects.toThrow(/aarch64/)
    expect(armAdapter.getStatus().error?.code).toBe("WSL_ARCH_UNSUPPORTED")

    // uid=0 -> ROOT_NOT_ALLOWED with /etc/wsl.conf hint
    const rootAdapter = new WslBridgeAdapter({
      binaryPath: bin.path,
      detectWslFn: async () => makeReadyPreflight(),
      execWslFn: async () => ({
        stdout: "__FS_WSL_PROBE__\tx86_64\t0\t\n",
        stderr: "",
        exitCode: 0,
      }),
    })
    await expect(rootAdapter.start()).rejects.toThrow(/\/etc\/wsl\.conf/)
    expect(rootAdapter.getStatus().error?.code).toBe("ROOT_NOT_ALLOWED")
  })

  test("skips sync when SHA-256 matches and succeeds on localhost health probe", async () => {
    const dir = makeTempDir()
    const bin = makeFakeBinary(dir)
    const spawnedCalls: string[][] = []

    const adapter = new WslBridgeAdapter({
      binaryPath: bin.path,
      detectWslFn: async () => makeReadyPreflight("Ubuntu-24.04"),
      pickPortFn: async () => 3100,
      execWslFn: async (args) => {
        if (args.includes(STATIC_WSL_PROBE_SCRIPT)) {
          return { stdout: `__FS_WSL_PROBE__\tx86_64\t1000\t${bin.sha256}\n`, stderr: "", exitCode: 0 }
        }
        return { stdout: "", stderr: "", exitCode: 0 }
      },
      spawnFn: ((_cmd: string, args: string[]) => {
        spawnedCalls.push(args)
        const child = createFakeChild()
        child.stdin.on("data", (buf) => {
          if (buf.toString("utf-8").includes('"shutdown"')) {
            child.emitClose(0)
          }
        })
        queueMicrotask(() => {
          emitProtocolFrame(child, {
            type: "ready",
            version: "0.21.0",
            pid: 4242,
            host: "127.0.0.1",
            port: 3100,
            url: "http://127.0.0.1:3100",
            db: { mode: "embedded", host: "127.0.0.1", port: 54321, version: "16.16.0" },
          })
        })
        return child as unknown as ChildProcess
      }) as typeof spawn,
      fetchFn: (async () =>
        new Response(JSON.stringify({ status: "ok", version: "0.21.0" }), { status: 200 })) as unknown as typeof fetch,
    })

    const ready = await adapter.start()
    expect(ready.url).toBe("http://127.0.0.1:3100")
    expect(ready.wslDistro).toBe("Ubuntu-24.04")
    expect(ready.networkMode).toBe("localhost")
    // Only 1 spawn (serve), zero sync spawn because SHA-256 matched!
    expect(spawnedCalls).toHaveLength(1)
    expect(spawnedCalls[0]).toContain(STATIC_WSL_SERVE_SCRIPT)

    await adapter.stop("DESKTOP_SHUTDOWN")
    expect(adapter.getStatus().state).toBe("stopped")
  })

  test("streams full binary via stdin on SHA-256 miss and handles sync errors & EPIPE", async () => {
    const dir = makeTempDir()
    const payload = Buffer.from("0123456789abcdef".repeat(4096))
    const bin = makeFakeBinary(dir, payload)
    const receivedChunks: Buffer[] = []
    let syncArgSha = ""
    const progressEvents: number[] = []

    const adapter = new WslBridgeAdapter({
      binaryPath: bin.path,
      detectWslFn: async () => makeReadyPreflight(),
      pickPortFn: async () => 3101,
      execWslFn: async (args) => {
        if (args.includes(STATIC_WSL_PROBE_SCRIPT)) {
          return { stdout: "__FS_WSL_PROBE__\tx86_64\t1000\toldhash\n", stderr: "", exitCode: 0 }
        }
        return { stdout: "", stderr: "", exitCode: 0 }
      },
      spawnFn: ((_cmd: string, args: string[]) => {
        const child = createFakeChild()
        if (args.includes(STATIC_WSL_SYNC_SCRIPT)) {
          syncArgSha = args[args.length - 1]
          child.stdin.on("data", (chunk: Buffer) => receivedChunks.push(Buffer.from(chunk)))
          child.stdin.on("end", () => child.emitClose(0))
          return child as unknown as ChildProcess
        }
        child.stdin.on("data", (buf) => {
          if (buf.toString("utf-8").includes('"shutdown"')) child.emitClose(0)
        })
        queueMicrotask(() => {
          emitProtocolFrame(child, {
            type: "ready",
            version: "0.21.0",
            pid: 5000,
            host: "127.0.0.1",
            port: 3101,
            url: "http://127.0.0.1:3101",
          })
        })
        return child as unknown as ChildProcess
      }) as typeof spawn,
      fetchFn: (async () => new Response(JSON.stringify({ status: "ok" }), { status: 200 })) as unknown as typeof fetch,
    })

    adapter.onEvent((ev) => {
      if (ev.type === "status" && ev.snapshot.phase === "wsl_sync" && ev.snapshot.progress !== undefined) {
        progressEvents.push(ev.snapshot.progress)
      }
    })

    const ready = await adapter.start()
    expect(ready.url).toBe("http://127.0.0.1:3101")
    expect(syncArgSha).toBe(bin.sha256)
    expect(Buffer.concat(receivedChunks).equals(payload)).toBe(true)
    expect(progressEvents.at(-1)).toBe(100)
    await adapter.stop()

    // Error case: exit 23 (SHA256_MISMATCH) + early EPIPE on stdin does not crash
    const mismatchAdapter = new WslBridgeAdapter({
      binaryPath: bin.path,
      detectWslFn: async () => makeReadyPreflight(),
      execWslFn: async () => ({ stdout: "__FS_WSL_PROBE__\tx86_64\t1000\t\n", stderr: "", exitCode: 0 }),
      spawnFn: (() => {
        const child = createFakeChild()
        queueMicrotask(() => {
          child.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }))
          child.stderr.write("SHA256_MISMATCH\n")
          child.emitClose(23)
        })
        return child as unknown as ChildProcess
      }) as typeof spawn,
    })
    await expect(mismatchAdapter.start()).rejects.toThrow(/SHA-256/)
    expect(mismatchAdapter.getStatus().error?.code).toBe("WSL_SYNC_FAILED")

    // Error case: exit 22 (NO_SHA256_TOOL)
    const noToolAdapter = new WslBridgeAdapter({
      binaryPath: bin.path,
      detectWslFn: async () => makeReadyPreflight(),
      execWslFn: async () => ({ stdout: "__FS_WSL_PROBE__\tx86_64\t1000\t\n", stderr: "", exitCode: 0 }),
      spawnFn: (() => {
        const child = createFakeChild()
        child.stdin.resume()
        child.stdin.on("end", () => {
          child.stderr.write("NO_SHA256_TOOL\n")
          child.emitClose(22)
        })
        return child as unknown as ChildProcess
      }) as typeof spawn,
    })
    await expect(noToolAdapter.start()).rejects.toThrow(/sha256sum/)
    expect(noToolAdapter.getStatus().error?.code).toBe("WSL_SYNC_FAILED")
  })

  test("falls back from unreachable 127.0.0.1 to exact WSL eth0 IP (never 0.0.0.0) and reports WSL_NETWORK_UNREACHABLE if both fail", async () => {
    const dir = makeTempDir()
    const bin = makeFakeBinary(dir)
    const hostArgs: string[] = []

    const adapter = new WslBridgeAdapter({
      binaryPath: bin.path,
      detectWslFn: async () => makeReadyPreflight(),
      pickPortFn: async () => 3200,
      execWslFn: async (args) => {
        if (args.includes(STATIC_WSL_PROBE_SCRIPT)) {
          return { stdout: `__FS_WSL_PROBE__\tx86_64\t1000\t${bin.sha256}\n`, stderr: "", exitCode: 0 }
        }
        if (args.includes(STATIC_WSL_IP_SCRIPT)) {
          return { stdout: "__FS_WSL_IP__\t172.24.160.15\n", stderr: "", exitCode: 0 }
        }
        return { stdout: "", stderr: "", exitCode: 0 }
      },
      spawnFn: ((_cmd: string, args: string[]) => {
        const hostIdx = args.indexOf("--host")
        const bindHost = hostIdx >= 0 ? args[hostIdx + 1] : ""
        hostArgs.push(bindHost)
        const child = createFakeChild()
        child.stdin.on("data", (buf) => {
          if (buf.toString("utf-8").includes('"shutdown"')) child.emitClose(0)
        })
        queueMicrotask(() => {
          emitProtocolFrame(child, {
            type: "ready",
            version: "0.21.0",
            pid: 6000 + hostArgs.length,
            host: bindHost,
            port: 3200,
            url: `http://${bindHost}:3200`,
          })
        })
        return child as unknown as ChildProcess
      }) as typeof spawn,
      fetchFn: (async (url: string | URL) => {
        const str = String(url)
        if (str.startsWith("http://127.0.0.1:")) {
          throw new Error("ECONNREFUSED")
        }
        if (str.startsWith("http://172.24.160.15:3200/api/health")) {
          return new Response(JSON.stringify({ status: "ok" }), { status: 200 })
        }
        return new Response("not found", { status: 404 })
      }) as unknown as typeof fetch,
    })

    const ready = await adapter.start()
    expect(hostArgs).toEqual(["127.0.0.1", "172.24.160.15"])
    expect(hostArgs).not.toContain("0.0.0.0")
    expect(ready.url).toBe("http://172.24.160.15:3200")
    expect(ready.networkMode).toBe("wsl-eth0-fallback")
    await adapter.stop()

    // Both 127.0.0.1 and eth0 unreachable -> stops second child and reports WSL_NETWORK_UNREACHABLE
    let secondChildStopped = false
    let spawnCount = 0
    const unreachableAdapter = new WslBridgeAdapter({
      binaryPath: bin.path,
      detectWslFn: async () => makeReadyPreflight(),
      pickPortFn: async () => 3201,
      execWslFn: async (args) => {
        if (args.includes(STATIC_WSL_PROBE_SCRIPT)) {
          return { stdout: `__FS_WSL_PROBE__\tx86_64\t1000\t${bin.sha256}\n`, stderr: "", exitCode: 0 }
        }
        if (args.includes(STATIC_WSL_IP_SCRIPT)) {
          return { stdout: "__FS_WSL_IP__\t172.24.160.15\n", stderr: "", exitCode: 0 }
        }
        return { stdout: "", stderr: "", exitCode: 0 }
      },
      spawnFn: ((_cmd: string, args: string[]) => {
        spawnCount++
        const current = spawnCount
        const hostIdx = args.indexOf("--host")
        const bindHost = hostIdx >= 0 ? args[hostIdx + 1] : ""
        const child = createFakeChild()
        child.stdin.on("data", (buf) => {
          if (buf.toString("utf-8").includes('"shutdown"')) {
            if (current === 2) secondChildStopped = true
            child.emitClose(0)
          }
        })
        queueMicrotask(() => {
          emitProtocolFrame(child, {
            type: "ready",
            version: "0.21.0",
            pid: 7000 + current,
            host: bindHost,
            port: 3201,
            url: `http://${bindHost}:3201`,
          })
        })
        return child as unknown as ChildProcess
      }) as typeof spawn,
      fetchFn: (async () => {
        throw new Error("ECONNREFUSED")
      }) as unknown as typeof fetch,
    })

    await expect(unreachableAdapter.start()).rejects.toThrow(/172\.24\.160\.15/)
    expect(unreachableAdapter.getStatus().error?.code).toBe("WSL_NETWORK_UNREACHABLE")
    expect(secondChildStopped).toBe(true)
  })

  test("enriches INSTANCE_LOCKED via WSL runtime.json + kill -0, and attaches without killing external CLI", async () => {
    const dir = makeTempDir()
    const bin = makeFakeBinary(dir)
    const runtimeJson = JSON.stringify({
      pid: 9876,
      port: 3000,
      host: "0.0.0.0",
      version: "0.21.0",
      dbMode: "embedded",
      pgPort: 54322,
    })

    const execWsl: ExecWslFn = async (args) => {
      if (args.includes(STATIC_WSL_PROBE_SCRIPT)) {
        return { stdout: `__FS_WSL_PROBE__\tx86_64\t1000\t${bin.sha256}\n`, stderr: "", exitCode: 0 }
      }
      if (args.includes(STATIC_WSL_RUNTIME_READ_SCRIPT)) {
        return { stdout: runtimeJson, stderr: "", exitCode: 0 }
      }
      if (args.includes(STATIC_WSL_PID_CHECK_SCRIPT)) {
        expect(args[args.length - 1]).toBe("9876")
        return { stdout: "__FS_PID_ALIVE__\t1\n", stderr: "", exitCode: 0 }
      }
      return { stdout: "", stderr: "", exitCode: 0 }
    }

    let spawnCount = 0
    const adapter = new WslBridgeAdapter({
      binaryPath: bin.path,
      detectWslFn: async () => makeReadyPreflight("Ubuntu"),
      pickPortFn: async () => 3000,
      execWslFn: execWsl,
      spawnFn: (() => {
        spawnCount++
        const child = createFakeChild()
        queueMicrotask(() => {
          emitProtocolFrame(child, {
            type: "error",
            code: "INSTANCE_LOCKED",
            fatal: true,
            message: "Another instance is running",
          })
          child.emitClose(1)
        })
        return child as unknown as ChildProcess
      }) as typeof spawn,
      fetchFn: (async () =>
        new Response(JSON.stringify({ status: "ok", version: "0.21.0" }), { status: 200 })) as unknown as typeof fetch,
    })

    await expect(adapter.start()).rejects.toThrow(/Another instance/)
    expect(adapter.getStatus().error?.code).toBe("INSTANCE_LOCKED")
    expect(adapter.getStatus().error?.existingInstanceUrl).toBe("http://127.0.0.1:3000")

    // Now start with attachIfRunning: true -> does NOT spawn new wsl.exe
    const spawnBeforeAttach = spawnCount
    const attached = await adapter.start({ attachIfRunning: true })
    expect(spawnCount).toBe(spawnBeforeAttach)
    expect(attached.attachedExisting).toBe(true)
    expect(attached.url).toBe("http://127.0.0.1:3000")
    expect(attached.wslDistro).toBe("Ubuntu")

    // Stopping attached mode disconnects without killing external process
    await adapter.stop("DESKTOP_SHUTDOWN")
    expect(adapter.getStatus().state).toBe("stopped")
  })

  test("executes 3-stage shutdown (JSON keep-stdin-open -> EOF watchdog -> kill) and preempts mid-sync", async () => {
    const dir = makeTempDir()
    const bin = makeFakeBinary(dir)

    // Case A: Stage 2 (ignores shutdown JSON, exits on stdin EOF)
    let sawShutdownWithoutImmediateEnd = false
    let exitedOnEof = false
    const eofAdapter = new WslBridgeAdapter({
      binaryPath: bin.path,
      shutdownTimeoutMs: 40,
      eofTimeoutMs: 200,
      killTimeoutMs: 50,
      detectWslFn: async () => makeReadyPreflight(),
      pickPortFn: async () => 3300,
      execWslFn: async () => ({ stdout: `__FS_WSL_PROBE__\tx86_64\t1000\t${bin.sha256}\n`, stderr: "", exitCode: 0 }),
      spawnFn: (() => {
        const child = createFakeChild()
        child.stdin.on("data", (buf) => {
          if (buf.toString("utf-8").includes('"shutdown"') && !child.stdin.writableEnded) {
            sawShutdownWithoutImmediateEnd = true
          }
        })
        child.stdin.on("end", () => {
          exitedOnEof = true
          child.emitClose(0)
        })
        queueMicrotask(() => {
          emitProtocolFrame(child, {
            type: "ready",
            version: "0.21.0",
            pid: 8001,
            host: "127.0.0.1",
            port: 3300,
            url: "http://127.0.0.1:3300",
          })
        })
        return child as unknown as ChildProcess
      }) as typeof spawn,
      fetchFn: (async () => new Response(JSON.stringify({ status: "ok" }), { status: 200 })) as unknown as typeof fetch,
    })

    await eofAdapter.start()
    await eofAdapter.stop("DESKTOP_SHUTDOWN")
    expect(sawShutdownWithoutImmediateEnd).toBe(true)
    expect(exitedOnEof).toBe(true)

    // Case B: Stage 3 (ignores both JSON shutdown and stdin EOF -> child.kill())
    let childRef!: FakeChild
    const killAdapter = new WslBridgeAdapter({
      binaryPath: bin.path,
      shutdownTimeoutMs: 20,
      eofTimeoutMs: 20,
      killTimeoutMs: 100,
      detectWslFn: async () => makeReadyPreflight(),
      pickPortFn: async () => 3301,
      execWslFn: async () => ({ stdout: `__FS_WSL_PROBE__\tx86_64\t1000\t${bin.sha256}\n`, stderr: "", exitCode: 0 }),
      spawnFn: (() => {
        childRef = createFakeChild({ autoExitOnKill: true })
        childRef.stdin.resume()
        queueMicrotask(() => {
          emitProtocolFrame(childRef, {
            type: "ready",
            version: "0.21.0",
            pid: 8002,
            host: "127.0.0.1",
            port: 3301,
            url: "http://127.0.0.1:3301",
          })
        })
        return childRef as unknown as ChildProcess
      }) as typeof spawn,
      fetchFn: (async () => new Response(JSON.stringify({ status: "ok" }), { status: 200 })) as unknown as typeof fetch,
    })

    await killAdapter.start()
    await killAdapter.stop("DESKTOP_SHUTDOWN")
    expect(childRef.killCalls).toBe(1)

    // Case C: Preempting during wsl_sync immediately kills sync child with START_ABORTED
    let syncChildRef!: FakeChild
    let syncStarted!: () => void
    const syncGate = new Promise<void>((r) => {
      syncStarted = r
    })
    const preemptAdapter = new WslBridgeAdapter({
      binaryPath: bin.path,
      detectWslFn: async () => makeReadyPreflight(),
      execWslFn: async () => ({ stdout: "__FS_WSL_PROBE__\tx86_64\t1000\toutdated\n", stderr: "", exitCode: 0 }),
      spawnFn: (() => {
        syncChildRef = createFakeChild({ autoExitOnKill: true })
        // Never close on stdin end so sync stays in-flight until preempted
        syncChildRef.stdin.resume()
        syncStarted()
        return syncChildRef as unknown as ChildProcess
      }) as typeof spawn,
    })

    const snapshots: EngineStatusSnapshot[] = []
    preemptAdapter.onEvent((ev) => {
      if (ev.type === "status") snapshots.push(ev.snapshot)
    })

    const pendingStart = preemptAdapter.start()
    await syncGate
    await preemptAdapter.stop("USER_CANCEL")
    await expect(pendingStart).rejects.toThrow(/取消/)
    expect(syncChildRef.killed).toBe(true)
    expect(snapshots.some((s) => s.phase === "wsl_sync")).toBe(true)
  })

  test("resolves UNC log path via wslpath -w and installs WSL CLI symlink safely", async () => {
    const dir = makeTempDir()
    const bin = makeFakeBinary(dir)
    let cliMode: "OK" | "SKIPPED" = "OK"

    const adapter = new WslBridgeAdapter({
      binaryPath: bin.path,
      detectWslFn: async () => makeReadyPreflight("Ubuntu-24.04"),
      execWslFn: async (args) => {
        if (args.includes(STATIC_WSL_LOG_PATH_SCRIPT)) {
          return {
            stdout: Buffer.from("\\\\wsl.localhost\\Ubuntu-24.04\\home\\alice\\.fourth-spark\\logs\r\n", "utf16le"),
            stderr: "",
            exitCode: 0,
          }
        }
        if (args.includes(STATIC_WSL_PROBE_SCRIPT)) {
          return { stdout: `__FS_WSL_PROBE__\tx86_64\t1000\t${bin.sha256}\n`, stderr: "", exitCode: 0 }
        }
        if (args.includes(STATIC_WSL_CLI_INSTALL_SCRIPT)) {
          if (cliMode === "OK") {
            return {
              stdout:
                "__FS_WSL_CLI__\tOK\t/home/alice/.fourth-spark/bin/fourth-spark\t/home/alice/.local/bin/fourth-spark\t1\n",
              stderr: "",
              exitCode: 0,
            }
          }
          return {
            stdout:
              "__FS_WSL_CLI__\tSKIPPED\t/home/alice/.fourth-spark/bin/fourth-spark\t/home/alice/.local/bin/fourth-spark\n",
            stderr: "",
            exitCode: 0,
          }
        }
        return { stdout: "", stderr: "", exitCode: 0 }
      },
    })

    const logLoc = await adapter.getLogLocation()
    expect(logLoc).toEqual({
      dir: "\\\\wsl.localhost\\Ubuntu-24.04\\home\\alice\\.fourth-spark\\logs",
      file: "\\\\wsl.localhost\\Ubuntu-24.04\\home\\alice\\.fourth-spark\\logs\\server.log",
    })

    const okResult = await adapter.installCliToWslPath("Ubuntu-24.04")
    expect(okResult.ok).toBe(true)
    expect(okResult.symlinks).toEqual(["/home/alice/.local/bin/fourth-spark"])
    expect(okResult.inPath).toBe(true)
    expect(okResult.skippedTargets).toBeUndefined()

    cliMode = "SKIPPED"
    const skippedResult = await adapter.installCliToWslPath("Ubuntu-24.04")
    expect(skippedResult.ok).toBe(true)
    expect(skippedResult.symlinks).toEqual([])
    expect(skippedResult.skippedTargets).toHaveLength(1)
    expect(skippedResult.skippedTargets?.[0].path).toBe("/home/alice/.local/bin/fourth-spark")
  })

  test("P1-1: blocks option injection (--exec, -u), control chars, and non-detected distros before invoking wsl.exe", async () => {
    const dir = makeTempDir()
    const bin = makeFakeBinary(dir)
    let wslExecCalls = 0
    let spawnCalls = 0

    const adapter = new WslBridgeAdapter({
      binaryPath: bin.path,
      detectWslFn: async () => makeReadyPreflight("Ubuntu-24.04"),
      execWslFn: async () => {
        wslExecCalls++
        return { stdout: "", stderr: "", exitCode: 0 }
      },
      spawnFn: (() => {
        spawnCalls++
        return createFakeChild() as unknown as ChildProcess
      }) as typeof spawn,
    })

    for (const bad of ["--exec", "-u", "Ubuntu\n", "Ubuntu\x00", ""]) {
      const res = await adapter.installCliToWslPath(bad)
      expect(res.ok).toBe(false)
    }

    // Valid name that does not exist in detected wsl2Distros must also be rejected
    const missingRes = await adapter.installCliToWslPath("NotInstalledDistro")
    expect(missingRes.ok).toBe(false)
    expect(wslExecCalls).toBe(0)
    expect(spawnCalls).toBe(0)

    // Compromised detectWslFn returning an option-like name is rejected before any wsl.exe call
    const hostileAdapter = new WslBridgeAdapter({
      binaryPath: bin.path,
      detectWslFn: async () => makeReadyPreflight("--exec"),
      execWslFn: async () => {
        wslExecCalls++
        return { stdout: "", stderr: "", exitCode: 0 }
      },
      spawnFn: (() => {
        spawnCalls++
        return createFakeChild() as unknown as ChildProcess
      }) as typeof spawn,
    })

    await expect(hostileAdapter.start()).rejects.toThrow(/Invalid or unsafe WSL distribution name/)
    await expect(hostileAdapter.getLogLocation()).rejects.toThrow(/Invalid or unsafe WSL distribution name/)
    expect(wslExecCalls).toBe(0)
    expect(spawnCalls).toBe(0)
  })

  test("P1-2: deduplicates finalizeProtocolError across protocol error + close and guards stale async callbacks after preemption", async () => {
    const dir = makeTempDir()
    const bin = makeFakeBinary(dir)

    // Part A: INSTANCE_LOCKED + immediate close invokes probeExistingFn once and emits one error snapshot
    let probeCalls = 0
    const errorSnapshots: EngineStatusSnapshot[] = []
    const dedupeAdapter = new WslBridgeAdapter({
      binaryPath: bin.path,
      detectWslFn: async () => makeReadyPreflight("Ubuntu"),
      pickPortFn: async () => 3400,
      execWslFn: async () => ({ stdout: `__FS_WSL_PROBE__\tx86_64\t1000\t${bin.sha256}\n`, stderr: "", exitCode: 0 }),
      probeExistingFn: async () => {
        probeCalls++
        await new Promise((r) => setTimeout(r, 25))
        return {
          url: "http://127.0.0.1:3400",
          host: "127.0.0.1",
          port: 3400,
          pid: 9999,
          version: "0.21.0",
          dbMode: "embedded",
          pgPort: 54322,
          networkMode: "localhost",
        }
      },
      spawnFn: (() => {
        const child = createFakeChild()
        queueMicrotask(() => {
          emitProtocolFrame(child, {
            type: "error",
            code: "INSTANCE_LOCKED",
            fatal: true,
            message: "Instance locked",
          })
          // Close immediately while async finalizeProtocolError is still in flight
          child.emitClose(1)
        })
        return child as unknown as ChildProcess
      }) as typeof spawn,
    })

    dedupeAdapter.onEvent((ev) => {
      if (ev.type === "status" && ev.snapshot.state === "error") {
        errorSnapshots.push(ev.snapshot)
      }
    })

    await expect(dedupeAdapter.start()).rejects.toThrow(/Instance locked/)
    expect(probeCalls).toBe(1)
    expect(errorSnapshots).toHaveLength(1)
    expect(errorSnapshots[0].error?.existingInstanceUrl).toBe("http://127.0.0.1:3400")

    // Part B: Preempt via stop() while probeExistingFn is pending -> stale callback must NOT overwrite stopped state
    let resolveDeferredProbe!: (val: null) => void
    let probeEntered!: () => void
    const probeGate = new Promise<void>((r) => {
      probeEntered = r
    })

    const preemptAdapter = new WslBridgeAdapter({
      binaryPath: bin.path,
      detectWslFn: async () => makeReadyPreflight("Ubuntu"),
      pickPortFn: async () => 3401,
      execWslFn: async () => ({ stdout: `__FS_WSL_PROBE__\tx86_64\t1000\t${bin.sha256}\n`, stderr: "", exitCode: 0 }),
      probeExistingFn: async () => {
        probeEntered()
        return new Promise<null>((r) => {
          resolveDeferredProbe = r
        })
      },
      spawnFn: (() => {
        const child = createFakeChild()
        queueMicrotask(() => {
          emitProtocolFrame(child, {
            type: "error",
            code: "INSTANCE_LOCKED",
            fatal: true,
            message: "Stale lock error",
          })
          child.emitClose(1)
        })
        return child as unknown as ChildProcess
      }) as typeof spawn,
    })

    const pendingStart = preemptAdapter.start()
    await probeGate
    await preemptAdapter.stop("USER_SWITCH_MODE")
    expect(preemptAdapter.getStatus().state).toBe("stopped")

    // Now let the stale async finalization resolve
    resolveDeferredProbe(null)
    await expect(pendingStart).rejects.toThrow(/取消/)
    await new Promise((r) => setTimeout(r, 15))
    expect(preemptAdapter.getStatus().state).toBe("stopped")
  })

  test("P2-1: installCliToWslPath sync does not overwrite start()'s activeAbort handle", async () => {
    const dir = makeTempDir()
    const bin = makeFakeBinary(dir)
    let startSyncChild!: FakeChild
    let startSyncStarted!: () => void
    const startSyncGate = new Promise<void>((r) => {
      startSyncStarted = r
    })
    let syncSpawnCount = 0

    const adapter = new WslBridgeAdapter({
      binaryPath: bin.path,
      detectWslFn: async () => makeReadyPreflight("Ubuntu-24.04"),
      execWslFn: async (args) => {
        if (args.includes(STATIC_WSL_PROBE_SCRIPT)) {
          return { stdout: "__FS_WSL_PROBE__\tx86_64\t1000\toutdated\n", stderr: "", exitCode: 0 }
        }
        if (args.includes(STATIC_WSL_CLI_INSTALL_SCRIPT)) {
          return {
            stdout:
              "__FS_WSL_CLI__\tOK\t/home/alice/.fourth-spark/bin/fourth-spark\t/home/alice/.local/bin/fourth-spark\t1\n",
            stderr: "",
            exitCode: 0,
          }
        }
        return { stdout: "", stderr: "", exitCode: 0 }
      },
      spawnFn: ((_cmd: string, args: string[]) => {
        if (args.includes(STATIC_WSL_SYNC_SCRIPT)) {
          syncSpawnCount++
          const child = createFakeChild({ autoExitOnKill: true })
          child.stdin.resume()
          if (syncSpawnCount === 1) {
            // start()'s sync stays open until preempted by stop()
            startSyncChild = child
            startSyncStarted()
          } else {
            // installCliToWslPath()'s sync finishes immediately on stdin end
            child.stdin.on("end", () => child.emitClose(0))
          }
          return child as unknown as ChildProcess
        }
        return createFakeChild() as unknown as ChildProcess
      }) as typeof spawn,
    })

    const pendingStart = adapter.start()
    await startSyncGate

    // Concurrently run installCliToWslPath() while start()'s sync is in flight
    const cliRes = await adapter.installCliToWslPath("Ubuntu-24.04")
    expect(cliRes.ok).toBe(true)

    // Calling stop() must still cancel start()'s sync child via the preserved activeAbort
    await adapter.stop("USER_CANCEL")
    await expect(pendingStart).rejects.toThrow(/取消/)
    expect(startSyncChild.killed).toBe(true)
  })

  test("P2-2: concurrent stop() during eth0 fallback deduplicates stopChildProcess per child", async () => {
    const dir = makeTempDir()
    const bin = makeFakeBinary(dir)
    let firstChild!: FakeChild
    let shutdownWritesOnFirst = 0
    let spawnCount = 0
    let firstShutdownReceived!: () => void
    const firstShutdownGate = new Promise<void>((r) => {
      firstShutdownReceived = r
    })

    const adapter = new WslBridgeAdapter({
      binaryPath: bin.path,
      shutdownTimeoutMs: 500,
      eofTimeoutMs: 200,
      killTimeoutMs: 100,
      detectWslFn: async () => makeReadyPreflight(),
      pickPortFn: async () => 3500,
      execWslFn: async (args) => {
        if (args.includes(STATIC_WSL_PROBE_SCRIPT)) {
          return { stdout: `__FS_WSL_PROBE__\tx86_64\t1000\t${bin.sha256}\n`, stderr: "", exitCode: 0 }
        }
        if (args.includes(STATIC_WSL_IP_SCRIPT)) {
          return { stdout: "__FS_WSL_IP__\t172.24.160.15\n", stderr: "", exitCode: 0 }
        }
        return { stdout: "", stderr: "", exitCode: 0 }
      },
      spawnFn: (() => {
        spawnCount++
        const child = createFakeChild()
        firstChild = child
        child.stdin.on("data", (buf) => {
          if (buf.toString("utf-8").includes('"shutdown"')) {
            shutdownWritesOnFirst++
            firstShutdownReceived()
          }
        })
        queueMicrotask(() => {
          emitProtocolFrame(child, {
            type: "ready",
            version: "0.21.0",
            pid: 9100,
            host: "127.0.0.1",
            port: 3500,
            url: "http://127.0.0.1:3500",
          })
        })
        return child as unknown as ChildProcess
      }) as typeof spawn,
      fetchFn: (async () => {
        throw new Error("ECONNREFUSED")
      }) as unknown as typeof fetch,
    })

    const pendingStart = adapter.start()
    // Wait until Stage 5 eth0 fallback begins stopping the first 127.0.0.1 child
    await firstShutdownGate

    // Trigger concurrent external stop() while Stage 5 stopChildProcess is still awaiting child exit
    const pendingStop = adapter.stop("APP_QUIT")
    await new Promise((r) => setTimeout(r, 15))
    firstChild.emitClose(0)

    await pendingStop
    await expect(pendingStart).rejects.toThrow(/取消/)
    expect(shutdownWritesOnFirst).toBe(1)
    expect(spawnCount).toBe(1)
    expect(adapter.getStatus().state).toBe("stopped")
  })

  test("P1-3: boot.html contains no duplicate DOM id attributes and renders #wsl-wizard-box once", () => {
    const testDir = dirname(fileURLToPath(import.meta.url))
    const bootHtmlPath = resolve(testDir, "../../src/boot/boot.html")
    const html = readFileSync(bootHtmlPath, "utf-8")
    const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1])
    const counts = new Map<string, number>()
    for (const id of ids) {
      counts.set(id, (counts.get(id) ?? 0) + 1)
    }
    const duplicates = [...counts.entries()].filter(([, count]) => count > 1)
    expect(duplicates).toEqual([])
    expect(counts.get("wsl-wizard-box")).toBe(1)
  })
})
