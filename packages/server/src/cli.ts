import { resolve } from "node:path"
import type { StartServerOptions } from "./index"
import { APP_VERSION } from "./lib/version"

export interface ParsedServeCliArgs {
  serverOptions: StartServerOptions
  noUpdateCheck: boolean
}

export function parseServeCliArgs(serveArgs: string[]): ParsedServeCliArgs {
  const serverOptions: StartServerOptions = {}
  let noUpdateCheck = false

  for (let i = 0; i < serveArgs.length; i++) {
    const arg = serveArgs[i]
    if (arg === "--port" && i + 1 < serveArgs.length) {
      const parsed = Number.parseInt(serveArgs[++i], 10)
      if (!Number.isNaN(parsed) && parsed >= 0 && parsed <= 65535) {
        serverOptions.port = parsed
      }
    } else if (arg.startsWith("--port=")) {
      const parsed = Number.parseInt(arg.slice("--port=".length), 10)
      if (!Number.isNaN(parsed) && parsed >= 0 && parsed <= 65535) {
        serverOptions.port = parsed
      }
    } else if (arg === "--host" && i + 1 < serveArgs.length) {
      serverOptions.host = serveArgs[++i]
    } else if (arg.startsWith("--host=")) {
      serverOptions.host = arg.slice("--host=".length)
    } else if (arg === "--data-dir" && i + 1 < serveArgs.length) {
      serverOptions.dataDir = serveArgs[++i]
    } else if (arg.startsWith("--data-dir=")) {
      serverOptions.dataDir = arg.slice("--data-dir=".length)
    } else if (arg === "--managed-by-desktop") {
      serverOptions.managedByDesktop = true
    } else if (arg === "--no-update-check") {
      noUpdateCheck = true
      serverOptions.noUpdateCheck = true
    }
  }

  return { serverOptions, noUpdateCheck }
}

async function runServe(serveArgs: string[]): Promise<void> {
  const { serverOptions, noUpdateCheck } = parseServeCliArgs(serveArgs)
  const managedByDesktop = Boolean(
    serverOptions.managedByDesktop || process.env.FOURTH_SPARK_MANAGED_BY_DESKTOP === "1",
  )

  // Configure env BEFORE importing logger / index so top-level module
  // initialization respects --data-dir, --managed-by-desktop, and --no-update-check.
  if (serverOptions.dataDir) {
    process.env.FOURTH_SPARK_DATA_DIR = resolve(serverOptions.dataDir)
  }
  if (managedByDesktop) {
    process.env.FOURTH_SPARK_MANAGED_BY_DESKTOP = "1"
    serverOptions.managedByDesktop = true
  }
  if (noUpdateCheck || managedByDesktop) {
    process.env.FOURTH_SPARK_NO_UPDATE_CHECK = "1"
    serverOptions.noUpdateCheck = true
  }

  const { ensureDependencies } = await import("./cli/paths")
  try {
    await ensureDependencies({
      checkRuntimes: !managedByDesktop,
      throwOnError: managedByDesktop,
    })
  } catch (err) {
    if (managedByDesktop) {
      const { classifyDesktopErrorCode, emitDesktopEvent } = await import("./lib/desktop-protocol")
      emitDesktopEvent({
        type: "error",
        code: classifyDesktopErrorCode(err),
        fatal: true,
        message: err instanceof Error ? err.message : String(err),
      })
    }
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  }

  const { startServer } = await import("./index")
  try {
    await startServer(serverOptions)
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  }

  if (!managedByDesktop && !noUpdateCheck) {
    const { checkForUpdates } = await import("./cli/upgrade")
    checkForUpdates()
  }
}

export function formatCliUsage(version = APP_VERSION): string {
  return `fourth-spark ${version}

Usage: fourth-spark [command] [options]

Commands:
  serve                   Start server in foreground with embedded PostgreSQL 16 (default)
                            [--port PORT] [--host HOST] [--data-dir DIR]
                            [--managed-by-desktop] [--no-update-check]
  start                   Start server in background with embedded PostgreSQL 16
                            [--port PORT] [--host HOST] [--data-dir DIR] [--no-update-check]
  stop                    Stop background server and managed services [--data-dir DIR]
  status                  Show server, API, and database status [--data-dir DIR]
  upgrade                 Check for updates and upgrade binary [--canary] [--force]
  db migrate-from-docker  Copy data from legacy Docker container into embedded PostgreSQL 16
                            [--container NAME] [--data-dir DIR] [--from-url URL] [--json]

Options:
  -v, --version           Show version
  -h, --help              Show this help`
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const command = args[0]

  if (args.includes("--version") || args.includes("-v")) {
    console.log(`fourth-spark ${APP_VERSION}`)
    process.exit(0)
  }

  if (args.includes("--help") || args.includes("-h")) {
    if (command === "db") {
      const { dbCommand } = await import("./cli/db")
      await dbCommand(["--help"])
      process.exit(0)
    }
    console.log(formatCliUsage())
    process.exit(0)
  }

  switch (command) {
    case "start": {
      const { startCommand } = await import("./cli/start")
      await startCommand(args.slice(1))
      break
    }
    case "stop": {
      const { stopCommand } = await import("./cli/stop")
      await stopCommand(args.slice(1))
      break
    }
    case "status": {
      const { statusCommand } = await import("./cli/status")
      await statusCommand(args.slice(1))
      break
    }
    case "upgrade": {
      const { upgradeCommand } = await import("./cli/upgrade")
      await upgradeCommand(args.slice(1))
      break
    }
    case "db": {
      const { dbCommand } = await import("./cli/db")
      try {
        await dbCommand(args.slice(1))
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err))
        process.exit(1)
      }
      break
    }
    case "serve":
    case undefined: {
      const serveArgs = command === "serve" ? args.slice(1) : args
      await runServe(serveArgs)
      break
    }
    default:
      if (command.startsWith("-")) {
        await runServe(args)
        break
      }
      console.error(`Unknown command: ${command}`)
      console.log(formatCliUsage())
      process.exit(1)
  }
}
