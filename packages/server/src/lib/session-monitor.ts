import { readFile, unlink } from "node:fs/promises"
import { join } from "node:path"
import { eq } from "drizzle-orm"
import { DATA_DIR } from "../cli/paths"
import { getRegistry } from "../core/registry"
import type { RuntimeClient } from "../core/runtime-client"
import type { Message, SessionStatus, Todo } from "../core/runtime-types"
import { db } from "../db/index"
import { customAgents, sessions as sessionsTable } from "../db/schema"
import { syncMessagesList } from "../db/sync"
import { logger } from "../middleware/logger"
import { DEFAULT_ACCOUNT_PROVIDER } from "./account-providers"
import { isUsageLimit } from "./account-switcher"
import { isValidAgent, resolveAgent } from "./agent-validator"
import { DEFAULT_VARIANT } from "./config"
import { recordInboxEvent } from "./inbox-service"
import { runMemoryConsolidation } from "./memory-consolidation"
import {
  buildExtractionData,
  buildFullExtractionPrompt,
  claimExtractionAttempt,
  type ExtractionClaim,
  type ExtractionClaimMode,
  getSessionCustomAgentId,
  listExtractableSessions,
  processExtractionOutput,
  settleExtractionFailure,
  settleExtractionSuccess,
} from "./memory-extractor"
import { writeExtractionLog, writeScanLog } from "./memory-logs"
import { MEMORY_EXTRACTOR_PROMPT } from "./system-agents"

const POLL_INTERVAL_MS = 3_000
const RECENT_SWITCH_GUARD_MS = 5_000
const REPROMPT_SETTLE_MS = 1_500
const MAX_AUTO_CONTINUES = 5
const MAX_EMPTY_RETRIES = 2
const MAX_IDLE_RESPONSES = 2
const MAX_STAGNATION = 3
const DEDUP_COOLDOWN_MS = 30_000

type ManagedEntry = {
  repoId: string
  runtimeType: string
  client: RuntimeClient
}

const handled = new Map<string, number>()
const repromptInFlight = new Set<string>()
const userAborted = new Set<string>()

const autoContinueCounts = new Map<string, number>()
const emptyRetryCounts = new Map<string, number>()
const idleResponseCounts = new Map<string, number>()
const lastUserMessageIds = new Map<string, string>()
const todoFingerprints = new Map<string, { fingerprint: string; count: number }>()
const prevStatuses = new Map<string, string>()
let lastSwitchAt = 0
let timer: ReturnType<typeof setInterval> | undefined
const entries: ManagedEntry[] = []

// ---------------------------------------------------------------------------
// Memory extraction state
// ---------------------------------------------------------------------------
const EXTRACTION_TIMEOUT_MS = 600_000
const PROMPT_OVERRIDE_DIR = join(DATA_DIR, "prompts")

async function resolvePrompt(filename: string, fallback: string): Promise<string> {
  try {
    const content = await readFile(join(PROMPT_OVERRIDE_DIR, filename), "utf-8")
    if (content.trim()) {
      logger.info({ filename }, "using prompt override from file")
      return content.trim()
    }
  } catch {
    /* file not found, use fallback */
  }
  return fallback
}
const EXTRACTION_SCAN_INTERVAL_MS = 4 * 60 * 60 * 1_000
const EXTRACTION_MAX_PER_SCAN = 10
let extractionScanTimer: ReturnType<typeof setInterval> | undefined
let extractionScanInProgress = false
const pendingExtractions = new Map<
  string,
  Array<{ sourceSessionId: string; customAgentId: string; mode: ExtractionClaimMode }>
>()
const extractingRepos = new Set<string>()

function allowsAutomation(client: RuntimeClient): boolean {
  return client.automationAllowed !== false
}

function dedup(key: string): boolean {
  const ts = handled.get(key)
  if (ts && Date.now() - ts < DEDUP_COOLDOWN_MS) return false
  handled.set(key, Date.now())
  if (handled.size > 500) {
    const cutoff = Date.now() - 10 * 60_000
    for (const [k, v] of handled) {
      if (v < cutoff) handled.delete(k)
    }
  }
  return true
}

function extractMessageProviderId(msg: Message | undefined): string | undefined {
  if (!msg?.info || typeof msg.info !== "object") return undefined
  const info = msg.info as { providerID?: unknown; model?: { providerID?: unknown } }
  if (typeof info.providerID === "string" && info.providerID.trim()) return info.providerID.trim()
  if (typeof info.model?.providerID === "string" && info.model.providerID.trim()) return info.model.providerID.trim()
  return undefined
}

export async function resolveSessionProviderId(client: RuntimeClient, sessionId: string): Promise<string | undefined> {
  try {
    const messages = await client.getMessages(sessionId)
    if (messages.length > 0) {
      // Only inspect the current turn (from the latest user message onward, or
      // the latest message when no user message exists). Never walk back into
      // previous turns, because the user may have switched models/providers.
      let lastUserIdx = -1
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === "user") {
          lastUserIdx = i
          break
        }
      }
      const turnStart = lastUserIdx >= 0 ? lastUserIdx : messages.length - 1
      for (let i = messages.length - 1; i >= turnStart; i--) {
        const providerId = extractMessageProviderId(messages[i])
        if (providerId) return providerId
      }
    }
  } catch {
    // Fall back to session metadata below
  }
  try {
    const session = await client.getSession(sessionId)
    const providerId = session?.model?.providerID
    if (typeof providerId === "string" && providerId.trim()) return providerId.trim()
  } catch {
    // Unable to determine provider
  }
  return undefined
}

export async function isPooledAccountSession(client: RuntimeClient, sessionId: string): Promise<boolean> {
  const providerId = await resolveSessionProviderId(client, sessionId)
  return providerId === DEFAULT_ACCOUNT_PROVIDER
}

async function getLastUserPrompt(
  client: RuntimeClient,
  sessionId: string,
): Promise<{ content: string; agent?: string; model?: string; variant?: string } | undefined> {
  try {
    const messages = await client.getMessages(sessionId)
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i]
      if (msg.role !== "user") continue
      const textParts = (msg.parts ?? []).filter((p) => p.type === "text")
      const text = textParts
        .map((p) => p.content ?? "")
        .join("\n")
        .trim()
      if (text.length > 0) {
        const assistantAfter = messages.slice(i + 1).find((m) => m.role === "assistant")
        const rawAgent = assistantAfter?.info?.agent
        const agent = (await isValidAgent(client, rawAgent)) ? rawAgent : undefined
        const userInfo = msg.info as { model?: { providerID?: string; modelID?: string } } | undefined
        const model = assistantAfter?.info?.modelID
          ? `${assistantAfter.info.providerID ?? "anthropic"}/${assistantAfter.info.modelID}`
          : userInfo?.model?.modelID && userInfo?.model?.providerID
            ? `${userInfo.model.providerID}/${userInfo.model.modelID}`
            : undefined
        return {
          content: text,
          agent,
          model,
        }
      }
    }
  } catch (err) {
    logger.warn({ err, sessionId }, "failed to retrieve last user prompt")
  }
  return undefined
}

async function detectEmptyResponse(client: RuntimeClient, sessionId: string): Promise<boolean> {
  try {
    const messages = await client.getMessages(sessionId)
    if (messages.length === 0) return false

    const lastMsg = messages[messages.length - 1]
    if (lastMsg.role !== "assistant") return false

    const parts = lastMsg.parts ?? []
    const hasVisibleContent = parts.some((p) => {
      if (p.type === "thinking") return false
      if (p.type === "text") return (p.content ?? "").trim().length > 0
      return true
    })

    return !hasVisibleContent
  } catch {
    return false
  }
}

async function autoRetryEmptyResponse(client: RuntimeClient, sessionId: string): Promise<void> {
  if (!allowsAutomation(client)) return
  const count = (emptyRetryCounts.get(sessionId) ?? 0) + 1
  emptyRetryCounts.set(sessionId, count)
  const _sid = sessionId.slice(-8)
  try {
    const last = await getLastUserPrompt(client, sessionId)
    await client.prompt(sessionId, "continue", {
      agent: last?.agent,
      model: last?.model,
      variant: DEFAULT_VARIANT,
    })
    logger.info({ sessionId, count, max: MAX_EMPTY_RETRIES }, "auto-retried empty response (notification suppressed)")
  } catch (err) {
    logger.warn({ err, sessionId }, "empty-response retry failed")
  }
}

/** Returns true if auto-retry was triggered (caller should `continue`). */
export async function handleEmptyResponse(
  client: RuntimeClient,
  sessionId: string,
  options?: { settleMs?: number },
): Promise<boolean> {
  if (!allowsAutomation(client)) return false
  const isEmpty = await detectEmptyResponse(client, sessionId)
  if (!isEmpty) return false

  const retryCount = emptyRetryCounts.get(sessionId) ?? 0
  if (retryCount < MAX_EMPTY_RETRIES) {
    await autoRetryEmptyResponse(client, sessionId)
    return true
  }

  // Retries exhausted — attempt account switch only when the session uses
  // the pooled account provider (opencode-go); never cool down or rotate
  // OpenCode Go keys for sessions running other providers.
  if (await isPooledAccountSession(client, sessionId)) {
    const pool = getRegistry().accountPool
    if (pool && Date.now() - lastSwitchAt >= RECENT_SWITCH_GUARD_MS) {
      const activeId = await pool.getActiveId()
      await pool.reportLimit({
        accountId: activeId ?? "",
        message: "empty response after retries (suspected rate limit)",
      })
      const result = await pool.acquire({ reason: "ratelimit", currentAccountId: activeId ?? "" })
      if (result.ok) {
        lastSwitchAt = Date.now()
        emptyRetryCounts.delete(sessionId)
        logger.info(
          { from: activeId, to: result.accountId, sessionId },
          "account switched after empty-response retries exhausted",
        )
        await repromptSession(client, sessionId, options?.settleMs)
        return true
      }
      logger.warn({ reason: result.reason, sessionId }, "account switch failed after empty-response retries")
    }
  } else {
    logger.debug(
      { sessionId, pooledProvider: DEFAULT_ACCOUNT_PROVIDER },
      "skipping account switch after empty-response retries: session provider is not pooled",
    )
  }

  logger.warn({ sessionId, retryCount }, "empty-response retry limit exhausted")
  return false
}

async function _hasIncompleteTodos(client: RuntimeClient, sessionId: string): Promise<boolean> {
  try {
    const todos = await client.getTodos(sessionId)
    return todos.some((t) => t.status === "in_progress" || t.status === "pending")
  } catch {
    return false
  }
}

function buildTodoFingerprint(todos: Todo[]): string {
  return todos
    .map((t) => `${t.content}:${t.status}`)
    .sort()
    .join("|")
}

function isStagnant(sessionId: string, todos: Todo[]): boolean {
  const fingerprint = buildTodoFingerprint(todos)
  const prev = todoFingerprints.get(sessionId)
  if (prev && prev.fingerprint === fingerprint) {
    const count = prev.count + 1
    todoFingerprints.set(sessionId, { fingerprint, count })
    if (count >= MAX_STAGNATION) {
      logger.info({ sessionId, count, max: MAX_STAGNATION }, "todo stagnation detected, stopping auto-continue")
      return true
    }
    return false
  }
  todoFingerprints.set(sessionId, { fingerprint, count: 1 })
  return false
}

function isIdleResponse(msg: Message): boolean {
  const parts = msg.parts ?? []
  const hasToolCall = parts.some((p) => p.type === "tool" || p.type === "tool_use" || p.type === "tool-invocation")
  if (hasToolCall) return false
  const textParts = parts.filter((p) => p.type === "text")
  if (textParts.length === 0) return false
  const text = textParts
    .map((p) => p.content ?? "")
    .join("")
    .trim()
  return text.length > 0 && text.length < 200
}

function detectAgentIdle(sessionId: string, messages: Message[]): boolean {
  const lastAssistant = findLastAssistant(messages)
  if (!lastAssistant || !isIdleResponse(lastAssistant)) {
    idleResponseCounts.set(sessionId, 0)
    return false
  }
  const count = (idleResponseCounts.get(sessionId) ?? 0) + 1
  idleResponseCounts.set(sessionId, count)
  if (count >= MAX_IDLE_RESPONSES) {
    logger.info(
      { sessionId, count, max: MAX_IDLE_RESPONSES },
      "agent idle detected (short text-only responses), stopping auto-continue",
    )
    return true
  }
  return false
}

function findLastAssistant(messages: Message[]): Message | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "assistant") return messages[i]
  }
  return undefined
}

function findLastUserMessageId(messages: Message[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") return messages[i].id
  }
  return undefined
}

function resetCountersIfNewUserMessage(sessionId: string, messages: Message[]): void {
  const currentUserMsgId = findLastUserMessageId(messages)
  const prevUserMsgId = lastUserMessageIds.get(sessionId)
  if (currentUserMsgId && currentUserMsgId !== prevUserMsgId) {
    lastUserMessageIds.set(sessionId, currentUserMsgId)
    autoContinueCounts.delete(sessionId)
    idleResponseCounts.delete(sessionId)
    todoFingerprints.delete(sessionId)
    emptyRetryCounts.delete(sessionId)
    userAborted.delete(sessionId)
  }
}

function lastResponseWasTruncated(messages: Message[]): boolean {
  const lastAssistant = findLastAssistant(messages)
  if (!lastAssistant) return false
  const parts = lastAssistant.parts ?? []
  return !parts.some((p) => p.type === "step-finish")
}

async function detectTruncation(client: RuntimeClient, sessionId: string): Promise<boolean> {
  const count = autoContinueCounts.get(sessionId) ?? 0
  if (count >= MAX_AUTO_CONTINUES) {
    logger.info({ sessionId, count }, "auto-continue limit reached, skipping")
    return false
  }

  let messages: Message[]
  try {
    messages = await client.getMessages(sessionId)
  } catch {
    return false
  }

  resetCountersIfNewUserMessage(sessionId, messages)

  const recheckedCount = autoContinueCounts.get(sessionId) ?? 0
  if (recheckedCount >= MAX_AUTO_CONTINUES) {
    logger.info({ sessionId, count: recheckedCount }, "auto-continue limit reached after counter reset check, skipping")
    return false
  }

  if (detectAgentIdle(sessionId, messages)) return false

  const truncated = lastResponseWasTruncated(messages)
  if (!truncated) return false

  let todos: Todo[]
  try {
    todos = await client.getTodos(sessionId)
  } catch {
    return false
  }

  if (!todos.some((t) => t.status === "in_progress" || t.status === "pending")) return false
  if (isStagnant(sessionId, todos)) return false

  return true
}

async function autoContinueSession(client: RuntimeClient, sessionId: string): Promise<void> {
  if (!allowsAutomation(client)) return
  const count = (autoContinueCounts.get(sessionId) ?? 0) + 1
  autoContinueCounts.set(sessionId, count)
  const _sid = sessionId.slice(-8)
  try {
    const last = await getLastUserPrompt(client, sessionId)
    await client.prompt(sessionId, "continue", {
      agent: last?.agent,
      model: last?.model,
      variant: DEFAULT_VARIANT,
    })
    logger.info(
      { sessionId, count, max: MAX_AUTO_CONTINUES },
      "auto-continued truncated session (notification suppressed)",
    )
  } catch (err) {
    logger.warn({ err, sessionId }, "auto-continue prompt failed")
  }
}

function collectAssistantParts(messages: Message[]): NonNullable<Message["parts"]> {
  const lastUserIdx = messages.findLastIndex((m) => m.role === "user")
  if (lastUserIdx < 0) return []
  const parts: NonNullable<Message["parts"]> = []
  for (let i = lastUserIdx + 1; i < messages.length; i++) {
    if (messages[i].role === "assistant") {
      for (const p of messages[i].parts ?? []) parts.push(p)
    }
  }
  return parts
}

function hasSubstantialProgress(messages: Message[]): boolean {
  const parts = collectAssistantParts(messages)
  if (parts.length === 0) return false
  return parts.some((p) => {
    if (p.type === "tool" || p.type === "tool_use" || p.type === "tool-invocation") {
      return p.output !== undefined
    }
    if (p.type === "text") {
      return (p.content ?? "").trim().length > 0
    }
    return false
  })
}

async function repromptSession(client: RuntimeClient, sessionId: string, settleMs = REPROMPT_SETTLE_MS): Promise<void> {
  if (!allowsAutomation(client)) return
  if (repromptInFlight.has(sessionId)) return
  repromptInFlight.add(sessionId)
  try {
    try {
      await client.abort(sessionId)
    } catch {
      // stream may already be settled
    }
    if (settleMs > 0) {
      await new Promise((r) => setTimeout(r, settleMs))
    }

    let messages: Message[]
    try {
      messages = await client.getMessages(sessionId)
    } catch {
      messages = []
    }

    const last = await getLastUserPrompt(client, sessionId)
    if (hasSubstantialProgress(messages)) {
      await client.prompt(sessionId, "continue", { agent: last?.agent, model: last?.model, variant: DEFAULT_VARIANT })
      logger.info({ sessionId }, "sent continue after account switch (progress detected)")
      return
    }

    if (!last) {
      logger.warn({ sessionId }, "no user prompt found for reprompt, sending continue")
      await client.prompt(sessionId, "continue")
      return
    }
    await client.prompt(sessionId, last.content, { agent: last.agent, model: last.model, variant: last.variant })
    logger.info({ sessionId }, "resent original prompt after account switch (no progress)")
  } catch (err) {
    logger.warn({ err, sessionId }, "reprompt failed")
  } finally {
    repromptInFlight.delete(sessionId)
  }
}

async function triggerMemoryExtraction(
  repoId: string,
  client: RuntimeClient,
  sourceSessionId: string,
  mode: ExtractionClaimMode = "scheduled",
): Promise<void> {
  const customAgentId = await getSessionCustomAgentId(sourceSessionId)
  if (!customAgentId) return

  if (extractingRepos.has(repoId)) {
    const queue = pendingExtractions.get(repoId) ?? []
    const existing = queue.find((e) => e.sourceSessionId === sourceSessionId)
    if (existing) {
      if (mode === "manual" && existing.mode !== "manual") existing.mode = "manual"
      return
    }
    queue.push({ sourceSessionId, customAgentId, mode })
    pendingExtractions.set(repoId, queue)
    logger.info({ repoId, sourceSessionId, queueSize: queue.length, mode }, "memory extraction queued")
    return
  }

  extractingRepos.add(repoId)
  await startExtraction(repoId, client, sourceSessionId, customAgentId, mode)
}

async function startExtraction(
  repoId: string,
  client: RuntimeClient,
  sourceSessionId: string,
  customAgentId: string,
  mode: ExtractionClaimMode = "scheduled",
): Promise<void> {
  if (!allowsAutomation(client)) {
    pendingExtractions.delete(repoId)
    extractingRepos.delete(repoId)
    return
  }
  let claim: ExtractionClaim | null
  try {
    claim = await claimExtractionAttempt(sourceSessionId, mode)
  } catch (err) {
    logger.warn({ err, repoId, sourceSessionId, mode }, "memory extraction claim failed")
    processNextExtraction(repoId)
    return
  }
  if (!claim) {
    logger.info({ repoId, sourceSessionId, mode }, "memory extraction claim not acquired, skipping")
    processNextExtraction(repoId)
    return
  }

  let extractionSessionId: string | undefined
  let settled = false
  const startedAt = Date.now()
  const uuid = crypto.randomUUID()
  const inputPath = `/tmp/memory-extract-${uuid}-input.json`
  const outputPath = `/tmp/memory-extract-${uuid}-output.json`
  try {
    const msgs = await client.getMessages(sourceSessionId)
    await syncMessagesList(sourceSessionId, msgs)

    const data = await buildExtractionData(sourceSessionId, customAgentId)
    if (!data) {
      const owned = await settleExtractionSuccess(sourceSessionId, claim.leaseUntil)
      settled = true
      if (!owned) logger.warn({ sourceSessionId }, "memory extraction skipped settle: claim superseded")
      await writeExtractionLog(customAgentId, {
        type: "extraction_run",
        sourceSessionId,
        result: "skipped",
        attempts: claim.attempts,
        settled: owned,
      })
      logger.info({ sourceSessionId, attempts: claim.attempts }, "memory extraction skipped: no content")
      return
    }

    await Bun.write(inputPath, JSON.stringify(data))

    const agent = await resolveAgent(client, "Sisyphus - ultraworker")
    const session = await client.createSession({ agent, title: `[internal] memory extraction` })
    extractionSessionId = session.id

    await db
      .insert(sessionsTable)
      .values({
        id: session.id,
        title: `[internal] memory extraction`,
        customAgentId,
        agent: agent ?? null,
        timeCreated: Date.now(),
        timeUpdated: Date.now(),
      })
      .onConflictDoUpdate({
        target: sessionsTable.id,
        set: { customAgentId, timeUpdated: Date.now() },
      })

    const [agentConfig] = await db
      .select({ memoryModel: customAgents.memoryModel })
      .from(customAgents)
      .where(eq(customAgents.id, customAgentId))
    const memoryModel = agentConfig?.memoryModel ?? null

    const extractorPrompt = await resolvePrompt("memory-extractor.md", MEMORY_EXTRACTOR_PROMPT)
    const fullPrompt = buildFullExtractionPrompt(extractorPrompt, inputPath, outputPath)
    await client.prompt(session.id, fullPrompt, { agent, variant: DEFAULT_VARIANT, model: memoryModel ?? undefined })
    logger.info(
      { sessionId: session.id, sourceSessionId, inputPath, outputPath },
      "memory extraction started, waiting for result",
    )

    let timedOut = false
    while (Date.now() - startedAt < EXTRACTION_TIMEOUT_MS) {
      await new Promise((r) => setTimeout(r, 2_000))
      try {
        const statuses = await client.getSessionStatus()
        const s = statuses[session.id]
        if (s && (s.type === "busy" || s.type === "retry")) continue
      } catch {
        continue
      }
      break
    }
    if (Date.now() - startedAt >= EXTRACTION_TIMEOUT_MS) timedOut = true

    const file = Bun.file(outputPath)
    const resultText = (await file.exists()) ? (await file.text()).trim() : null
    logger.info(
      { sessionId: session.id, sourceSessionId, resultLen: resultText?.length ?? 0 },
      "memory extraction file read",
    )

    const outcome = await processExtractionOutput(customAgentId, sourceSessionId, resultText)
    const owned =
      outcome.kind === "completed"
        ? await settleExtractionSuccess(sourceSessionId, claim.leaseUntil)
        : await settleExtractionFailure(sourceSessionId, claim.attempts, claim.leaseUntil)
    settled = true
    if (!owned)
      logger.warn({ sourceSessionId, outcome: outcome.kind }, "memory extraction settle skipped: claim superseded")

    await writeExtractionLog(customAgentId, {
      type: "extraction_run",
      sourceSessionId,
      result: outcome.kind,
      ...(outcome.kind === "completed"
        ? {
            actionCount: outcome.actionCount,
            rawCount: outcome.rawCount,
            rejectedCount: outcome.rejectedCount,
            applied: outcome.applied,
          }
        : { error: outcome.error }),
      timedOut,
      durationMs: Date.now() - startedAt,
      attempts: claim.attempts,
      settled: owned,
    })
    logger.info(
      { sessionId: session.id, sourceSessionId, outcome: outcome.kind, timedOut, attempts: claim.attempts },
      "memory extraction finished",
    )
  } catch (err) {
    logger.warn({ err, sourceSessionId }, "memory extraction failed")
    if (!settled) {
      await settleExtractionFailure(sourceSessionId, claim.attempts, claim.leaseUntil).catch(() => {})
    }
    await writeExtractionLog(customAgentId, {
      type: "extraction_run",
      sourceSessionId,
      result: "failed",
      error: err instanceof Error ? err.message : String(err),
      durationMs: Date.now() - startedAt,
      attempts: claim.attempts,
    })
  } finally {
    const debugKeep = process.env.MEMORY_DEBUG === "true"
    if (extractionSessionId && !debugKeep) {
      client.deleteSession(extractionSessionId).catch(() => {})
      db.delete(sessionsTable)
        .where(eq(sessionsTable.id, extractionSessionId))
        .catch(() => {})
    }
    if (!debugKeep) {
      try {
        await unlink(inputPath)
      } catch {}
      try {
        await unlink(outputPath)
      } catch {}
    }
    processNextExtraction(repoId)
  }
}

function processNextExtraction(repoId: string): void {
  const queue = pendingExtractions.get(repoId)
  if (!queue || queue.length === 0) {
    extractingRepos.delete(repoId)
    return
  }
  const next = queue.shift()!
  if (queue.length === 0) pendingExtractions.delete(repoId)

  const repoEntry = entries.find((e) => e.repoId === repoId)
  if (repoEntry) {
    startExtraction(repoId, repoEntry.client, next.sourceSessionId, next.customAgentId, next.mode).catch((err) => {
      logger.warn({ err, sourceSessionId: next.sourceSessionId }, "failed to start queued extraction")
      processNextExtraction(repoId)
    })
  } else {
    extractingRepos.delete(repoId)
  }
}

let pollCount = 0
let polling = false

export async function handleRateLimitRetry(
  client: RuntimeClient,
  repoId: string,
  sessionId: string,
  message: string,
  options?: { settleMs?: number },
): Promise<boolean> {
  if (!isUsageLimit(message)) return false

  if (!(await isPooledAccountSession(client, sessionId))) {
    logger.debug(
      { sessionId, repoId, pooledProvider: DEFAULT_ACCOUNT_PROVIDER },
      "skipping account switch on rate limit: session provider is not pooled",
    )
    return false
  }

  const dedupKey = `${sessionId}:${message.slice(0, 80)}`
  if (!dedup(dedupKey)) return false

  if (Date.now() - lastSwitchAt < RECENT_SWITCH_GUARD_MS) {
    logger.debug({ sessionId, repoId }, "skipping switch, recent switch guard active")
    await repromptSession(client, sessionId, options?.settleMs)
    return true
  }

  logger.info({ sessionId, repoId, message: message.slice(0, 120) }, "rate limit detected, switching account")

  const pool = getRegistry().accountPool
  if (!pool) {
    logger.warn({ sessionId }, "no account pool configured, cannot switch")
    return false
  }
  const activeId = await pool.getActiveId()
  await pool.reportLimit({ accountId: activeId ?? "", message })
  const result = await pool.acquire({ reason: "ratelimit", currentAccountId: activeId ?? "" })
  if (result.ok) {
    lastSwitchAt = Date.now()
    logger.info({ from: activeId, to: result.accountId, sessionId }, "account switched successfully")
    await repromptSession(client, sessionId, options?.settleMs)
    return true
  }
  logger.warn({ reason: result.reason, sessionId }, "account switch failed, session remains in retry")
  return false
}

export function resetSessionMonitorTestState(): void {
  handled.clear()
  repromptInFlight.clear()
  userAborted.clear()
  autoContinueCounts.clear()
  emptyRetryCounts.clear()
  idleResponseCounts.clear()
  lastUserMessageIds.clear()
  todoFingerprints.clear()
  prevStatuses.clear()
  lastSwitchAt = 0
}

async function pollOnce(): Promise<void> {
  if (polling) return
  polling = true
  try {
    pollCount++
    if (pollCount <= 3 || pollCount % 20 === 0) logger.info({ pollCount, repos: entries.length }, "poll tick")
    for (const { repoId, client } of entries) {
      if (!allowsAutomation(client)) continue
      let statuses: Record<string, SessionStatus>
      try {
        statuses = await client.getSessionStatus()
      } catch {
        continue
      }

      const activeCount = Object.keys(statuses).length
      if (activeCount > 0) logger.info({ repoId, activeCount }, "poll: active sessions found")

      const currentIds = new Set(Object.keys(statuses))
      for (const [sessionId, prev] of prevStatuses) {
        if (!currentIds.has(sessionId) && prev !== "idle") {
          prevStatuses.set(sessionId, "idle")
          {
            const pool = getRegistry().accountPool
            if (pool?.release && (await isPooledAccountSession(client, sessionId))) {
              const id = await pool.getActiveId()
              if (id) await pool.release(id)
            }
          }

          if (prev === "busy" || prev === "retry") {
            if (prev === "busy") {
              const shouldContinue = await detectTruncation(client, sessionId)
              if (shouldContinue) {
                await autoContinueSession(client, sessionId)
                continue
              }
            }

            if (await handleEmptyResponse(client, sessionId)) {
              continue
            }
            void recordInboxEvent({ sessionId, repoId, eventType: "completed" })
          }
        }
      }

      for (const [sessionId, status] of Object.entries(statuses)) {
        const prev = prevStatuses.get(sessionId)
        prevStatuses.set(sessionId, status.type)

        if (status.type === "idle") {
          {
            const pool = getRegistry().accountPool
            if (pool?.release && (await isPooledAccountSession(client, sessionId))) {
              const id = await pool.getActiveId()
              if (id) await pool.release(id)
            }
          }

          if (prev === "busy" || prev === "retry") {
            if (prev === "busy") {
              const shouldContinue = await detectTruncation(client, sessionId)
              if (shouldContinue) {
                await autoContinueSession(client, sessionId)
                continue
              }
            }

            if (await handleEmptyResponse(client, sessionId)) {
              continue
            }
            void recordInboxEvent({ sessionId, repoId, eventType: "completed" })
          }

          continue
        }

        if (status.type !== "retry") continue

        if (userAborted.has(sessionId)) {
          logger.debug({ sessionId }, "skipping retry handling: user aborted")
          continue
        }

        const message = (status as { message?: string }).message ?? ""
        await handleRateLimitRetry(client, repoId, sessionId, message)
      }
    }
  } finally {
    polling = false
  }
}

async function runExtractionScan(): Promise<void> {
  if (extractionScanInProgress) {
    logger.warn("memory extraction scan already in progress, skipping")
    return
  }
  extractionScanInProgress = true
  try {
    const { due, skippedStale } = await listExtractableSessions()

    let enqueued = 0
    for (const { id: sessionId } of due) {
      if (enqueued >= EXTRACTION_MAX_PER_SCAN) break
      for (const { repoId, client } of entries) {
        if (!allowsAutomation(client)) continue
        try {
          await client.getSession(sessionId)
          triggerMemoryExtraction(repoId, client, sessionId).catch((err) =>
            logger.warn({ err, sessionId }, "scheduled memory extraction failed"),
          )
          enqueued++
          break
        } catch {}
      }
    }

    const capped = enqueued >= EXTRACTION_MAX_PER_SCAN
    await writeScanLog({ type: "extraction_scan", due: due.length, enqueued, skippedStale, capped })
    logger.info({ due: due.length, enqueued, skippedStale, capped }, "memory extraction scan: sessions enqueued")
  } finally {
    extractionScanInProgress = false
  }
}

export const sessionMonitor = {
  markAborted(sessionId: string): void {
    userAborted.add(sessionId)
    logger.info({ sessionId }, "session marked as user-aborted, monitor will skip retry")
  },

  extractMemory(sourceSessionId: string): void {
    const tryAll = async () => {
      for (const { repoId, client } of entries) {
        if (!allowsAutomation(client)) continue
        try {
          await client.getSession(sourceSessionId)
          await triggerMemoryExtraction(repoId, client, sourceSessionId, "manual")
          return
        } catch {}
      }
      logger.warn({ sourceSessionId }, "no running process found for session")
    }
    tryAll().catch((err) => logger.warn({ err, sourceSessionId }, "manual memory extraction failed"))
  },

  register(repoId: string, runtimeType: string, client: RuntimeClient): void {
    if (!allowsAutomation(client)) {
      logger.info({ repoId, runtimeType }, "session monitor: automation disabled for runtime")
      return
    }
    if (entries.some((e) => e.repoId === repoId && e.runtimeType === runtimeType)) return
    entries.push({ repoId, runtimeType, client })
    logger.info({ repoId, runtimeType }, "session monitor: registered")
  },

  unregister(repoId: string, runtimeType?: string): void {
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]
      if (entry.repoId === repoId && (!runtimeType || entry.runtimeType === runtimeType)) {
        entries.splice(i, 1)
      }
    }
  },

  start(): void {
    if (timer) return
    timer = setInterval(() => {
      pollOnce().catch((err) => logger.error({ err }, "session monitor poll error"))
    }, POLL_INTERVAL_MS)

    if (!extractionScanTimer) {
      const runExtractionAndConsolidation = async () => {
        await runExtractionScan()
        await runMemoryConsolidation(entries)
      }
      extractionScanTimer = setInterval(() => {
        runExtractionAndConsolidation().catch((err) =>
          logger.error({ err }, "memory extraction/consolidation scan error"),
        )
      }, EXTRACTION_SCAN_INTERVAL_MS)
      setTimeout(() => {
        runExtractionAndConsolidation().catch((err) =>
          logger.error({ err }, "initial memory extraction/consolidation scan error"),
        )
      }, 60_000)
    }

    logger.info("session monitor started")
  },

  stop(): void {
    if (timer) {
      clearInterval(timer)
      timer = undefined
    }
    if (extractionScanTimer) {
      clearInterval(extractionScanTimer)
      extractionScanTimer = undefined
    }
    entries.length = 0
    autoContinueCounts.clear()
    emptyRetryCounts.clear()
    idleResponseCounts.clear()
    lastUserMessageIds.clear()
    todoFingerprints.clear()
    userAborted.clear()
    pendingExtractions.clear()
    extractingRepos.clear()
    logger.info("session monitor stopped")
  },
}
