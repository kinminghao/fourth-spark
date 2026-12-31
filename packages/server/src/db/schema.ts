import {
  type AnyPgColumn,
  bigint,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  real,
  text,
  uniqueIndex,
} from "drizzle-orm/pg-core"

export const repos = pgTable(
  "repos",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    gitUrl: text("git_url").notNull(),
    localPath: text("local_path").notNull(),
    runtimeType: text("runtime_type").default("opencode"),
    port: integer("port"),
    status: text("status").notNull().default("inactive"),
    worktreeEnabled: integer("worktree_enabled").notNull().default(0),
    kind: text("kind").notNull().default("repo"), // "repo" | "commander"
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (t) => [uniqueIndex("repos_local_path_idx").on(t.localPath)],
)

export const workspaces = pgTable(
  "workspaces",
  {
    id: text("id").primaryKey(),
    repoId: text("repo_id")
      .notNull()
      .references(() => repos.id, { onDelete: "cascade" }),
    branch: text("branch").notNull(),
    localPath: text("local_path").notNull(),
    baseBranch: text("base_branch").notNull().default("main"),
    status: text("status").notNull().default("active"),
    port: integer("port"),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (t) => [
    index("workspaces_repo_idx").on(t.repoId),
    uniqueIndex("workspaces_local_path_idx").on(t.localPath),
    index("workspaces_status_idx").on(t.repoId, t.status),
  ],
)

export const milestones = pgTable(
  "milestones",
  {
    id: text("id").primaryKey(),
    repoId: text("repo_id")
      .notNull()
      .references(() => repos.id, { onDelete: "cascade" }),
    number: integer("number").notNull(),
    title: text("title").notNull(),
    description: text("description"),
    state: text("state").notNull().default("open"),
    dueOn: bigint("due_on", { mode: "number" }),
    openIssues: integer("open_issues").notNull().default(0),
    closedIssues: integer("closed_issues").notNull().default(0),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (t) => [uniqueIndex("milestones_repo_number_idx").on(t.repoId, t.number), index("milestones_repo_idx").on(t.repoId)],
)

export const issues = pgTable(
  "issues",
  {
    id: text("id").primaryKey(),
    repoId: text("repo_id")
      .notNull()
      .references(() => repos.id, { onDelete: "cascade" }),
    parentId: text("parent_id").references((): AnyPgColumn => issues.id, { onDelete: "set null" }),
    number: integer("number").notNull(),
    title: text("title").notNull(),
    body: text("body"),
    state: text("state").notNull().default("open"),
    labels: jsonb("labels").$type<Array<{ id: number; name: string; color: string }>>(),
    milestoneId: text("milestone_id").references(() => milestones.id, { onDelete: "set null" }),
    htmlUrl: text("html_url"),
    authorLogin: text("author_login"),
    authorAvatar: text("author_avatar"),
    assignees: jsonb("assignees").$type<Array<{ login: string; avatar_url: string }>>(),
    commentCount: integer("comment_count").notNull().default(0),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (t) => [
    uniqueIndex("issues_repo_number_idx").on(t.repoId, t.number),
    index("issues_repo_state_idx").on(t.repoId, t.state, t.updatedAt),
    index("issues_parent_idx").on(t.parentId),
    index("issues_milestone_idx").on(t.milestoneId),
  ],
)

export const promptFragments = pgTable(
  "prompt_fragments",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    content: text("content").notNull().default(""),
    repoId: text("repo_id").references(() => repos.id, { onDelete: "cascade" }),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (t) => [index("prompt_fragments_repo_idx").on(t.repoId)],
)

export type AgentRuntimeConfig = {
  baseAgent?: string | null
  model?: string | null
  variant?: string | null
  mode?: string | null
}

export type AgentRuntimeConfigs = Partial<Record<string, AgentRuntimeConfig>>

export const customAgents = pgTable(
  "custom_agents",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    runtimeType: text("runtime_type"),
    baseAgent: text("base_agent").notNull(),
    model: text("model"),
    variant: text("variant"),
    mode: text("mode"),
    runtimeConfigs: jsonb("runtime_configs").$type<AgentRuntimeConfigs>().notNull().default({}),
    systemPrompt: text("system_prompt").notNull().default(""),
    systemPromptPosition: integer("system_prompt_position").notNull().default(-1),
    role: text("role").notNull().default("worker"), // "worker" | "commander"
    isSystem: integer("is_system").notNull().default(0),
    memoryEnabled: integer("memory_enabled").notNull().default(1),
    memoryModel: text("memory_model"),
    repoId: text("repo_id").references(() => repos.id, { onDelete: "cascade" }),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (t) => [index("custom_agents_repo_idx").on(t.repoId)],
)

export const customAgentFragments = pgTable(
  "custom_agent_fragments",
  {
    customAgentId: text("custom_agent_id")
      .notNull()
      .references(() => customAgents.id, { onDelete: "cascade" }),
    fragmentId: text("fragment_id")
      .notNull()
      .references(() => promptFragments.id, { onDelete: "cascade" }),
    position: integer("position").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.customAgentId, t.fragmentId] })],
)

export const sessions = pgTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    parentId: text("parent_id").references((): AnyPgColumn => sessions.id, { onDelete: "set null" }),
    repoId: text("repo_id").references(() => repos.id, { onDelete: "set null" }),
    workspaceId: text("workspace_id").references(() => workspaces.id, { onDelete: "set null" }),
    issueId: text("issue_id").references(() => issues.id, { onDelete: "set null" }),
    customAgentId: text("custom_agent_id").references(() => customAgents.id, { onDelete: "set null" }),
    title: text("title").notNull().default(""),
    agent: text("agent"),
    model: jsonb("model").$type<{ providerID?: string; modelID?: string; variant?: string; mode?: string }>(),
    directory: text("directory"),
    runtimeType: text("runtime_type").notNull().default("opencode"),
    runtimeSessionId: text("runtime_session_id"),
    cost: real("cost").notNull().default(0),
    tokensInput: bigint("tokens_input", { mode: "number" }).notNull().default(0),
    tokensOutput: bigint("tokens_output", { mode: "number" }).notNull().default(0),
    tokensReasoning: bigint("tokens_reasoning", { mode: "number" }).notNull().default(0),
    tokensCacheRead: bigint("tokens_cache_read", { mode: "number" }).notNull().default(0),
    tokensCacheWrite: bigint("tokens_cache_write", { mode: "number" }).notNull().default(0),
    userId: text("user_id"),
    completedAt: bigint("completed_at", { mode: "number" }),
    pinnedAt: bigint("pinned_at", { mode: "number" }),
    inboxNotifyPolicy: text("inbox_notify_policy"), // "always" | "errors_only" | "never" | null
    timeCreated: bigint("time_created", { mode: "number" }).notNull(),
    timeUpdated: bigint("time_updated", { mode: "number" }).notNull(),
    // Memory extraction cursor state. `lastExtractionAt` is a snapshot of `timeUpdated`
    // taken at claim time (same runtime clock); `extractionAttempts` counts consecutive
    // failed attempts for the current content version; `extractionRetryAt` is the next
    // allowed run time and doubles as an in-flight lease (null = no pending retry).
    lastExtractionAt: bigint("last_extraction_at", { mode: "number" }),
    extractionAttempts: integer("extraction_attempts").notNull().default(0),
    extractionRetryAt: bigint("extraction_retry_at", { mode: "number" }),
  },
  (t) => [
    index("sessions_user_idx").on(t.userId),
    index("sessions_time_created_idx").on(t.timeCreated),
    index("sessions_repo_idx").on(t.repoId, t.timeUpdated),
    index("sessions_repo_runtime_idx").on(t.repoId, t.runtimeType),
    index("sessions_workspace_idx").on(t.workspaceId),
    index("sessions_issue_idx").on(t.issueId),
    index("sessions_custom_agent_idx").on(t.customAgentId),
  ],
)

export const messages = pgTable(
  "messages",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    role: text("role").notNull(),
    agent: text("agent"),
    model: text("model"),
    provider: text("provider"),
    variant: text("variant"),
    cost: real("cost"),
    timeCreated: bigint("time_created", { mode: "number" }).notNull(),
    timeUpdated: bigint("time_updated", { mode: "number" }).notNull(),
  },
  (t) => [index("messages_session_idx").on(t.sessionId, t.timeCreated)],
)

export const parts = pgTable(
  "parts",
  {
    id: text("id").primaryKey(),
    messageId: text("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    data: jsonb("data").notNull().$type<Record<string, unknown>>(),
    timeCreated: bigint("time_created", { mode: "number" }).notNull(),
    timeUpdated: bigint("time_updated", { mode: "number" }).notNull(),
  },
  (t) => [index("parts_message_idx").on(t.messageId), index("parts_session_idx").on(t.sessionId)],
)

export type MemoryVersion = {
  content: string
  importance: number
  category: string
  action: "create" | "update" | "merge" | "decay" | "reinforce" | "manual"
  ts: number
  source?: string
}

export const agentMemories = pgTable(
  "agent_memories",
  {
    id: text("id").primaryKey(),
    customAgentId: text("custom_agent_id")
      .notNull()
      .references(() => customAgents.id, { onDelete: "cascade" }),
    sessionId: text("session_id").references(() => sessions.id, { onDelete: "set null" }),
    mergedFrom: jsonb("merged_from").$type<string[]>(),
    content: text("content").notNull(),
    category: text("category").notNull().default("general"),
    importance: real("importance").notNull().default(0.5),
    supersededBy: text("superseded_by"),
    history: jsonb("history").$type<MemoryVersion[]>().default([]),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (t) => [
    index("agent_memories_agent_idx").on(t.customAgentId, t.supersededBy),
    index("agent_memories_category_idx").on(t.customAgentId, t.category),
    index("agent_memories_active_idx").on(t.customAgentId, t.importance),
  ],
)

export const settings = pgTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
})

export const gitHosts = pgTable(
  "git_hosts",
  {
    id: text("id").primaryKey(),
    host: text("host").notNull(),
    platform: text("platform").notNull().default("gitea"),
    name: text("name").notNull(),
    token: text("token").notNull(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (t) => [uniqueIndex("git_hosts_host_idx").on(t.host)],
)

export const issueComments = pgTable(
  "issue_comments",
  {
    id: text("id").primaryKey(),
    issueId: text("issue_id")
      .notNull()
      .references(() => issues.id, { onDelete: "cascade" }),
    repoId: text("repo_id")
      .notNull()
      .references(() => repos.id, { onDelete: "cascade" }),
    authorLogin: text("author_login").notNull(),
    authorAvatar: text("author_avatar"),
    body: text("body").notNull(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (t) => [index("issue_comments_issue_idx").on(t.issueId), index("issue_comments_repo_idx").on(t.repoId)],
)

export const tags = pgTable(
  "tags",
  {
    id: text("id").primaryKey(),
    repoId: text("repo_id")
      .notNull()
      .references(() => repos.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    color: text("color").notNull().default("6b7280"),
    description: text("description"),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
  },
  (t) => [uniqueIndex("tags_repo_name_idx").on(t.repoId, t.name), index("tags_repo_idx").on(t.repoId)],
)

export const issueTags = pgTable(
  "issue_tags",
  {
    issueId: text("issue_id")
      .notNull()
      .references(() => issues.id, { onDelete: "cascade" }),
    tagId: text("tag_id")
      .notNull()
      .references(() => tags.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.issueId, t.tagId] }), index("issue_tags_tag_idx").on(t.tagId)],
)

export const pullRequests = pgTable(
  "pull_requests",
  {
    id: text("id").primaryKey(),
    repoId: text("repo_id")
      .notNull()
      .references(() => repos.id, { onDelete: "cascade" }),
    number: integer("number").notNull(),
    title: text("title").notNull(),
    body: text("body"),
    state: text("state").notNull().default("open"),
    headBranch: text("head_branch").notNull(),
    baseBranch: text("base_branch").notNull(),
    labels: jsonb("labels").$type<Array<{ id: number; name: string; color: string }>>(),
    htmlUrl: text("html_url"),
    authorLogin: text("author_login"),
    authorAvatar: text("author_avatar"),
    assignees: jsonb("assignees").$type<Array<{ login: string; avatar_url: string }>>(),
    mergeable: text("mergeable"),
    draft: integer("draft").notNull().default(0),
    commentCount: integer("comment_count").notNull().default(0),
    additions: integer("additions"),
    deletions: integer("deletions"),
    changedFilesCount: integer("changed_files_count"),
    commitCount: integer("commit_count"),
    diffStats:
      jsonb("diff_stats").$type<Array<{ filename: string; status: string; additions: number; deletions: number }>>(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
    mergedAt: bigint("merged_at", { mode: "number" }),
  },
  (t) => [
    uniqueIndex("pull_requests_repo_number_idx").on(t.repoId, t.number),
    index("pull_requests_repo_state_idx").on(t.repoId, t.state),
  ],
)

export const prIssueLinks = pgTable(
  "pr_issue_links",
  {
    prId: text("pr_id")
      .notNull()
      .references(() => pullRequests.id, { onDelete: "cascade" }),
    issueId: text("issue_id")
      .notNull()
      .references(() => issues.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.prId, t.issueId] }), index("pr_issue_links_issue_idx").on(t.issueId)],
)

export const sessionLinks = pgTable(
  "session_links",
  {
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    type: text("type").notNull(), // "issue" | "pr"
    targetId: text("target_id").notNull(), // issues.id or pullRequests.id
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.sessionId, t.type, t.targetId] }),
    index("session_links_session_idx").on(t.sessionId),
    index("session_links_target_idx").on(t.type, t.targetId),
  ],
)

export const todos = pgTable(
  "todos",
  {
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    content: text("content").notNull(),
    status: text("status").notNull(),
    priority: text("priority").notNull().default("medium"),
    timeCreated: bigint("time_created", { mode: "number" }).notNull(),
    timeUpdated: bigint("time_updated", { mode: "number" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.sessionId, t.position] })],
)

export const inboxStates = pgTable(
  "inbox_states",
  {
    itemKey: text("item_key").primaryKey(), // "session:<id>" | "issue:<id>" | "pr:<id>"
    itemType: text("item_type").notNull().default("session"),
    repoId: text("repo_id")
      .notNull()
      .references(() => repos.id, { onDelete: "cascade" }),
    sessionId: text("session_id").references(() => sessions.id, { onDelete: "cascade" }),
    issueId: text("issue_id").references(() => issues.id, { onDelete: "cascade" }),
    prId: text("pr_id").references(() => pullRequests.id, { onDelete: "cascade" }),
    triageStatus: text("triage_status").notNull().default("inbox"), // "inbox" | "bookmarked" | "snoozed" | "archived"
    eventType: text("event_type").notNull().default("completed"), // "needs_input" | "error" | "completed" | "running" | "issue_comment" | "issue_updated" | "pr_opened" | "pr_conflict" | "pr_comment"
    previewText: text("preview_text").notNull().default(""),
    snoozedUntil: bigint("snoozed_until", { mode: "number" }),
    readAt: bigint("read_at", { mode: "number" }),
    archivedAt: bigint("archived_at", { mode: "number" }),
    bookmarkedAt: bigint("bookmarked_at", { mode: "number" }),
    lastEventAt: bigint("last_event_at", { mode: "number" }).notNull(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (t) => [
    index("inbox_states_triage_idx").on(t.triageStatus, t.lastEventAt),
    index("inbox_states_repo_idx").on(t.repoId, t.triageStatus),
    index("inbox_states_session_idx").on(t.sessionId),
    index("inbox_states_issue_idx").on(t.issueId),
    index("inbox_states_pr_idx").on(t.prId),
    index("inbox_states_snoozed_idx").on(t.snoozedUntil),
    index("inbox_states_bookmarked_idx").on(t.bookmarkedAt),
  ],
)

export const scheduledTasks = pgTable(
  "scheduled_tasks",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    repoId: text("repo_id")
      .notNull()
      .references(() => repos.id, { onDelete: "cascade" }),
    customAgentId: text("custom_agent_id").references(() => customAgents.id, { onDelete: "set null" }),
    agent: text("agent"),
    runtimeType: text("runtime_type"),
    prompt: text("prompt").notNull(),
    scheduleType: text("schedule_type").notNull().default("cron"), // "cron" | "once"
    cronExpr: text("cron_expr"),
    runAt: bigint("run_at", { mode: "number" }),
    timezone: text("timezone").notNull().default("UTC"),
    enabled: integer("enabled").notNull().default(1),
    overlapPolicy: text("overlap_policy").notNull().default("skip"), // "skip" | "allow"
    inboxNotifyPolicy: text("inbox_notify_policy").notNull().default("errors_only"), // "always" | "errors_only" | "never"
    maxConsecutiveFailures: integer("max_consecutive_failures").notNull().default(3),
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    createdBy: text("created_by").notNull().default("user"), // "user" | "ai"
    createdBySessionId: text("created_by_session_id").references(() => sessions.id, { onDelete: "set null" }),
    lastRunAt: bigint("last_run_at", { mode: "number" }),
    lastStatus: text("last_status"), // "running" | "succeeded" | "failed" | "skipped"
    lastError: text("last_error"),
    lastSessionId: text("last_session_id").references(() => sessions.id, { onDelete: "set null" }),
    nextRunAt: bigint("next_run_at", { mode: "number" }),
    runCount: integer("run_count").notNull().default(0),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (t) => [
    index("scheduled_tasks_due_idx").on(t.enabled, t.nextRunAt),
    index("scheduled_tasks_repo_idx").on(t.repoId),
    index("scheduled_tasks_agent_idx").on(t.customAgentId),
  ],
)

export const scheduledTaskRuns = pgTable(
  "scheduled_task_runs",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => scheduledTasks.id, { onDelete: "cascade" }),
    sessionId: text("session_id").references(() => sessions.id, { onDelete: "set null" }),
    triggerType: text("trigger_type").notNull().default("schedule"), // "schedule" | "manual"
    status: text("status").notNull().default("running"), // "running" | "succeeded" | "failed" | "skipped"
    error: text("error"),
    startedAt: bigint("started_at", { mode: "number" }).notNull(),
    finishedAt: bigint("finished_at", { mode: "number" }),
  },
  (t) => [
    index("scheduled_task_runs_task_idx").on(t.taskId, t.startedAt),
    index("scheduled_task_runs_status_idx").on(t.status),
    index("scheduled_task_runs_session_idx").on(t.sessionId),
  ],
)

export type RuntimeHealthLevel = "healthy" | "degraded" | "unavailable"
export type RuntimeAuthStatus = "authenticated" | "unauthenticated" | "expired" | "unknown"
export type RuntimeQuotaStatus = "ok" | "low" | "exhausted" | "unknown"

export type RuntimeHealthEntry = {
  installed: boolean
  enabled: boolean
  version?: string
  health: RuntimeHealthLevel
  reason?: string
  checkedAt: number
  cooldownUntil?: number
  authStatus?: RuntimeAuthStatus
  authMethod?: string
  quotaStatus?: RuntimeQuotaStatus
  quotaMinRemainingPercent?: number
  quotaResetAt?: number
  quotaSummary?: string
}

export type PeerCapabilities = {
  runtimes: string[]
  runtimeHealth?: Record<string, RuntimeHealthEntry>
  version?: string
  hostname?: string
  platform?: string
  tags?: string[]
  description?: string
}

export type PeerSyncScope = {
  customAgents: boolean
  promptFragments: boolean
  agentMemories: boolean
  agentsMd: boolean
  settings: boolean
  gitHosts: boolean
  commanderConfig: boolean
  commanderProfiles: boolean
  /** @deprecated Legacy combined flag retained for backward-compatible parsing */
  commanderAssets?: boolean
}

export const peers = pgTable(
  "peers",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    url: text("url").notNull(),
    authToken: text("auth_token").notNull(),
    enabled: integer("enabled").notNull().default(1),
    capabilities: jsonb("capabilities").$type<PeerCapabilities>(),
    lastSeenAt: bigint("last_seen_at", { mode: "number" }),
    lastSyncAt: bigint("last_sync_at", { mode: "number" }),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (t) => [uniqueIndex("peers_url_idx").on(t.url)],
)

export const syncTombstones = pgTable(
  "sync_tombstones",
  {
    entityType: text("entity_type").notNull(), // "custom_agent" | "prompt_fragment" | "agent_memory" | "git_host" | "setting" | "commander_repo_profile" | "commander_config"
    entityId: text("entity_id").notNull(),
    deletedAt: bigint("deleted_at", { mode: "number" }).notNull(),
    deletedByPeerId: text("deleted_by_peer_id"),
  },
  (t) => [primaryKey({ columns: [t.entityType, t.entityId] }), index("sync_tombstones_deleted_at_idx").on(t.deletedAt)],
)

export type DelegationArtifacts = {
  prUrl?: string | null
  branch?: string | null
  verificationPassed?: boolean | null
  notes?: string | null
}

export type DelegationOutputSection = {
  heading: string
  level: number
  startChar: number
  endChar: number
  chars: number
}

export type DelegationWakeMode = "auto" | "batch" | "immediate"

export type DelegationPhaseEntry = {
  phase: number
  title: string
  riskLevel: string // "L0" | "L1" | "L2" | "L3"
  status: string // "running" | "needs_input" | "completed" | "failed" | "cancelled"
  followupCount: number
  maxRounds: number
  startedAt: number
  finishedAt: number | null
  summaryPreview?: string | null
}

export const taskDelegations = pgTable(
  "task_delegations",
  {
    id: text("id").primaryKey(),
    parentSessionId: text("parent_session_id").notNull(),
    parentRepoId: text("parent_repo_id").notNull(),
    targetPeerId: text("target_peer_id"), // null = local machine
    targetPeerName: text("target_peer_name").notNull(),
    targetRepoId: text("target_repo_id").notNull(), // raw repoId on target machine
    targetRepoName: text("target_repo_name").notNull(),
    childSessionId: text("child_session_id"),
    customAgentId: text("custom_agent_id"),
    customAgentName: text("custom_agent_name"),
    runtimeType: text("runtime_type"),
    title: text("title").notNull(),
    prompt: text("prompt").notNull(),
    depth: integer("depth").notNull().default(1),
    status: text("status").notNull().default("running"), // "running" | "needs_input" | "completed" | "failed" | "cancelled"
    riskLevel: text("risk_level").notNull().default("L1"), // "L0" | "L1" | "L2" | "L3"
    acceptanceCriteria: jsonb("acceptance_criteria").$type<string[]>(),
    maxRounds: integer("max_rounds").notNull().default(3),
    followupCount: integer("followup_count").notNull().default(0),
    phaseHistory: jsonb("phase_history").$type<DelegationPhaseEntry[]>(),
    artifacts: jsonb("artifacts").$type<DelegationArtifacts>(),
    resultSummary: text("result_summary"),
    error: text("error"),
    todoDone: integer("todo_done").notNull().default(0),
    todoTotal: integer("todo_total").notNull().default(0),
    autoWakeParent: integer("auto_wake_parent").notNull().default(0),
    wakeMode: text("wake_mode").notNull().default("auto"), // "auto" | "batch" | "immediate"
    parentWokenAt: bigint("parent_woken_at", { mode: "number" }),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
    finishedAt: bigint("finished_at", { mode: "number" }),
  },
  (t) => [
    index("task_delegations_parent_idx").on(t.parentSessionId, t.createdAt),
    index("task_delegations_child_idx").on(t.childSessionId),
    index("task_delegations_status_idx").on(t.status),
  ],
)

export const delegationOutputs = pgTable("delegation_outputs", {
  delegationId: text("delegation_id")
    .primaryKey()
    .references(() => taskDelegations.id, { onDelete: "cascade" }),
  fullMarkdown: text("full_markdown").notNull(),
  sections: jsonb("sections").$type<DelegationOutputSection[]>().notNull().default([]),
  totalChars: integer("total_chars").notNull().default(0),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
})

export const commanderApprovals = pgTable(
  "commander_approvals",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    repoId: text("repo_id").notNull().default("__commander__"),
    gateType: text("gate_type").notNull().default("plan"), // "plan" | "escalation" | "merge" | "external"
    riskLevel: text("risk_level").notNull().default("L2"), // "L0" | "L1" | "L2" | "L3"
    title: text("title").notNull(),
    summary: text("summary").notNull(),
    evidence: jsonb("evidence").$type<string[]>().notNull().default([]),
    risks: jsonb("risks").$type<string[]>().notNull().default([]),
    options: jsonb("options").$type<string[]>().notNull().default([]),
    relatedDelegationIds: jsonb("related_delegation_ids").$type<string[]>().notNull().default([]),
    relatedPrUrl: text("related_pr_url"),
    status: text("status").notNull().default("pending"), // "pending" | "approved" | "rejected" | "cancelled"
    decisionNote: text("decision_note"),
    decidedOption: text("decided_option"),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
    decidedAt: bigint("decided_at", { mode: "number" }),
  },
  (t) => [
    index("commander_approvals_status_idx").on(t.status, t.createdAt),
    index("commander_approvals_session_idx").on(t.sessionId, t.createdAt),
  ],
)

export type CommanderRepoProfileStatus = "empty" | "refreshing" | "ready" | "stale" | "failed"

export type CommanderRepoProfileStructured = {
  positioning: {
    summary?: string
    ownership?: string
    stage?: string
  }
  capabilities: string[]
  nonGoals: string[]
  techStack: string[]
  envConstraints: string[]
  relations: {
    upstream: string[]
    downstream: string[]
    protocols: string[]
  }
  verifyCommands: {
    build?: string
    test?: string
    lint?: string
    sources?: string[]
  }
  redlines: {
    highRiskPaths: string[]
    collaborationRules: string[]
  }
}

export const commanderRepoProfiles = pgTable(
  "commander_repo_profiles",
  {
    repoKey: text("repo_key").primaryKey(),
    displayName: text("display_name").notNull(),
    gitUrl: text("git_url"),
    domainGroup: text("domain_group").notNull().default("uncategorized"),
    summaryOneLiner: text("summary_one_liner"),
    structuredData: jsonb("structured_data").$type<CommanderRepoProfileStructured | null>(),
    profileMarkdown: text("profile_markdown"),
    humanNotes: text("human_notes").notNull().default(""),
    pinnedFields: jsonb("pinned_fields").$type<string[]>().notNull().default([]),
    status: text("status").notNull().default("empty"), // "empty" | "refreshing" | "ready" | "stale" | "failed"
    analyzedCommitSha: text("analyzed_commit_sha"),
    analyzedBranch: text("analyzed_branch"),
    analyzedPeerId: text("analyzed_peer_id"),
    analyzedAt: bigint("analyzed_at", { mode: "number" }),
    lastDelegationId: text("last_delegation_id"),
    lastError: text("last_error"),
    updatedByPeerId: text("updated_by_peer_id"),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (t) => [
    index("commander_repo_profiles_domain_idx").on(t.domainGroup, t.updatedAt),
    index("commander_repo_profiles_status_idx").on(t.status),
  ],
)

export type CommanderRepoScope = {
  mode: "all" | "include" | "exclude"
  repoKeys?: string[]
  domains?: string[]
}

export type CommanderRoutingPolicy = {
  byRiskLevel: {
    L0?: string | null
    L1?: string | null
    L2?: string | null
    L3?: string | null
  }
  fallbackOrder: string[]
  maxConcurrencyPerNode: number
}

export type CommanderGovernancePolicy = {
  defaultMaxRounds: number
  requirePlanApprovalForL3: boolean
  globalRedlines: string[]
}

export const commanderConfig = pgTable("commander_config", {
  id: text("id").primaryKey(),
  agentId: text("agent_id").references(() => customAgents.id, { onDelete: "set null" }),
  repoScope: jsonb("repo_scope").$type<CommanderRepoScope>().notNull().default({ mode: "all" }),
  routingPolicy: jsonb("routing_policy")
    .$type<CommanderRoutingPolicy>()
    .notNull()
    .default({
      byRiskLevel: {},
      fallbackOrder: ["antigravity", "claude-code", "codex", "opencode"],
      maxConcurrencyPerNode: 4,
    }),
  governancePolicy: jsonb("governance_policy").$type<CommanderGovernancePolicy>().notNull().default({
    defaultMaxRounds: 3,
    requirePlanApprovalForL3: true,
    globalRedlines: [],
  }),
  updatedByPeerId: text("updated_by_peer_id"),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
})
