import { afterEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  assertNotRoot,
  buildDownloadUrl,
  buildPostgresLaunchArgs,
  DEFAULT_PG_MIRROR,
  detectLinuxAbi,
  EMBEDDED_PG_CHECKSUMS,
  EMBEDDED_PG_VERSION,
  EmbeddedPgError,
  ensureEmbeddedPgRuntime,
  initPgDataDirIfNeeded,
  inspectAndCleanPostmasterPid,
  isGlibcBelowMinimum,
  type ManagedPgProcess,
  parseGlibcVersion,
  resolveEmbeddedPgTarget,
  stopPostgresProcess,
  verifyFileSha256,
  verifyPostgresBinary,
} from "../../../src/db/embedded-pg"

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("embedded-pg target selection & Linux ABI detection", () => {
  test("contains valid 64-hex SHA-256 checksums for all 6 platform targets", () => {
    const targets = Object.keys(EMBEDDED_PG_CHECKSUMS)
    expect(targets.sort()).toEqual([
      "aarch64-apple-darwin",
      "aarch64-unknown-linux-gnu",
      "aarch64-unknown-linux-musl",
      "x86_64-apple-darwin",
      "x86_64-unknown-linux-gnu",
      "x86_64-unknown-linux-musl",
    ])
    for (const checksum of Object.values(EMBEDDED_PG_CHECKSUMS)) {
      expect(checksum).toMatch(/^[a-f0-9]{64}$/)
    }
  })

  test("resolves macOS arm64 and x64 targets", () => {
    expect(resolveEmbeddedPgTarget({ platform: "darwin", arch: "arm64" })).toBe("aarch64-apple-darwin")
    expect(resolveEmbeddedPgTarget({ platform: "darwin", arch: "x64" })).toBe("x86_64-apple-darwin")
  })

  test("resolves Linux gnu when glibc >= 2.36 and not musl", () => {
    expect(
      resolveEmbeddedPgTarget({
        platform: "linux",
        arch: "x64",
        linuxAbi: { isMusl: false, glibcVersion: { major: 2, minor: 36 } },
      }),
    ).toBe("x86_64-unknown-linux-gnu")

    expect(
      resolveEmbeddedPgTarget({
        platform: "linux",
        arch: "arm64",
        linuxAbi: { isMusl: false, glibcVersion: { major: 2, minor: 39 } },
      }),
    ).toBe("aarch64-unknown-linux-gnu")
  })

  test("routes Linux to musl when musl detected or glibc < 2.36", () => {
    expect(
      resolveEmbeddedPgTarget({
        platform: "linux",
        arch: "x64",
        linuxAbi: { isMusl: true, glibcVersion: null },
      }),
    ).toBe("x86_64-unknown-linux-musl")

    expect(
      resolveEmbeddedPgTarget({
        platform: "linux",
        arch: "x64",
        linuxAbi: { isMusl: false, glibcVersion: { major: 2, minor: 35 } },
      }),
    ).toBe("x86_64-unknown-linux-musl")

    expect(
      resolveEmbeddedPgTarget({
        platform: "linux",
        arch: "arm64",
        linuxAbi: { isMusl: false, glibcVersion: { major: 2, minor: 34 } },
      }),
    ).toBe("aarch64-unknown-linux-musl")
  })

  test("throws UNSUPPORTED_PLATFORM for unsupported OS/arch", () => {
    expect(() => resolveEmbeddedPgTarget({ platform: "win32", arch: "x64" })).toThrow(EmbeddedPgError)
    try {
      resolveEmbeddedPgTarget({ platform: "freebsd", arch: "x64" })
    } catch (err) {
      expect(err).toBeInstanceOf(EmbeddedPgError)
      expect((err as EmbeddedPgError).code).toBe("UNSUPPORTED_PLATFORM")
    }
  })

  test("parses glibc version outputs from getconf and ldd", () => {
    expect(parseGlibcVersion("glibc 2.35\n")).toEqual({ major: 2, minor: 35 })
    expect(parseGlibcVersion("ldd (Debian GLIBC 2.36-9+deb12u4) 2.36\n")).toEqual({ major: 2, minor: 36 })
    expect(parseGlibcVersion("ldd (Ubuntu GLIBC 2.35-0ubuntu3.8) 2.35\n")).toEqual({ major: 2, minor: 35 })
    expect(parseGlibcVersion("musl libc (x86_64)\nVersion 1.2.4")).toBeNull()

    expect(isGlibcBelowMinimum({ major: 2, minor: 35 })).toBe(true)
    expect(isGlibcBelowMinimum({ major: 2, minor: 36 })).toBe(false)
    expect(isGlibcBelowMinimum({ major: 3, minor: 0 })).toBe(false)
    expect(isGlibcBelowMinimum(null)).toBe(false)
  })

  test("detectLinuxAbi detects ld-musl in /lib and falls back to getconf/ldd", () => {
    const muslAbi = detectLinuxAbi({
      readdirSync: (dir) => (dir === "/lib" ? ["ld-musl-x86_64.so.1"] : []),
    })
    expect(muslAbi).toEqual({ isMusl: true, glibcVersion: null })

    const gnuAbi = detectLinuxAbi({
      readdirSync: () => ["libc.so.6"],
      execFileSync: (file) => {
        if (file === "getconf") return "glibc 2.35\n"
        throw new Error("unexpected")
      },
    })
    expect(gnuAbi).toEqual({ isMusl: false, glibcVersion: { major: 2, minor: 35 } })

    // Alpine/musl `ldd --version` prints "musl libc" to stderr and exits non-zero
    const muslViaLddStderr = detectLinuxAbi({
      readdirSync: () => [],
      execFileSync: (file) => {
        if (file === "ldd") {
          const err = new Error("Command failed: ldd --version") as Error & { stderr?: string }
          err.stderr = "musl libc (x86_64)\nVersion 1.2.4\n"
          throw err
        }
        throw new Error("not found")
      },
    })
    expect(muslViaLddStderr).toEqual({ isMusl: true, glibcVersion: null })
  })

  test("buildDownloadUrl supports default mirror, empty env fallback, and FOURTH_SPARK_PG_MIRROR override", () => {
    const defaultUrl = `${DEFAULT_PG_MIRROR}/${EMBEDDED_PG_VERSION}/postgresql-${EMBEDDED_PG_VERSION}-aarch64-apple-darwin.tar.gz`
    expect(buildDownloadUrl("aarch64-apple-darwin", { env: {} })).toBe(defaultUrl)
    expect(buildDownloadUrl("aarch64-apple-darwin", { env: { FOURTH_SPARK_PG_MIRROR: "" } })).toBe(defaultUrl)
    expect(buildDownloadUrl("aarch64-apple-darwin", { env: { FOURTH_SPARK_PG_MIRROR: "   " } })).toBe(defaultUrl)
    expect(
      buildDownloadUrl("x86_64-unknown-linux-gnu", {
        env: { FOURTH_SPARK_PG_MIRROR: "https://mirror.example.com/pg-bins///" },
      }),
    ).toBe(
      `https://mirror.example.com/pg-bins/${EMBEDDED_PG_VERSION}/postgresql-${EMBEDDED_PG_VERSION}-x86_64-unknown-linux-gnu.tar.gz`,
    )
  })
})

describe("embedded-pg SHA-256 verification & binary probing", () => {
  test("verifyFileSha256 accepts matching digest and rejects tampered file", async () => {
    const dir = makeTempDir("fs-pg-sha-")
    const file = join(dir, "archive.tar.gz")
    const payload = Buffer.from("fourth-spark embedded pg checksum test payload")
    writeFileSync(file, payload)

    const digest = createHash("sha256").update(payload).digest("hex")
    await expect(verifyFileSha256(file, digest)).resolves.toBeUndefined()

    await expect(verifyFileSha256(file, "0".repeat(64))).rejects.toThrow("SHA-256 verification failed")
  })

  test("verifyPostgresBinary checks executables and wraps incompatible host error", () => {
    const dir = makeTempDir("fs-pg-bin-")
    expect(() => verifyPostgresBinary(dir)).toThrow("missing required executables")

    writeFileSync(join(dir, "postgres"), "#!/bin/sh\necho 'postgres (PostgreSQL) 16.16'\n")
    writeFileSync(join(dir, "initdb"), "#!/bin/sh\necho 'initdb'\n")
    chmodSync(join(dir, "postgres"), 0o755)
    chmodSync(join(dir, "initdb"), 0o755)

    expect(verifyPostgresBinary(dir)).toBe("postgres (PostgreSQL) 16.16")

    expect(() =>
      verifyPostgresBinary(dir, () => {
        throw new Error("GLIBC_2.36 not found")
      }),
    ).toThrow("FOURTH_SPARK_PG_BIN_DIR")
  })

  test("ensureEmbeddedPgRuntime reuses FOURTH_SPARK_PG_BIN_DIR without downloading", async () => {
    const dir = makeTempDir("fs-pg-env-bin-")
    writeFileSync(join(dir, "postgres"), "#!/bin/sh\necho 'postgres (PostgreSQL) 16.16'\n")
    writeFileSync(join(dir, "initdb"), "#!/bin/sh\nexit 0\n")
    chmodSync(join(dir, "postgres"), 0o755)
    chmodSync(join(dir, "initdb"), 0o755)

    const res = await ensureEmbeddedPgRuntime({
      env: { FOURTH_SPARK_PG_BIN_DIR: dir },
      fetchFn: (() => {
        throw new Error("fetch must not be called when FOURTH_SPARK_PG_BIN_DIR is set")
      }) as unknown as typeof fetch,
    })

    expect(res.source).toBe("env-bin-dir")
    expect(res.binDir).toBe(dir)
    expect(res.versionString).toContain("16.16")
  })

  test("ensureEmbeddedPgRuntime rejects tampered download with CHECKSUM_MISMATCH and leaves no temp files", async () => {
    const dataDir = makeTempDir("fs-pg-tamper-")
    const fakeFetch = (async () =>
      new Response(Buffer.from("corrupted-tarball-payload"), {
        status: 200,
        headers: { "content-length": "25" },
      })) as unknown as typeof fetch

    let caught: unknown
    try {
      await ensureEmbeddedPgRuntime({
        dataDir,
        env: {},
        platform: "darwin",
        arch: "arm64",
        fetchFn: fakeFetch,
      })
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(EmbeddedPgError)
    expect((caught as EmbeddedPgError).code).toBe("CHECKSUM_MISMATCH")

    const runtimeBaseDir = join(dataDir, "pg", "runtime")
    const leftovers = existsSync(runtimeBaseDir) ? readdirSync(runtimeBaseDir) : []
    expect(leftovers.filter((f) => f.includes(".downloading") || f.includes(".extracting"))).toEqual([])
    expect(existsSync(join(runtimeBaseDir, EMBEDDED_PG_VERSION))).toBe(false)
  })

  test("initPgDataDirIfNeeded initializes atomically and leaves no dirty dir on failure", () => {
    const root = makeTempDir("fs-pg-atomic-init-")
    const fakeBin = join(root, "bin")
    mkdirSync(fakeBin, { recursive: true })

    // Failing initdb must not leave pgDataDir or .init-* sibling directory
    writeFileSync(join(fakeBin, "initdb"), "#!/bin/sh\necho 'boom' >&2\nexit 1\n")
    chmodSync(join(fakeBin, "initdb"), 0o755)

    const pgDataDir = join(root, "pg", "data", "16")
    expect(() => initPgDataDirIfNeeded(fakeBin, pgDataDir)).toThrow(EmbeddedPgError)
    expect(existsSync(pgDataDir)).toBe(false)
    expect(readdirSync(join(root, "pg", "data"))).toEqual([])

    // Succeeding initdb atomically moves initialized dir into place with mode 0700
    writeFileSync(
      join(fakeBin, "initdb"),
      '#!/bin/sh\nwhile [ "$#" -gt 0 ]; do if [ "$1" = "-D" ]; then shift; echo "16" > "$1/PG_VERSION"; fi; shift; done\nexit 0\n',
    )
    chmodSync(join(fakeBin, "initdb"), 0o755)

    expect(initPgDataDirIfNeeded(fakeBin, pgDataDir)).toBe(true)
    expect(existsSync(join(pgDataDir, "PG_VERSION"))).toBe(true)
    expect(statSync(pgDataDir).mode & 0o777).toBe(0o700)
    // Second call is a no-op
    expect(initPgDataDirIfNeeded(fakeBin, pgDataDir)).toBe(false)
  })
})

describe("embedded-pg non-root guard, postmaster.pid cleanup & launch args", () => {
  test("assertNotRoot blocks uid 0 and allows non-root uids", () => {
    expect(() => assertNotRoot(() => 0)).toThrow(EmbeddedPgError)
    try {
      assertNotRoot(() => 0)
    } catch (err) {
      expect((err as EmbeddedPgError).code).toBe("ROOT_NOT_ALLOWED")
      expect((err as Error).message).toContain("DATABASE_URL")
    }
    expect(() => assertNotRoot(() => 501)).not.toThrow()
    expect(() => assertNotRoot(undefined)).not.toThrow()
  })

  test("inspectAndCleanPostmasterPid cleans stale dead PID and blocks live PID", () => {
    const pgData = makeTempDir("fs-pg-pid-")
    expect(inspectAndCleanPostmasterPid(pgData)).toEqual({ cleaned: false })

    const pidFile = join(pgData, "postmaster.pid")
    writeFileSync(pidFile, "999999\n/tmp/data\n1700000000\n5465\n/tmp\n127.0.0.1\n")

    const warnings: string[] = []
    const cleaned = inspectAndCleanPostmasterPid(pgData, {
      isPidAlive: () => false,
      onWarn: (msg) => warnings.push(msg),
    })
    expect(cleaned).toEqual({ cleaned: true, stalePid: 999999 })
    expect(existsSync(pidFile)).toBe(false)
    expect(warnings.length).toBe(1)

    // Live PID must NOT be deleted and must throw PGDATA_LOCKED
    writeFileSync(pidFile, "12345\n/tmp/data\n1700000000\n5465\n/tmp\n127.0.0.1\n")
    expect(() =>
      inspectAndCleanPostmasterPid(pgData, {
        isPidAlive: () => true,
      }),
    ).toThrow("already locked by live process PID 12345 (port 5465)")
    expect(existsSync(pidFile)).toBe(true)
  })

  test("buildPostgresLaunchArgs enforces /tmp socket dir and safe embedded defaults", () => {
    const args = buildPostgresLaunchArgs("/tmp/custom-pgdata", 54321)
    expect(args).toContain("-D")
    expect(args).toContain("/tmp/custom-pgdata")
    expect(args).toContain("-h")
    expect(args).toContain("127.0.0.1")
    expect(args).toContain("-p")
    expect(args).toContain("54321")
    expect(args).toContain("-k")
    expect(args).toContain("/tmp")
    expect(args).toContain("unix_socket_directories=/tmp")
    expect(args).toContain("max_connections=50")
    expect(args).toContain("shared_buffers=64MB")
    expect(args).toContain("synchronous_commit=on")
    expect(args).toContain("logging_collector=off")
  })
})

describe("embedded-pg SIGINT Fast Shutdown escalation", () => {
  test("sends SIGINT first and exits cleanly when postgres stops promptly", async () => {
    let resolveExited!: (code: number) => void
    const exited = new Promise<number>((r) => {
      resolveExited = r
    })
    const signals: Array<NodeJS.Signals | number | undefined> = []

    const fakeProc: ManagedPgProcess = {
      pid: 4242,
      exited,
      kill: (sig) => {
        signals.push(sig)
        if (sig === "SIGINT") resolveExited(0)
      },
    }

    await stopPostgresProcess(fakeProc, { fastTimeoutMs: 200, immediateTimeoutMs: 200 })
    expect(signals).toEqual(["SIGINT"])
  })

  test("escalates SIGINT -> SIGQUIT -> SIGKILL when process hangs", async () => {
    let resolveExited!: (code: number) => void
    const exited = new Promise<number>((r) => {
      resolveExited = r
    })
    const signals: Array<NodeJS.Signals | number | undefined> = []

    const fakeProc: ManagedPgProcess = {
      pid: 4243,
      exited,
      kill: (sig) => {
        signals.push(sig)
        if (sig === "SIGKILL") resolveExited(137)
      },
    }

    await stopPostgresProcess(fakeProc, { fastTimeoutMs: 30, immediateTimeoutMs: 30 })
    expect(signals).toEqual(["SIGINT", "SIGQUIT", "SIGKILL"])
  })
})
