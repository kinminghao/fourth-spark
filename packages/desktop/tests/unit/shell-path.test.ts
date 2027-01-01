import { describe, expect, test } from "bun:test"
import {
  buildShellEnvProbeCommand,
  extractMarkedShellEnv,
  extractMarkedShellPath,
  isDirInPath,
  mergePathLists,
  resolveProbeShell,
  resolveShellEnv,
  resolveShellPath,
  SHELL_ENV_MARKER,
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

  test("extractMarkedShellEnv extracts whitelisted proxy/TLS/locale vars and drops non-whitelisted keys", () => {
    const output = [
      "Welcome to zsh",
      `${SHELL_ENV_MARKER}HTTP_PROXY=http://127.0.0.1:7890`,
      "HTTPS_PROXY=http://127.0.0.1:7890",
      "NO_PROXY=localhost,127.0.0.1",
      "NODE_EXTRA_CA_CERTS=/etc/ssl/corp-ca.pem",
      "SSL_CERT_FILE=/etc/ssl/cert.pem",
      "LANG=en_US.UTF-8",
      "FOURTH_SPARK_AGY_BIN=/Users/alice/.local/bin/agy",
      "ALL_PROXY=",
      `SECRET_API_KEY=should-not-leak${SHELL_ENV_MARKER}`,
    ].join("\n")

    const env = extractMarkedShellEnv(output)
    expect(env).toEqual({
      HTTP_PROXY: "http://127.0.0.1:7890",
      HTTPS_PROXY: "http://127.0.0.1:7890",
      NO_PROXY: "localhost,127.0.0.1",
      NODE_EXTRA_CA_CERTS: "/etc/ssl/corp-ca.pem",
      SSL_CERT_FILE: "/etc/ssl/cert.pem",
      LANG: "en_US.UTF-8",
      FOURTH_SPARK_AGY_BIN: "/Users/alice/.local/bin/agy",
    })
    expect(env).not.toHaveProperty("SECRET_API_KEY")
    expect(env).not.toHaveProperty("ALL_PROXY")
    expect(extractMarkedShellEnv("no markers")).toEqual({})
  })

  test("resolveShellEnv probes PATH and whitelisted env in a single -ilc call without overwriting explicit env", async () => {
    let calls = 0
    let probedArgs: string[] = []
    const resolved = await resolveShellEnv({
      platform: "darwin",
      homeDir: "/Users/alice",
      env: {
        SHELL: "/bin/zsh",
        PATH: "/usr/bin:/bin",
        HTTPS_PROXY: "http://explicit-proxy:8080",
      },
      execShell: async (_shell, args) => {
        calls++
        probedArgs = args
        return {
          stdout: [
            "motd",
            `${SHELL_PATH_MARKER}/opt/homebrew/bin:/Users/alice/.local/bin${SHELL_PATH_MARKER}`,
            `${SHELL_ENV_MARKER}HTTPS_PROXY=http://shell-proxy:7890`,
            "HTTP_PROXY=http://shell-proxy:7890",
            "NO_PROXY=localhost,127.0.0.1",
            "NODE_EXTRA_CA_CERTS=/Users/alice/corp.pem",
            "LANG=en_US.UTF-8",
            `UNRELATED_SECRET=nope${SHELL_ENV_MARKER}`,
          ].join("\n"),
          timedOut: false,
          exitCode: 0,
        }
      },
    })

    expect(calls).toBe(1)
    expect(probedArgs[0]).toBe("-ilc")
    expect(probedArgs[1]).toBe(buildShellEnvProbeCommand())
    expect(resolved.path.split(":")).toContain("/opt/homebrew/bin")
    expect(resolved.env).toEqual({
      HTTPS_PROXY: "http://explicit-proxy:8080",
      HTTP_PROXY: "http://shell-proxy:7890",
      NO_PROXY: "localhost,127.0.0.1",
      NODE_EXTRA_CA_CERTS: "/Users/alice/corp.pem",
      LANG: "en_US.UTF-8",
    })
  })

  test("resolveShellEnv falls back cleanly on timeout while preserving explicit env", async () => {
    const resolved = await resolveShellEnv({
      platform: "darwin",
      homeDir: "/Users/alice",
      env: {
        SHELL: "/bin/zsh",
        PATH: "/usr/bin:/bin",
        NO_PROXY: "127.0.0.1",
      },
      execShell: async () => ({
        stdout: `${SHELL_PATH_MARKER}/ignored${SHELL_PATH_MARKER}${SHELL_ENV_MARKER}HTTPS_PROXY=http://ignored:7890${SHELL_ENV_MARKER}`,
        timedOut: true,
        exitCode: null,
      }),
    })

    expect(resolved.path.split(":")).not.toContain("/ignored")
    expect(resolved.env).toEqual({ NO_PROXY: "127.0.0.1" })
  })
})
