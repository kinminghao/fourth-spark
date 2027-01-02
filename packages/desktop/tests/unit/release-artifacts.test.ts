import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const testDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(testDir, "../../../..")

describe("Vianes desktop release artifact naming", () => {
  test("electron-builder.yml uses Vianes product and installer artifact names while keeping fourth-spark sidecar", () => {
    const config = readFileSync(join(repoRoot, "packages/desktop/electron-builder.yml"), "utf-8")

    expect(config).toContain("productName: Vianes")
    expect(config).toContain(`artifactName: "Vianes-\${version}-darwin-\${arch}.\${ext}"`)
    expect(config).toContain(`artifactName: "Vianes-\${version}-linux-\${arch}.\${ext}"`)
    expect(config).toContain(`artifactName: "Vianes-\${version}-win-\${arch}-setup.\${ext}"`)
    expect(config).toContain("executableName: vianes-desktop")
    expect(config).toContain("StartupWMClass: vianes-desktop")
    expect(config).toContain("packageName: vianes-desktop")
    expect(config).toContain("shortcutName: Vianes")
    expect(config).not.toContain("Fourth-Spark-")
    expect(config).not.toContain("fourth-spark-desktop")

    // Preserve CLI sidecar binary compatibility
    expect(config).toContain('to: "bin/fourth-spark"')
    expect(config).toContain(`to: "bin/fourth-spark-linux-\${arch}"`)
  })

  test(".github/workflows/release.yml uploads and checksums Vianes desktop artifacts while preserving CLI/npm pipeline", () => {
    const workflow = readFileSync(join(repoRoot, ".github/workflows/release.yml"), "utf-8")

    expect(workflow).toContain("dist/desktop/Vianes-*.dmg")
    expect(workflow).toContain("dist/desktop/Vianes-*.AppImage")
    expect(workflow).toContain("dist/desktop/Vianes-*.deb")
    expect(workflow).toContain("dist/desktop/Vianes-*.exe")
    expect(workflow).toContain("Vianes-*.dmg Vianes-*.AppImage Vianes-*.deb Vianes-*.exe")
    expect(workflow).not.toContain("Fourth-Spark-")

    // Preserve CLI & npm publish artifacts
    expect(workflow).toContain("fourth-spark-*.tar.gz fourth-spark-*.zip")
    expect(workflow).toContain("pattern: fourth-spark-*")
  })

  test("scripts/install-desktop-mac.sh expects Vianes.app and Vianes-*.dmg", () => {
    const script = readFileSync(join(repoRoot, "scripts/install-desktop-mac.sh"), "utf-8")

    expect(script).toContain(`APP_PATH="$ROOT/dist/desktop/\${APP_SUBDIR}/Vianes.app"`)
    expect(script).toContain(`DMG_PATH="$ROOT/dist/desktop/Vianes-\${VERSION}-darwin-\${ARCH}.dmg"`)
    expect(script).not.toContain("Fourth-Spark-")
  })
})
