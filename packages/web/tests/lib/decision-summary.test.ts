import { describe, expect, test } from "bun:test"
import type { Message, SessionLinks, Todo } from "../../src/lib/api-client"
import { deriveDecisionSnapshot, shortenDisplayPath } from "../../src/lib/decision-summary"

describe("deriveDecisionSnapshot", () => {
  test("groups multi-turn messages, deduplicates changed files, and tracks command outcomes", () => {
    const messages: Message[] = [
      {
        id: "u1",
        role: "user",
        time: { created: 1_700_000_000 },
        parts: [{ type: "text", text: "修复侧边栏宽度问题" }],
      },
      {
        id: "a1",
        role: "assistant",
        time: { created: 1_700_000_010 },
        parts: [
          { type: "thinking", text: "先查看 Layout.tsx" },
          {
            type: "tool",
            id: "t1",
            tool: "read",
            state: {
              status: "completed",
              input: { filePath: "/repo/packages/web/src/components/Layout.tsx" },
              output: "ok",
            },
          },
          {
            type: "tool",
            id: "t2",
            tool: "edit",
            state: {
              status: "completed",
              input: { filePath: "/repo/packages/web/src/components/Layout.tsx" },
              output: "ok",
            },
          },
          {
            type: "tool",
            id: "t3",
            tool: "bash",
            state: { status: "error", input: { command: "bun test tests/" }, error: "1 failed" },
          },
          { type: "text", text: "第一轮修改完成，但测试报错。" },
        ],
      },
      {
        id: "u2",
        role: "user",
        time: { created: 1_700_000_100 },
        parts: [{ type: "text", text: "修一下单测并构建" }],
      },
      {
        id: "a2",
        role: "assistant",
        time: { created: 1_700_000_120 },
        parts: [
          {
            type: "tool",
            id: "t4",
            tool: "edit_file",
            state: {
              status: "completed",
              input: { Path: "/Users/dev/.fourth-spark/worktrees/wt-1/packages/web/src/components/Layout.tsx" },
              output: "ok",
            },
          },
          {
            type: "tool",
            id: "t5",
            tool: "write_file",
            state: {
              status: "completed",
              input: { Path: "/repo/packages/web/src/components/SessionDecisionView.tsx" },
              output: "ok",
            },
          },
          {
            type: "tool",
            id: "t6",
            tool: "run_command",
            state: { status: "completed", input: { CommandLine: "bun test tests/\necho done" }, output: "pass" },
          },
          { type: "text", text: "已修复并通过全部单测。" },
        ],
      },
    ]

    const todos: Todo[] = [
      { id: "td-1", content: "重构布局", status: "completed" },
      { id: "td-2", content: "补单测", status: "in_progress" },
    ]

    const links: SessionLinks = {
      issues: [{ id: "iss-1", number: 42, title: "优化交互空间", state: "open" }],
      pullRequests: [],
    }

    const snap = deriveDecisionSnapshot({
      messages,
      todos,
      sessionLinks: links,
      projectRoot: "/repo",
    })

    expect(snap.turns).toHaveLength(2)
    expect(snap.turns[0].readCount).toBe(1)
    expect(snap.turns[0].editCount).toBe(1)
    expect(snap.turns[0].commandCount).toBe(1)
    expect(snap.turns[0].errorCount).toBe(1)
    expect(snap.turns[0].thinkingCount).toBe(1)
    expect(snap.turns[1].editCount).toBe(2)
    expect(snap.turns[1].commandCount).toBe(1)

    expect(snap.totalToolCalls).toBe(6)
    expect(snap.totalThinkingBlocks).toBe(1)
    expect(snap.latestDelivery.userPrompt).toBe("修一下单测并构建")
    expect(snap.latestDelivery.textBlocks).toEqual(["已修复并通过全部单测。"])

    // Both worktree and repo-relative Layout.tsx collapse into the same displayPath
    expect(snap.changedFiles).toHaveLength(2)
    const layoutFile = snap.changedFiles.find((f) => f.displayPath === "packages/web/src/components/Layout.tsx")
    expect(layoutFile?.edits).toBe(2)
    expect(layoutFile?.touchedInLatestTurn).toBe(true)

    expect(snap.commands.total).toBe(2)
    expect(snap.commands.succeeded).toBe(1)
    expect(snap.commands.failed).toBe(1)
    expect(snap.commands.failedItems[0].command).toBe("bun test tests/")

    expect(snap.todoSummary).toEqual({ done: 1, total: 2 })
    expect(snap.hasArtifacts).toBe(true)
  })

  test("detects pending question/permission and ignores resolved or answered ones", () => {
    const messages: Message[] = [
      {
        id: "u1",
        role: "user",
        parts: [{ type: "text", text: "部署" }],
      },
      {
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool",
            id: "q-answered",
            tool: "ask_question",
            state: {
              status: "running",
              input: {
                questions: [{ question: "确认环境？", options: [{ label: "staging" }] }],
              },
            },
          },
        ],
      },
      {
        id: "u2",
        role: "user",
        parts: [{ type: "text", text: "staging" }],
      },
      {
        id: "a2",
        role: "assistant",
        parts: [
          {
            type: "tool",
            id: "q-pending",
            tool: "question",
            state: {
              status: "pending",
              input: {
                questions: [
                  { header: "Permission", question: "允许执行 git push 吗？", options: [{ label: "Allow" }] },
                ],
              },
            },
          },
        ],
      },
    ]

    const snap = deriveDecisionSnapshot({ messages, todos: [] })
    expect(snap.pendingQuestions).toHaveLength(1)
    expect(snap.pendingQuestions[0].key).toBe("q-pending")
    expect(snap.pendingQuestions[0].isPermission).toBe(true)
  })

  test("hides artifacts for plain text-only chat and exposes running activeTool when streaming", () => {
    const plainChat: Message[] = [
      { id: "u1", role: "user", parts: [{ type: "text", text: "你好" }] },
      { id: "a1", role: "assistant", parts: [{ type: "text", text: "你好！有什么需要帮忙？" }] },
    ]
    const plainSnap = deriveDecisionSnapshot({ messages: plainChat, todos: [] })
    expect(plainSnap.hasArtifacts).toBe(false)
    expect(plainSnap.totalToolCalls).toBe(0)

    const runningChat: Message[] = [
      { id: "u1", role: "user", parts: [{ type: "text", text: "跑一下测试" }] },
      {
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool",
            id: "t-run",
            tool: "bash",
            state: { status: "running", input: { command: "bun test tests/" } },
          },
        ],
      },
    ]
    const runningSnap = deriveDecisionSnapshot({ messages: runningChat, todos: [] })
    expect(runningSnap.activeTool).toEqual({
      label: "Bash",
      arg: "bun test tests/",
      stepIndex: 1,
    })
  })

  test("shortenDisplayPath strips worktree and projectRoot prefixes", () => {
    expect(shortenDisplayPath("/Users/a/.fourth-spark/worktrees/branch-1/src/App.tsx")).toBe("src/App.tsx")
    expect(shortenDisplayPath("/workspace/proj/src/App.tsx", "/workspace/proj")).toBe("src/App.tsx")
  })
})
