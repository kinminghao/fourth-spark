#!/usr/bin/env node
const { spawn } = require("node:child_process")
const { existsSync } = require("node:fs")
const { dirname, join } = require("node:path")

const PLATFORM_PACKAGES = {
  "darwin-arm64": { pkg: "fourth-spark-darwin-arm64", bin: "fourth-spark" },
  "darwin-x64": { pkg: "fourth-spark-darwin-x64", bin: "fourth-spark" },
  "linux-x64": { pkg: "fourth-spark-linux-x64", bin: "fourth-spark" },
  "linux-arm64": { pkg: "fourth-spark-linux-arm64", bin: "fourth-spark" },
  "win32-x64": { pkg: "fourth-spark-windows-x64", bin: "fourth-spark.exe" },
}

const pkgDir = dirname(__dirname)

function resolveBinaryPath() {
  const override = process.env.FOURTH_SPARK_BINARY_PATH
  if (override && existsSync(override)) {
    return override
  }

  const key = `${process.platform}-${process.arch}`
  const target = PLATFORM_PACKAGES[key]
  if (!target) {
    console.error(`fourth-spark: unsupported platform ${key}`)
    console.error(`Supported platforms: ${Object.keys(PLATFORM_PACKAGES).join(", ")}`)
    process.exit(1)
  }

  // Primary path: prebuilt binary from platform-specific optionalDependency (no postinstall required)
  try {
    const targetPkgJson = require.resolve(`${target.pkg}/package.json`, { paths: [pkgDir] })
    const candidate = join(dirname(targetPkgJson), "bin", target.bin)
    if (existsSync(candidate)) return candidate
  } catch {
    // Fall through to legacy path check and helpful error message
  }

  // Fallback: binary placed directly alongside this package (manual / local builds)
  const localCandidate = join(pkgDir, target.bin)
  if (existsSync(localCandidate)) return localCandidate

  console.error(`fourth-spark: prebuilt binary package "${target.pkg}" was not installed for ${key}.`)
  console.error("This usually happens if optional dependencies were skipped (e.g. --omit=optional).")
  console.error("Please reinstall with optional dependencies enabled:")
  console.error("")
  console.error("  npm install -g fourth-spark --include=optional")
  console.error("")
  process.exit(1)
}

const binPath = resolveBinaryPath()
const child = spawn(binPath, process.argv.slice(2), {
  stdio: "inherit",
  env: {
    ...process.env,
    FOURTH_SPARK_ASSETS_DIR: process.env.FOURTH_SPARK_ASSETS_DIR || pkgDir,
  },
})

child.on("error", (err) => {
  console.error(`fourth-spark: failed to start binary (${binPath}): ${err.message}`)
  process.exit(1)
})

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal)
    return
  }
  process.exit(code ?? 1)
})
