import { describe, expect, test } from "bun:test"
import {
  buildQuotePreview,
  buildTableCellMetaLookup,
  cleanTableCellMarkdown,
  extractMarkdownHeadings,
  findSectionHeading,
  formatReviewCommentsPrompt,
  makeBlockKey,
  type ReviewComment,
  sliceMarkdownByPosition,
  truncateQuoteForPrompt,
} from "../../src/lib/review-comments"

describe("review-comments helpers", () => {
  test("extractMarkdownHeadings ignores hashes inside fenced code blocks and resolves section heading by offset", () => {
    const md = [
      "# 总方案",
      "",
      "介绍文字。",
      "",
      "## 二、接口设计",
      "",
      "```bash",
      "# 这是 bash 注释不是标题",
      "echo hi",
      "```",
      "",
      "这里讨论接口参数。",
      "",
      "### 2.1 分页参数",
      "",
      "默认每页 20 条。",
    ].join("\n")

    const headings = extractMarkdownHeadings(md)
    expect(headings.map((h) => [h.level, h.text])).toEqual([
      [1, "总方案"],
      [2, "二、接口设计"],
      [3, "2.1 分页参数"],
    ])

    const apiParaOffset = md.indexOf("这里讨论接口参数。")
    expect(findSectionHeading(headings, apiParaOffset)).toBe("二、接口设计")

    const pageParaOffset = md.indexOf("默认每页 20 条。")
    expect(findSectionHeading(headings, pageParaOffset)).toBe("2.1 分页参数")
  })

  test("sliceMarkdownByPosition slices accurately by offset or line fallback", () => {
    const md = "第一段内容\n\n第二段内容"
    const secondStart = md.indexOf("第二段")
    expect(
      sliceMarkdownByPosition(md, {
        start: { offset: secondStart },
        end: { offset: md.length },
      }),
    ).toBe("第二段内容")

    expect(
      sliceMarkdownByPosition(md, {
        start: { line: 3 },
        end: { line: 3 },
      }),
    ).toBe("第二段内容")
  })

  test("buildQuotePreview strips markdown syntax and truncates cleanly", () => {
    expect(buildQuotePreview("## **核心接口** [文档](https://example.com)")).toBe("核心接口 文档")
    const longText = "这是一段非常长的文本".repeat(20)
    const preview = buildQuotePreview(longText, 24)
    expect(preview.length).toBe(24)
    expect(preview.endsWith("…")).toBe(true)
  })

  test("truncateQuoteForPrompt preserves code fence structure for long code blocks", () => {
    const lines = ["```ts", ...Array.from({ length: 15 }, (_, i) => `const v${i} = ${i}`), "```"]
    const truncated = truncateQuoteForPrompt(lines.join("\n"), 80)
    expect(truncated.startsWith("```ts\n")).toBe(true)
    expect(truncated.endsWith("\n```")).toBe(true)
    expect(truncated).toContain("已省略中间")
  })

  test("formatReviewCommentsPrompt sorts comments by document order and appends optional overall note", () => {
    const c2: ReviewComment = {
      id: "c2",
      sessionId: "s1",
      messageId: "m1",
      partIndex: 0,
      blockKey: makeBlockKey("m1", 0, "p", { start: { offset: 80 }, end: { offset: 120 } }),
      blockType: "p",
      blockOrder: 80,
      sectionHeading: "三、前端交互",
      quoteMarkdown: "点击后直接弹窗编辑",
      quotePreview: "点击后直接弹窗编辑",
      comment: "不要弹窗，原地展开即可",
      status: "draft",
      createdAt: 20,
      updatedAt: 20,
    }
    const c1: ReviewComment = {
      id: "c1",
      sessionId: "s1",
      messageId: "m1",
      partIndex: 0,
      blockKey: makeBlockKey("m1", 0, "li", { start: { offset: 10 }, end: { offset: 40 } }),
      blockType: "li",
      blockOrder: 10,
      sectionHeading: "二、接口设计",
      quoteMarkdown: "- POST /api/comments 返回全部列表",
      quotePreview: "POST /api/comments 返回全部列表",
      comment: "需要支持分页",
      status: "draft",
      createdAt: 30,
      updatedAt: 30,
    }

    const prompt = formatReviewCommentsPrompt([c2, c1], "请更新后列出改动摘要")
    const idx1 = prompt.indexOf("### 1. 条目 · 二、接口设计")
    const idx2 = prompt.indexOf("### 2. 段落 · 三、前端交互")
    const idxNote = prompt.indexOf("**补充说明**：")

    expect(idx1).toBeGreaterThan(-1)
    expect(idx2).toBeGreaterThan(idx1)
    expect(idxNote).toBeGreaterThan(idx2)
    expect(prompt).toContain("> - POST /api/comments 返回全部列表")
    expect(prompt).toContain("**批注**：需要支持分页")
    expect(prompt).toContain("请更新后列出改动摘要")
  })

  test("extracts table cell coordinates and formats cell comments with row/column context", () => {
    expect(cleanTableCellMarkdown("|  未做  |")).toBe("未做")

    const th1 = { tagName: "th", children: [{ type: "text", value: "模块" }] }
    const th2 = { tagName: "th", children: [{ type: "text", value: "状态" }] }
    const td1 = { tagName: "td", children: [{ type: "text", value: "跨设备同步" }] }
    const td2 = { tagName: "td", children: [{ type: "text", value: "未做" }] }
    const tableNode = {
      tagName: "table",
      children: [
        { tagName: "thead", children: [{ tagName: "tr", children: [th1, th2] }] },
        { tagName: "tbody", children: [{ tagName: "tr", children: [td1, td2] }] },
      ],
    }

    const lookup = buildTableCellMetaLookup(tableNode)
    expect(lookup.get(th2)?.contextLabel).toBe("表头 · 「状态」列")
    expect(lookup.get(td1)?.contextLabel).toBe("第 1 行 · 「模块」列")
    expect(lookup.get(td2)?.contextLabel).toBe("第 1 行「跨设备同步」 · 「状态」列")

    const cellComment: ReviewComment = {
      id: "cell-1",
      sessionId: "s1",
      messageId: "m1",
      partIndex: 0,
      blockKey: "m1:p0:cell:10-20",
      blockType: "cell",
      blockOrder: 10,
      sectionHeading: "当前进展",
      cellContext: lookup.get(td2)?.contextLabel,
      quoteMarkdown: "未做",
      quotePreview: "未做",
      comment: "这一项排进下周迭代",
      status: "draft",
      createdAt: 1,
      updatedAt: 1,
    }

    const prompt = formatReviewCommentsPrompt([cellComment])
    expect(prompt).toContain("### 1. 表格单元格 · 当前进展（第 1 行「跨设备同步」 · 「状态」列）")
    expect(prompt).toContain("> 未做")
    expect(prompt).toContain("**批注**：这一项排进下周迭代")
  })
})
