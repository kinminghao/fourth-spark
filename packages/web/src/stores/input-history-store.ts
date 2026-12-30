import { create } from "zustand"

export const INPUT_HISTORY_STORAGE_KEY = "fs-input-history"
export const MAX_INPUT_HISTORY = 100

export function loadInputHistory(): string[] {
  if (typeof localStorage === "undefined") return []
  try {
    const raw = localStorage.getItem(INPUT_HISTORY_STORAGE_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const seen = new Set<string>()
    const result: string[] = []
    for (const item of parsed) {
      if (typeof item !== "string") continue
      const trimmed = item.trim()
      if (!trimmed || seen.has(trimmed)) continue
      seen.add(trimmed)
      result.push(trimmed)
      if (result.length >= MAX_INPUT_HISTORY) break
    }
    return result
  } catch {
    return []
  }
}

function persistInputHistory(entries: string[]): void {
  if (typeof localStorage === "undefined") return
  let subset = entries
  while (subset.length > 0) {
    try {
      localStorage.setItem(INPUT_HISTORY_STORAGE_KEY, JSON.stringify(subset))
      return
    } catch {
      subset = subset.slice(0, Math.floor(subset.length / 2))
    }
  }
  try {
    localStorage.removeItem(INPUT_HISTORY_STORAGE_KEY)
  } catch {
    /* ignore storage errors */
  }
}

interface InputHistoryState {
  /** Most recently submitted input first (`entries[0]` is newest). */
  entries: string[]
  record: (text: string) => void
  clear: () => void
}

export const useInputHistoryStore = create<InputHistoryState>((set) => ({
  entries: loadInputHistory(),
  record: (text) => {
    const trimmed = text.trim()
    if (!trimmed) return
    set((state) => {
      const next = [trimmed, ...state.entries.filter((item) => item !== trimmed)].slice(0, MAX_INPUT_HISTORY)
      persistInputHistory(next)
      return { entries: next }
    })
  },
  clear: () => {
    if (typeof localStorage !== "undefined") {
      try {
        localStorage.removeItem(INPUT_HISTORY_STORAGE_KEY)
      } catch {
        /* ignore storage errors */
      }
    }
    set({ entries: [] })
  },
}))
