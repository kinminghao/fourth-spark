import { afterEach, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { findDockerCompose, resolveAssetsDir } from "../../../src/cli/paths"

const REPO_ROOT = resolve(import.meta.dir, "../../../../..")

const PLATFORM_PACKAGE_MAP: Record<string, { pkg: string; bin: string }> = {
  "darwin-arm64": { pkg: "fourth-spark-darwin-arm64", bin: "fourth-spark" },
  "darwin-x64": { pkg: "fourth-spark-darwin-x64", bin: "fourth-spark" },
  "linux-x64": { pkg: "fourth-spark-linux-x64", bin: "fourth-spark" },
  "linux-arm64": { pkg: "fourth-spark-linux-arm64", bin: "fourth-spark" },
  "win32-x64": { pkg: "fourth-spark-windows-x64", bin: "fourth-spark.exe" },
}

describe("npm distribution without postinstall", () => {
  const tempDirs: string[] = []
  const origAssetsDir = process.env.FOURTH_SPARK_ASSETS_DIR

  afterEach(() => {
    if (origAssetsDir === undefined) delete process.env.FOURTH_SPARK_ASSETS_DIR
    else process.env.FOURTH_SPARK_ASSETS_DIR = origAssetsDir
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  test("npm/package.json has zero install scripts and declares all 5 platform optionalDependencies", () => {
    const pkgJson = JSON.parse(readFileSync(join(REPO_ROOT, "npm/package.json"), "utf-8")) as {
      scripts?: Record<string, string>
      files?: string[]
      optionalDependencies?: Record<string, string>
    }

    expect(pkgJson.scripts?.postinstall).toBeUndefined()
    expect(pkgJson.scripts?.install).toBeUndefined()
    expect(pkgJson.files ?? []).not.toContain("postinstall.js")
    expect(existsSync(join(REPO_ROOT, "npm/postinstall.js"))).toBe(false)

    expect(pkgJson.optionalDependencies).toEqual({
      "fourth-spark-darwin-arm64": "0.0.0",
      "fourth-spark-darwin-x64": "0.0.0",
      "fourth-spark-linux-x64": "0.0.0",
      "fourth-spark-linux-arm64": "0.0.0",
      "fourth-spark-windows-x64": "0.0.0",
    })
  })

  test("npm/cli.js resolves binary from platform optionalDependency and injects FOURTH_SPARK_ASSETS_DIR", () => {
    const key = `${process.platform}-${process.arch}`
    const target = PLATFORM_PACKAGE_MAP[key]
    if (!target) return

    const sandbox = mkdtempSync(join(tmpdir(), "fs-npm-cli-"))
    tempDirs.push(sandbox)

    const mainPkgDir = join(sandbox, "node_modules/fourth-spark")
    const mainBinDir = join(mainPkgDir, "bin")
    const platBinDir = join(sandbox, "node_modules", target.pkg, "bin")
    mkdirSync(mainBinDir, { recursive: true })
    mkdirSync(platBinDir, { recursive: true })

    copyFileSync(join(REPO_ROOT, "npm/cli.js"), join(mainBinDir, "cli.js"))
    writeFileSync(join(mainPkgDir, "package.json"), JSON.stringify({ name: "fourth-spark", version: "1.2.3" }))
    writeFileSync(
      join(sandbox, "node_modules", target.pkg, "package.json"),
      JSON.stringify({ name: target.pkg, version: "1.2.3" }),
    )

    const fakeBin = join(platBinDir, target.bin)
    writeFileSync(fakeBin, '#!/bin/sh\nprintf "ARGS=%s|ASSETS=%s" "$*" "$FOURTH_SPARK_ASSETS_DIR"\n')
    chmodSync(fakeBin, 0o755)

    const out = execFileSync(process.execPath, [join(mainBinDir, "cli.js"), "status", "--json"], {
      encoding: "utf-8",
      env: { ...process.env, FOURTH_SPARK_ASSETS_DIR: "" },
    })

    expect(out).toBe(`ARGS=status --json|ASSETS=${realpathSync(mainPkgDir)}`)
  })

  test("npm/cli.js prints actionable error when platform optionalDependency is missing", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "fs-npm-cli-missing-"))
    tempDirs.push(sandbox)

    const mainPkgDir = join(sandbox, "node_modules/fourth-spark")
    const mainBinDir = join(mainPkgDir, "bin")
    mkdirSync(mainBinDir, { recursive: true })
    copyFileSync(join(REPO_ROOT, "npm/cli.js"), join(mainBinDir, "cli.js"))
    writeFileSync(join(mainPkgDir, "package.json"), JSON.stringify({ name: "fourth-spark", version: "1.2.3" }))

    let stderr = ""
    let exitCode = 0
    try {
      execFileSync(process.execPath, [join(mainBinDir, "cli.js"), "--version"], {
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"],
      })
    } catch (err: unknown) {
      const e = err as { status?: number; stderr?: string }
      exitCode = e.status ?? 1
      stderr = String(e.stderr ?? "")
    }

    expect(exitCode).toBe(1)
    expect(stderr).toContain("--include=optional")
  })

  test("resolveAssetsDir and findDockerCompose honor FOURTH_SPARK_ASSETS_DIR", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "fs-assets-dir-"))
    tempDirs.push(sandbox)
    writeFileSync(join(sandbox, "docker-compose.yml"), "services: {}\n")

    process.env.FOURTH_SPARK_ASSETS_DIR = sandbox
    expect(resolveAssetsDir()).toBe(resolve(sandbox))
    expect(findDockerCompose()).toBe(resolve(sandbox, "docker-compose.yml"))
  })

  test("scripts/assemble-npm-platforms.sh packages platform binaries with os/cpu constraints and zero scripts", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "fs-assemble-plat-"))
    tempDirs.push(sandbox)

    const staging = join(sandbox, "stage")
    const artifacts = join(sandbox, "artifacts")
    const outDir = join(sandbox, "out")
    mkdirSync(staging, { recursive: true })
    mkdirSync(artifacts, { recursive: true })

    writeFileSync(join(staging, "fourth-spark"), "#!/bin/sh\necho ok\n")
    chmodSync(join(staging, "fourth-spark"), 0o755)
    execFileSync("tar", ["czf", join(artifacts, "fourth-spark-darwin-arm64.tar.gz"), "-C", staging, "./fourth-spark"])

    execFileSync("bash", [
      join(REPO_ROOT, "scripts/assemble-npm-platforms.sh"),
      artifacts,
      outDir,
      "0.20.0",
      "--allow-partial",
    ])

    const pkgDir = join(outDir, "fourth-spark-darwin-arm64")
    const pkgJson = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf-8")) as {
      name: string
      version: string
      os: string[]
      cpu: string[]
      files: string[]
      scripts?: Record<string, string>
    }
    expect(pkgJson.name).toBe("fourth-spark-darwin-arm64")
    expect(pkgJson.version).toBe("0.20.0")
    expect(pkgJson.os).toEqual(["darwin"])
    expect(pkgJson.cpu).toEqual(["arm64"])
    expect(pkgJson.files).toEqual(["bin/"])
    expect(pkgJson.scripts).toBeUndefined()
    expect(existsSync(join(pkgDir, "bin/fourth-spark"))).toBe(true)
  })
})
