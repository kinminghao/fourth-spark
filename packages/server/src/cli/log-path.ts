import { homedir } from "node:os"
import { join, resolve } from "node:path"

/**
 * Dynamically resolve the Fourth Spark data directory.
 * Reads `FOURTH_SPARK_DATA_DIR` at call time (defaults to `~/.fourth-spark`).
 */
export function getDataDir(env: Record<string, string | undefined> = process.env): string {
  const custom = env.FOURTH_SPARK_DATA_DIR?.trim()
  return custom ? resolve(custom) : join(homedir(), ".fourth-spark")
}

/**
 * Dynamically resolve the Fourth Spark log directory (`<dataDir>/logs`).
 */
export function getLogDir(env: Record<string, string | undefined> = process.env): string {
  return join(getDataDir(env), "logs")
}

/**
 * Dynamically resolve the main server log file path.
 */
export function getLogFile(env: Record<string, string | undefined> = process.env): string {
  const custom = env.FOURTH_SPARK_LOG_FILE?.trim()
  return custom ? resolve(custom) : join(getLogDir(env), "server.log")
}

// Backward-compatible static snapshots (prefer dynamic getters above).
export const DATA_DIR = getDataDir()
export const LOG_DIR = getLogDir()
