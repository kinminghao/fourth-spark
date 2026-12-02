import { beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { execSync } from "node:child_process"
import { eq } from "drizzle-orm"
import { db } from "../../../src/db/index"
import { getMessagesFromDB } from "../../../src/db/query"
import { messages, parts, sessions, todos } from "../../../src/db/schema"
import { syncMessagesList, syncSessionsList, syncSseEvent } from "../../../src/db/sync"
import {
  beginTurn,
  createSessionState,
  finishTurn,
  mergeReplayedMessages,
  messageToSseBlocks,
  resetForReplay,
  updateToSseBlocks,
} from "../../../src/runtimes/antigravity/event-adapter"
import { truncateAll } from "../../helpers/db"

beforeAll(() => {
  execSync("bunx drizzle-kit push --force", {
    cwd: new URL("../../../", import.meta.url).pathname,
    env: { ...process.env },
    stdio: "pipe",
  })
})

beforeEach(async () => {
  await truncateAll(db as any)
})

const now = Date.now()

describe("syncSessionsList", () => {
  test("inserts new sessions", async () => {
    await syncSessionsList([
      { id: "ses-1", title: "First", time: { created: now, updated: now } },
      { id: "ses-2", title: "Second", time: { created: now, updated: now } },
    ])

    const rows = await db.select().from(sessions)
    expect(rows).toHaveLength(2)
    expect(rows.map((r) => r.id).sort()).toEqual(["ses-1", "ses-2"])
  })

  test("upsert is idempotent — re-inserting same id updates non-title fields", async () => {
    await syncSessionsList([{ id: "ses-1", title: "Original", agent: "build", time: { created: now, updated: now } }])
    await syncSessionsList([
      { id: "ses-1", title: "Renamed", agent: "oracle", time: { created: now, updated: now + 1000 } },
    ])

    const [row] = await db.select().from(sessions).where(eq(sessions.id, "ses-1"))
    expect(row.agent).toBe("oracle")
    expect(row.title).toBe("Original")
  })

  test("skips items without id", async () => {
    await syncSessionsList([
      { title: "No ID" },
      { id: "ses-valid", title: "Has ID", time: { created: now, updated: now } },
    ])

    const rows = await db.select().from(sessions)
    expect(rows).toHaveLength(1)
    expect(rows[0].id).toBe("ses-valid")
  })
})

describe("syncMessagesList", () => {
  test("inserts messages and ensures session exists", async () => {
    await syncMessagesList("ses-new", [{ id: "msg-1", role: "user", time: { created: now, updated: now } }])

    const sessionRows = await db.select().from(sessions).where(eq(sessions.id, "ses-new"))
    expect(sessionRows).toHaveLength(1)

    const msgRows = await db.select().from(messages).where(eq(messages.sessionId, "ses-new"))
    expect(msgRows).toHaveLength(1)
    expect(msgRows[0].role).toBe("user")
  })

  test("inserts message parts", async () => {
    await syncMessagesList("ses-1", [
      {
        id: "msg-1",
        role: "assistant",
        time: { created: now, updated: now },
        parts: [{ id: "p-1", type: "text", content: "hello", time: { created: now, updated: now } }],
      },
    ])

    const partRows = await db.select().from(parts).where(eq(parts.sessionId, "ses-1"))
    expect(partRows).toHaveLength(1)
    expect(partRows[0].type).toBe("text")
    expect((partRows[0].data as any).content).toBe("hello")
  })

  test("upsert message is idempotent", async () => {
    await syncMessagesList("ses-1", [{ id: "msg-1", role: "user", time: { created: now, updated: now } }])
    await syncMessagesList("ses-1", [
      { id: "msg-1", role: "user", agent: "build", time: { created: now, updated: now + 1 } },
    ])

    const msgRows = await db.select().from(messages).where(eq(messages.id, "msg-1"))
    expect(msgRows).toHaveLength(1)
    expect(msgRows[0].agent).toBe("build")
  })
})

describe("syncSseEvent", () => {
  test("session.updated creates/updates session", async () => {
    await syncSseEvent(
      "ses-1",
      "session.updated",
      JSON.stringify({
        properties: { id: "ses-1", title: "SSE Session", time: { created: now, updated: now } },
      }),
    )

    const [row] = await db.select().from(sessions).where(eq(sessions.id, "ses-1"))
    expect(row).toBeDefined()
    expect(row.title).toBe("SSE Session")
  })

  test("message.updated upserts message", async () => {
    await syncSseEvent(
      "ses-1",
      "message.updated",
      JSON.stringify({
        properties: {
          id: "msg-1",
          role: "assistant",
          time: { created: now, updated: now },
        },
      }),
    )

    const sessionRows = await db.select().from(sessions).where(eq(sessions.id, "ses-1"))
    expect(sessionRows).toHaveLength(1)

    const msgRows = await db.select().from(messages).where(eq(messages.id, "msg-1"))
    expect(msgRows).toHaveLength(1)
  })

  test("todo.updated replaces todos for session", async () => {
    await syncSseEvent(
      "ses-1",
      "todo.updated",
      JSON.stringify({
        properties: {
          todos: [
            { content: "Task A", status: "pending" },
            { content: "Task B", status: "completed" },
          ],
        },
      }),
    )

    const todoRows = await db.select().from(todos).where(eq(todos.sessionId, "ses-1"))
    expect(todoRows).toHaveLength(2)
    expect(todoRows[0].content).toBe("Task A")
    expect(todoRows[1].content).toBe("Task B")
  })

  test("ignores unparseable JSON", async () => {
    await syncSseEvent("ses-1", "session.updated", "not json{")
  })
})

function parseSseBlock(block: string): { event: string; data: string } {
  return {
    event: /^event: (.+)$/m.exec(block)?.[1] ?? "",
    data: /^data: (.+)$/m.exec(block)?.[1] ?? "{}",
  }
}

async function applySseBlocks(sessionId: string, blocks: string[]): Promise<void> {
  for (const block of blocks) {
    const { event, data } = parseSseBlock(block)
    await syncSseEvent(sessionId, event, data)
  }
}

describe("Antigravity event adapter persistence", () => {
  test("persists a text turn and stays idempotent on replay", async () => {
    const state = createSessionState("ses-agy")
    const turn = [
      ...beginTurn(state, "Reply with exactly: ok"),
      ...updateToSseBlocks(state, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "ok" },
      }),
      ...finishTurn(state, {
        stopReason: "end_turn",
        usage: { inputTokens: 10, outputTokens: 2, thoughtTokens: 1 },
      }),
    ]
    await applySseBlocks("ses-agy", turn)

    const firstMessages = await db.select().from(messages).where(eq(messages.sessionId, "ses-agy"))
    expect(firstMessages.map((row) => row.role).sort()).toEqual(["assistant", "user"])
    const firstParts = await db.select().from(parts).where(eq(parts.sessionId, "ses-agy"))
    expect(firstParts).toHaveLength(2)
    const assistant = firstMessages.find((row) => row.role === "assistant")
    expect(assistant).toBeDefined()
    expect(
      firstParts.some(
        (row) => row.messageId === assistant?.id && (row.data as Record<string, unknown>).content === "ok",
      ),
    ).toBe(true)

    const [session] = await db.select().from(sessions).where(eq(sessions.id, "ses-agy"))
    expect(session.tokensInput).toBe(10)
    expect(session.tokensOutput).toBe(2)
    expect(session.tokensReasoning).toBe(1)

    resetForReplay(state)
    const replay = [
      ...updateToSseBlocks(state, {
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text: "Reply with exactly: ok" },
      }),
      ...updateToSseBlocks(state, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "ok" },
      }),
      ...finishTurn(state, {
        stopReason: "end_turn",
        usage: { inputTokens: 10, outputTokens: 2, thoughtTokens: 1 },
      }),
    ]
    await applySseBlocks("ses-agy", replay)

    const replayMessages = await db.select().from(messages).where(eq(messages.sessionId, "ses-agy"))
    expect(replayMessages).toHaveLength(2)
    const replayParts = await db.select().from(parts).where(eq(parts.sessionId, "ses-agy"))
    expect(replayParts).toHaveLength(2)
  })

  test("FIX-01: partial session.updated and syncSessionsList preserve model, directory, tokens, and cost", async () => {
    await syncSessionsList([
      {
        id: "ses-meta",
        title: "Meta Session",
        directory: "/tmp/worktree-1",
        model: { providerID: "antigravity", modelID: "gemini-4-neon", variant: "high" },
        cost: 0.42,
        tokens: { input: 500, output: 120, reasoning: 40, cache: { read: 100, write: 10 } },
        time: { created: now, updated: now },
      },
    ])

    // Model switch (no tokens / directory / cost)
    await syncSseEvent(
      "ses-meta",
      "session.updated",
      JSON.stringify({
        properties: {
          id: "ses-meta",
          model: { providerID: "antigravity", modelID: "gemini-3.8-flash", variant: "medium" },
        },
      }),
    )

    // Repeated SessionSupervisor list polling (sparse payload without tokens / cost)
    await syncSessionsList([
      {
        id: "ses-meta",
        title: "Meta Session",
        directory: "/tmp/worktree-1",
        time: { created: now, updated: now + 500 },
      },
    ])

    // Title-only session_info_update
    await syncSseEvent(
      "ses-meta",
      "session.updated",
      JSON.stringify({
        properties: { id: "ses-meta", title: "Ignored Overwrite" },
      }),
    )

    const [row] = await db.select().from(sessions).where(eq(sessions.id, "ses-meta"))
    expect(row.directory).toBe("/tmp/worktree-1")
    expect(row.model).toEqual({ providerID: "antigravity", modelID: "gemini-3.8-flash", variant: "medium" })
    expect(row.cost).toBeCloseTo(0.42)
    expect(row.tokensInput).toBe(500)
    expect(row.tokensOutput).toBe(120)
    expect(row.tokensReasoning).toBe(40)
    expect(row.tokensCacheRead).toBe(100)
    expect(row.tokensCacheWrite).toBe(10)
    expect(row.title).toBe("Meta Session")
  })

  test("Section 3: distinguishes unknown tokens/cost from genuine 0, persists tool events idempotently, and protects history on restore", async () => {
    // 1. Unknown tokens & cost stay null/default while genuine 0 is persisted explicitly
    await syncSseEvent(
      "ses-zero",
      "session.updated",
      JSON.stringify({
        properties: {
          id: "ses-zero",
          title: "Zero Cost Session",
          cost: 0,
          tokens: { input: 100, output: 0 },
        },
      }),
    )
    // Subsequent partial update omitting cost & tokens must NOT overwrite genuine 0 or existing tokens
    await syncSseEvent(
      "ses-zero",
      "session.updated",
      JSON.stringify({
        properties: { id: "ses-zero", mode: "code" },
      }),
    )
    const [zeroRow] = await db.select().from(sessions).where(eq(sessions.id, "ses-zero"))
    expect(zeroRow.cost).toBe(0)
    expect(zeroRow.tokensInput).toBe(100)
    expect(zeroRow.tokensOutput).toBe(0)

    // 2. Tool call + update persisted and idempotent under duplicate SSE delivery
    const state = createSessionState("ses-restore-pg")
    const turn1 = [
      ...beginTurn(state, "read package.json"),
      ...updateToSseBlocks(state, {
        sessionUpdate: "tool_call",
        toolCallId: "tc-1",
        name: "read_file",
        status: "running",
        rawInput: { path: "package.json" },
      }),
      ...updateToSseBlocks(state, {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-1",
        status: "completed",
        rawOutput: "{ name: 'app' }",
      }),
      ...updateToSseBlocks(state, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Done reading." },
      }),
      ...finishTurn(state, { stopReason: "end_turn" }),
    ]
    await applySseBlocks("ses-restore-pg", turn1)
    // Deliver exact same events a second time -> must stay idempotent
    await applySseBlocks("ses-restore-pg", turn1)

    // Partial turn 2 persisted before crash (user + partial assistant text)
    const turn2Partial = [
      ...beginTurn(state, "edit file"),
      ...updateToSseBlocks(state, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Working" },
      }),
      // Flush partial part explicitly
      ...messageToSseBlocks(state, {
        id: `antigravity-assistant-${state.sessionShort}-2`,
        role: "assistant",
        parts: [{ id: `antigravity-${state.sessionShort}-2-text`, type: "text", content: "Working" }],
      }),
    ]
    await applySseBlocks("ses-restore-pg", turn2Partial)

    const baselineFromDb = await getMessagesFromDB("ses-restore-pg")
    expect(baselineFromDb).toHaveLength(4)

    // Simulated compacted replay containing only completed turn 2
    const replayed = [
      {
        id: `antigravity-user-${state.sessionShort}-1`,
        role: "user",
        parts: [{ id: `antigravity-user-${state.sessionShort}-1-text`, type: "text", content: "edit file" }],
      },
      {
        id: `antigravity-assistant-${state.sessionShort}-1`,
        role: "assistant",
        parts: [{ id: `antigravity-${state.sessionShort}-1-text`, type: "text", content: "Working — finished!" }],
      },
    ]
    const merged = mergeReplayedMessages(state.sessionShort, baselineFromDb, replayed)
    for (const msg of merged.changed) {
      await applySseBlocks("ses-restore-pg", messageToSseBlocks(state, msg))
    }

    const finalDbMessages = await getMessagesFromDB("ses-restore-pg")
    expect(finalDbMessages).toHaveLength(4)
    expect(finalDbMessages[0].parts?.[0]?.content).toBe("read package.json")
    const toolParts = (finalDbMessages[1].parts ?? []).filter((p) => p.type === "tool-invocation")
    expect(toolParts).toHaveLength(1)
    expect(toolParts[0].state?.status).toBe("completed")
    expect(finalDbMessages[3].parts?.[0]?.content).toBe("Working — finished!")
  })

  test("Section 3: OpenCode and Claude Code common DB sync regression", async () => {
    // OpenCode style session + message sync
    await syncSessionsList([
      {
        id: "ses-oc",
        title: "OpenCode Task",
        agent: "build",
        directory: "/tmp/oc",
        cost: 0.15,
        tokens: { input: 200, output: 50, reasoning: 10, cache: { read: 20, write: 5 } },
        time: { created: now, updated: now },
      },
    ])
    await syncMessagesList("ses-oc", [
      {
        id: "oc-m1",
        role: "assistant",
        agent: "build",
        parts: [{ id: "oc-p1", type: "text", text: "opencode reply" }],
        time: { created: now, updated: now },
      },
    ])
    // Claude Code style SSE persistence
    await syncSseEvent(
      "ses-cc",
      "session.updated",
      JSON.stringify({
        properties: {
          id: "ses-cc",
          title: "Claude Task",
          model: { providerID: "anthropic", modelID: "claude-sonnet-4" },
          cost: 0.08,
          tokens: { input: 300, output: 80 },
        },
      }),
    )
    await syncSseEvent(
      "ses-cc",
      "message.updated",
      JSON.stringify({
        properties: { id: "cc-m1", role: "assistant", parts: [] },
      }),
    )
    await syncSseEvent(
      "ses-cc",
      "message.part.updated",
      JSON.stringify({
        properties: {
          messageID: "cc-m1",
          part: { id: "cc-p1", type: "tool", tool: "Bash", state: { status: "completed", output: "ok" } },
        },
      }),
    )

    const [ocRow] = await db.select().from(sessions).where(eq(sessions.id, "ses-oc"))
    const [ccRow] = await db.select().from(sessions).where(eq(sessions.id, "ses-cc"))
    expect(ocRow.agent).toBe("build")
    expect(ocRow.tokensInput).toBe(200)
    expect(ccRow.model).toEqual({ providerID: "anthropic", modelID: "claude-sonnet-4" })
    expect(ccRow.cost).toBeCloseTo(0.08)
    const ccMsgs = await getMessagesFromDB("ses-cc")
    expect(ccMsgs).toHaveLength(1)
    expect(ccMsgs[0].parts).toHaveLength(1)
  })
})
