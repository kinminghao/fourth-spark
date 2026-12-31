import { closeSync, openSync, readSync } from "node:fs"

/**
 * Read up to `maxBytes` (default 64) from the beginning of a file for
 * zero-dependency binary format magic verification.
 */
export function readBinaryHeader(filePath, maxBytes = 64) {
  const fd = openSync(filePath, "r")
  try {
    const buf = new Uint8Array(maxBytes)
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0)
    return buf.subarray(0, bytesRead)
  } finally {
    closeSync(fd)
  }
}

/**
 * Pure 64-byte header magic & architecture validator for desktop sidecar binaries.
 * Replaces external `file(1)` so staging and after-pack checks work identically on
 * macOS, Linux, and Windows CI runners.
 *
 * - `darwin`: requires 64-bit little-endian Mach-O (`cf fa ed fe`) + matching cputype
 * - `linux` and `win` (WSL2 sidecar): requires 64-bit little-endian Linux ELF (`7f 45 4c 46`)
 *   + matching `e_machine`, and explicitly rejects Windows PE (`4d 5a` "MZ").
 */
export function verifySidecarBinaryHeader(header, targetOs, targetArch) {
  if (!header || header.length < 20) {
    throw new Error(`Binary header truncated (<20 bytes, got ${header?.length ?? 0})`)
  }

  // Explicitly reject Windows PE ("MZ") from slipping into Windows WSL2 or POSIX sidecar bundles
  if (header[0] === 0x4d && header[1] === 0x5a) {
    throw new Error(
      `Invalid sidecar for ${targetOs}-${targetArch}: detected Windows PE executable ("MZ"), ` +
        `but Windows Desktop requires a Linux ELF sidecar (fourth-spark-linux-${targetArch}) for WSL2.`,
    )
  }

  if (targetOs === "darwin") {
    // MH_MAGIC_64 (LE: cf fa ed fe)
    if (header[0] === 0xcf && header[1] === 0xfa && header[2] === 0xed && header[3] === 0xfe) {
      const view = new DataView(header.buffer, header.byteOffset, header.byteLength)
      const cpuType = view.getUint32(4, true)
      const expectedCpu = targetArch === "arm64" ? 0x0100000c : 0x01000007
      if (cpuType !== expectedCpu) {
        throw new Error(
          `Mach-O arch mismatch for darwin-${targetArch}: expected cputype 0x${expectedCpu.toString(16)}, got 0x${cpuType.toString(16)}`,
        )
      }
      return { format: "Mach-O 64-bit", arch: targetArch }
    }
    throw new Error(`Expected 64-bit Mach-O binary (cf fa ed fe) for darwin-${targetArch}`)
  }

  if (targetOs !== "linux" && targetOs !== "win") {
    throw new Error(`Unsupported targetOs "${targetOs}"`)
  }

  // Both `linux` and `win` (WSL2 sidecar) require 64-bit little-endian Linux ELF
  const isElf = header[0] === 0x7f && header[1] === 0x45 && header[2] === 0x4c && header[3] === 0x46
  if (!isElf) {
    throw new Error(`Expected Linux ELF binary (7f 45 4c 46) for ${targetOs}-${targetArch}`)
  }

  const eiClass = header[4] // 2 = ELFCLASS64
  const eiData = header[5] // 1 = ELFDATA2LSB
  if (eiClass !== 2 || eiData !== 1) {
    throw new Error(`Expected 64-bit little-endian ELF (class=${eiClass}, data=${eiData})`)
  }

  const view = new DataView(header.buffer, header.byteOffset, header.byteLength)
  const eMachine = view.getUint16(18, true)
  const expectedMachine = targetArch === "arm64" ? 0x00b7 : 0x003e // EM_AARCH64 (183) / EM_X86_64 (62)
  if (eMachine !== expectedMachine) {
    throw new Error(
      `ELF e_machine mismatch for ${targetOs}-${targetArch}: expected 0x${expectedMachine.toString(16)}, got 0x${eMachine.toString(16)}`,
    )
  }

  return { format: "ELF64 LE", arch: targetArch === "arm64" ? "aarch64" : "x86-64" }
}

/**
 * Validate a Windows ICO container header (`00 00 01 00` + count >= 1).
 */
export function verifyIcoHeader(header) {
  if (!header || header.length < 6) {
    throw new Error(`ICO header truncated (<6 bytes, got ${header?.length ?? 0})`)
  }
  if (header[0] !== 0x00 || header[1] !== 0x00 || header[2] !== 0x01 || header[3] !== 0x00) {
    throw new Error("Invalid Windows ICO header magic (expected 00 00 01 00)")
  }
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength)
  const count = view.getUint16(4, true)
  if (count < 1) {
    throw new Error("Invalid Windows ICO container: image count is 0")
  }
  return { count }
}
