import { appendFile, mkdir } from "node:fs/promises"
import { join } from "node:path"
import { getDataDir } from "../cli/paths"
import { logger } from "../middleware/logger"

export function getMemoryLogRoot(): string {
  return join(getDataDir(), "memory-logs")
}

// Backward-compatible snapshot export.
export const MEMORY_LOG_ROOT = getMemoryLogRoot()

async function writeAgentLog(agentId: string, prefix: string, entry: Record<string, unknown>): Promise<void> {
  try {
    const dir = join(getMemoryLogRoot(), agentId)
    await mkdir(dir, { recursive: true })
    const filename = `${prefix}-${new Date().toISOString().slice(0, 10)}.jsonl`
    const line = `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`
    await appendFile(join(dir, filename), line)
  } catch (err) {
    logger.warn({ err, agentId, prefix }, "failed to write memory log")
  }
}

export function writeMemoryLog(agentId: string, entry: Record<string, unknown>): Promise<void> {
  return writeAgentLog(agentId, "consolidation", entry)
}

export function writeExtractionLog(agentId: string, entry: Record<string, unknown>): Promise<void> {
  return writeAgentLog(agentId, "extraction", entry)
}

export async function writeScanLog(entry: Record<string, unknown>): Promise<void> {
  try {
    const root = getMemoryLogRoot()
    await mkdir(root, { recursive: true })
    const filename = `extraction-scan-${new Date().toISOString().slice(0, 10)}.jsonl`
    const line = `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`
    await appendFile(join(root, filename), line)
  } catch (err) {
    logger.warn({ err }, "failed to write memory extraction scan log")
  }
}
