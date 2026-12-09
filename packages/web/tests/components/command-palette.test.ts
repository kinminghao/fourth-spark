import { describe, expect, test } from "bun:test"
import { type CommandItem, filterCommandItems } from "../../src/components/CommandPalette"

const SAMPLE_ITEMS: CommandItem[] = [
  {
    id: "action:assign",
    group: "快捷操作",
    label: "派发新任务给协作者…",
    subtitle: "留在当前页后台启动协作者任务",
    keywords: "assign task dispatch 派活",
    icon: null,
    onSelect: () => {},
  },
  {
    id: "agent:reviewer",
    group: "全局协作者",
    label: "Code Reviewer",
    subtitle: "严格审查 PR 与边界问题",
    keywords: "agent antigravity",
    icon: null,
    onSelect: () => {},
  },
  {
    id: "pr:42",
    group: "PRs · fourth-spark",
    label: "#42 fix: sidebar hover collapse",
    subtitle: "fix/sidebar → main",
    keywords: "pr pull #42",
    icon: null,
    onSelect: () => {},
  },
]

describe("filterCommandItems", () => {
  test("returns all items when query is empty or whitespace", () => {
    expect(filterCommandItems(SAMPLE_ITEMS, "")).toHaveLength(3)
    expect(filterCommandItems(SAMPLE_ITEMS, "   ")).toHaveLength(3)
  })

  test("matches multi-token queries across label, subtitle, keywords, and group", () => {
    const prMatches = filterCommandItems(SAMPLE_ITEMS, "pr 42 sidebar")
    expect(prMatches.map((i) => i.id)).toEqual(["pr:42"])

    const agentMatches = filterCommandItems(SAMPLE_ITEMS, "reviewer 边界")
    expect(agentMatches.map((i) => i.id)).toEqual(["agent:reviewer"])

    const assignMatches = filterCommandItems(SAMPLE_ITEMS, "派活")
    expect(assignMatches.map((i) => i.id)).toEqual(["action:assign"])
  })

  test("returns empty array when any token fails to match", () => {
    expect(filterCommandItems(SAMPLE_ITEMS, "reviewer nonexistent")).toEqual([])
  })
})
