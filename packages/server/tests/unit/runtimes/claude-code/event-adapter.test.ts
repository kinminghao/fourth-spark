import { describe, expect, test } from "bun:test"
import {
  applySessionConfig,
  beginTurn,
  claudeEventToSseBlocks,
  createSessionState,
  failTurn,
  finishPermission,
  finishTurn,
  getMessages,
  hydrateMessages,
  mapResultToOutcome,
  startPermission,
  startUserInputQuestions,
} from "../../../../src/runtimes/claude-code/event-adapter"

function parseSse(blocks: string[]): Array<{ type: string; properties: Record<string, unknown> }> {
  return blocks.map((raw) => {
    const dataLine = raw
      .split("\n")
      .find((line) => line.startsWith("data: "))
      ?.slice("data: ".length)
    return JSON.parse(dataLine ?? "{}") as { type: string; properties: Record<string, unknown> }
  })
}

describe("claude-code event-adapter", () => {
  test("streams thinking/text deltas, tool_use, TodoWrite, tool_result, and result usage/cost", () => {
    const state = createSessionState("sess-1")
    const started = beginTurn(state, "Fix the bug", [{ url: "data:image/png;base64,AAA", mime: "image/png" }])
    expect(parseSse(started.blocks).some((e) => e.type === "session.status")).toBe(true)

    // system init event captures model
    claudeEventToSseBlocks(state, {
      type: "system",
      subtype: "init",
      session_id: "claude-real-1",
      model: "claude-opus-4-7",
      permissionMode: "default",
    })
    expect(state.modelId).toBe("claude-opus-4-7")

    // stream_event thinking + text deltas
    const deltaBlocks = [
      ...claudeEventToSseBlocks(state, {
        type: "stream_event",
        event: {
          type: "content_block_start",
          index: 0,
          content_block: { type: "thinking", thinking: "" },
        },
      }),
      ...claudeEventToSseBlocks(state, {
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "Inspecting code..." },
        },
      }),
      ...claudeEventToSseBlocks(state, {
        type: "stream_event",
        event: {
          type: "content_block_start",
          index: 1,
          content_block: { type: "text", text: "" },
        },
      }),
      ...claudeEventToSseBlocks(state, {
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 1,
          delta: { type: "text_delta", text: "Hello " },
        },
      }),
      ...claudeEventToSseBlocks(state, {
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 1,
          delta: { type: "text_delta", text: "world!" },
        },
      }),
    ]
    expect(parseSse(deltaBlocks).some((e) => e.type === "message.part.updated")).toBe(true)

    // assistant message with tool_use + TodoWrite
    const toolBlocks = claudeEventToSseBlocks(state, {
      type: "assistant",
      message: {
        model: "claude-opus-4-7",
        content: [
          { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "bun test" } },
          {
            type: "tool_use",
            id: "toolu_todo",
            name: "TodoWrite",
            input: {
              todos: [
                { content: "Run tests", status: "in_progress", priority: "high" },
                { content: "Report result", status: "pending" },
              ],
            },
          },
        ],
      },
    })
    const parsedTool = parseSse(toolBlocks)
    expect(parsedTool.some((e) => e.type === "todo.updated")).toBe(true)
    expect(state.todos).toHaveLength(2)
    expect(state.todos[0].content).toBe("Run tests")

    // user tool_result completes tool part
    const resultToolBlocks = claudeEventToSseBlocks(state, {
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "All 12 passed", is_error: false }],
      },
    })
    expect(parseSse(resultToolBlocks).some((e) => e.type === "message.part.updated")).toBe(true)

    // result event records usage & cost
    claudeEventToSseBlocks(state, {
      type: "result",
      subtype: "success",
      total_cost_usd: 0.042,
      usage: {
        input_tokens: 1000,
        output_tokens: 250,
        cache_read_input_tokens: 400,
        cache_creation_input_tokens: 100,
      },
    })
    expect(state.costUsd).toBe(0.042)
    expect(state.usage).toEqual({
      input: 1000,
      output: 250,
      cacheRead: 400,
      cacheWrite: 100,
      total: 1750,
    })

    const endBlocks = finishTurn(state, "completed")
    expect(parseSse(endBlocks).some((e) => e.type === "session.idle")).toBe(true)

    const messages = getMessages(state)
    expect(messages).toHaveLength(2)
    expect(messages[0].role).toBe("user")
    expect(messages[0].parts?.some((p) => p.type === "file")).toBe(true)

    const assistantParts = messages[1].parts ?? []
    expect(assistantParts.find((p) => p.type === "thinking")?.content).toBe("Inspecting code...")
    expect(assistantParts.find((p) => p.type === "text")?.content).toBe("Hello world!")
    const bashPart = assistantParts.find((p) => p.type === "tool-invocation" && p.callID === "toolu_1")
    expect(bashPart?.state?.status).toBe("completed")
    expect(bashPart?.state?.output).toBe("All 12 passed")
  })

  test("failTurn emits only session.error without session.idle", () => {
    const state = createSessionState("sess-err")
    beginTurn(state, "Trigger failure")
    const blocks = failTurn(state, "CLI crashed")
    const events = parseSse(blocks)
    expect(events.map((e) => e.type)).toEqual(["session.error"])
    expect(events[0].properties.message).toBe("CLI crashed")
    expect(events[0].properties.outcome).toBe("failed")
  })

  test("maps result subtypes to canonical TurnResult outcomes", () => {
    expect(mapResultToOutcome({ subtype: "success", is_error: false }, false)).toEqual({ outcome: "completed" })
    expect(mapResultToOutcome({ subtype: "interrupted", is_error: true }, false)).toEqual({
      outcome: "cancelled",
    })
    expect(mapResultToOutcome({ subtype: "error_during_execution", result: "Permission denied" }, true)).toEqual({
      outcome: "permission_denied",
    })
    expect(mapResultToOutcome({ subtype: "error_max_turns", result: "Max turns exceeded" }, false)).toEqual({
      outcome: "truncated",
    })
    expect(mapResultToOutcome({ subtype: "error_during_execution", result: "Boom" }, false)).toEqual({
      outcome: "failed",
      errorMessage: "Boom",
    })
  })

  test("tracks permission and user-input question lifecycle and hydrates turn index", () => {
    const state = createSessionState("sess-perm")
    beginTurn(state, "Run command")

    const perm = startPermission(state, "perm-1", {
      header: "Permission",
      question: "Allow running `rm -rf build`?",
      options: [
        { id: "allow", label: "允许本次", description: "allow" },
        { id: "decline", label: "拒绝", description: "deny" },
      ],
    })
    expect(parseSse(perm.blocks).some((e) => e.type === "message.part.updated")).toBe(true)

    const doneBlocks = finishPermission(
      state,
      "perm-1",
      {
        outcome: { outcome: "selected", optionId: "allow" },
        decision: "allow",
      },
      "user",
      "permission",
    )
    expect(parseSse(doneBlocks).some((e) => e.type === "message.part.updated")).toBe(true)

    const ask = startUserInputQuestions(state, "ask-1", [
      { header: "Env", question: "Which target?", options: [{ label: "staging", description: "Staging env" }] },
    ])
    expect(parseSse(ask.blocks).some((e) => e.type === "message.part.updated")).toBe(true)

    const restored = createSessionState("sess-perm")
    hydrateMessages(restored, getMessages(state))
    expect(restored.turnIndex).toBe(1)
  })

  test("preserves configured model alias over snapshot name and ignores zero cost", () => {
    const state = createSessionState("sess-model")
    applySessionConfig(state, {
      configOptions: [
        { id: "model", name: "Model", currentValue: "sonnet", options: [] },
        { id: "thought_level", name: "Thinking", currentValue: "high", options: [] },
        { id: "mode", name: "Mode", currentValue: "default", options: [] },
      ],
    })
    expect(state.modelId).toBe("sonnet")

    claudeEventToSseBlocks(state, {
      type: "system",
      subtype: "init",
      session_id: "real-sid",
      model: "claude-sonnet-4-6",
    })
    expect(state.modelId).toBe("sonnet")
    expect(state.resolvedModelId).toBe("claude-sonnet-4-6")

    claudeEventToSseBlocks(state, {
      type: "assistant",
      message: {
        model: "claude-sonnet-4-6",
        content: [{ type: "text", text: "Done" }],
      },
    })
    expect(state.modelId).toBe("sonnet")

    claudeEventToSseBlocks(state, {
      type: "result",
      subtype: "success",
      total_cost_usd: 0,
      usage: { input_tokens: 10, output_tokens: 5 },
    })
    expect(state.costUsd).toBeUndefined()
  })

  test("single-element assistant text event at index 0 never overwrites streamed thinking block", () => {
    const state = createSessionState("sess-no-collide")
    beginTurn(state, "Explain briefly")

    claudeEventToSseBlocks(state, {
      type: "stream_event",
      event: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
    })
    claudeEventToSseBlocks(state, {
      type: "stream_event",
      event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Short thought" } },
    })
    claudeEventToSseBlocks(state, {
      type: "stream_event",
      event: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
    })
    claudeEventToSseBlocks(state, {
      type: "stream_event",
      event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Much longer final answer" } },
    })

    // Claude CLI emits per-block assistant messages with a 1-element content array (i = 0)
    claudeEventToSseBlocks(state, {
      type: "assistant",
      message: {
        content: [{ type: "text", text: "Much longer final answer with punctuation." }],
      },
    })

    const messages = getMessages(state)
    const parts = messages[1].parts ?? []
    expect(parts.find((p) => p.type === "thinking")?.content).toBe("Short thought")
    expect(parts.find((p) => p.type === "text")?.content).toBe("Much longer final answer with punctuation.")
  })
})
