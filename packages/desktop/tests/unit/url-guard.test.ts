import { describe, expect, test } from "bun:test"
import {
  assertTrustedBootOrigin,
  isAllowedNavigationTarget,
  isSafeExternalUrl,
  isSameOrigin,
  isTrustedBootOrigin,
  normalizeRemoteServerUrl,
} from "../../src/engine/url-guard"

describe("url-guard", () => {
  test("isSafeExternalUrl allows only http/https with hostname and blocks dangerous schemes", () => {
    expect(isSafeExternalUrl("https://github.com/kinminghao/fourth-spark")).toBe(true)
    expect(isSafeExternalUrl("http://127.0.0.1:3000/inbox")).toBe(true)

    expect(isSafeExternalUrl("file:///etc/passwd")).toBe(false)
    expect(isSafeExternalUrl("javascript:alert(1)")).toBe(false)
    expect(isSafeExternalUrl("data:text/html,<script>alert(1)</script>")).toBe(false)
    expect(isSafeExternalUrl("smb://10.0.0.1/share")).toBe(false)
    expect(isSafeExternalUrl("ssh://root@example.com")).toBe(false)
    expect(isSafeExternalUrl("ms-msdt:/id PCWDiagnostic")).toBe(false)
    expect(isSafeExternalUrl("")).toBe(false)
    expect(isSafeExternalUrl("not a url")).toBe(false)
  })

  test("normalizeRemoteServerUrl validates and strips trailing slashes", () => {
    expect(normalizeRemoteServerUrl("  https://spark.example.com///  ")).toBe("https://spark.example.com")
    expect(normalizeRemoteServerUrl("http://100.64.0.2:3000/app/")).toBe("http://100.64.0.2:3000/app")
    expect(() => normalizeRemoteServerUrl("file:///tmp/test")).toThrow()
    expect(() => normalizeRemoteServerUrl("ws://localhost:3000")).toThrow()
    expect(() => normalizeRemoteServerUrl("")).toThrow()
  })

  test("isSameOrigin compares HTTP(S) origins strictly", () => {
    expect(isSameOrigin("http://127.0.0.1:3000/inbox", "http://127.0.0.1:3000/run")).toBe(true)
    expect(isSameOrigin("http://127.0.0.1:3000", "http://127.0.0.1:3001")).toBe(false)
    expect(isSameOrigin("http://127.0.0.1:3000", "https://127.0.0.1:3000")).toBe(false)
    expect(isSameOrigin("file:///a.html", "file:///a.html")).toBe(false)
  })

  test("trusted boot origin validation blocks remote origins and non-boot files", () => {
    const bootUrl = "file:///Applications/Fourth%20Spark.app/Contents/Resources/app.asar/dist/boot.html"

    expect(isTrustedBootOrigin(bootUrl, bootUrl)).toBe(true)
    expect(isTrustedBootOrigin(`${bootUrl}?view=remote#top`, bootUrl)).toBe(true)

    expect(isTrustedBootOrigin("http://127.0.0.1:3000/", bootUrl)).toBe(false)
    expect(isTrustedBootOrigin("https://evil.example.com/boot.html", bootUrl)).toBe(false)
    expect(isTrustedBootOrigin("file:///tmp/boot.html", bootUrl)).toBe(false)
    expect(isTrustedBootOrigin(null, bootUrl)).toBe(false)
    expect(isTrustedBootOrigin(undefined, bootUrl)).toBe(false)

    expect(() => assertTrustedBootOrigin(`${bootUrl}?view=remote`, bootUrl)).not.toThrow()
    expect(() => assertTrustedBootOrigin("https://remote.example.com/", bootUrl)).toThrow(/Untrusted IPC origin/)
  })

  test("isAllowedNavigationTarget allows boot.html and active engine origin only", () => {
    const bootUrl = "file:///app/dist/boot.html"
    const ctx = { activeEngineUrl: "http://127.0.0.1:3000", trustedBootFileUrl: bootUrl }

    expect(isAllowedNavigationTarget(`${bootUrl}?view=remote`, ctx)).toBe(true)
    expect(isAllowedNavigationTarget("http://127.0.0.1:3000/settings", ctx)).toBe(true)
    expect(isAllowedNavigationTarget("https://github.com/kinminghao/fourth-spark", ctx)).toBe(false)
    expect(isAllowedNavigationTarget("file:///etc/hosts", ctx)).toBe(false)
  })
})
