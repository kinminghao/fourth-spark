import { type KeyboardEvent, type RefObject, useCallback, useEffect, useMemo, useRef } from "react"
import { useInputHistoryStore } from "../stores/input-history-store"

export function getInputHistoryShortcutHint(): string {
  if (typeof navigator !== "undefined") {
    const platform = navigator.platform || navigator.userAgent || ""
    if (/mac|iphone|ipad|ipod/i.test(platform)) {
      return "⌥↑↓ 历史"
    }
  }
  return "Alt+↑↓ 历史"
}

export interface UseInputHistoryOptions {
  value: string
  onChange: (nextValue: string) => void
  textareaRef?: RefObject<HTMLTextAreaElement | null>
  /** Resets history navigation state whenever this key changes (e.g. active session switch). */
  resetKey?: string | null
}

export interface UseInputHistoryResult {
  /** Returns true when Option/Alt + ArrowUp/ArrowDown was handled. */
  handleKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean
  /** Records a submitted input into shared history and resets navigation state. */
  record: (text: string) => void
  /** Exits history navigation mode (call on manual edits/paste/quick-input). */
  resetNavigation: () => void
  /** Platform-appropriate shortcut hint text. */
  shortcutHint: string
}

export function useInputHistory({
  value,
  onChange,
  textareaRef,
  resetKey,
}: UseInputHistoryOptions): UseInputHistoryResult {
  const cursorRef = useRef(-1)
  const draftRef = useRef("")
  const valueRef = useRef(value)
  valueRef.current = value
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange

  useEffect(() => {
    void resetKey
    cursorRef.current = -1
    draftRef.current = ""
  }, [resetKey])

  const applyValue = useCallback(
    (nextValue: string) => {
      onChangeRef.current(nextValue)
      const moveCaretToEnd = () => {
        const el = textareaRef?.current
        if (!el) return
        const pos = nextValue.length
        if (typeof el.setSelectionRange === "function") {
          el.setSelectionRange(pos, pos)
        }
        el.scrollTop = el.scrollHeight
      }
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(moveCaretToEnd)
      } else {
        moveCaretToEnd()
      }
    },
    [textareaRef],
  )

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return false
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false
      if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return false

      event.preventDefault()

      const entries = useInputHistoryStore.getState().entries
      if (entries.length === 0) return true

      if (event.key === "ArrowUp") {
        if (cursorRef.current === -1) {
          draftRef.current = valueRef.current
          cursorRef.current = 0
          applyValue(entries[0])
          return true
        }
        const nextCursor = Math.min(cursorRef.current + 1, entries.length - 1)
        if (nextCursor !== cursorRef.current) {
          cursorRef.current = nextCursor
          applyValue(entries[nextCursor])
        }
        return true
      }

      // ArrowDown
      if (cursorRef.current === -1) return true
      if (cursorRef.current > 0) {
        const nextCursor = Math.min(cursorRef.current - 1, entries.length - 1)
        cursorRef.current = nextCursor
        applyValue(entries[nextCursor])
        return true
      }

      cursorRef.current = -1
      applyValue(draftRef.current)
      return true
    },
    [applyValue],
  )

  const record = useCallback((text: string) => {
    useInputHistoryStore.getState().record(text)
    cursorRef.current = -1
    draftRef.current = ""
  }, [])

  const resetNavigation = useCallback(() => {
    cursorRef.current = -1
  }, [])

  const shortcutHint = useMemo(() => getInputHistoryShortcutHint(), [])

  return useMemo(
    () => ({
      handleKeyDown,
      record,
      resetNavigation,
      shortcutHint,
    }),
    [handleKeyDown, record, resetNavigation, shortcutHint],
  )
}
