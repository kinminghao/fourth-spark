import { afterEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { generateWinIcoFile, ICO_TARGET_SIZES } from "../../scripts/generate-win-ico"

const testDir = dirname(fileURLToPath(import.meta.url))
const desktopDir = resolve(testDir, "../..")
const sourcePngPath = join(desktopDir, "build-resources", "icon.png")
const committedIcoPath = join(desktopDir, "build-resources", "icon.ico")

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "fs-gen-ico-test-"))
  tempDirs.push(dir)
  return dir
}

function sha256(buf: Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex")
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("generate-win-ico", () => {
  test("produces deterministic 6-size Windows ICO (16/32/48/64/128 DIB + 256 PNG) matching committed asset", () => {
    const dir = makeTempDir()
    const out1 = join(dir, "icon1.ico")
    const out2 = join(dir, "icon2.ico")

    const buf1 = generateWinIcoFile(sourcePngPath, out1)
    const buf2 = generateWinIcoFile(sourcePngPath, out2)

    // Determinism across repeated runs
    expect(sha256(buf1)).toBe(sha256(buf2))

    // Committed build-resources/icon.ico stays in sync with icon.png
    const committed = readFileSync(committedIcoPath)
    expect(sha256(committed)).toBe(sha256(buf1))

    // Validate ICONDIR header
    const view = new DataView(buf1.buffer, buf1.byteOffset, buf1.byteLength)
    expect(view.getUint16(0, true)).toBe(0) // idReserved
    expect(view.getUint16(2, true)).toBe(1) // idType = ICO
    expect(view.getUint16(4, true)).toBe(ICO_TARGET_SIZES.length)

    // Validate all 6 ICONDIRENTRY records & non-overlapping payload offsets
    let expectedOffset = 6 + ICO_TARGET_SIZES.length * 16
    for (let i = 0; i < ICO_TARGET_SIZES.length; i++) {
      const targetSize = ICO_TARGET_SIZES[i]
      const entryOff = 6 + i * 16
      const widthByte = buf1[entryOff]
      const heightByte = buf1[entryOff + 1]
      const planes = view.getUint16(entryOff + 4, true)
      const bitCount = view.getUint16(entryOff + 6, true)
      const bytesInRes = view.getUint32(entryOff + 8, true)
      const imageOffset = view.getUint32(entryOff + 12, true)

      expect(widthByte).toBe(targetSize === 256 ? 0 : targetSize)
      expect(heightByte).toBe(targetSize === 256 ? 0 : targetSize)
      expect(planes).toBe(1)
      expect(bitCount).toBe(32)
      expect(imageOffset).toBe(expectedOffset)
      expect(imageOffset + bytesInRes).toBeLessThanOrEqual(buf1.length)

      const payload = buf1.subarray(imageOffset, imageOffset + bytesInRes)
      if (targetSize === 256) {
        // 256x256 encoded as PNG-in-ICO
        expect(Array.from(payload.subarray(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      } else {
        // 16..128 encoded as 32-bit BGRA DIB
        const pView = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
        expect(pView.getUint32(0, true)).toBe(40) // BITMAPINFOHEADER
        expect(pView.getInt32(4, true)).toBe(targetSize)
        expect(pView.getInt32(8, true)).toBe(targetSize * 2) // XOR + AND height
        expect(pView.getUint16(12, true)).toBe(1)
        expect(pView.getUint16(14, true)).toBe(32)
        expect(pView.getUint32(16, true)).toBe(0) // BI_RGB
      }

      expectedOffset += bytesInRes
    }
    expect(expectedOffset).toBe(buf1.length)
  })
})
