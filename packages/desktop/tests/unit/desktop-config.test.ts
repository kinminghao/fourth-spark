import { afterEach, describe, expect, test } from "bun:test"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createDefaultDesktopConfig,
  getDesktopConfigPath,
  getDesktopDataDir,
  LEGACY_USER_DATA_DIR_NAME,
  loadDesktopConfig,
  migrateLegacyUserDataIfNeeded,
  saveDesktopConfig,
  USER_DATA_MIGRATION_IN_PROGRESS_MARKER,
  USER_DATA_MIGRATION_MARKER,
  VIANES_USER_DATA_DIR_NAME,
} from "../../src/engine/desktop-config"

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "fs-desktop-config-test-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("desktop-config", () => {
  test("createDefaultDesktopConfig defaults to wsl on win32 and local on macOS/Linux", () => {
    expect(createDefaultDesktopConfig("win32").mode).toBe("wsl")
    expect(createDefaultDesktopConfig("darwin").mode).toBe("local")
    expect(createDefaultDesktopConfig("linux").mode).toBe("local")
  })

  test("loadDesktopConfig migrates legacy local mode to wsl on win32", () => {
    const dataDir = makeTempDir()
    const env = { FOURTH_SPARK_DATA_DIR: dataDir }
    writeFileSync(
      getDesktopConfigPath(env),
      JSON.stringify({ mode: "local", remoteUrl: null, preferredPort: 3005, wslDistro: "Ubuntu-24.04" }),
    )

    const winLoaded = loadDesktopConfig(env, "win32")
    expect(winLoaded.mode).toBe("wsl")
    expect(winLoaded.preferredPort).toBe(3005)
    expect(winLoaded.wslDistro).toBe("Ubuntu-24.04")

    const macLoaded = loadDesktopConfig(env, "darwin")
    expect(macLoaded.mode).toBe("local")
  })

  test("preserves remote mode on win32 and roundtrips saveDesktopConfig", () => {
    const dataDir = makeTempDir()
    const env = { FOURTH_SPARK_DATA_DIR: dataDir }
    saveDesktopConfig(
      {
        mode: "remote",
        remoteUrl: "https://spark.example.com",
        preferredPort: 3000,
        wslDistro: "Debian",
      },
      env,
    )

    const loaded = loadDesktopConfig(env, "win32")
    expect(loaded.mode).toBe("remote")
    expect(loaded.remoteUrl).toBe("https://spark.example.com")
    expect(loaded.wslDistro).toBe("Debian")
  })

  test("keeps default data directory anchored at ~/.fourth-spark", () => {
    const defaultDir = getDesktopDataDir({})
    expect(defaultDir.endsWith(".fourth-spark")).toBe(true)
    expect(getDesktopConfigPath({}).endsWith("desktop.json")).toBe(true)
  })
})

describe("migrateLegacyUserDataIfNeeded", () => {
  test("non-destructively copies legacy Fourth Spark userData to Vianes while skipping transient locks/caches", () => {
    const appDataDir = makeTempDir()
    const legacyDir = join(appDataDir, LEGACY_USER_DATA_DIR_NAME)
    const targetDir = join(appDataDir, VIANES_USER_DATA_DIR_NAME)

    mkdirSync(join(legacyDir, "Local Storage", "leveldb"), { recursive: true })
    mkdirSync(join(legacyDir, "GPUCache"), { recursive: true })
    mkdirSync(join(legacyDir, "Cache"), { recursive: true })
    writeFileSync(join(legacyDir, "Preferences"), '{"theme":"dark"}')
    writeFileSync(join(legacyDir, "Local Storage", "leveldb", "000001.ldb"), "fs-theme=dark")
    writeFileSync(join(legacyDir, "GPUCache", "index"), "disposable")
    writeFileSync(join(legacyDir, "Cache", "data_0"), "disposable")
    writeFileSync(join(legacyDir, "lockfile"), "stale")
    symlinkSync("/nonexistent/host-12345", join(legacyDir, "SingletonLock"))

    const first = migrateLegacyUserDataIfNeeded({
      appDataDir,
      currentUserDataDir: targetDir,
      argv: ["Vianes"],
    })

    expect(first.status).toBe("migrated")
    expect(first.copiedEntries).toContain("Preferences")
    expect(first.copiedEntries).toContain("Local Storage")
    expect(first.skippedEntries).toContain("SingletonLock")
    expect(first.skippedEntries).toContain("GPUCache")
    expect(first.skippedEntries).toContain("Cache")
    expect(first.skippedEntries).toContain("lockfile")

    // Migrated files exist in Vianes userData
    expect(readFileSync(join(targetDir, "Preferences"), "utf-8")).toBe('{"theme":"dark"}')
    expect(readFileSync(join(targetDir, "Local Storage", "leveldb", "000001.ldb"), "utf-8")).toBe("fs-theme=dark")
    expect(existsSync(join(targetDir, USER_DATA_MIGRATION_MARKER))).toBe(true)

    // Transient files were not copied
    expect(existsSync(join(targetDir, "SingletonLock"))).toBe(false)
    expect(existsSync(join(targetDir, "GPUCache"))).toBe(false)
    expect(existsSync(join(targetDir, "Cache"))).toBe(false)

    // Legacy directory remains untouched for safe rollback
    expect(readFileSync(join(legacyDir, "Preferences"), "utf-8")).toBe('{"theme":"dark"}')

    // Subsequent launches are O(1) idempotent and never overwrite newer Vianes state
    writeFileSync(join(targetDir, "Preferences"), '{"theme":"light"}')
    const second = migrateLegacyUserDataIfNeeded({
      appDataDir,
      currentUserDataDir: targetDir,
      argv: ["Vianes"],
    })
    expect(second.status).toBe("already_migrated")
    expect(readFileSync(join(targetDir, "Preferences"), "utf-8")).toBe('{"theme":"light"}')
  })

  test("does not overwrite already-initialized Vianes userData even without migration marker", () => {
    const appDataDir = makeTempDir()
    const legacyDir = join(appDataDir, LEGACY_USER_DATA_DIR_NAME)
    const targetDir = join(appDataDir, VIANES_USER_DATA_DIR_NAME)

    mkdirSync(legacyDir, { recursive: true })
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(join(legacyDir, "Preferences"), '{"source":"legacy"}')
    writeFileSync(join(targetDir, "Preferences"), '{"source":"vianes"}')

    const res = migrateLegacyUserDataIfNeeded({ appDataDir, currentUserDataDir: targetDir })
    expect(res.status).toBe("target_already_initialized")
    expect(readFileSync(join(targetDir, "Preferences"), "utf-8")).toBe('{"source":"vianes"}')
  })

  test("skips migration when --user-data-dir override is present or no legacy directory exists", () => {
    const appDataDir = makeTempDir()
    const legacyDir = join(appDataDir, LEGACY_USER_DATA_DIR_NAME)
    const targetDir = join(appDataDir, VIANES_USER_DATA_DIR_NAME)

    // No legacy dir yet
    expect(migrateLegacyUserDataIfNeeded({ appDataDir, currentUserDataDir: targetDir }).status).toBe("no_legacy_dir")

    mkdirSync(legacyDir, { recursive: true })
    writeFileSync(join(legacyDir, "Preferences"), '{"source":"legacy"}')

    // Explicit --user-data-dir CLI override (e.g. dev-isolated.sh)
    const viaFlag = migrateLegacyUserDataIfNeeded({
      appDataDir,
      currentUserDataDir: targetDir,
      argv: ["electron", "--user-data-dir=/tmp/dev-shell"],
    })
    expect(viaFlag.status).toBe("skipped_custom_dir")

    // Custom resolved currentUserDataDir
    const viaCustomPath = migrateLegacyUserDataIfNeeded({
      appDataDir,
      currentUserDataDir: join(appDataDir, "CustomShell"),
    })
    expect(viaCustomPath.status).toBe("skipped_custom_dir")
    expect(existsSync(targetDir)).toBe(false)
  })

  test("filters nested Chromium LOCK files, Singleton* locks, and nested symlinks during recursive copy", () => {
    const appDataDir = makeTempDir()
    const legacyDir = join(appDataDir, LEGACY_USER_DATA_DIR_NAME)
    const targetDir = join(appDataDir, VIANES_USER_DATA_DIR_NAME)

    mkdirSync(join(legacyDir, "Local Storage", "leveldb"), { recursive: true })
    mkdirSync(join(legacyDir, "Session Storage"), { recursive: true })
    writeFileSync(join(legacyDir, "Local Storage", "leveldb", "000005.ldb"), "theme=light")
    writeFileSync(join(legacyDir, "Local Storage", "leveldb", "LOCK"), "chromium-lock")
    writeFileSync(join(legacyDir, "Session Storage", "LOCK"), "session-lock")
    writeFileSync(join(legacyDir, "Session Storage", "SingletonCustom"), "singleton-extra")
    symlinkSync("/etc/hosts", join(legacyDir, "Local Storage", "nested-link"))

    const res = migrateLegacyUserDataIfNeeded({
      appDataDir,
      currentUserDataDir: targetDir,
      argv: ["Vianes"],
    })

    expect(res.status).toBe("migrated")
    expect(res.failedEntries).toEqual([])
    expect(readFileSync(join(targetDir, "Local Storage", "leveldb", "000005.ldb"), "utf-8")).toBe("theme=light")
    expect(existsSync(join(targetDir, "Local Storage", "leveldb", "LOCK"))).toBe(false)
    expect(existsSync(join(targetDir, "Session Storage", "LOCK"))).toBe(false)
    expect(existsSync(join(targetDir, "Session Storage", "SingletonCustom"))).toBe(false)
    expect(existsSync(join(targetDir, "Local Storage", "nested-link"))).toBe(false)
    expect(existsSync(join(targetDir, USER_DATA_MIGRATION_MARKER))).toBe(true)
    expect(existsSync(join(targetDir, USER_DATA_MIGRATION_IN_PROGRESS_MARKER))).toBe(false)
  })

  test("does not write completion marker on copy failure and retries cleanly on next launch", () => {
    const appDataDir = makeTempDir()
    const legacyDir = join(appDataDir, LEGACY_USER_DATA_DIR_NAME)
    const targetDir = join(appDataDir, VIANES_USER_DATA_DIR_NAME)

    mkdirSync(join(legacyDir, "Local Storage", "leveldb"), { recursive: true })
    writeFileSync(join(legacyDir, "Preferences"), '{"theme":"dark"}')
    writeFileSync(join(legacyDir, "Local Storage", "leveldb", "000009.ldb"), "state=ok")

    // Simulate EBUSY failure on Local Storage (e.g. legacy app still holding open lock)
    const first = migrateLegacyUserDataIfNeeded({
      appDataDir,
      currentUserDataDir: targetDir,
      argv: ["Vianes"],
      copyEntry: (src, dst, opts) => {
        if (String(src).endsWith("Local Storage")) {
          const err = new Error("EBUSY: resource busy or locked") as NodeJS.ErrnoException
          err.code = "EBUSY"
          throw err
        }
        cpSync(src, dst, opts)
      },
    })

    expect(first.status).toBe("partial_failure")
    expect(first.copiedEntries).toContain("Preferences")
    expect(first.failedEntries).toEqual(["Local Storage"])
    expect(existsSync(join(targetDir, USER_DATA_MIGRATION_MARKER))).toBe(false)
    expect(existsSync(join(targetDir, USER_DATA_MIGRATION_IN_PROGRESS_MARKER))).toBe(true)

    // Next launch after legacy app exits retries and completes migration cleanly
    const retry = migrateLegacyUserDataIfNeeded({
      appDataDir,
      currentUserDataDir: targetDir,
      argv: ["Vianes"],
    })

    expect(retry.status).toBe("migrated")
    expect(retry.failedEntries).toEqual([])
    expect(readFileSync(join(targetDir, "Preferences"), "utf-8")).toBe('{"theme":"dark"}')
    expect(readFileSync(join(targetDir, "Local Storage", "leveldb", "000009.ldb"), "utf-8")).toBe("state=ok")
    expect(existsSync(join(targetDir, USER_DATA_MIGRATION_MARKER))).toBe(true)
    expect(existsSync(join(targetDir, USER_DATA_MIGRATION_IN_PROGRESS_MARKER))).toBe(false)
  })
})
