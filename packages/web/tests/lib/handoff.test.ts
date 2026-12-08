import { describe, expect, test } from "bun:test"
import { buildHandoffPrompt } from "../../src/lib/handoff"

describe("buildHandoffPrompt", () => {
  test("packs full collaborator context, links, changed files, and instruction", () => {
    const prompt = buildHandoffPrompt({
      sourceAgentName: "编码助手",
      sessionTitle: "修复登录态失效",
      deliverySummary: "已修复 token 刷新逻辑并补齐单测。",
      changedFiles: [
        { displayPath: "src/auth.ts", edits: 3, lastAction: "edit" },
        { displayPath: "tests/auth.test.ts", edits: 1, lastAction: "write" },
      ],
      links: {
        issues: [{ id: "i1", number: 42, title: "登录偶发掉线", state: "open" }],
        pullRequests: [{ id: "p1", number: 108, title: "fix: token refresh", state: "open", mergedAt: null }],
      },
      instruction: "请做一次严格的代码审查",
    })

    expect(prompt).toContain("[HANDOFF CONTEXT]")
    expect(prompt).toContain("[/HANDOFF CONTEXT]")
    expect(prompt).toContain("上一协作者: 编码助手 · 原任务: 修复登录态失效")
    expect(prompt).toContain("关联 PR: #108 fix: token refresh")
    expect(prompt).toContain("关联 Issue: #42 登录偶发掉线")
    expect(prompt).toContain("已修改文件 (2):")
    expect(prompt).toContain("- src/auth.ts (×3)")
    expect(prompt).toContain("- tests/auth.test.ts")
    expect(prompt).not.toContain("tests/auth.test.ts (×1)")
    expect(prompt).toContain("上一轮交付摘要:\n已修复 token 刷新逻辑并补齐单测。")
    expect(prompt.endsWith("\n\n请做一次严格的代码审查")).toBe(true)
  })

  test("returns trimmed instruction alone when no handoff context is present", () => {
    const prompt = buildHandoffPrompt({
      instruction: "  直接开始排查线上延迟  ",
    })

    expect(prompt).toBe("直接开始排查线上延迟")
    expect(prompt).not.toContain("[HANDOFF CONTEXT]")
  })

  test("truncates overly long delivery summaries and caps changed file list at 15", () => {
    const longSummary = "A".repeat(2000)
    const changedFiles = Array.from({ length: 20 }, (_, i) => ({
      displayPath: `src/file-${i + 1}.ts`,
      edits: 1,
      lastAction: "edit" as const,
    }))

    const prompt = buildHandoffPrompt({
      deliverySummary: longSummary,
      changedFiles,
      instruction: "继续收尾",
    })

    expect(prompt).toContain("已修改文件 (20):")
    expect(prompt).toContain("- src/file-15.ts")
    expect(prompt).not.toContain("- src/file-16.ts")
    expect(prompt).toContain(`${"A".repeat(1499)}…`)
    expect(prompt).not.toContain("A".repeat(1500))
  })
})
