import { create } from "zustand"
import { type AnnotatableBlockType, buildQuotePreview, type ReviewComment } from "../lib/review-comments"

const STORAGE_KEY = "fourth-spark:review-comments:v1"
const MAX_PERSISTED_SESSIONS = 40

export interface AddReviewCommentInput {
  sessionId: string
  messageId: string
  partIndex: number
  blockKey: string
  blockType: AnnotatableBlockType
  blockOrder: number
  sectionHeading?: string
  cellContext?: string
  quoteMarkdown: string
  comment: string
}

interface ReviewCommentState {
  commentsBySession: Record<string, ReviewComment[]>
  activeComposerBlockKey: string | null
  annotationMode: boolean

  addComment: (input: AddReviewCommentInput) => ReviewComment | null
  updateComment: (sessionId: string, commentId: string, comment: string) => void
  deleteComment: (sessionId: string, commentId: string) => void
  markMessageDraftsSent: (sessionId: string, messageId: string) => ReviewComment[]
  toggleResolved: (sessionId: string, commentId: string) => void
  clearMessageDrafts: (sessionId: string, messageId: string) => void
  clearSentComments: (sessionId: string) => void
  setActiveComposer: (blockKey: string | null) => void
  setAnnotationMode: (enabled: boolean) => void
}

function generateId(prefix: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}_${crypto.randomUUID().slice(0, 12)}`
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

function loadPersistedComments(): Record<string, ReviewComment[]> {
  if (typeof window === "undefined") return {}
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
    const result: Record<string, ReviewComment[]> = {}
    for (const [sessionId, list] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue
      const valid = list.filter(
        (item): item is ReviewComment =>
          Boolean(item) &&
          typeof item === "object" &&
          typeof (item as ReviewComment).id === "string" &&
          typeof (item as ReviewComment).messageId === "string" &&
          typeof (item as ReviewComment).blockKey === "string" &&
          typeof (item as ReviewComment).comment === "string",
      )
      if (valid.length > 0) {
        result[sessionId] = valid
      }
    }
    return result
  } catch {
    return {}
  }
}

function persistComments(commentsBySession: Record<string, ReviewComment[]>): void {
  if (typeof window === "undefined") return
  try {
    const entries = Object.entries(commentsBySession).filter(([, list]) => list.length > 0)
    if (entries.length === 0) {
      window.localStorage.removeItem(STORAGE_KEY)
      return
    }
    // Keep the most recently updated sessions bounded
    const sorted = entries.sort((a, b) => {
      const maxA = Math.max(...a[1].map((c) => c.updatedAt))
      const maxB = Math.max(...b[1].map((c) => c.updatedAt))
      return maxB - maxA
    })
    const trimmed = Object.fromEntries(sorted.slice(0, MAX_PERSISTED_SESSIONS))
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(trimmed))
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

export const EMPTY_REVIEW_COMMENTS: readonly ReviewComment[] = []

export const useReviewCommentStore = create<ReviewCommentState>((set, get) => ({
  commentsBySession: loadPersistedComments(),
  activeComposerBlockKey: null,
  annotationMode: false,

  addComment: (input) => {
    const text = input.comment.trim()
    if (!text) return null

    const now = Date.now()
    const created: ReviewComment = {
      id: generateId("rc"),
      sessionId: input.sessionId,
      messageId: input.messageId,
      partIndex: input.partIndex,
      blockKey: input.blockKey,
      blockType: input.blockType,
      blockOrder: input.blockOrder,
      sectionHeading: input.sectionHeading,
      cellContext: input.cellContext,
      quoteMarkdown: input.quoteMarkdown,
      quotePreview: buildQuotePreview(input.quoteMarkdown),
      comment: text,
      status: "draft",
      createdAt: now,
      updatedAt: now,
    }

    set((state) => {
      const existing = state.commentsBySession[input.sessionId] ?? []
      const nextMap = {
        ...state.commentsBySession,
        [input.sessionId]: [...existing, created],
      }
      persistComments(nextMap)
      return {
        commentsBySession: nextMap,
        activeComposerBlockKey: null,
      }
    })

    return created
  },

  updateComment: (sessionId, commentId, comment) => {
    const text = comment.trim()
    if (!text) return
    set((state) => {
      const existing = state.commentsBySession[sessionId]
      if (!existing) return state
      const now = Date.now()
      const nextList = existing.map((item) =>
        item.id === commentId ? { ...item, comment: text, updatedAt: now } : item,
      )
      const nextMap = { ...state.commentsBySession, [sessionId]: nextList }
      persistComments(nextMap)
      return { commentsBySession: nextMap }
    })
  },

  deleteComment: (sessionId, commentId) => {
    set((state) => {
      const existing = state.commentsBySession[sessionId]
      if (!existing) return state
      const nextList = existing.filter((item) => item.id !== commentId)
      const nextMap = { ...state.commentsBySession }
      if (nextList.length === 0) {
        delete nextMap[sessionId]
      } else {
        nextMap[sessionId] = nextList
      }
      persistComments(nextMap)
      return { commentsBySession: nextMap }
    })
  },

  markMessageDraftsSent: (sessionId, messageId) => {
    const current = get().commentsBySession[sessionId] ?? []
    const drafts = current.filter((item) => item.messageId === messageId && item.status === "draft")
    if (drafts.length === 0) return []

    const sentAt = Date.now()
    const batchId = generateId("batch")
    const updatedDrafts: ReviewComment[] = []

    set((state) => {
      const existing = state.commentsBySession[sessionId] ?? []
      const nextList = existing.map((item) => {
        if (item.messageId === messageId && item.status === "draft") {
          const sentItem: ReviewComment = {
            ...item,
            status: "sent",
            resolved: false,
            batchId,
            sentAt,
            updatedAt: sentAt,
          }
          updatedDrafts.push(sentItem)
          return sentItem
        }
        return item
      })
      const nextMap = { ...state.commentsBySession, [sessionId]: nextList }
      persistComments(nextMap)
      return {
        commentsBySession: nextMap,
        activeComposerBlockKey: null,
      }
    })

    return updatedDrafts
  },

  toggleResolved: (sessionId, commentId) => {
    set((state) => {
      const existing = state.commentsBySession[sessionId]
      if (!existing) return state
      const now = Date.now()
      const nextList = existing.map((item) =>
        item.id === commentId ? { ...item, resolved: !item.resolved, updatedAt: now } : item,
      )
      const nextMap = { ...state.commentsBySession, [sessionId]: nextList }
      persistComments(nextMap)
      return { commentsBySession: nextMap }
    })
  },

  clearMessageDrafts: (sessionId, messageId) => {
    set((state) => {
      const existing = state.commentsBySession[sessionId]
      if (!existing) return state
      const nextList = existing.filter((item) => !(item.messageId === messageId && item.status === "draft"))
      const nextMap = { ...state.commentsBySession }
      if (nextList.length === 0) {
        delete nextMap[sessionId]
      } else {
        nextMap[sessionId] = nextList
      }
      persistComments(nextMap)
      return {
        commentsBySession: nextMap,
        activeComposerBlockKey: null,
      }
    })
  },

  clearSentComments: (sessionId) => {
    set((state) => {
      const existing = state.commentsBySession[sessionId]
      if (!existing) return state
      const nextList = existing.filter((item) => item.status !== "sent")
      const nextMap = { ...state.commentsBySession }
      if (nextList.length === 0) {
        delete nextMap[sessionId]
      } else {
        nextMap[sessionId] = nextList
      }
      persistComments(nextMap)
      return { commentsBySession: nextMap }
    })
  },

  setActiveComposer: (blockKey) => set({ activeComposerBlockKey: blockKey }),

  setAnnotationMode: (enabled) => set({ annotationMode: enabled }),
}))
