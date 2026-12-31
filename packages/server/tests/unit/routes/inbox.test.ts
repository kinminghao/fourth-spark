import { describe, expect, test } from "bun:test"
import { filterRemoteInboxItemsForBucket, sortMergedInboxItems } from "../../../src/routes/inbox"

describe("filterRemoteInboxItemsForBucket", () => {
  const sampleItems: Array<Record<string, unknown>> = [
    { itemKey: "session:s1", itemType: "session", triageStatus: "bookmarked" },
    { itemKey: "pr:r1_pr_669", itemType: "pr", triageStatus: "inbox" },
    { itemKey: "issue:r1_655", itemType: "issue", triageStatus: "inbox" },
    { itemKey: "pr:r1_pr_753", itemType: "pr", triageStatus: "bookmarked" },
    { itemKey: "session:s2", itemType: "session", triageStatus: "archived" },
  ]

  test("filters out unbookmarked items returned by older peers falling back to inbox for bookmarked bucket", () => {
    const filtered = filterRemoteInboxItemsForBucket(sampleItems, "bookmarked")
    expect(filtered.map((item) => item.itemKey)).toEqual(["session:s1", "pr:r1_pr_753"])
  })

  test("preserves remote items unchanged for non-bookmarked buckets", () => {
    expect(filterRemoteInboxItemsForBucket(sampleItems, "inbox")).toEqual(sampleItems)
    expect(filterRemoteInboxItemsForBucket(sampleItems, "running")).toEqual(sampleItems)
    expect(filterRemoteInboxItemsForBucket(sampleItems, "snoozed")).toEqual(sampleItems)
    expect(filterRemoteInboxItemsForBucket(sampleItems, "archived")).toEqual(sampleItems)
  })
})

describe("sortMergedInboxItems", () => {
  test("preserves inbox priority order (needs_input > error > unread > read) across merged peers", () => {
    const items: Array<Record<string, unknown>> = [
      { itemKey: "read-newest", eventType: "completed", readAt: 9999, lastEventAt: 5000 },
      { itemKey: "unread-older", eventType: "completed", readAt: null, lastEventAt: 3000 },
      { itemKey: "error-mid", eventType: "error", readAt: 9999, lastEventAt: 2000 },
      { itemKey: "needs-input-oldest", eventType: "needs_input", readAt: 9999, lastEventAt: 1000 },
      { itemKey: "unread-newer", eventType: "completed", readAt: null, lastEventAt: 4000 },
    ]
    sortMergedInboxItems(items, "inbox")
    expect(items.map((i) => i.itemKey)).toEqual([
      "needs-input-oldest",
      "error-mid",
      "unread-newer",
      "unread-older",
      "read-newest",
    ])
  })

  test("sorts snoozed ascending by snoozedUntil and bookmarked descending by bookmarkedAt", () => {
    const snoozed: Array<Record<string, unknown>> = [
      { itemKey: "later", snoozedUntil: 3000 },
      { itemKey: "sooner", snoozedUntil: 1000 },
    ]
    sortMergedInboxItems(snoozed, "snoozed")
    expect(snoozed.map((i) => i.itemKey)).toEqual(["sooner", "later"])

    const bookmarked: Array<Record<string, unknown>> = [
      { itemKey: "older-fav", bookmarkedAt: 1000, lastEventAt: 9000 },
      { itemKey: "newer-fav", bookmarkedAt: 2000, lastEventAt: 100 },
    ]
    sortMergedInboxItems(bookmarked, "bookmarked")
    expect(bookmarked.map((i) => i.itemKey)).toEqual(["newer-fav", "older-fav"])
  })
})
