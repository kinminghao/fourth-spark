// ---------------------------------------------------------------------------
// RuntimeProvider — the runtime-specific lifecycle plugin. Each runtime
// (OpenCode, Claude Code CLI, ...) implements this interface once and hands it
// to the RuntimeManager. The manager routes repo lifecycle calls to the right
// provider.
// ---------------------------------------------------------------------------

import type { ProviderId } from "../lib/auth-files"
import type { RuntimeClient } from "./runtime-client"
import type { CredentialWriter, RuntimeCredentialChannel } from "./runtime-types"

export interface RuntimeHealth {
  reachable: boolean
  details?: Record<string, unknown>
}

export interface RuntimeProvider {
  readonly id: string
  readonly credentialWriter: CredentialWriter
  readonly credentialChannel: RuntimeCredentialChannel
  /**
   * Account provider this runtime's push channel is bound to. Required for
   * runtime-push runtimes; account-store runtimes leave it unset.
   */
  readonly accountProvider?: ProviderId

  /** False for human-driven-only runtimes that must not receive automatic
   *  continuation, retry, account switching, or memory-extraction prompts. */
  readonly automationAllowed?: boolean

  /** Re-read the shared credential store into live instance state. Only
   *  account-store runtimes implement it; callers treat it as best-effort. */
  refreshCredentials?(): Promise<void>

  initialize(repoId: string, localPath: string): Promise<void>
  /**
   * Detect and adopt an already-running process for `repoId` without spawning
   * a new process. Returns true when an existing live process was attached.
   */
  attachExisting?(repoId: string, localPath: string): Promise<boolean>
  teardown(repoId: string): Promise<void>
  isReady(repoId: string): boolean
  getClient(repoId: string): RuntimeClient | null
  healthCheck(repoId: string): Promise<RuntimeHealth>
  injectMcp(
    localPath: string,
    repoId: string,
    serverPort: number,
    sessionId?: string,
    opts?: { isCommander?: boolean },
  ): void
  removeMcp(localPath: string): void
  killAllSync(): void
}

export function needsCredentialPush(provider: RuntimeProvider): boolean {
  return provider.credentialChannel === "runtime-push"
}

export function consumesCredentialProvider(provider: RuntimeProvider, accountProvider: ProviderId): boolean {
  return provider.credentialChannel === "runtime-push" && provider.accountProvider === accountProvider
}
