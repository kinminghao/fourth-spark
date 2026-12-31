import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  buildSlimWakeSummary,
  formatUpstreamHandoffsBlock,
  materializeHandoffFile,
  parseMarkdownSections,
  sliceOutputText,
  WAKE_SUMMARY_MAX_CHARS,
} from "../../../src/lib/delegation-handoff"

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("delegation-handoff", () => {
  const SAMPLE_REPORT = [
    "# 诊断总结",
    "",
    "核心结论：发现 3 处口径分裂。",
    "",
    "## 一、前端展示字段",
    "ClusterDetailPage.tsx 渲染切片数。",
    "```bash",
    "# 这不是 Markdown 标题，应该被忽略",
    "## 这个也在代码块里",
    "echo ok",
    "```",
    "",
    "## 二、方案 A（最小风险 YAML）",
    "### 2.1 DaemonSet 配置",
    "apiVersion: apps/v1",
    "kind: DaemonSet",
    "### 2.2 回滚步骤",
    "kubectl delete ds/dcgm-exporter-worker-3-t4",
    "",
    "## 三、风险与验证",
    "验证命令全绿。",
  ].join("\n")

  test("parseMarkdownSections extracts heading ranges and ignores headings inside fenced code blocks", () => {
    const sections = parseMarkdownSections(SAMPLE_REPORT)
    const headings = sections.map((s) => s.heading)
    expect(headings).toEqual([
      "诊断总结",
      "一、前端展示字段",
      "二、方案 A（最小风险 YAML）",
      "2.1 DaemonSet 配置",
      "2.2 回滚步骤",
      "三、风险与验证",
    ])

    const planA = sections.find((s) => s.heading.includes("方案 A"))
    expect(planA).toBeDefined()
    if (planA) {
      const slice = SAMPLE_REPORT.slice(planA.startChar, planA.endChar)
      expect(slice).toContain("DaemonSet 配置")
      expect(slice).toContain("回滚步骤")
      expect(slice).not.toContain("三、风险与验证")
    }
  })

  test("buildSlimWakeSummary leaves concise reports untouched and condenses huge reports with TOC + pass-by-reference hint", () => {
    expect(WAKE_SUMMARY_MAX_CHARS).toBe(3_000)

    const short = buildSlimWakeSummary({
      delegationId: "del_short",
      fullMarkdown: "简短结论：全部通过。",
    })
    expect(short.truncated).toBe(false)
    expect(short.summary).toBe("简短结论：全部通过。")

    const hugeReport = [
      "## Executive Summary",
      "核心结论：找到 7 大类口径 Bug，已验证线上快照。",
      "",
      "## 一、后端链路详情",
      "A".repeat(4_500),
      "",
      "## 二、方案 A YAML 清单",
      "B".repeat(4_500),
    ].join("\n")

    const slim = buildSlimWakeSummary({
      delegationId: "del_big001",
      fullMarkdown: hugeReport,
    })
    expect(slim.truncated).toBe(true)
    expect(slim.totalChars).toBe(hugeReport.length)
    expect(slim.summary.length).toBeLessThanOrEqual(WAKE_SUMMARY_MAX_CHARS + 120)
    expect(slim.summary).toContain("核心结论：找到 7 大类口径 Bug")
    expect(slim.summary).toContain('context_from: ["del_big001"]')
    expect(slim.summary).toContain('get_delegated_task(id="del_big001", include_full_output=true')
    expect(slim.summary).toContain("二、方案 A YAML 清单")
    expect(slim.summary).toContain("严禁为此 followup")
  })

  test("sliceOutputText supports section lookup and offset/limit pagination", () => {
    const bySection = sliceOutputText(SAMPLE_REPORT, { section: "方案 A" })
    expect(bySection.matchedSection).toBe("二、方案 A（最小风险 YAML）")
    expect(bySection.text).toContain("kind: DaemonSet")
    expect(bySection.text).toContain("kubectl delete ds/dcgm-exporter-worker-3-t4")
    expect(bySection.hasMore).toBe(false)

    const longBody = `${"0123456789".repeat(100)}` // 1000 chars
    const page1 = sliceOutputText(longBody, { offset: 0, limit: 300 })
    expect(page1.text.length).toBe(300)
    expect(page1.hasMore).toBe(true)
    expect(page1.nextOffset).toBe(300)

    const page2 = sliceOutputText(longBody, { offset: 300, limit: 1000 })
    expect(page2.text.length).toBe(700)
    expect(page2.hasMore).toBe(false)
    expect(page2.nextOffset).toBeNull()
  })

  test("materializeHandoffFile writes self-describing file and formatUpstreamHandoffsBlock renders paths + TOC", () => {
    const baseDir = makeTempDir("fs-handoffs-")
    const path = materializeHandoffFile(
      "del_audit_01",
      SAMPLE_REPORT,
      { title: "L0 代码审计", repoName: "dophine" },
      baseDir,
    )
    expect(path).not.toBeNull()
    expect(path && existsSync(path)).toBe(true)
    if (path) {
      const content = readFileSync(path, "utf-8")
      expect(content).toContain("fourth-spark handoff: del_audit_01")
      expect(content).toContain("kind: DaemonSet")
    }

    const block = formatUpstreamHandoffsBlock([
      {
        delegationId: "del_audit_01",
        title: "L0 代码审计",
        repoName: "dophine",
        totalChars: SAMPLE_REPORT.length,
        filePath: path,
        sections: parseMarkdownSections(SAMPLE_REPORT),
      },
    ])
    expect(block).toContain("[UPSTREAM HANDOFFS]")
    expect(block).toContain("del_audit_01")
    expect(block).toContain(path ?? "")
    expect(block).toContain("二、方案 A（最小风险 YAML）")
    expect(block).toContain("[/UPSTREAM HANDOFFS]")
  })
})
