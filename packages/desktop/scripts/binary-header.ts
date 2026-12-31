import {
  readBinaryHeader as readBinaryHeaderImpl,
  verifyIcoHeader as verifyIcoHeaderImpl,
  verifySidecarBinaryHeader as verifySidecarBinaryHeaderImpl,
} from "./binary-header.mjs"

export type SidecarTargetOs = "darwin" | "linux" | "win"
export type SidecarTargetArch = "arm64" | "x64"

export interface VerifiedSidecarHeader {
  format: string
  arch: string
}

export function readBinaryHeader(filePath: string, maxBytes = 64): Uint8Array {
  return readBinaryHeaderImpl(filePath, maxBytes)
}

export function verifySidecarBinaryHeader(
  header: Uint8Array,
  targetOs: SidecarTargetOs,
  targetArch: SidecarTargetArch,
): VerifiedSidecarHeader {
  return verifySidecarBinaryHeaderImpl(header, targetOs, targetArch)
}

export function verifyIcoHeader(header: Uint8Array): { count: number } {
  return verifyIcoHeaderImpl(header)
}
