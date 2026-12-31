import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { formatUpgradeCompleteMessage } from "../../../src/cli/upgrade"

describe("cli upgrade post-replace migration contract", () => {
  test("instructs the user to restart the server to apply database migrations", () => {
    expect(formatUpgradeCompleteMessage("0.21.0")).toBe(
      "Upgraded to 0.21.0. Restart the server to apply database migrations.",
    )
  })

  test("upgrade.ts does not invoke runMigrations in the old process (avoids stale $bunfs manifest)", () => {
    const upgradeSource = readFileSync(resolve(import.meta.dir, "../../../src/cli/upgrade.ts"), "utf-8")
    expect(upgradeSource).not.toContain("runMigrations")
    expect(upgradeSource).not.toContain("../db/migrate")
  })
})
