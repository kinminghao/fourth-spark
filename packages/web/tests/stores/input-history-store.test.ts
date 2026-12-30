import { beforeEach, describe, expect, test } from "bun:test"
import {
  INPUT_HISTORY_STORAGE_KEY,
  loadInputHistory,
  MAX_INPUT_HISTORY,
  useInputHistoryStore,
} from "../../src/stores/input-history-store"

describe("useInputHistoryStore", () => {
  beforeEach(() => {
    localStorage.clear()
    useInputHistoryStore.getState().clear()
  })

  test("records trimmed entries newest-first and ignores blank inputs", () => {
    const store = useInputHistoryStore.getState()
    store.record("   ")
    store.record("")
    expect(useInputHistoryStore.getState().entries).toEqual([])

    store.record("  first prompt  ")
    store.record("second prompt")
    expect(useInputHistoryStore.getState().entries).toEqual(["second prompt", "first prompt"])
    expect(JSON.parse(localStorage.getItem(INPUT_HISTORY_STORAGE_KEY) ?? "[]")).toEqual([
      "second prompt",
      "first prompt",
    ])
  })

  test("deduplicates entries by moving repeated input to the top", () => {
    const store = useInputHistoryStore.getState()
    store.record("first")
    store.record("second")
    store.record("third")
    store.record("first")

    expect(useInputHistoryStore.getState().entries).toEqual(["first", "third", "second"])
  })

  test("caps history length at MAX_INPUT_HISTORY", () => {
    const store = useInputHistoryStore.getState()
    for (let i = 1; i <= MAX_INPUT_HISTORY + 15; i++) {
      store.record(`prompt-${i}`)
    }

    const entries = useInputHistoryStore.getState().entries
    expect(entries).toHaveLength(MAX_INPUT_HISTORY)
    expect(entries[0]).toBe(`prompt-${MAX_INPUT_HISTORY + 15}`)
    expect(entries[entries.length - 1]).toBe("prompt-16")
  })

  test("loadInputHistory sanitizes malformed or duplicate storage payloads", () => {
    localStorage.setItem(INPUT_HISTORY_STORAGE_KEY, "not-valid-json")
    expect(loadInputHistory()).toEqual([])

    localStorage.setItem(INPUT_HISTORY_STORAGE_KEY, JSON.stringify({ invalid: true }))
    expect(loadInputHistory()).toEqual([])

    localStorage.setItem(
      INPUT_HISTORY_STORAGE_KEY,
      JSON.stringify(["  alpha ", "", 123, "beta", "alpha", "  ", null, "gamma"]),
    )
    expect(loadInputHistory()).toEqual(["alpha", "beta", "gamma"])
  })

  test("clear empties memory and removes localStorage key", () => {
    useInputHistoryStore.getState().record("hello")
    expect(localStorage.getItem(INPUT_HISTORY_STORAGE_KEY)).not.toBeNull()

    useInputHistoryStore.getState().clear()
    expect(useInputHistoryStore.getState().entries).toEqual([])
    expect(localStorage.getItem(INPUT_HISTORY_STORAGE_KEY)).toBeNull()
  })
})
