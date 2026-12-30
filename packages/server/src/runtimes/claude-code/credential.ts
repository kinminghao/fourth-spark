import type { CredentialWriter } from "../../core/runtime-types"

export const noopCredentialWriter: CredentialWriter = {
  async read() {
    return undefined
  },
  async write() {},
}

export const claudeCodeCredentialWriter: CredentialWriter = noopCredentialWriter
