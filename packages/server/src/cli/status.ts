import { execSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { APP_VERSION, getServerPort } from "../lib/config"
import { getLogFile, getPidFile, isProcessRunning } from "./paths"

export async function statusCommand(): Promise<void> {
  const pidFile = getPidFile()
  const logFile = getLogFile()
  const port = getServerPort()

  console.log(`fourth-spark ${APP_VERSION}`)
  console.log("")

  let serverPid: number | null = null
  let serverRunning = false

  if (existsSync(pidFile)) {
    serverPid = parseInt(readFileSync(pidFile, "utf-8").trim(), 10)
    serverRunning = !Number.isNaN(serverPid) && isProcessRunning(serverPid)
  }

  console.log(serverRunning ? `Server:     running (PID ${serverPid})` : "Server:     stopped")

  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(2000),
    })
    if (res.ok) {
      const data = (await res.json()) as { status: string; version?: string }
      console.log(`API:        reachable (${data.version ?? "unknown"})`)
    } else {
      console.log("API:        unreachable")
    }
  } catch {
    console.log("API:        unreachable")
  }

  try {
    execSync("docker exec fourth-spark-db pg_isready -U fourth_spark -q", { stdio: "pipe" })
    console.log("PostgreSQL: running")
  } catch {
    console.log("PostgreSQL: stopped (or not using Docker)")
  }

  try {
    const output = execSync("pgrep -f 'opencode serve --port'", { stdio: "pipe" }).toString().trim()
    const count = output.split("\n").filter(Boolean).length
    console.log(`OpenCode:   ${count} process${count !== 1 ? "es" : ""}`)
  } catch {
    console.log("OpenCode:   no processes")
  }

  console.log("")
  console.log(`Logs: ${logFile}`)
}
