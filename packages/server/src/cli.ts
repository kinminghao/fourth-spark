import { resolve } from "node:path"
import type { StartServerOptions } from "./index"
import { APP_VERSION } from "./lib/version"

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
  printUsage()
  process.exit(0)
}

function parseServeOptions(serveArgs: string[]): StartServerOptions {
  const options: StartServerOptions = {}
  for (let i = 0; i < serveArgs.length; i++) {
    const arg = serveArgs[i]
    if (arg === "--port" && i + 1 < serveArgs.length) {
      const parsed = Number.parseInt(serveArgs[++i], 10)
      if (!Number.isNaN(parsed) && parsed >= 0 && parsed <= 65535) {
        options.port = parsed
      }
    } else if (arg === "--host" && i + 1 < serveArgs.length) {
      options.host = serveArgs[++i]
    } else if (arg === "--data-dir" && i + 1 < serveArgs.length) {
      options.dataDir = serveArgs[++i]
    } else if (arg === "--managed-by-desktop") {
      options.managedByDesktop = true
    }
  }
  return options
}

/**
 * Apply CLI overrides to `process.env` BEFORE dynamically importing `./index`
 * or `./cli/paths`, guaranteeing logger/paths initialize with the right dataDir
 * and desktop-managed stdout protection from the very first import.
 */
function applyPreImportServeEnv(options: StartServerOptions): boolean {
  if (options.dataDir) {
    process.env.FOURTH_SPARK_DATA_DIR = resolve(options.dataDir)
  }
  if (options.managedByDesktop) {
    process.env.FOURTH_SPARK_MANAGED_BY_DESKTOP = "1"
  }
  return options.managedByDesktop === true || process.env.FOURTH_SPARK_MANAGED_BY_DESKTOP === "1"
}

async function runServe(serveArgs: string[]): Promise<void> {
  const serveOptions = parseServeOptions(serveArgs)
  const managedByDesktop = applyPreImportServeEnv(serveOptions)
  const { ensureDependencies } = await import("./cli/paths")
  await ensureDependencies({ checkRuntimes: !managedByDesktop })
  const { startServer } = await import("./index")
  try {
    await startServer(serveOptions)
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  }
  if (!managedByDesktop) {
    const { checkForUpdates } = await import("./cli/upgrade")
    checkForUpdates()
  }
}

switch (command) {
  case "start": {
    const { startCommand } = await import("./cli/start")
    await startCommand(args.slice(1))
    break
  }
  case "stop": {
    const { stopCommand } = await import("./cli/stop")
    await stopCommand()
    break
  }
  case "status": {
    const { statusCommand } = await import("./cli/status")
    await statusCommand()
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
    await runServe(command === "serve" ? args.slice(1) : args)
    break
  }
  default:
    if (command.startsWith("-")) {
      await runServe(args)
      break
    }
    console.error(`Unknown command: ${command}`)
    printUsage()
    process.exit(1)
}

function printUsage() {
  console.log(`fourth-spark ${APP_VERSION}

Usage: fourth-spark [command] [options]

Commands:
  serve     Start server in foreground (default) [--port PORT] [--host HOST] [--data-dir DIR]
  start     Start server in background (with PostgreSQL) [--port PORT]
  stop      Stop background server and all services
  status    Show server and service status
  upgrade   Check for updates and upgrade to latest version [--canary] [--force]
  db        Database utilities (e.g. 'fourth-spark db migrate-from-docker')

Options:
  -v, --version    Show version
  -h, --help       Show this help`)
}
