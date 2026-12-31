import { and, asc, desc, eq, isNull } from "drizzle-orm"
import { capabilitiesFor, isSessionConfigRuntime } from "../core/runtime-capabilities"
import { runtimeDiscovery } from "../core/runtime-discovery"
import type { PromptFile, Session } from "../core/runtime-types"
import { db } from "../db/index"
import {
  agentMemories,
  customAgentFragments,
  customAgents,
  promptFragments,
  repos,
  sessions as sessionsTable,
} from "../db/schema"
import { logger } from "../middleware/logger"
import { autoAssignIssue, buildIssueContext } from "../routes/sessions/issue-context"
import { resolveAgentConfigForRuntime } from "./agent-runtime-config"
import { resolveAgent } from "./agent-validator"
import { ensureCommanderAgentWorkspace, isCommanderWorkspaceId } from "./commander-service"
import { DEFAULT_VARIANT } from "./config"
import {
  formatUpstreamHandoffsBlock,
  type HandoffFilePayload,
  type HandoffReference,
  materializeHandoffFile,
  parseMarkdownSections,
} from "./delegation-handoff"
import { recordInboxEvent, registerSessionInboxPolicy, truncatePreview } from "./inbox-service"
import { runtimeManager } from "./process-manager"
import { type InboxNotifyPolicy, shouldNotifyInboxForScheduledTask } from "./scheduled-task-logic"
import { deriveSessionTitle } from "./session-title"
import { workspaceManager } from "./workspace-manager"

export interface LaunchSessionParams {
  repoId: string
  message?: string
  title?: string
  agent?: string
  model?: string
  variant?: string
  issueId?: string
  customAgentId?: string
  runtimeType?: string
  files?: PromptFile[]
  configOptions?: Array<{ configId: string; value: string }>
  inboxNotifyPolicy?: InboxNotifyPolicy
  isDelegatedTask?: boolean
  useWorktree?: boolean
  handoffFiles?: HandoffFilePayload[]
}

export interface LaunchSessionResult {
  session: Session
  agent?: string
  issueId: string | null
  customAgentId: string | null
  workspaceId: string | null
  runtimeType: string
  runtimeSessionId: string
}

export class SessionLaunchError extends Error {
  readonly status: number

  constructor(message: string, status = 400) {
    super(message)
    this.name = "SessionLaunchError"
    this.status = status
  }
}

/**
 * Shared session creation & prompt launch pipeline used by both the REST API
 * (`POST /api/repos/:repoId/sessions`) and the scheduled task engine.
 */
export async function launchSession(params: LaunchSessionParams): Promise<LaunchSessionResult> {
  const { repoId } = params
  if (!repoId) {
    throw new SessionLaunchError("Missing repoId", 400)
  }

  const [repo] = await db.select().from(repos).where(eq(repos.id, repoId))
  if (!repo) {
    throw new SessionLaunchError("Repo not found", 404)
  }

  const message = typeof params.message === "string" ? params.message.trim() : ""
  const files = params.files ?? []
  const hasFiles = files.length > 0
  const hasContext = Boolean(params.issueId) || Boolean(params.customAgentId)

  if (!message && !hasContext && !hasFiles) {
    throw new SessionLaunchError(
      "Either a non-empty 'message', an 'issueId', a 'customAgentId', or a file is required",
      400,
    )
  }

  const customAgentRow = params.customAgentId
    ? (await db.select().from(customAgents).where(eq(customAgents.id, params.customAgentId)))[0]
    : undefined

  // 3-tier runtime resolution: explicit manual override > Custom Agent binding > Repo default > active default
  const catalog = await runtimeDiscovery.getCatalog()
  const runtimeType =
    params.runtimeType ?? customAgentRow?.runtimeType ?? repo.runtimeType ?? catalog.defaultRuntime ?? "opencode"
  const runtimeStatus = catalog.runtimes.find((r) => r.id === runtimeType)
  if (runtimeStatus && !runtimeStatus.available) {
    throw new SessionLaunchError(
      runtimeStatus.installed
        ? `${runtimeStatus.name} 当前已停用或版本不满足要求，请在「系统设置 → 执行引擎」中启用，或切换到其他可用引擎`
        : `${runtimeStatus.name} 尚未安装，请在「系统设置 → 执行引擎」中查看安装指引，或切换到其他可用引擎`,
      400,
    )
  }
  const isAntigravity = runtimeType === "antigravity"
  const isClaudeCode = runtimeType === "claude-code"
  const usesSessionConfig = isSessionConfigRuntime(runtimeType)
  const runtimeCaps = capabilitiesFor(runtimeType)

  if (usesSessionConfig && !message && !customAgentRow && !hasFiles) {
    throw new SessionLaunchError(
      `A non-empty message or image attachment is required for the ${runtimeType} runtime`,
      400,
    )
  }

  const resolvedProfile = resolveAgentConfigForRuntime({
    agent: customAgentRow,
    runtimeType,
    isCommanderWorkspace: isCommanderWorkspaceId(repoId),
    isDelegatedTask: params.isDelegatedTask === true,
  })

  let agent = usesSessionConfig ? resolvedProfile.baseAgent : (params.agent ?? resolvedProfile.baseAgent)
  const model = usesSessionConfig ? undefined : (params.model ?? resolvedProfile.model)
  const effectiveVariant = usesSessionConfig
    ? undefined
    : (params.variant ?? resolvedProfile.variant ?? DEFAULT_VARIANT)
  let systemPrompt: string | undefined
  let systemPromptPosition = -1
  let customAgentId: string | null = null
  let memoryEnabled = false

  const requestedTitle = params.title?.trim() ?? ""
  const fallbackFileTitle = hasFiles ? files[0]?.filename?.trim() || "图片对话" : ""
  const initialTitle =
    requestedTitle || (usesSessionConfig ? deriveSessionTitle(message || fallbackFileTitle) : "") || undefined

  if (customAgentRow) {
    customAgentId = customAgentRow.id
    memoryEnabled = customAgentRow.memoryEnabled === 1
    if (customAgentRow.systemPrompt) systemPrompt = customAgentRow.systemPrompt
    systemPromptPosition = customAgentRow.systemPromptPosition
  }

  const parts: string[] = []
  if (customAgentId) {
    const frags = await db
      .select({ content: promptFragments.content })
      .from(customAgentFragments)
      .innerJoin(promptFragments, eq(customAgentFragments.fragmentId, promptFragments.id))
      .where(eq(customAgentFragments.customAgentId, customAgentId))
      .orderBy(asc(customAgentFragments.position))
    for (const f of frags) {
      if (f.content) parts.push(f.content)
    }
  }
  if (systemPrompt) {
    const insertAt =
      systemPromptPosition >= 0 && systemPromptPosition <= parts.length ? systemPromptPosition : parts.length
    parts.splice(insertAt, 0, systemPrompt)
  }
  if (customAgentId && memoryEnabled) {
    const memories = await db
      .select()
      .from(agentMemories)
      .where(and(eq(agentMemories.customAgentId, customAgentId), isNull(agentMemories.supersededBy)))
      .orderBy(desc(agentMemories.importance), desc(agentMemories.updatedAt))
      .limit(15)
    if (memories.length > 0) {
      const memBlock = memories.map((m) => `[${m.category}] ${m.content}`).join("\n\n")
      parts.push(
        `[AGENT MEMORY]\n以下是你从历史 session 中积累的经验。\n如果以下经验与当前任务要求冲突，以当前任务为准。\n\n${memBlock}\n[/AGENT MEMORY]`,
      )
    }
  }
  if (params.issueId && runtimeCaps.issueContext) {
    const context = await buildIssueContext(params.issueId)
    if (context) parts.push(context)
  }
  if (params.handoffFiles && params.handoffFiles.length > 0) {
    const refs: HandoffReference[] = []
    for (const hf of params.handoffFiles) {
      if (!hf.markdown?.trim()) continue
      const filePath = materializeHandoffFile(hf.delegationId, hf.markdown, {
        title: hf.title,
        repoName: hf.repoName,
      })
      refs.push({
        delegationId: hf.delegationId,
        title: hf.title,
        repoName: hf.repoName,
        totalChars: hf.markdown.length,
        filePath,
        sections: parseMarkdownSections(hf.markdown),
      })
    }
    const handoffBlock = formatUpstreamHandoffsBlock(refs)
    if (handoffBlock) parts.push(handoffBlock)
  }
  if (message) parts.push(message)

  const client = await runtimeManager.ensureRuntime(repoId, repo.localPath, runtimeType)
  if (repo.status !== "active") {
    await db.update(repos).set({ status: "active", updatedAt: Date.now() }).where(eq(repos.id, repoId))
  }
  if (!usesSessionConfig) {
    agent = await resolveAgent(client, agent)
  }

  const isCommander = customAgentRow?.role === "commander" || isCommanderWorkspaceId(repoId)

  let workspaceId: string | null = null
  let cwd = repo.localPath

  const shouldUseWorktree =
    !isCommander && (params.useWorktree === true || (params.useWorktree !== false && Boolean(repo.worktreeEnabled)))

  if (isCommander) {
    cwd = ensureCommanderAgentWorkspace(customAgentId, {
      agentName: customAgentRow?.name,
    })
  } else if (shouldUseWorktree) {
    const workspace = await workspaceManager.create(repoId, repo.localPath, undefined, runtimeType)
    workspaceId = workspace.id
    cwd = workspace.localPath
    const hydratedLine =
      workspace.hydratedPaths.length > 0
        ? `\nPre-hydrated (CoW isolated, safe to modify without affecting main workspace): ${workspace.hydratedPaths.join(", ")} — ready to run tests/builds directly without reinstalling unless lockfiles change.`
        : ""
    if (!isAntigravity) {
      parts.unshift(
        `[WORKSPACE]\nYour working directory for this session is: ${workspace.localPath}\nYou are on branch: ${workspace.branch} (this is a temporary branch name).\nAll file operations (read, write, edit, grep, glob) must use this directory as the base path.\nWhen committing, work within this directory.\nWhen creating a pull request, you MUST use a descriptive semantic branch name for the head parameter (e.g. "feature/add-auth", "fix/login-bug"), NOT the current temporary branch name "${workspace.branch}". The system will automatically rename the branch for you.${hydratedLine}\n[/WORKSPACE]`,
      )
    } else if (workspace.hydratedPaths.length > 0) {
      parts.unshift(
        `[WORKSPACE]\nIsolated git worktree already created at: ${workspace.localPath} (branch: ${workspace.branch}).${hydratedLine}\n[/WORKSPACE]`,
      )
    }
  }

  if (isCommander && cwd !== client.directory) {
    runtimeManager.injectMcp?.(cwd, repoId, runtimeType, undefined, { isCommander: true })
  }
  const sessionClient = isCommander && cwd !== client.directory ? client.withDirectory(cwd) : client

  const prompt = parts.join("\n\n---\n\n")

  let session: Session
  try {
    session = await sessionClient.createSession({
      agent,
      title: initialTitle,
      cwd,
      isCommander,
      isDelegatedTask: params.isDelegatedTask === true,
    })
  } catch (e) {
    if (workspaceId) await workspaceManager.remove(workspaceId).catch(() => {})
    throw e
  }

  const now = Date.now()
  await db
    .insert(sessionsTable)
    .values({
      id: session.id,
      title: requestedTitle,
      repoId,
      workspaceId,
      issueId: params.issueId ?? null,
      customAgentId,
      agent: agent ?? null,
      model: session.model ?? null,
      directory: cwd,
      runtimeType,
      runtimeSessionId: session.runtimeSessionId ?? session.id,
      inboxNotifyPolicy: params.inboxNotifyPolicy ?? null,
      timeCreated: now,
      timeUpdated: now,
    })
    .onConflictDoUpdate({
      target: sessionsTable.id,
      set: {
        repoId,
        workspaceId,
        issueId: params.issueId ?? null,
        customAgentId,
        ...(params.inboxNotifyPolicy ? { inboxNotifyPolicy: params.inboxNotifyPolicy } : {}),
        timeUpdated: now,
      },
    })

  // Merge resolved per-runtime Custom Agent / role defaults with explicit request overrides
  const effectiveConfigOptions: Array<{ configId: string; value: string }> = []
  if (usesSessionConfig) {
    const merged = new Map<string, string>()
    if (resolvedProfile.model) merged.set("model", resolvedProfile.model)
    if (resolvedProfile.variant) merged.set("thought_level", resolvedProfile.variant)
    if (resolvedProfile.mode) merged.set("mode", resolvedProfile.mode)
    for (const opt of params.configOptions ?? []) {
      merged.set(opt.configId, opt.value)
    }
    for (const [configId, value] of merged) {
      effectiveConfigOptions.push({ configId, value })
    }
  } else if (params.configOptions?.length) {
    effectiveConfigOptions.push(...params.configOptions)
  }

  if (params.inboxNotifyPolicy) {
    registerSessionInboxPolicy(session.id, params.inboxNotifyPolicy)
  }

  try {
    if (effectiveConfigOptions.length > 0 && sessionClient.setConfigOption) {
      for (const opt of effectiveConfigOptions) {
        await sessionClient.setConfigOption(session.id, opt.configId, opt.value)
      }
      session = await sessionClient.getSession(session.id).catch(() => session)
    }
    await sessionClient.prompt(
      session.id,
      prompt,
      usesSessionConfig ? { files } : { agent, model, variant: effectiveVariant, files },
    )
  } catch (e) {
    logger.error({ err: e, sessionId: session.id, agent, model }, "prompt failed after session creation, cleaning up")
    await sessionClient
      .deleteSession(session.id)
      .catch((cleanupErr) =>
        logger.error({ err: cleanupErr, sessionId: session.id }, "failed to delete runtime session during cleanup"),
      )
    await db
      .delete(sessionsTable)
      .where(eq(sessionsTable.id, session.id))
      .catch((cleanupErr) =>
        logger.error({ err: cleanupErr, sessionId: session.id }, "failed to delete DB session during cleanup"),
      )
    if (workspaceId) {
      await workspaceManager
        .remove(workspaceId)
        .catch((cleanupErr) =>
          logger.error({ err: cleanupErr, workspaceId }, "failed to remove workspace during cleanup"),
        )
    }
    throw e
  }

  if (params.issueId) {
    autoAssignIssue(repo, params.issueId).catch((err) =>
      logger.warn({ err, issueId: params.issueId }, "auto-assign issue failed"),
    )
  }

  if (!params.inboxNotifyPolicy || shouldNotifyInboxForScheduledTask(params.inboxNotifyPolicy, "running")) {
    void recordInboxEvent({
      sessionId: session.id,
      repoId,
      eventType: "running",
      previewText: truncatePreview(message || requestedTitle || ""),
    })
  }

  return {
    session,
    agent,
    issueId: params.issueId ?? null,
    customAgentId,
    workspaceId,
    runtimeType,
    runtimeSessionId: session.runtimeSessionId ?? session.id,
  }
}
