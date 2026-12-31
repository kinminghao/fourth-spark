export const APP_VERSION =
  process.env.APP_VERSION ??
  (() => {
    try {
      return require("node:child_process").execSync("git rev-parse --short HEAD", { stdio: "pipe" }).toString().trim()
    } catch {
      return "dev"
    }
  })()
