import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createDefaultDesktopConfig,
  getDesktopConfigPath,
  loadDesktopConfig,
  saveDesktopConfig,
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
})
