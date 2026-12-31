import { describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { assertNoInlinedBuildPaths, verifyBundleFiles } from "../../scripts/bundle-guard.mjs"

const testDir = dirname(fileURLToPath(import.meta.url))
const desktopDir = resolve(testDir, "../..")

describe("bundle-guard", () => {
  test("rejects Bun-inlined __dirname/__filename declarations and POSIX/Windows build paths", () => {
    expect(() =>
      assertNoInlinedBuildPaths('var __dirname = "/Users/runner/work/packages/desktop/src/main";', "main.cjs"),
    ).toThrow(/inlined var __dirname/)

    expect(() => assertNoInlinedBuildPaths('const __dirname = "C:\\\\a\\\\b";', "main.cjs")).toThrow(
      /inlined const __dirname/,
    )

    expect(() => assertNoInlinedBuildPaths('let __dirname = "/tmp/x";', "main.cjs")).toThrow(/inlined let __dirname/)

    expect(() => assertNoInlinedBuildPaths('var __filename = "/tmp/index.ts";', "main.cjs")).toThrow(
      /inlined var __filename/,
    )

    // POSIX absolute path leak
    expect(() =>
      assertNoInlinedBuildPaths('const p = "/Users/runner/work/fourth-spark/packages/desktop/dist";', "main.cjs", [
        "/Users/runner/work/fourth-spark/packages/desktop",
      ]),
    ).toThrow(/Build-machine absolute path/)

    // Windows backslash & JSON-escaped backslash path leaks
    expect(() =>
      assertNoInlinedBuildPaths('const p = "D:\\a\\fourth-spark\\packages\\desktop\\dist";', "main.cjs", [
        "D:/a/fourth-spark/packages/desktop",
      ]),
    ).toThrow(/Build-machine absolute path/)

    expect(() =>
      assertNoInlinedBuildPaths('const p = "D:\\\\a\\\\fourth-spark\\\\packages\\\\desktop\\\\dist";', "main.cjs", [
        "D:/a/fourth-spark/packages/desktop",
      ]),
    ).toThrow(/Build-machine absolute path/)

    // Clean runtime code using app.getAppPath() passes
    expect(() =>
      assertNoInlinedBuildPaths(
        'const appRoot = app.getAppPath(); const distDir = join(appRoot, "dist");',
        "main.cjs",
        ["/Users/runner/work/fourth-spark/packages/desktop"],
      ),
    ).not.toThrow()
  })

  test("real scripts/bundle.ts output contains zero __dirname declarations or build-machine paths", () => {
    execFileSync(process.execPath, ["run", join(desktopDir, "scripts", "bundle.ts")], {
      cwd: desktopDir,
      stdio: "pipe",
    })

    const distDir = join(desktopDir, "dist")
    expect(() => verifyBundleFiles(distDir, [desktopDir])).not.toThrow()

    for (const file of ["main.cjs", "preload.cjs"]) {
      const content = readFileSync(join(distDir, file), "utf-8")
      expect(content).not.toContain("__dirname")
      expect(content).not.toContain("__filename")
      expect(content).not.toContain(desktopDir)
    }
  })
})
