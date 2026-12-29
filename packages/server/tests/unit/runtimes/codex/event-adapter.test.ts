import { describe, expect, test } from "bun:test"
import {
  applySessionConfig,
  beginTurn,
  createSessionState,
  enqueueUserMessage,
  failTurn,
  finishPermission,
  finishTurn,
  getMessages,
  mergeReplayedMessages,
  notificationToSseBlocks,
  replayThreadTurns,
  startPermission,
  startUserInputQuestions,
} from "../../../../src/runtimes/codex/event-adapter"

function parseBlocks(
  blocks: string[],
): Array<{ event: string; data: { type: string; properties: Record<string, unknown> } }> {
  return blocks.map((block) => {
    const eventMatch = /^event:\s*(.+)$/m.exec(block)
    const dataMatch = /^data:\s*(.+)$/m.exec(block)
    return {
      event: eventMatch?.[1]?.trim() ?? "",
      data: JSON.parse(dataMatch?.[1]?.trim() ?? "{}"),
    }
  })
}

describe("codex event-adapter", () => {
  test("streams text, reasoning, tool invocations, plan todos, and token usage", () => {
    const state = createSessionState("12345678-abcd-efgh-ijkl-1234567890ab")

    const start = beginTurn(state, "Check git status")
    expect(start.turnIndex).toBe(1)
    expect(parseBlocks(start.blocks).map((b) => b.event)).toEqual([
      "message.updated",
      "message.part.updated",
      "session.status",
    ])

    // Reasoning delta
    const rBlocks = notificationToSseBlocks(state, "item/reasoning/summaryTextDelta", {
      itemId: "rs_1",
      delta: "Checking repo state",
    })
    expect(parseBlocks(rBlocks).some((b) => b.event === "message.part.delta")).toBe(true)

    // Command execution start -> output delta -> complete
    notificationToSseBlocks(state, "item/started", {
      item: { id: "cmd_1", type: "commandExecution", command: "git status", cwd: "/tmp/repo", status: "inProgress" },
    })
    notificationToSseBlocks(state, "item/commandExecution/outputDelta", {
      itemId: "cmd_1",
      delta: "On branch main\n",
    })
    notificationToSseBlocks(state, "item/completed", {
      item: {
        id: "cmd_1",
        type: "commandExecution",
        command: "git status",
        cwd: "/tmp/repo",
        aggregatedOutput: "On branch main\nnothing to commit",
        exitCode: 0,
        status: "completed",
      },
    })

    // File change + MCP tool call
    notificationToSseBlocks(state, "item/completed", {
      item: {
        id: "fc_1",
        type: "fileChange",
        status: "completed",
        changes: [{ path: "src/index.ts", diff: "+console.log(1)" }],
      },
    })
    notificationToSseBlocks(state, "item/completed", {
      item: {
        id: "mcp_1",
        type: "mcpToolCall",
        server: "fourth-spark-git",
        tool: "list_issues",
        arguments: { state: "open" },
        result: { issues: [] },
        status: "completed",
      },
    })

    // Agent message streaming + completion
    notificationToSseBlocks(state, "item/agentMessage/delta", { itemId: "msg_1", delta: "Working tree is " })
    notificationToSseBlocks(state, "item/agentMessage/delta", { itemId: "msg_1", delta: "clean." })
    notificationToSseBlocks(state, "item/completed", {
      item: { id: "msg_1", type: "agentMessage", text: "Working tree is clean." },
    })

    // Plan -> Todo update
    const planBlocks = notificationToSseBlocks(state, "turn/plan/updated", {
      plan: [
        { step: "Inspect repo", status: "completed" },
        { step: "Run tests", status: "inProgress" },
        { step: "Report results", status: "pending" },
      ],
    })
    const parsedPlan = parseBlocks(planBlocks)
    expect(parsedPlan).toHaveLength(1)
    expect(parsedPlan[0].event).toBe("todo.updated")
    expect(state.todos).toEqual([
      { id: "codex-todo-1", content: "Inspect repo", status: "completed" },
      { id: "codex-todo-2", content: "Run tests", status: "in_progress" },
      { id: "codex-todo-3", content: "Report results", status: "pending" },
    ])

    // Token usage
    const usageBlocks = notificationToSseBlocks(state, "thread/tokenUsage/updated", {
      tokenUsage: {
        last: {
          inputTokens: 1200,
          outputTokens: 350,
          reasoningOutputTokens: 100,
          cachedInputTokens: 400,
          totalTokens: 1550,
        },
        total: {
          inputTokens: 1200,
          outputTokens: 350,
          reasoningOutputTokens: 100,
          cachedInputTokens: 400,
          totalTokens: 1550,
        },
      },
    })
    const parsedUsage = parseBlocks(usageBlocks)
    expect(parsedUsage[0].event).toBe("session.updated")
    expect(parsedUsage[0].data.properties.tokens).toEqual({
      input: 1200,
      output: 350,
      reasoning: 100,
      cache: { read: 400 },
    })

    // Finish turn
    const fin = parseBlocks(finishTurn(state, "completed"))
    expect(fin.some((b) => b.event === "session.idle" && b.data.properties.outcome === "completed")).toBe(true)

    const messages = getMessages(state)
    expect(messages).toHaveLength(2)
    expect(messages[0].role).toBe("user")
    expect(messages[1].role).toBe("assistant")
    const partTypes = messages[1].parts?.map((p) => (p.type === "tool-invocation" ? p.toolName : p.type))
    expect(partTypes).toEqual(["thinking", "bash", "edit", "fourth-spark-git/list_issues", "text"])
  })

  test("replays thread turns and conservatively merges with persisted baseline", () => {
    const sessionId = "abcdef12-0000-0000-0000-000000000000"
    const replayed = replayThreadTurns(sessionId, [
      {
        id: "turn-1",
        items: [
          { id: "u1", type: "userMessage", content: [{ type: "text", text: "Hello" }] },
          { id: "a1", type: "agentMessage", text: "Hi there!" },
        ],
      },
      {
        id: "turn-2",
        items: [
          { id: "u2", type: "userMessage", content: [{ type: "text", text: "Second turn" }] },
          { id: "a2", type: "agentMessage", text: "Done." },
        ],
      },
    ])

    expect(replayed).toHaveLength(4)
    expect(replayed[0].role).toBe("user")
    expect(replayed[1].parts?.[0]?.content).toBe("Hi there!")
    expect(replayed[3].parts?.[0]?.content).toBe("Done.")

    // Baseline only had turn 1 -> merge preserves turn 1 and appends turn 2
    const baseline = replayed.slice(0, 2)
    const merged = mergeReplayedMessages(sessionId.slice(0, 8), baseline, replayed)
    expect(merged.messages).toHaveLength(4)
    expect(merged.changed).toHaveLength(2)
    expect(merged.maxTurnIndex).toBe(2)
  })

  test("tracks permissions, questions, queued messages, config, and failure", () => {
    const state = createSessionState("99999999-1111-2222-3333-444444444444")
    const cfgBlocks = applySessionConfig(state, {
      configOptions: [
        { id: "model", currentValue: "gpt-5.5" },
        { id: "thought_level", currentValue: "high" },
        { id: "mode", currentValue: "bypass" },
      ],
    })
    expect(parseBlocks(cfgBlocks)[0].event).toBe("session.updated")
    expect(state.modelId).toBe("gpt-5.5")
    expect(state.thoughtLevel).toBe("high")
    expect(state.mode).toBe("bypass")

    beginTurn(state, "Run deploy")
    const perm = startPermission(state, "req-1", {
      question: "Allow command: npm run deploy?",
      header: "Permission",
      options: [{ id: "accept", label: "允许一次", kind: "allow_once" }],
    })
    expect(perm.blocks.length).toBeGreaterThan(0)
    const resolved = finishPermission(state, "req-1", { decision: "accept" }, "user", "permission")
    expect(parseBlocks(resolved)[0].event).toBe("message.part.updated")

    const q = startUserInputQuestions(state, "req-2", [
      {
        question: "Pick environment",
        header: "Environment",
        options: [{ id: "staging", label: "staging" }],
      },
    ])
    expect(q.blocks.length).toBeGreaterThan(0)

    const queued = enqueueUserMessage(state, "Follow-up message")
    expect(queued.turnIndex).toBe(2)

    const failed = parseBlocks(failTurn(state, "Something went wrong"))
    expect(
      failed.some((b) => b.event === "session.error" && b.data.properties.message === "Something went wrong"),
    ).toBe(true)
  })
})
