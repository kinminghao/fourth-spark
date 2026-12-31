import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { initRegistry } from "../../../src/core/registry"
import type { RuntimeClient } from "../../../src/core/runtime-client"
import type { Message, Session } from "../../../src/core/runtime-types"
import type { AccountPool } from "../../../src/core/types"
import {
  handleEmptyResponse,
  handleRateLimitRetry,
  isPooledAccountSession,
  resetSessionMonitorTestState,
  resolveSessionProviderId,
} from "../../../src/lib/session-monitor"

function makeStubClient(opts: {
  messages: Message[]
  session?: Session
  onPrompt?: (sessionId: string, text: string, promptOpts?: unknown) => void
  onAbort?: (sessionId: string) => void
}): RuntimeClient {
  let client: RuntimeClient
  client = {
    directory: "/tmp/repo",
    automationAllowed: true,
    withDirectory: () => client,
    async listSessions() {
      return []
    },
    async createSession() {
      return opts.session ?? { id: "ses-1" }
    },
    async getSession() {
      return opts.session ?? { id: "ses-1" }
    },
    async deleteSession() {},
    async getMessages() {
      return opts.messages
    },
    async prompt(sessionId, text, promptOpts) {
      opts.onPrompt?.(sessionId, text, promptOpts)
    },
    async abort(sessionId) {
      opts.onAbort?.(sessionId)
    },
    async getTodos() {
      return []
    },
    async getSessionStatus() {
      return {}
    },
    async eventStream() {
      return new Response("")
    },
    async listQuestions() {
      return []
    },
    async replyQuestion() {},
    async rejectQuestion() {},
    async listAgents() {
      return []
    },
    async getProviders() {
      return { all: [] }
    },
    async revert() {
      return opts.session ?? { id: "ses-1" }
    },
  }
  return client
}

function makePoolSpy() {
  const calls = { reportLimit: 0, acquire: 0, release: 0 }
  const pool: AccountPool = {
    async getActiveId() {
      return "go-acc-1"
    },
    async reportLimit() {
      calls.reportLimit += 1
    },
    async acquire() {
      calls.acquire += 1
      return { ok: true, accountId: "go-acc-2", credential: null }
    },
    async release() {
      calls.release += 1
    },
  }
  return { pool, calls }
}

describe("session-monitor provider-scoped account pool switching", () => {
  beforeEach(() => {
    resetSessionMonitorTestState()
  })

  afterEach(() => {
    resetSessionMonitorTestState()
    initRegistry()
  })

  test("resolves session provider from assistant info, user model info, or session model metadata", async () => {
    const fromAssistant = makeStubClient({
      messages: [
        { id: "m1", role: "user", parts: [{ type: "text", content: "hi" }] },
        { id: "m2", role: "assistant", info: { providerID: "opencode-go", modelID: "glm-5" }, parts: [] },
      ],
    })
    expect(await resolveSessionProviderId(fromAssistant, "ses-1")).toBe("opencode-go")
    expect(await isPooledAccountSession(fromAssistant, "ses-1")).toBe(true)

    const fromUserModel = makeStubClient({
      messages: [
        {
          id: "m1",
          role: "user",
          info: { model: { providerID: "opencode-go", modelID: "glm-5" } } as unknown as Message["info"],
          parts: [{ type: "text", content: "hi" }],
        },
      ],
    })
    expect(await resolveSessionProviderId(fromUserModel, "ses-1")).toBe("opencode-go")
    expect(await isPooledAccountSession(fromUserModel, "ses-1")).toBe(true)

    const fromSessionMeta = makeStubClient({
      messages: [],
      session: { id: "ses-1", model: { providerID: "anthropic", modelID: "claude-sonnet-4" } },
    })
    expect(await resolveSessionProviderId(fromSessionMeta, "ses-1")).toBe("anthropic")
    expect(await isPooledAccountSession(fromSessionMeta, "ses-1")).toBe(false)
  })

  test("does NOT walk back to previous turn opencode-go messages when current turn lacks provider", async () => {
    const { pool, calls } = makePoolSpy()
    initRegistry({ accountPool: pool })

    const prompts: string[] = []
    const switchedToAnthropicClient = makeStubClient({
      messages: [
        // Turn 1 used opencode-go
        {
          id: "m1",
          role: "user",
          info: { model: { providerID: "opencode-go", modelID: "glm-5" } } as unknown as Message["info"],
          parts: [{ type: "text", content: "turn 1" }],
        },
        { id: "m2", role: "assistant", info: { providerID: "opencode-go", modelID: "glm-5" }, parts: [] },
        // Turn 2 has no provider on messages, while session model is now anthropic
        { id: "m3", role: "user", parts: [{ type: "text", content: "turn 2" }] },
        { id: "m4", role: "assistant", parts: [] },
      ],
      session: { id: "ses-cross-turn", model: { providerID: "anthropic", modelID: "claude-sonnet-4" } },
      onPrompt: (_sid, text) => prompts.push(text),
    })

    expect(await resolveSessionProviderId(switchedToAnthropicClient, "ses-cross-turn")).toBe("anthropic")
    expect(await isPooledAccountSession(switchedToAnthropicClient, "ses-cross-turn")).toBe(false)

    const switched = await handleRateLimitRetry(
      switchedToAnthropicClient,
      "repo-1",
      "ses-cross-turn",
      "rate limit exceeded",
      { settleMs: 0 },
    )
    expect(switched).toBe(false)
    expect(calls.reportLimit).toBe(0)
    expect(calls.acquire).toBe(0)
    expect(prompts).toHaveLength(0)

    // Even when session.model is absent, MUST NOT fall back to previous turn's opencode-go
    const unknownCurrentTurnClient = makeStubClient({
      messages: [
        { id: "m1", role: "user", parts: [{ type: "text", content: "turn 1" }] },
        { id: "m2", role: "assistant", info: { providerID: "opencode-go", modelID: "glm-5" }, parts: [] },
        { id: "m3", role: "user", parts: [{ type: "text", content: "turn 2" }] },
      ],
      session: { id: "ses-cross-turn-unknown" },
    })
    expect(await resolveSessionProviderId(unknownCurrentTurnClient, "ses-cross-turn-unknown")).toBeUndefined()
    expect(await isPooledAccountSession(unknownCurrentTurnClient, "ses-cross-turn-unknown")).toBe(false)
  })

  test("rate-limit retry switches OpenCode Go account ONLY for opencode-go sessions", async () => {
    const { pool, calls } = makePoolSpy()
    initRegistry({ accountPool: pool })

    const prompts: Array<{ text: string; opts: unknown }> = []
    const goClient = makeStubClient({
      messages: [
        { id: "m1", role: "user", parts: [{ type: "text", content: "implement feature" }] },
        { id: "m2", role: "assistant", info: { providerID: "opencode-go", modelID: "glm-5" }, parts: [] },
      ],
      onPrompt: (_sid, text, opts) => prompts.push({ text, opts }),
    })

    const switchedGo = await handleRateLimitRetry(goClient, "repo-1", "ses-go", "rate limit exceeded", { settleMs: 0 })
    expect(switchedGo).toBe(true)
    expect(calls.reportLimit).toBe(1)
    expect(calls.acquire).toBe(1)
    expect(prompts).toHaveLength(1)
    expect(prompts[0].text).toBe("implement feature")

    // Other provider (e.g., anthropic / openai / unknown) MUST NOT touch Go account pool or reprompt
    const otherPrompts: string[] = []
    const anthropicClient = makeStubClient({
      messages: [
        { id: "m1", role: "user", parts: [{ type: "text", content: "implement feature" }] },
        { id: "m2", role: "assistant", info: { providerID: "anthropic", modelID: "claude-opus-4" }, parts: [] },
      ],
      onPrompt: (_sid, text) => otherPrompts.push(text),
    })

    const switchedAnthropic = await handleRateLimitRetry(
      anthropicClient,
      "repo-1",
      "ses-anthropic",
      "rate limit exceeded",
      { settleMs: 0 },
    )
    expect(switchedAnthropic).toBe(false)
    expect(calls.reportLimit).toBe(1)
    expect(calls.acquire).toBe(1)
    expect(otherPrompts).toHaveLength(0)

    const unknownClient = makeStubClient({
      messages: [{ id: "m1", role: "user", parts: [{ type: "text", content: "hello" }] }],
      onPrompt: (_sid, text) => otherPrompts.push(text),
    })
    const switchedUnknown = await handleRateLimitRetry(unknownClient, "repo-1", "ses-unknown", "too many requests", {
      settleMs: 0,
    })
    expect(switchedUnknown).toBe(false)
    expect(calls.reportLimit).toBe(1)
    expect(calls.acquire).toBe(1)
    expect(otherPrompts).toHaveLength(0)
  })

  test("empty-response exhausted branch switches account ONLY for opencode-go sessions", async () => {
    const { pool, calls } = makePoolSpy()
    initRegistry({ accountPool: pool })

    const goPrompts: string[] = []
    const goClient = makeStubClient({
      messages: [
        { id: "m1", role: "user", parts: [{ type: "text", content: "fix bug" }] },
        { id: "m2", role: "assistant", info: { providerID: "opencode-go", modelID: "glm-5" }, parts: [] },
      ],
      onPrompt: (_sid, text) => goPrompts.push(text),
    })

    // First 2 empty responses do normal continue retries (MAX_EMPTY_RETRIES = 2)
    expect(await handleEmptyResponse(goClient, "ses-go-empty", { settleMs: 0 })).toBe(true)
    expect(await handleEmptyResponse(goClient, "ses-go-empty", { settleMs: 0 })).toBe(true)
    expect(calls.acquire).toBe(0)

    // 3rd empty response exhausts retries -> switches Go account
    expect(await handleEmptyResponse(goClient, "ses-go-empty", { settleMs: 0 })).toBe(true)
    expect(calls.reportLimit).toBe(1)
    expect(calls.acquire).toBe(1)
    expect(goPrompts).toEqual(["continue", "continue", "fix bug"])

    // Non-opencode-go session: retries twice, then stops WITHOUT touching Go account pool
    const openaiPrompts: string[] = []
    const openaiClient = makeStubClient({
      messages: [
        { id: "m1", role: "user", parts: [{ type: "text", content: "fix bug" }] },
        { id: "m2", role: "assistant", info: { providerID: "openai", modelID: "gpt-5" }, parts: [] },
      ],
      onPrompt: (_sid, text) => openaiPrompts.push(text),
    })

    expect(await handleEmptyResponse(openaiClient, "ses-openai-empty", { settleMs: 0 })).toBe(true)
    expect(await handleEmptyResponse(openaiClient, "ses-openai-empty", { settleMs: 0 })).toBe(true)
    expect(await handleEmptyResponse(openaiClient, "ses-openai-empty", { settleMs: 0 })).toBe(false)
    expect(calls.reportLimit).toBe(1)
    expect(calls.acquire).toBe(1)
    expect(openaiPrompts).toEqual(["continue", "continue"])
  })
})
