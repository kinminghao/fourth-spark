import { readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { deflateSync, inflateSync } from "node:zlib"

export const ICO_TARGET_SIZES = [16, 32, 48, 64, 128, 256] as const

const PNG_SIGNATURE = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

export interface RgbaImage {
  width: number
  height: number
  /** Tightly packed RGBA bytes (length = width * height * 4). */
  data: Uint8Array
}

// Precomputed standard IEEE 802.3 CRC-32 lookup table for deterministic PNG chunks
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[i] = c >>> 0
  }
  return table
})()

function crc32(parts: Uint8Array[]): number {
  let crc = 0xffffffff
  for (const part of parts) {
    for (let i = 0; i < part.length; i++) {
      crc = CRC32_TABLE[(crc ^ part[i]) & 0xff] ^ (crc >>> 8)
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

/**
 * Pure Node/Bun PNG decoder supporting 8-bit non-interlaced RGBA (colorType 6)
 * and RGB (colorType 2) PNG images with all 5 standard scanline filter types.
 */
export function decodePngRgba(pngBuf: Uint8Array): RgbaImage {
  if (pngBuf.length < 33) {
    throw new Error("PNG input is truncated")
  }
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (pngBuf[i] !== PNG_SIGNATURE[i]) {
      throw new Error("Invalid PNG signature")
    }
  }

  const view = new DataView(pngBuf.buffer, pngBuf.byteOffset, pngBuf.byteLength)
  let offset = 8
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  let interlace = 0
  let sawIhdr = false
  const idatChunks: Uint8Array[] = []

  while (offset + 12 <= pngBuf.length) {
    const length = view.getUint32(offset, false)
    const type = String.fromCharCode(pngBuf[offset + 4], pngBuf[offset + 5], pngBuf[offset + 6], pngBuf[offset + 7])
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    if (dataEnd + 4 > pngBuf.length) {
      throw new Error(`Truncated PNG chunk: ${type}`)
    }

    if (type === "IHDR") {
      if (length !== 13) throw new Error(`Invalid IHDR length: ${length}`)
      width = view.getUint32(dataStart, false)
      height = view.getUint32(dataStart + 4, false)
      bitDepth = pngBuf[dataStart + 8]
      colorType = pngBuf[dataStart + 9]
      const compression = pngBuf[dataStart + 10]
      const filterMethod = pngBuf[dataStart + 11]
      interlace = pngBuf[dataStart + 12]
      if (compression !== 0 || filterMethod !== 0) {
        throw new Error(`Unsupported PNG compression/filter: ${compression}/${filterMethod}`)
      }
      sawIhdr = true
    } else if (type === "IDAT") {
      idatChunks.push(pngBuf.subarray(dataStart, dataEnd))
    } else if (type === "IEND") {
      break
    }

    offset = dataEnd + 4
  }

  if (!sawIhdr || width <= 0 || height <= 0) {
    throw new Error("PNG missing valid IHDR chunk")
  }
  if (bitDepth !== 8) {
    throw new Error(`Unsupported PNG bit depth: ${bitDepth} (expected 8)`)
  }
  if (colorType !== 6 && colorType !== 2) {
    throw new Error(`Unsupported PNG color type: ${colorType} (expected 6 RGBA or 2 RGB)`)
  }
  if (interlace !== 0) {
    throw new Error(`Unsupported interlaced PNG (interlace=${interlace})`)
  }
  if (idatChunks.length === 0) {
    throw new Error("PNG missing IDAT chunks")
  }

  const totalIdat = idatChunks.reduce((acc, chunk) => acc + chunk.length, 0)
  const compressed = new Uint8Array(totalIdat)
  let pos = 0
  for (const chunk of idatChunks) {
    compressed.set(chunk, pos)
    pos += chunk.length
  }

  const inflated = inflateSync(compressed)
  const bpp = colorType === 6 ? 4 : 3
  const stride = width * bpp
  const expectedLen = (stride + 1) * height
  if (inflated.length !== expectedLen) {
    throw new Error(`Unexpected inflated PNG size: got ${inflated.length}, expected ${expectedLen}`)
  }

  const reconstructed = new Uint8Array(width * height * bpp)
  for (let y = 0; y < height; y++) {
    const rowIn = y * (stride + 1)
    const filter = inflated[rowIn]
    const rowOut = y * stride
    const prevRowOut = (y - 1) * stride

    for (let x = 0; x < stride; x++) {
      const raw = inflated[rowIn + 1 + x]
      const a = x >= bpp ? reconstructed[rowOut + x - bpp] : 0
      const b = y > 0 ? reconstructed[prevRowOut + x] : 0
      const c = y > 0 && x >= bpp ? reconstructed[prevRowOut + x - bpp] : 0

      let value: number
      switch (filter) {
        case 0:
          value = raw
          break
        case 1:
          value = (raw + a) & 0xff
          break
        case 2:
          value = (raw + b) & 0xff
          break
        case 3:
          value = (raw + ((a + b) >>> 1)) & 0xff
          break
        case 4:
          value = (raw + paethPredictor(a, b, c)) & 0xff
          break
        default:
          throw new Error(`Unsupported PNG scanline filter type: ${filter}`)
      }
      reconstructed[rowOut + x] = value
    }
  }

  if (colorType === 6) {
    return { width, height, data: reconstructed }
  }

  const rgba = new Uint8Array(width * height * 4)
  for (let i = 0, j = 0; i < reconstructed.length; i += 3, j += 4) {
    rgba[j] = reconstructed[i]
    rgba[j + 1] = reconstructed[i + 1]
    rgba[j + 2] = reconstructed[i + 2]
    rgba[j + 3] = 255
  }
  return { width, height, data: rgba }
}

/**
 * Deterministic premultiplied-alpha box/area-averaged downsampler.
 * Preserves smooth anti-aliased rounded icon edges without dark halos on light taskbars.
 */
export function resizeRgbaPremultiplied(src: RgbaImage, targetWidth: number, targetHeight: number): RgbaImage {
  if (src.width === targetWidth && src.height === targetHeight) {
    return { width: targetWidth, height: targetHeight, data: new Uint8Array(src.data) }
  }

  const out = new Uint8Array(targetWidth * targetHeight * 4)
  const scaleX = src.width / targetWidth
  const scaleY = src.height / targetHeight

  for (let dy = 0; dy < targetHeight; dy++) {
    const sy0 = dy * scaleY
    const sy1 = (dy + 1) * scaleY
    const iy0 = Math.floor(sy0)
    const iy1 = Math.min(src.height - 1, Math.ceil(sy1) - 1)

    for (let dx = 0; dx < targetWidth; dx++) {
      const sx0 = dx * scaleX
      const sx1 = (dx + 1) * scaleX
      const ix0 = Math.floor(sx0)
      const ix1 = Math.min(src.width - 1, Math.ceil(sx1) - 1)

      let sumR = 0
      let sumG = 0
      let sumB = 0
      let sumA = 0
      let sumW = 0

      for (let sy = iy0; sy <= iy1; sy++) {
        const wy = Math.min(sy + 1, sy1) - Math.max(sy, sy0)
        if (wy <= 0) continue
        const rowOffset = sy * src.width * 4

        for (let sx = ix0; sx <= ix1; sx++) {
          const wx = Math.min(sx + 1, sx1) - Math.max(sx, sx0)
          if (wx <= 0) continue
          const w = wx * wy
          const idx = rowOffset + sx * 4
          const a = src.data[idx + 3] / 255
          sumR += src.data[idx] * a * w
          sumG += src.data[idx + 1] * a * w
          sumB += src.data[idx + 2] * a * w
          sumA += a * w
          sumW += w
        }
      }

      const outIdx = (dy * targetWidth + dx) * 4
      if (sumW > 0 && sumA > 0) {
        const avgA = sumA / sumW
        out[outIdx] = clampByte(Math.round(sumR / sumA))
        out[outIdx + 1] = clampByte(Math.round(sumG / sumA))
        out[outIdx + 2] = clampByte(Math.round(sumB / sumA))
        out[outIdx + 3] = clampByte(Math.round(avgA * 255))
      } else {
        out[outIdx] = 0
        out[outIdx + 1] = 0
        out[outIdx + 2] = 0
        out[outIdx + 3] = 0
      }
    }
  }

  return { width: targetWidth, height: targetHeight, data: out }
}

function clampByte(n: number): number {
  if (n <= 0) return 0
  if (n >= 255) return 255
  return n
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = Uint8Array.from([type.charCodeAt(0), type.charCodeAt(1), type.charCodeAt(2), type.charCodeAt(3)])
  const out = new Uint8Array(12 + data.length)
  const view = new DataView(out.buffer)
  view.setUint32(0, data.length, false)
  out.set(typeBytes, 4)
  out.set(data, 8)
  view.setUint32(8 + data.length, crc32([typeBytes, data]), false)
  return out
}

/**
 * Deterministic PNG encoder (colorType 6 RGBA, filter 0, deflate level 9, no timestamps).
 */
export function encodePngRgba(img: RgbaImage): Uint8Array {
  const ihdr = new Uint8Array(13)
  const ihdrView = new DataView(ihdr.buffer)
  ihdrView.setUint32(0, img.width, false)
  ihdrView.setUint32(4, img.height, false)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  ihdr[10] = 0 // compression
  ihdr[11] = 0 // filter
  ihdr[12] = 0 // non-interlaced

  const stride = img.width * 4
  const raw = new Uint8Array((stride + 1) * img.height)
  for (let y = 0; y < img.height; y++) {
    raw[y * (stride + 1)] = 0 // filter None
    raw.set(img.data.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1)
  }

  const compressed = deflateSync(raw, { level: 9 })
  const ihdrChunk = makePngChunk("IHDR", ihdr)
  const idatChunk = makePngChunk(
    "IDAT",
    new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.byteLength),
  )
  const iendChunk = makePngChunk("IEND", new Uint8Array(0))

  const total = PNG_SIGNATURE.length + ihdrChunk.length + idatChunk.length + iendChunk.length
  const out = new Uint8Array(total)
  let offset = 0
  out.set(PNG_SIGNATURE, offset)
  offset += PNG_SIGNATURE.length
  out.set(ihdrChunk, offset)
  offset += ihdrChunk.length
  out.set(idatChunk, offset)
  offset += idatChunk.length
  out.set(iendChunk, offset)
  return out
}

/**
 * Encode an RGBA image as a standard 32-bit BGRA Windows ICO DIB payload:
 * 40-byte BITMAPINFOHEADER (biHeight = height * 2) + bottom-up BGRA XOR bitmap +
 * 4-byte aligned bottom-up 1bpp AND transparency mask.
 */
export function encodeDib32Bgra(img: RgbaImage): Uint8Array {
  const { width, height, data } = img
  const xorRowBytes = width * 4
  const xorSize = xorRowBytes * height
  const andRowBytes = Math.ceil(width / 32) * 4
  const andSize = andRowBytes * height
  const totalSize = 40 + xorSize + andSize

  const out = new Uint8Array(totalSize)
  const view = new DataView(out.buffer)

  // BITMAPINFOHEADER (40 bytes)
  view.setUint32(0, 40, true) // biSize
  view.setInt32(4, width, true) // biWidth
  view.setInt32(8, height * 2, true) // biHeight (XOR + AND)
  view.setUint16(12, 1, true) // biPlanes
  view.setUint16(14, 32, true) // biBitCount
  view.setUint32(16, 0, true) // biCompression (BI_RGB)
  view.setUint32(20, xorSize + andSize, true) // biSizeImage

  // Bottom-up BGRA pixels
  let xorOffset = 40
  for (let y = height - 1; y >= 0; y--) {
    const srcRow = y * width * 4
    for (let x = 0; x < width; x++) {
      const s = srcRow + x * 4
      out[xorOffset++] = data[s + 2] // B
      out[xorOffset++] = data[s + 1] // G
      out[xorOffset++] = data[s] // R
      out[xorOffset++] = data[s + 3] // A
    }
  }

  // Bottom-up 1bpp AND mask (bit=1 where alpha === 0)
  const andBase = 40 + xorSize
  for (let y = height - 1; y >= 0; y--) {
    const dstRow = andBase + (height - 1 - y) * andRowBytes
    const srcRow = y * width * 4
    for (let x = 0; x < width; x++) {
      const alpha = data[srcRow + x * 4 + 3]
      if (alpha === 0) {
        const byteIdx = dstRow + (x >>> 3)
        out[byteIdx] |= 0x80 >>> (x & 7)
      }
    }
  }

  return out
}

/**
 * Build a deterministic 6-size Windows `.ico` buffer from a source PNG buffer:
 * - 16, 32, 48, 64, 128 px encoded as 32-bit BGRA DIB (100% NSIS + Win32 compatible)
 * - 256 px encoded as PNG-in-ICO (compact, Vista/Win10/Win11 standard)
 */
export function buildWinIcoFromPngBuffer(pngBuf: Uint8Array): Uint8Array {
  const source = decodePngRgba(pngBuf)

  const entries = ICO_TARGET_SIZES.map((size) => {
    const resized = resizeRgbaPremultiplied(source, size, size)
    const payload = size === 256 ? encodePngRgba(resized) : encodeDib32Bgra(resized)
    return { size, payload }
  })

  const headerSize = 6 + entries.length * 16
  const totalPayload = entries.reduce((sum, e) => sum + e.payload.length, 0)
  const out = new Uint8Array(headerSize + totalPayload)
  const view = new DataView(out.buffer)

  // ICONDIR (6 bytes)
  view.setUint16(0, 0, true) // idReserved
  view.setUint16(2, 1, true) // idType (1 = ICO)
  view.setUint16(4, entries.length, true) // idCount

  let dataOffset = headerSize
  for (let i = 0; i < entries.length; i++) {
    const { size, payload } = entries[i]
    const entryOffset = 6 + i * 16
    out[entryOffset] = size === 256 ? 0 : size // bWidth (0 means 256)
    out[entryOffset + 1] = size === 256 ? 0 : size // bHeight (0 means 256)
    out[entryOffset + 2] = 0 // bColorCount
    out[entryOffset + 3] = 0 // bReserved
    view.setUint16(entryOffset + 4, 1, true) // wPlanes
    view.setUint16(entryOffset + 6, 32, true) // wBitCount
    view.setUint32(entryOffset + 8, payload.length, true) // dwBytesInRes
    view.setUint32(entryOffset + 12, dataOffset, true) // dwImageOffset

    out.set(payload, dataOffset)
    dataOffset += payload.length
  }

  return out
}

export function generateWinIcoFile(inputPngPath: string, outputIcoPath: string): Uint8Array {
  const pngBuf = readFileSync(inputPngPath)
  const icoBuf = buildWinIcoFromPngBuffer(pngBuf)
  writeFileSync(outputIcoPath, icoBuf)
  return icoBuf
}

function parseCliArgs(argv: string[]): { input: string; output: string } {
  const scriptDir = dirname(fileURLToPath(import.meta.url))
  const desktopDir = resolve(scriptDir, "..")
  let input = join(desktopDir, "build-resources", "icon.png")
  let output = join(desktopDir, "build-resources", "icon.ico")

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--input" && argv[i + 1]) {
      input = resolve(argv[++i])
    } else if (arg.startsWith("--input=")) {
      input = resolve(arg.slice("--input=".length))
    } else if (arg === "--output" && argv[i + 1]) {
      output = resolve(argv[++i])
    } else if (arg.startsWith("--output=")) {
      output = resolve(arg.slice("--output=".length))
    }
  }
  return { input, output }
}

if (import.meta.main) {
  const { input, output } = parseCliArgs(process.argv.slice(2))
  const icoBuf = generateWinIcoFile(input, output)
  console.log(
    `Generated ${output} from ${input} (${ICO_TARGET_SIZES.join("/")} px, ${(icoBuf.length / 1024).toFixed(1)} KB)`,
  )
}
