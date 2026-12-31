import { describe, expect, test } from "bun:test"
import {
  extractMarkedShellPath,
  isDirInPath,
  mergePathLists,
  resolveProbeShell,
  resolveShellPath,
  SHELL_PATH_MARKER,
} from "../../src/engine/shell-path"

describe("shell-path", () => {
  test("extractMarkedShellPath strips startup noise around markers", () => {
    const noisy = `Welcome to zsh!\nLast login: today\n${SHELL_PATH_MARKER}/opt/homebrew/bin:/usr/local/bin:/usr/bin${SHELL_PATH_MARKER}\nbye\n`
    expect(extractMarkedShellPath(noisy)).toBe("/opt/homebrew/bin:/usr/local/bin:/usr/bin")
    expect(extractMarkedShellPath("no markers here")).toBeNull()
  })

  test("mergePathLists deduplicates in priority order and trims trailing slashes", () => {
    const merged = mergePathLists(["/opt/homebrew/bin/:/usr/local/bin", "/usr/local/bin:/usr/bin", null], ":")
    expect(merged).toBe("/opt/homebrew/bin:/usr/local/bin:/usr/bin")
  })

  test("isDirInPath matches normalized directories", () => {
    expect(isDirInPath("/Users/alice/.local/bin", "/opt/homebrew/bin:/Users/alice/.local/bin/:/usr/bin", ":")).toBe(
      true,
    )
    expect(isDirInPath("/Users/alice/.fourth-spark/bin", "/usr/bin:/bin", ":")).toBe(false)
  })

  test("resolveShellPath merges probed login PATH with fallback dirs on macOS", async () => {
    const resolved = await resolveShellPath({
      platform: "darwin",
      homeDir: "/Users/alice",
      env: { SHELL: "/bin/zsh", PATH: "/usr/bin:/bin" },
      execShell: async () => ({
        stdout: `motd\n${SHELL_PATH_MARKER}/Users/alice/.nvm/versions/node/v22/bin:/opt/homebrew/bin${SHELL_PATH_MARKER}`,
        timedOut: false,
        exitCode: 0,
      }),
    })

    const parts = resolved.split(":")
    expect(parts[0]).toBe("/Users/alice/.nvm/versions/node/v22/bin")
    expect(parts).toContain("/opt/homebrew/bin")
    expect(parts).toContain("/Users/alice/.local/bin")
    expect(parts).toContain("/Users/alice/.bun/bin")
    expect(parts).toContain("/usr/bin")
  })

  test("resolveShellPath falls back cleanly when login shell probe times out", async () => {
    const resolved = await resolveShellPath({
      platform: "darwin",
      homeDir: "/Users/alice",
      env: { SHELL: "/bin/zsh", PATH: "/usr/bin:/bin" },
      execShell: async () => ({
        stdout: `${SHELL_PATH_MARKER}/should/be/ignored${SHELL_PATH_MARKER}`,
        timedOut: true,
        exitCode: null,
      }),
    })

    const parts = resolved.split(":")
    expect(parts).not.toContain("/should/be/ignored")
    expect(parts).toContain("/opt/homebrew/bin")
    expect(parts).toContain("/Users/alice/.local/bin")
  })

  test("P2-3: falls back to POSIX shell when $SHELL is fish, csh, tcsh, or nu", async () => {
    expect(resolveProbeShell("/opt/homebrew/bin/fish", "darwin")).toBe("/bin/zsh")
    expect(resolveProbeShell("/usr/bin/fish", "linux")).toBe("/bin/sh")
    expect(resolveProbeShell("/bin/tcsh", "darwin")).toBe("/bin/zsh")
    expect(resolveProbeShell("/usr/local/bin/nu", "linux")).toBe("/bin/sh")
    expect(resolveProbeShell("/bin/bash", "linux")).toBe("/bin/bash")
    expect(resolveProbeShell("/bin/zsh", "darwin")).toBe("/bin/zsh")

    let invokedShell = ""
    await resolveShellPath({
      platform: "darwin",
      homeDir: "/Users/alice",
      env: { SHELL: "/opt/homebrew/bin/fish", PATH: "/usr/bin:/bin" },
      execShell: async (shell) => {
        invokedShell = shell
        return {
          stdout: `${SHELL_PATH_MARKER}/opt/homebrew/bin:/usr/bin${SHELL_PATH_MARKER}`,
          timedOut: false,
          exitCode: 0,
        }
      },
    })
    expect(invokedShell).toBe("/bin/zsh")
  })
})
