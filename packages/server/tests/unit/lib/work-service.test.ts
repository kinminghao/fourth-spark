import { describe, expect, test } from "bun:test"
import { isValidWorkViewId, matchesSearchQuery } from "../../../src/lib/work-service"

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
})
