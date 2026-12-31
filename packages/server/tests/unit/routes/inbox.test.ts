import { describe, expect, test } from "bun:test"
import { filterRemoteInboxItemsForBucket } from "../../../src/routes/inbox"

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
