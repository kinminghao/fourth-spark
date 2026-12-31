import { describe, expect, test } from "bun:test"
import {
  applySessionConfig,
  beginTurn,
  computeMaxTurnIndex,
  createSessionState,
  finishTurn,
  getMessages,
  hydrateMessages,
  mergeReplayedMessages,
  parseAntigravityStepsToTodos,
  resetForReplay,
  updateToSseBlocks,
} from "../../../../src/runtimes/antigravity/event-adapter"

type ParsedBlock = { event: string; data: Record<string, unknown> }

function parseBlocks(blocks: string[]): ParsedBlock[] {
  return blocks.map((block) => {
    const event = /^event: (.+)$/m.exec(block)?.[1] ?? ""
    const raw = /^data: (.+)$/m.exec(block)?.[1] ?? "{}"
    return { event, data: JSON.parse(raw) as Record<string, unknown> }
  })
}

function props(block: ParsedBlock): Record<string, unknown> {
  return (block.data.properties ?? {}) as Record<string, unknown>
}

const SESSION_ID = "d0fff5aa-baf1-44ff-a404-26af3c8f1a1d"
const SHORT = SESSION_ID.slice(0, 8)

describe("Antigravity event adapter", () => {
  test("maps user turn and text chunks to stable message/part ids", () => {
    const state = createSessionState(SESSION_ID)
    const turn = parseBlocks(beginTurn(state, "Reply with exactly: ok"))
    expect(turn.map((block) => block.event)).toEqual(["message.updated", "message.part.updated"])
    expect(props(turn[0]).id).toBe(`antigravity-user-${SHORT}-1`)
    expect(props(turn[1]).part).toMatchObject({
      id: `antigravity-user-${SHORT}-1-text`,
      type: "text",
      content: "Reply with exactly: ok",
    })

    const stream = parseBlocks(
      updateToSseBlocks(state, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "ok" },
      }),
    )
    const events = stream.map((block) => block.event)
    expect(events).toContain("message.updated")
    expect(events).toContain("message.part.updated")
    expect(events).toContain("message.part.delta")
    const assistant = stream.find((block) => block.event === "message.updated")
    expect(props(assistant!).id).toBe(`antigravity-assistant-${SHORT}-1`)
    const delta = stream.find((block) => block.event === "message.part.delta")
    expect(props(delta!)).toMatchObject({
      messageID: `antigravity-assistant-${SHORT}-1`,
      partID: `antigravity-${SHORT}-1-text`,
      field: "text",
      delta: "ok",
    })

    const messages = getMessages(state)
    expect(messages).toHaveLength(2)
    expect(messages[1].role).toBe("assistant")
    expect(messages[1].parts?.[0]).toMatchObject({ type: "text", content: "ok" })
  })

  test("maps thinking before text", () => {
    const state = createSessionState(SESSION_ID)
    beginTurn(state, "think")
    updateToSseBlocks(state, {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "reasoning" },
    })
    updateToSseBlocks(state, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "answer" },
    })

    const assistant = getMessages(state)[1]
    expect(assistant.parts).toHaveLength(2)
    expect(assistant.parts?.[0]).toMatchObject({ type: "thinking", content: "reasoning" })
    expect(assistant.parts?.[1]).toMatchObject({ type: "text", content: "answer" })
  })

  test("maps tool_call and tool_call_update with a stable part id", () => {
    const state = createSessionState(SESSION_ID)
    beginTurn(state, "run pwd")

    const first = parseBlocks(
      updateToSseBlocks(state, {
        sessionUpdate: "tool_call",
        toolCallId: "call_157639733440362673",
        name: "run_command",
        rawInput: { CommandLine: "pwd" },
        status: "pending",
        kind: "execute",
        title: "pwd",
      }),
    )
    const firstPart = first.find((block) => block.event === "message.part.updated")
    const part = props(firstPart!).part as Record<string, unknown>
    expect(part).toMatchObject({
      type: "tool-invocation",
      toolName: "run_command",
      input: { CommandLine: "pwd" },
    })
    expect((part.state as Record<string, unknown>).status).toBe("pending")

    const second = parseBlocks(
      updateToSseBlocks(state, {
        sessionUpdate: "tool_call_update",
        toolCallId: "call_157639733440362673",
        name: "run_command",
        status: "completed",
        rawOutput: { exit_code: 0, output: "/tmp/test\n" },
      }),
    )
    const secondPart = second.find((block) => block.event === "message.part.updated")
    const updated = props(secondPart!).part as Record<string, unknown>
    expect(updated.id).toBe(part.id)
    expect(updated.output).toEqual({ exit_code: 0, output: "/tmp/test\n" })
    expect((updated.state as Record<string, unknown>).status).toBe("completed")
  })

  test("maps denied permission to a tool failure and permission_denied outcome", () => {
    const state = createSessionState(SESSION_ID)
    beginTurn(state, "write file")
    updateToSseBlocks(state, {
      sessionUpdate: "tool_call_update",
      toolCallId: "call_denied",
      name: "write_file",
      status: "failed",
      rawOutput: 'permission check failed for write_file "should-not-exist.txt": user denied permission',
    })

    const blocks = parseBlocks(finishTurn(state, { stopReason: "end_turn" }))
    const idle = blocks.find((block) => block.event === "session.idle")
    expect(props(idle!)).toMatchObject({ outcome: "permission_denied", stopReason: "end_turn" })

    // Explicit cancel stopReason must take precedence over permissionDenied (e.g. abort during permission wait)
    const cancelBlocks = parseBlocks(finishTurn(state, { stopReason: "cancelled" }))
    const cancelIdle = cancelBlocks.find((block) => block.event === "session.idle")
    expect(props(cancelIdle!)).toMatchObject({ outcome: "cancelled", stopReason: "cancelled" })
  })

  test("maps usage, model and mode config updates", () => {
    const state = createSessionState(SESSION_ID)
    const config = parseBlocks(
      applySessionConfig(state, {
        sessionId: SESSION_ID,
        models: { currentModelId: "gemini-4-neon-high" },
        modes: { currentModeId: "default" },
        configOptions: [
          { id: "model", currentValue: "gemini-4-neon", type: "select" },
          { id: "thought_level", currentValue: "high", type: "select" },
          { id: "mode", currentValue: "default", type: "select" },
        ],
      }),
    )
    const configUpdate = config.find((block) => block.event === "session.updated")
    expect(props(configUpdate!).model).toEqual({
      providerID: "antigravity",
      modelID: "gemini-4-neon",
      variant: "high",
      mode: "default",
    })

    const changed = parseBlocks(
      updateToSseBlocks(state, {
        sessionUpdate: "config_option_update",
        configOptions: [
          { id: "model", currentValue: "gemini-3.8-flash", optionCount: 11 },
          { id: "thought_level", currentValue: "medium", optionCount: 3 },
        ],
      }),
    )
    const changedUpdate = changed.find((block) => block.event === "session.updated")
    expect(props(changedUpdate!).model).toEqual({
      providerID: "antigravity",
      modelID: "gemini-3.8-flash",
      variant: "medium",
      mode: "default",
    })

    const modeBlocks = parseBlocks(
      updateToSseBlocks(state, {
        sessionUpdate: "current_mode_update",
        currentModeId: "plan",
      }),
    )
    expect(modeBlocks).toHaveLength(1)
    expect(modeBlocks[0].event).toBe("session.updated")
    expect(props(modeBlocks[0]).mode).toBe("plan")
    expect(state.mode).toBe("plan")

    const usageBlocks = parseBlocks(
      updateToSseBlocks(state, {
        sessionUpdate: "usage_update",
        usage: {
          inputTokens: 13316,
          outputTokens: 27,
          thoughtTokens: 25,
          totalTokens: 13343,
        },
      }),
    )
    const usageUpdate = usageBlocks.find((block) => block.event === "session.updated")
    expect(props(usageUpdate!).tokens).toEqual({
      input: 13316,
      output: 27,
      reasoning: 25,
    })
    expect(props(usageUpdate!)).not.toHaveProperty("cost")

    const explicitZeroBlocks = parseBlocks(
      updateToSseBlocks(state, {
        sessionUpdate: "usage_update",
        usage: {
          inputTokens: 100,
          cachedReadTokens: 0,
        },
      }),
    )
    const explicitZero = explicitZeroBlocks.find((block) => block.event === "session.updated")
    expect(props(explicitZero!).tokens).toEqual({
      input: 100,
      cache: { read: 0 },
    })
  })

  test("emits completed/cancelled/truncated outcomes", () => {
    const state = createSessionState(SESSION_ID)
    beginTurn(state, "x")
    const completed = parseBlocks(finishTurn(state, { stopReason: "end_turn" }))
    expect(props(completed.find((block) => block.event === "session.idle")!)).toMatchObject({
      outcome: "completed",
    })

    resetForReplay(state)
    beginTurn(state, "y")
    const cancelled = parseBlocks(finishTurn(state, { stopReason: "cancelled" }))
    expect(props(cancelled.find((block) => block.event === "session.idle")!)).toMatchObject({
      outcome: "cancelled",
    })

    resetForReplay(state)
    beginTurn(state, "z")
    const truncated = parseBlocks(finishTurn(state, { stopReason: "max_tokens" }))
    expect(props(truncated.find((block) => block.event === "session.idle")!)).toMatchObject({
      outcome: "truncated",
    })
  })

  test("replays load chunks idempotently after reset", () => {
    const state = createSessionState(SESSION_ID)
    updateToSseBlocks(state, {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "Reply with exactly: ok" },
    })
    updateToSseBlocks(state, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "ok" },
    })
    finishTurn(state, { stopReason: "end_turn" })
    const first = getMessages(state).map((message) => message.id)
    expect(first).toEqual([`antigravity-user-${SHORT}-1`, `antigravity-assistant-${SHORT}-1`])

    resetForReplay(state)
    updateToSseBlocks(state, {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "Reply with exactly: ok" },
    })
    updateToSseBlocks(state, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "ok" },
    })
    finishTurn(state, { stopReason: "end_turn" })
    const second = getMessages(state).map((message) => message.id)
    expect(second).toEqual(first)
    expect(getMessages(state)).toHaveLength(2)
  })

  test("maps session_info_update and ignores unknown/available_commands updates", () => {
    const state = createSessionState(SESSION_ID)
    const info = parseBlocks(
      updateToSseBlocks(state, {
        sessionUpdate: "session_info_update",
        title: "Counting From 1 To 500",
        updatedAt: "2026-11-29T10:23:42Z",
      }),
    )
    const updated = info.find((block) => block.event === "session.updated")
    expect(props(updated!)).toMatchObject({ id: SESSION_ID, title: "Counting From 1 To 500" })

    expect(
      updateToSseBlocks(state, {
        sessionUpdate: "available_commands_update",
        availableCommands: [],
      }),
    ).toEqual([])
    expect(updateToSseBlocks(state, { sessionUpdate: "unknown" })).toEqual([])
  })

  test("merges chunked user_message_chunk notifications into one user turn", () => {
    const state = createSessionState(SESSION_ID)
    updateToSseBlocks(state, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Hello " } })
    updateToSseBlocks(state, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "world" } })
    updateToSseBlocks(state, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hi!" } })
    updateToSseBlocks(state, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Second " } })
    updateToSseBlocks(state, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "turn" } })
    updateToSseBlocks(state, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } })

    const messages = getMessages(state)
    expect(messages).toHaveLength(4)
    expect(messages.map((m) => m.id)).toEqual([
      `antigravity-user-${SHORT}-1`,
      `antigravity-assistant-${SHORT}-1`,
      `antigravity-user-${SHORT}-2`,
      `antigravity-assistant-${SHORT}-2`,
    ])
    expect(messages[0].parts?.[0]?.content).toBe("Hello world")
    expect(messages[2].parts?.[0]?.content).toBe("Second turn")
    expect(state.turnIndex).toBe(2)
  })

  test("hydrateMessages preserves persisted history and monotonic turnIndex", () => {
    const state = createSessionState(SESSION_ID)
    const persisted = [
      { id: `antigravity-user-${SHORT}-1`, role: "user", parts: [{ id: "p1", type: "text", content: "q1" }] },
      { id: `antigravity-assistant-${SHORT}-1`, role: "assistant", parts: [{ id: "p2", type: "text", content: "a1" }] },
      { id: `antigravity-user-${SHORT}-2`, role: "user", parts: [{ id: "p3", type: "text", content: "q2" }] },
    ]
    hydrateMessages(state, persisted)
    expect(state.turnIndex).toBe(2)
    expect(computeMaxTurnIndex(persisted)).toBe(2)

    beginTurn(state, "q3")
    expect(getMessages(state).map((m) => m.id)).toContain(`antigravity-user-${SHORT}-3`)
  })

  test("FIX-08: preserves chronological order for interleaved thinking, tool calls, and text segments", () => {
    const state = createSessionState(SESSION_ID)
    beginTurn(state, "inspect and edit")

    updateToSseBlocks(state, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "first thought" } })
    updateToSseBlocks(state, {
      sessionUpdate: "tool_call",
      toolCallId: "call_1",
      name: "read_file",
      status: "pending",
      rawInput: { path: "a.ts" },
    })
    updateToSseBlocks(state, {
      sessionUpdate: "tool_call_update",
      toolCallId: "call_1",
      status: "completed",
      rawOutput: "file contents",
    })
    updateToSseBlocks(state, {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "second thought" },
    })
    updateToSseBlocks(state, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "first text" } })
    updateToSseBlocks(state, {
      sessionUpdate: "tool_call",
      toolCallId: "call_2",
      title: "run tests",
      status: "running",
    })
    updateToSseBlocks(state, {
      sessionUpdate: "tool_call_update",
      toolCallId: "call_2",
      name: "run_command",
      status: "completed",
      rawOutput: "ok",
    })
    updateToSseBlocks(state, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "final text" } })

    const assistant = getMessages(state)[1]
    const summary = (assistant.parts ?? []).map((p) => ({
      type: p.type,
      content: p.content,
      toolName: p.toolName,
      status: p.state?.status,
    }))
    expect(summary).toEqual([
      { type: "thinking", content: "first thought", toolName: undefined, status: undefined },
      { type: "tool-invocation", content: undefined, toolName: "read_file", status: "completed" },
      { type: "thinking", content: "second thought", toolName: undefined, status: undefined },
      { type: "text", content: "first text", toolName: undefined, status: undefined },
      { type: "tool-invocation", content: undefined, toolName: "run_command", status: "completed" },
      { type: "text", content: "final text", toolName: undefined, status: undefined },
    ])
  })

  test("CHECK-03: mergeReplayedMessages safely enriches partial last turn without overwriting or losing baseline history", () => {
    const baseline = [
      {
        id: `antigravity-user-${SHORT}-1`,
        role: "user",
        parts: [{ id: `antigravity-user-${SHORT}-1-text`, type: "text", content: "turn one" }],
      },
      {
        id: `antigravity-assistant-${SHORT}-1`,
        role: "assistant",
        parts: [{ id: `antigravity-${SHORT}-1-text`, type: "text", content: "complete answer one" }],
      },
      {
        id: `antigravity-user-${SHORT}-2`,
        role: "user",
        parts: [{ id: `antigravity-user-${SHORT}-2-text`, type: "text", content: "turn two" }],
      },
      {
        id: `antigravity-assistant-${SHORT}-2`,
        role: "assistant",
        parts: [
          { id: `antigravity-${SHORT}-2-text`, type: "text", content: "partial" },
          {
            id: `antigravity-${SHORT}-2-tool-c1`,
            type: "tool-invocation",
            toolName: "read",
            callID: "c1",
            state: { status: "running" },
          },
        ],
      },
    ]

    // Replay is compacted (starts at turn two numbered as turn 1) + enriches partial turn two + adds a new turn three
    const replayed = [
      {
        id: `antigravity-user-${SHORT}-1`,
        role: "user",
        parts: [{ id: `antigravity-user-${SHORT}-1-text`, type: "text", content: "turn two" }],
      },
      {
        id: `antigravity-assistant-${SHORT}-1`,
        role: "assistant",
        parts: [
          { id: `antigravity-${SHORT}-1-text`, type: "text", content: "partial + finished" },
          {
            id: `antigravity-${SHORT}-1-tool-c1`,
            type: "tool-invocation",
            toolName: "read",
            callID: "c1",
            output: "file ok",
            state: { status: "completed", output: "file ok" },
          },
          { id: `antigravity-${SHORT}-1-text-2`, type: "text", content: "after tool" },
        ],
      },
      {
        id: `antigravity-user-${SHORT}-2`,
        role: "user",
        parts: [{ id: `antigravity-user-${SHORT}-2-text`, type: "text", content: "turn three" }],
      },
      {
        id: `antigravity-assistant-${SHORT}-2`,
        role: "assistant",
        parts: [{ id: `antigravity-${SHORT}-2-text`, type: "text", content: "answer three" }],
      },
    ]

    const merged = mergeReplayedMessages(SHORT, baseline, replayed)
    // Turn 1 preserved untouched, turn 2 enriched in-place, turn 3 appended at turn index 3 (no ID collision)
    expect(merged.messages.map((m) => m.id)).toEqual([
      `antigravity-user-${SHORT}-1`,
      `antigravity-assistant-${SHORT}-1`,
      `antigravity-user-${SHORT}-2`,
      `antigravity-assistant-${SHORT}-2`,
      `antigravity-user-${SHORT}-3`,
      `antigravity-assistant-${SHORT}-3`,
    ])
    expect(merged.messages[1].parts?.[0]?.content).toBe("complete answer one")
    expect(merged.messages[3].parts?.[0]?.content).toBe("partial + finished")
    expect(merged.messages[3].parts?.[1]?.state?.status).toBe("completed")
    expect(merged.messages[3].parts?.[2]?.content).toBe("after tool")
    expect(merged.maxTurnIndex).toBe(3)
    expect(merged.changed.map((m) => m.id)).toEqual([
      `antigravity-assistant-${SHORT}-2`,
      `antigravity-user-${SHORT}-3`,
      `antigravity-assistant-${SHORT}-3`,
    ])
  })

  test("CHECK-03: mergeReplayedMessages fills missing assistant for persisted last user turn and never shrinks valid text", () => {
    const baseline = [
      {
        id: `antigravity-user-${SHORT}-1`,
        role: "user",
        parts: [{ id: `antigravity-user-${SHORT}-1-text`, type: "text", content: "q1" }],
      },
      {
        id: `antigravity-assistant-${SHORT}-1`,
        role: "assistant",
        parts: [{ id: `antigravity-${SHORT}-1-text`, type: "text", content: "full original answer" }],
      },
      {
        id: `antigravity-user-${SHORT}-2`,
        role: "user",
        parts: [{ id: `antigravity-user-${SHORT}-2-text`, type: "text", content: "q2" }],
      },
    ]
    const replayed = [
      {
        id: `antigravity-user-${SHORT}-1`,
        role: "user",
        parts: [{ id: `antigravity-user-${SHORT}-1-text`, type: "text", content: "q1" }],
      },
      {
        id: `antigravity-assistant-${SHORT}-1`,
        role: "assistant",
        parts: [{ id: `antigravity-${SHORT}-1-text`, type: "text", content: "full" }],
      },
      {
        id: `antigravity-user-${SHORT}-2`,
        role: "user",
        parts: [{ id: `antigravity-user-${SHORT}-2-text`, type: "text", content: "q2" }],
      },
      {
        id: `antigravity-assistant-${SHORT}-2`,
        role: "assistant",
        parts: [{ id: `antigravity-${SHORT}-2-text`, type: "text", content: "recovered answer two" }],
      },
    ]

    const merged = mergeReplayedMessages(SHORT, baseline, replayed)
    expect(merged.messages).toHaveLength(4)
    expect(merged.messages[1].parts?.[0]?.content).toBe("full original answer")
    expect(merged.messages[3].id).toBe(`antigravity-assistant-${SHORT}-2`)
    expect(merged.messages[3].parts?.[0]?.content).toBe("recovered answer two")
    expect(merged.changed.map((m) => m.id)).toEqual([`antigravity-assistant-${SHORT}-2`])
  })

  test("extracts todos from update_steps tool calls, plan updates, and hydrated messages", () => {
    const state = createSessionState(SESSION_ID)
    beginTurn(state, "Fix metrics")

    const blocks = parseBlocks(
      updateToSseBlocks(state, {
        sessionUpdate: "tool_call",
        toolCallId: "tc-steps-1",
        name: "update_steps",
        rawInput: {
          steps: [
            { title: "Repair backend", status: "done" },
            { title: "Repair frontend", status: "in_progress" },
            { title: "Run tests", status: "pending" },
            { title: "Skipped item", status: "skipped" },
          ],
        },
      }),
    )

    const todoBlock = blocks.find((b) => b.event === "todo.updated")
    expect(todoBlock).toBeDefined()
    expect(state.todos).toEqual([
      { id: "antigravity-todo-1", content: "Repair backend", status: "completed", priority: "medium" },
      { id: "antigravity-todo-2", content: "Repair frontend", status: "in_progress", priority: "medium" },
      { id: "antigravity-todo-3", content: "Run tests", status: "pending", priority: "medium" },
      { id: "antigravity-todo-4", content: "Skipped item", status: "cancelled", priority: "medium" },
    ])
    expect(props(todoBlock!).todos).toEqual(state.todos)

    // Native ACP plan update also updates todos
    const planBlocks = parseBlocks(
      updateToSseBlocks(state, {
        sessionUpdate: "plan",
        entries: [
          { content: "Step A", status: "completed", priority: "high" },
          { content: "Step B", status: "inProgress" },
        ],
      }),
    )
    expect(planBlocks.find((b) => b.event === "todo.updated")).toBeDefined()
    expect(state.todos).toEqual([
      { id: "antigravity-todo-1", content: "Step A", status: "completed", priority: "high" },
      { id: "antigravity-todo-2", content: "Step B", status: "in_progress", priority: "medium" },
    ])

    // Rehydrating persisted messages restores latest update_steps todos
    const rehydrated = createSessionState(SESSION_ID)
    hydrateMessages(rehydrated, [
      {
        id: `antigravity-assistant-${SHORT}-1`,
        role: "assistant",
        parts: [
          {
            id: "p-steps",
            type: "tool-invocation",
            toolName: "update_steps",
            input: { steps: [{ title: "Restored step", status: "done" }] },
          },
        ],
      },
    ])
    expect(rehydrated.todos).toEqual([
      { id: "antigravity-todo-1", content: "Restored step", status: "completed", priority: "medium" },
    ])
    expect(parseAntigravityStepsToTodos(null)).toEqual([])
  })
})
