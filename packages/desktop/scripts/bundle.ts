import { copyFileSync, mkdirSync, rmSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { verifyBundleFiles } from "./bundle-guard.mjs"

const scriptDir = dirname(fileURLToPath(import.meta.url))
const desktopDir = resolve(scriptDir, "..")
const distDir = join(desktopDir, "dist")

async function runBundle(): Promise<void> {
  rmSync(distDir, { recursive: true, force: true })
  mkdirSync(distDir, { recursive: true })

  const builds = await Promise.all([
    Bun.build({
      entrypoints: [join(desktopDir, "src", "main", "index.ts")],
      outdir: distDir,
      naming: "main.cjs",
      target: "node",
      format: "cjs",
      external: ["electron"],
      sourcemap: "none",
      minify: false,
    }),
    Bun.build({
      entrypoints: [join(desktopDir, "src", "preload", "index.ts")],
      outdir: distDir,
      naming: "preload.cjs",
      target: "node",
      format: "cjs",
      external: ["electron"],
      sourcemap: "none",
      minify: false,
    }),
    Bun.build({
      entrypoints: [join(desktopDir, "src", "boot", "boot.ts")],
      outdir: distDir,
      naming: "boot.js",
      target: "browser",
      format: "iife",
      sourcemap: "none",
      minify: false,
    }),
  ])

  for (const result of builds) {
    if (!result.success) {
      for (const log of result.logs) {
        console.error(log)
      }
      process.exit(1)
    }
  }

  copyFileSync(join(desktopDir, "src", "boot", "boot.html"), join(distDir, "boot.html"))
  copyFileSync(join(desktopDir, "src", "boot", "boot.css"), join(distDir, "boot.css"))

  // Fail loudly if Bun.build inlined __dirname/__filename or any build-machine absolute path
  verifyBundleFiles(distDir, [desktopDir])

  console.log(`Bundled and verified desktop shell in ${distDir}`)
}

await runBundle()
