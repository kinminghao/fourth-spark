import { beforeEach, describe, expect, test } from "bun:test"
import { useReviewCommentStore } from "../../src/stores/review-comment-store"

describe("review-comment-store", () => {
  beforeEach(() => {
    window.localStorage.clear()
    useReviewCommentStore.setState({
      commentsBySession: {},
      activeComposerBlockKey: null,
      annotationMode: false,
    })
  })

  test("adds, updates, deletes comments and persists to localStorage", () => {
    const store = useReviewCommentStore.getState()
    const created = store.addComment({
      sessionId: "ses-1",
      messageId: "msg-1",
      partIndex: 0,
      blockKey: "msg-1:p0:p:0-10",
      blockType: "p",
      blockOrder: 0,
      sectionHeading: "背景",
      quoteMarkdown: "第一段原文",
      comment: "这里不够准确",
    })
    expect(created).not.toBeNull()
    if (!created) throw new Error("expected created comment")
    expect(created.status).toBe("draft")
    expect(useReviewCommentStore.getState().commentsBySession["ses-1"]).toHaveLength(1)

    const raw = window.localStorage.getItem("fourth-spark:review-comments:v1")
    expect(raw).toContain("这里不够准确")

    store.updateComment("ses-1", created.id, "改为更精确的描述")
    expect(useReviewCommentStore.getState().commentsBySession["ses-1"][0].comment).toBe("改为更精确的描述")

    store.deleteComment("ses-1", created.id)
    expect(useReviewCommentStore.getState().commentsBySession["ses-1"]).toBeUndefined()
  })

  test("markMessageDraftsSent only marks drafts for the target messageId and leaves other messages untouched", () => {
    const store = useReviewCommentStore.getState()
    store.addComment({
      sessionId: "ses-1",
      messageId: "msg-old",
      partIndex: 0,
      blockKey: "msg-old:p0:p:0-5",
      blockType: "p",
      blockOrder: 0,
      quoteMarkdown: "旧消息段落",
      comment: "旧批注",
    })
    const latest = store.addComment({
      sessionId: "ses-1",
      messageId: "msg-new",
      partIndex: 0,
      blockKey: "msg-new:p0:p:0-5",
      blockType: "p",
      blockOrder: 0,
      quoteMarkdown: "新消息段落",
      comment: "新批注",
    })
    if (!latest) throw new Error("expected latest comment")

    const sent = store.markMessageDraftsSent("ses-1", "msg-new")
    expect(sent).toHaveLength(1)
    expect(sent[0].id).toBe(latest.id)
    expect(sent[0].status).toBe("sent")
    expect(sent[0].sentAt).toBeGreaterThan(0)

    const list = useReviewCommentStore.getState().commentsBySession["ses-1"]
    const oldItem = list.find((item) => item.messageId === "msg-old")
    const newItem = list.find((item) => item.messageId === "msg-new")
    expect(oldItem?.status).toBe("draft")
    expect(newItem?.status).toBe("sent")

    store.toggleResolved("ses-1", latest.id)
    expect(useReviewCommentStore.getState().commentsBySession["ses-1"].find((i) => i.id === latest.id)?.resolved).toBe(
      true,
    )

    store.clearSentComments("ses-1")
    expect(useReviewCommentStore.getState().commentsBySession["ses-1"].map((i) => i.messageId)).toEqual(["msg-old"])
  })
})
