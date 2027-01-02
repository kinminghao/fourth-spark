import { afterEach, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  DEFAULT_OUTPUT_FILE,
  generateEmbeddedAssets,
  renderEmptyStub,
  resetEmbeddedAssets,
} from "../../../../../scripts/generate-embedded-assets"

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function setupFixtureRoot(): {
  root: string
  webDistDir: string
  drizzleDir: string
  outputFile: string
} {
  const root = makeTempDir("fs-gen-assets-")
  const webDistDir = join(root, "packages/web/dist")
  const drizzleDir = join(root, "packages/server/drizzle")
  const outputFile = join(root, "packages/server/src/generated/embedded-assets.ts")

  mkdirSync(join(webDistDir, "assets"), { recursive: true })
  mkdirSync(join(webDistDir, "fonts"), { recursive: true })
  mkdirSync(join(drizzleDir, "meta"), { recursive: true })

  writeFileSync(join(webDistDir, "index.html"), "<!doctype html><html></html>")
  writeFileSync(join(webDistDir, "favicon.ico"), Buffer.from([0, 0, 1, 0]))
  writeFileSync(join(webDistDir, "manifest.json"), '{"name":"fs"}')
  writeFileSync(join(webDistDir, "assets", "app-abc.js"), "console.log(1)")
  writeFileSync(join(webDistDir, "assets", "style-xyz.css"), "body{}")
  writeFileSync(join(webDistDir, "assets", "logo.svg"), "<svg></svg>")
  writeFileSync(join(webDistDir, "fonts", "inter.woff2"), Buffer.from([0x77, 0x4f, 0x46, 0x32]))
  // OS junk should be ignored
  writeFileSync(join(webDistDir, ".DS_Store"), "junk")

  writeFileSync(
    join(drizzleDir, "meta", "_journal.json"),
    JSON.stringify({
      version: "7",
      dialect: "postgresql",
      entries: [
        { idx: 0, tag: "0000_init" },
        { idx: 1, tag: "0001_users" },
      ],
    }),
  )
  // Snapshots and unregistered stray SQL files must be excluded from generated output
  writeFileSync(join(drizzleDir, "meta", "0000_snapshot.json"), '{"huge":"snapshot0"}')
  writeFileSync(join(drizzleDir, "meta", "0001_snapshot.json"), '{"huge":"snapshot1"}')
  writeFileSync(join(drizzleDir, "0000_init.sql"), "CREATE TABLE t0 (id text);")
  writeFileSync(join(drizzleDir, "0001_users.sql"), "CREATE TABLE t1 (id text);")
  writeFileSync(join(drizzleDir, "9999_unregistered_scratch.sql"), "SELECT 'should not be embedded';")

  return { root, webDistDir, drizzleDir, outputFile }
}

describe("generate-embedded-assets script", () => {
  test("generates deterministic static file imports excluding snapshots and OS junk", () => {
    const fixture = setupFixtureRoot()

    const first = generateEmbeddedAssets({
      webDistDir: fixture.webDistDir,
      drizzleDir: fixture.drizzleDir,
      outputFile: fixture.outputFile,
    })
    const firstContent = readFileSync(fixture.outputFile, "utf-8")

    const second = generateEmbeddedAssets({
      webDistDir: fixture.webDistDir,
      drizzleDir: fixture.drizzleDir,
      outputFile: fixture.outputFile,
    })
    const secondContent = readFileSync(fixture.outputFile, "utf-8")

    expect(first.webAssetCount).toBe(7)
    expect(first.migrationCount).toBe(2)
    expect(second).toEqual(first)
    expect(secondContent).toBe(firstContent)

    expect(firstContent).toContain('with { type: "file" }')
    expect(firstContent).toContain("export const HAS_EMBEDDED_WEB: boolean = true")
    expect(firstContent).toContain('"/index.html":')
    expect(firstContent).toContain('"/assets/app-abc.js":')
    expect(firstContent).toContain('"/fonts/inter.woff2":')
    expect(firstContent).toContain('"0000_init":')
    expect(firstContent).toContain('"0001_users":')
    expect(firstContent).toContain('../../drizzle/meta/_journal.json" with { type: "file" }')

    // Must exclude snapshots, unregistered SQL files, and .DS_Store
    expect(firstContent).not.toContain("_snapshot.json")
    expect(firstContent).not.toContain("9999_unregistered_scratch")
    expect(firstContent).not.toContain(".DS_Store")
  })

  test("resetEmbeddedAssets restores the exact canonical empty stub", () => {
    const fixture = setupFixtureRoot()
    generateEmbeddedAssets({
      webDistDir: fixture.webDistDir,
      drizzleDir: fixture.drizzleDir,
      outputFile: fixture.outputFile,
    })

    resetEmbeddedAssets(fixture.outputFile)
    const afterReset = readFileSync(fixture.outputFile, "utf-8")
    expect(afterReset).toBe(renderEmptyStub())
    expect(afterReset).toBe(readFileSync(DEFAULT_OUTPUT_FILE, "utf-8"))
  })

  test("throws when web/dist is missing index.html or a journal SQL file is missing", () => {
    const fixture = setupFixtureRoot()
    rmSync(join(fixture.webDistDir, "index.html"))
    expect(() =>
      generateEmbeddedAssets({
        webDistDir: fixture.webDistDir,
        drizzleDir: fixture.drizzleDir,
        outputFile: fixture.outputFile,
      }),
    ).toThrow(/missing index\.html/i)

    const fixture2 = setupFixtureRoot()
    rmSync(join(fixture2.drizzleDir, "0001_users.sql"))
    expect(() =>
      generateEmbeddedAssets({
        webDistDir: fixture2.webDistDir,
        drizzleDir: fixture2.drizzleDir,
        outputFile: fixture2.outputFile,
      }),
    ).toThrow(/0001_users/)
  })

  test("supports CLI generate and --reset flags", () => {
    const fixture = setupFixtureRoot()
    const scriptPath = resolve(import.meta.dir, "../../../../../scripts/generate-embedded-assets.ts")

    execFileSync(
      process.execPath,
      [
        "run",
        scriptPath,
        "--web-dist",
        fixture.webDistDir,
        "--drizzle-dir",
        fixture.drizzleDir,
        "--output",
        fixture.outputFile,
      ],
      { stdio: "pipe" },
    )
    expect(readFileSync(fixture.outputFile, "utf-8")).toContain("HAS_EMBEDDED_WEB: boolean = true")

    execFileSync(process.execPath, ["run", scriptPath, "--reset", "--output", fixture.outputFile], {
      stdio: "pipe",
    })
    expect(readFileSync(fixture.outputFile, "utf-8")).toBe(renderEmptyStub())
  })

  test("embeds all Vianes web public assets (woff2 fonts, OFL licenses, icons, site.webmanifest)", () => {
    const fixture = setupFixtureRoot()
    rmSync(join(fixture.webDistDir, "fonts", "inter.woff2"), { force: true })
    mkdirSync(join(fixture.webDistDir, "fonts", "licenses"), { recursive: true })
    writeFileSync(join(fixture.webDistDir, "favicon.svg"), "<svg></svg>")
    writeFileSync(join(fixture.webDistDir, "favicon-16.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    writeFileSync(join(fixture.webDistDir, "apple-touch-icon.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    writeFileSync(join(fixture.webDistDir, "vianes-any-192.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    writeFileSync(join(fixture.webDistDir, "vianes-maskable-512.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    writeFileSync(join(fixture.webDistDir, "site.webmanifest"), '{"name":"Vianes"}')
    writeFileSync(join(fixture.webDistDir, "fonts", "Geist.woff2"), Buffer.from("wOF2"))
    writeFileSync(join(fixture.webDistDir, "fonts", "GeistMono.woff2"), Buffer.from("wOF2"))
    writeFileSync(join(fixture.webDistDir, "fonts", "Inter.woff2"), Buffer.from("wOF2"))
    writeFileSync(join(fixture.webDistDir, "fonts", "licenses", "Geist-OFL.txt"), "OFL")

    generateEmbeddedAssets({
      webDistDir: fixture.webDistDir,
      drizzleDir: fixture.drizzleDir,
      outputFile: fixture.outputFile,
    })
    const content = readFileSync(fixture.outputFile, "utf-8")

    for (const expectedRoute of [
      "/favicon.svg",
      "/favicon.ico",
      "/favicon-16.png",
      "/apple-touch-icon.png",
      "/vianes-any-192.png",
      "/vianes-maskable-512.png",
      "/site.webmanifest",
      "/fonts/Geist.woff2",
      "/fonts/GeistMono.woff2",
      "/fonts/Inter.woff2",
      "/fonts/licenses/Geist-OFL.txt",
    ]) {
      expect(content).toContain(`${JSON.stringify(expectedRoute)}:`)
    }
  })
})
