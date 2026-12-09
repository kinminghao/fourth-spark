import { describe, expect, test } from "bun:test"
import {
  isValidWorkViewId,
  matchesSearchQuery,
  parseProjectOrder,
  sortProjectsByOrder,
} from "../../../src/lib/work-service"

describe("work-service pure helpers", () => {
  test("isValidWorkViewId accepts only built-in workbench views", () => {
    expect(isValidWorkViewId("running")).toBe(true)
    expect(isValidWorkViewId("attention")).toBe(true)
    expect(isValidWorkViewId("issues")).toBe(true)
    expect(isValidWorkViewId("pulls")).toBe(true)
    expect(isValidWorkViewId("recent")).toBe(true)
    expect(isValidWorkViewId("unknown")).toBe(false)
    expect(isValidWorkViewId("")).toBe(false)
  })

  test("matchesSearchQuery performs case-insensitive multi-token matching", () => {
    expect(matchesSearchQuery("#42 Fix USB_ID detection in edaq-v851-sdk", "42 usb")).toBe(true)
    expect(matchesSearchQuery("#42 Fix USB_ID detection in edaq-v851-sdk", "42 missing")).toBe(false)
    expect(matchesSearchQuery("Anything", "   ")).toBe(true)
    expect(matchesSearchQuery("Anything", undefined)).toBe(true)
  })

  test("parseProjectOrder safely parses and deduplicates stored repo IDs", () => {
    expect(parseProjectOrder(null)).toEqual([])
    expect(parseProjectOrder("not-json")).toEqual([])
    expect(parseProjectOrder('{"a":1}')).toEqual([])
    expect(parseProjectOrder('["r2", "r1", "r2", "", 123]')).toEqual(["r2", "r1"])
  })

  test("sortProjectsByOrder prioritizes user order and appends unknown repos alphabetically", () => {
    const projects = [
      { repoId: "r1", repoName: "alpha" },
      { repoId: "r2", repoName: "charlie" },
      { repoId: "r3", repoName: "bravo" },
      { repoId: "r4", repoName: "delta" },
    ]
    expect(sortProjectsByOrder(projects, ["r2", "r4"]).map((p) => p.repoId)).toEqual(["r2", "r4", "r1", "r3"])
    expect(sortProjectsByOrder(projects, []).map((p) => p.repoId)).toEqual(["r1", "r3", "r2", "r4"])
  })
})
