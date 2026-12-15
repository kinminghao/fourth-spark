import { describe, expect, test } from "bun:test"
import {
  type CommandItem,
  filterCommandItems,
  parsePaletteInput,
  splitHighlightSegments,
} from "../../src/components/CommandPalette"
import {
  extractInitials,
  formatMatchSourceLabel,
  toServerSearchScope,
} from "../../src/components/command-palette-utils"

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
    id: "repo:fs",
    group: "切换仓库",
    label: "fourth-spark",
    subtitle: "org/fourth-spark",
    keywords: "repo 仓库",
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
    expect(filterCommandItems(SAMPLE_ITEMS, "")).toHaveLength(4)
    expect(filterCommandItems(SAMPLE_ITEMS, "   ")).toHaveLength(4)
  })

  test("matches multi-token queries across label, subtitle, keywords, and group", () => {
    const prMatches = filterCommandItems(SAMPLE_ITEMS, "pr 42 sidebar")
    expect(prMatches.map((i) => i.id)).toEqual(["pr:42"])

    const agentMatches = filterCommandItems(SAMPLE_ITEMS, "reviewer 边界")
    expect(agentMatches.map((i) => i.id)).toEqual(["agent:reviewer"])

    const assignMatches = filterCommandItems(SAMPLE_ITEMS, "派活")
    expect(assignMatches.map((i) => i.id)).toEqual(["action:assign"])
  })

  test("matches word-boundary initials like fs -> fourth-spark and cr -> Code Reviewer", () => {
    expect(filterCommandItems(SAMPLE_ITEMS, "fs").map((i) => i.id)).toContain("repo:fs")
    expect(filterCommandItems(SAMPLE_ITEMS, "cr").map((i) => i.id)).toContain("agent:reviewer")
  })

  test("ranks direct label match higher than keyword-only match", () => {
    const items: CommandItem[] = [
      { id: "kw", group: "快捷操作", label: "前往设置", keywords: "sidebar", icon: null, onSelect: () => {} },
      { id: "exact", group: "快捷操作", label: "sidebar", icon: null, onSelect: () => {} },
    ]
    expect(filterCommandItems(items, "sidebar").map((i) => i.id)).toEqual(["exact", "kw"])
  })

  test("returns empty array when any token fails to match", () => {
    expect(filterCommandItems(SAMPLE_ITEMS, "reviewer nonexistent")).toEqual([])
  })
})

describe("parsePaletteInput", () => {
  test("detects scope prefixes and strips them cleanly", () => {
    expect(parsePaletteInput(">主题")).toEqual({
      prefixScope: "commands",
      prefixLabel: "命令",
      cleanQuery: "主题",
      tokens: ["主题"],
    })
    expect(parsePaletteInput("@reviewer")).toEqual({
      prefixScope: "agents",
      prefixLabel: "协作者",
      cleanQuery: "reviewer",
      tokens: ["reviewer"],
    })
    expect(parsePaletteInput("!日报")).toEqual({
      prefixScope: "schedules",
      prefixLabel: "定时任务",
      cleanQuery: "日报",
      tokens: ["日报"],
    })
    expect(parsePaletteInput("$迁移")).toEqual({
      prefixScope: "sessions",
      prefixLabel: "会话",
      cleanQuery: "迁移",
      tokens: ["迁移"],
    })
    expect(parsePaletteInput("?超时")).toEqual({
      prefixScope: "messages",
      prefixLabel: "对话全文",
      cleanQuery: "超时",
      tokens: ["超时"],
    })
    expect(parsePaletteInput("/CommandPalette")).toEqual({
      prefixScope: "files",
      prefixLabel: "文件",
      cleanQuery: "CommandPalette",
      tokens: ["commandpalette"],
    })
  })

  test("handles # prefix both with numbers (#42) and with text (# auth)", () => {
    expect(parsePaletteInput("#42 sidebar")).toEqual({
      prefixScope: "dev",
      prefixLabel: "Issues · PRs",
      cleanQuery: "#42 sidebar",
      tokens: ["#42", "sidebar"],
    })
    expect(parsePaletteInput("# auth bug")).toEqual({
      prefixScope: "dev",
      prefixLabel: "Issues · PRs",
      cleanQuery: "auth bug",
      tokens: ["auth", "bug"],
    })
  })
})

describe("splitHighlightSegments", () => {
  test("highlights matched tokens case-insensitively", () => {
    const segs = splitHighlightSegments("#42 Fix Sidebar Bug", ["#42", "sidebar"])
    expect(segs).toEqual([
      { text: "#42", match: true },
      { text: " Fix ", match: false },
      { text: "Sidebar", match: true },
      { text: " Bug", match: false },
    ])
  })

  test("returns single non-matching segment when tokens are empty", () => {
    expect(splitHighlightSegments("hello", [])).toEqual([{ text: "hello", match: false }])
  })
})

describe("command-palette helpers", () => {
  test("extractInitials extracts acronym from kebab, camel, and space words", () => {
    expect(extractInitials("fourth-spark")).toBe("fs")
    expect(extractInitials("PullRequests")).toBe("pr")
    expect(extractInitials("Code Reviewer")).toBe("cr")
  })

  test("toServerSearchScope maps UI scopes to backend scopes", () => {
    expect(toServerSearchScope("commands")).toBeNull()
    expect(toServerSearchScope("dev")).toBe("issues,pulls")
    expect(toServerSearchScope("knowledge")).toBe("memories,fragments")
    expect(toServerSearchScope("messages")).toBe("messages")
    expect(toServerSearchScope("files")).toBe("files")
    expect(toServerSearchScope("all")).toBe("all")
  })

  test("formatMatchSourceLabel formats known sources", () => {
    expect(formatMatchSourceLabel("comment")).toBe("评论命中")
    expect(formatMatchSourceLabel("file")).toBe("改动文件")
    expect(formatMatchSourceLabel("message")).toBe("对话命中")
    expect(formatMatchSourceLabel("todo")).toBe("待办命中")
    expect(formatMatchSourceLabel("title")).toBeUndefined()
  })
})
