import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import afterPack from "../../scripts/after-pack.mjs"
import { readBinaryHeader, verifyIcoHeader, verifySidecarBinaryHeader } from "../../scripts/binary-header"

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "fs-bin-header-test-"))
  tempDirs.push(dir)
  return dir
}

function makeElf64Header(eMachine: number, size = 64): Uint8Array {
  const buf = new Uint8Array(size)
  buf[0] = 0x7f
  buf[1] = 0x45 // 'E'
  buf[2] = 0x4c // 'L'
  buf[3] = 0x46 // 'F'
  buf[4] = 2 // ELFCLASS64
  buf[5] = 1 // ELFDATA2LSB
  const view = new DataView(buf.buffer)
  view.setUint16(18, eMachine, true)
  return buf
}

function makeMachO64Header(cpuType: number, size = 64): Uint8Array {
  const buf = new Uint8Array(size)
  buf[0] = 0xcf
  buf[1] = 0xfa
  buf[2] = 0xed
  buf[3] = 0xfe
  const view = new DataView(buf.buffer)
  view.setUint32(4, cpuType, true)
  return buf
}

function makePeHeader(size = 64): Uint8Array {
  const buf = new Uint8Array(size)
  buf[0] = 0x4d // 'M'
  buf[1] = 0x5a // 'Z'
  return buf
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("verifySidecarBinaryHeader", () => {
  test("accepts ELF64 x86-64 for win-x64 and linux-x64", () => {
    const elfX64 = makeElf64Header(0x003e)
    expect(verifySidecarBinaryHeader(elfX64, "win", "x64")).toEqual({ format: "ELF64 LE", arch: "x86-64" })
    expect(verifySidecarBinaryHeader(elfX64, "linux", "x64")).toEqual({ format: "ELF64 LE", arch: "x86-64" })
  })

  test("rejects ELF64 aarch64 for win-x64 while accepting for linux-arm64", () => {
    const elfArm64 = makeElf64Header(0x00b7)
    expect(() => verifySidecarBinaryHeader(elfArm64, "win", "x64")).toThrow(/e_machine mismatch/)
    expect(verifySidecarBinaryHeader(elfArm64, "linux", "arm64")).toEqual({ format: "ELF64 LE", arch: "aarch64" })
  })

  test("explicitly rejects Windows PE (MZ) for win-x64 and linux-x64", () => {
    const pe = makePeHeader()
    expect(() => verifySidecarBinaryHeader(pe, "win", "x64")).toThrow(/Windows PE/)
    expect(() => verifySidecarBinaryHeader(pe, "linux", "x64")).toThrow(/Windows PE/)
    expect(() => verifySidecarBinaryHeader(pe, "darwin", "arm64")).toThrow(/Windows PE/)
  })

  test("validates Mach-O 64-bit arm64 and x64 headers", () => {
    const machoArm64 = makeMachO64Header(0x0100000c)
    const machoX64 = makeMachO64Header(0x01000007)
    expect(verifySidecarBinaryHeader(machoArm64, "darwin", "arm64")).toEqual({
      format: "Mach-O 64-bit",
      arch: "arm64",
    })
    expect(verifySidecarBinaryHeader(machoX64, "darwin", "x64")).toEqual({
      format: "Mach-O 64-bit",
      arch: "x64",
    })
    expect(() => verifySidecarBinaryHeader(machoArm64, "darwin", "x64")).toThrow(/arch mismatch/)
    expect(() => verifySidecarBinaryHeader(machoX64, "win", "x64")).toThrow(/Linux ELF/)
  })

  test("rejects truncated headers and validates ICO header magic", () => {
    expect(() => verifySidecarBinaryHeader(new Uint8Array(10), "win", "x64")).toThrow(/truncated/)
    expect(verifyIcoHeader(Uint8Array.from([0x00, 0x00, 0x01, 0x00, 0x06, 0x00]))).toEqual({ count: 6 })
    expect(() => verifyIcoHeader(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]))).toThrow(/ICO header/)
  })

  test("afterPack validates win32 resources (ELF64 sidecar + icon.ico + clean bundles) and rejects PE sidecar or inlined __dirname", async () => {
    const appOutDir = makeTempDir()
    const binDir = join(appOutDir, "resources", "bin")
    const trayDir = join(appOutDir, "resources", "tray")
    const appDistDir = join(appOutDir, "resources", "app", "dist")
    mkdirSync(binDir, { recursive: true })
    mkdirSync(trayDir, { recursive: true })
    mkdirSync(appDistDir, { recursive: true })

    const sidecarPath = join(binDir, "fourth-spark-linux-x64")
    const icoPath = join(trayDir, "icon.ico")
    const mainCjsPath = join(appDistDir, "main.cjs")
    const preloadCjsPath = join(appDistDir, "preload.cjs")
    writeFileSync(sidecarPath, makeElf64Header(0x003e, 2048))
    writeFileSync(icoPath, Uint8Array.from([0x00, 0x00, 0x01, 0x00, 0x06, 0x00, 0, 0, 0, 0]))
    writeFileSync(mainCjsPath, "const appRoot = app.getAppPath(); console.log(appRoot);\n")
    writeFileSync(preloadCjsPath, "contextBridge.exposeInMainWorld('fourthSparkDesktop', {});\n")

    expect(readBinaryHeader(sidecarPath, 64).length).toBe(64)
    await afterPack({ electronPlatformName: "win32", arch: 1, appOutDir })

    // Verify afterPack rejects inlined __dirname in main.cjs
    writeFileSync(mainCjsPath, 'var __dirname = "/Users/runner/work/packages/desktop/src/main";\n')
    await expect(afterPack({ electronPlatformName: "win32", arch: 1, appOutDir })).rejects.toThrow(
      /inlined var __dirname/,
    )
    writeFileSync(mainCjsPath, "const appRoot = app.getAppPath();\n")

    // Swap in a Windows PE executable and verify afterPack rejects it
    writeFileSync(sidecarPath, makePeHeader(2048))
    await expect(afterPack({ electronPlatformName: "win32", arch: 1, appOutDir })).rejects.toThrow(/Windows PE/)
  })
})
