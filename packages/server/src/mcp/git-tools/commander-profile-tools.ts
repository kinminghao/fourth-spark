import type { McpServer } from "@modelcontextprotocol/server"
import { z } from "zod"
import {
  commanderProfileExplorer,
  type RefreshJobSnapshot,
  type StartProfileRefreshInput,
} from "../../lib/commander-profile-explorer"
import { getRepoProfile, listRepoProfiles, updateHumanProfile } from "../../lib/commander-repo-profile-service"
import { COMMANDER_WORKSPACE_ID, CommanderError } from "../../lib/commander-service"
import { errorResult, textResult } from "./helpers"

export interface CommanderProfileToolDeps {
  listRepoProfiles: typeof listRepoProfiles
  getRepoProfile: typeof getRepoProfile
  updateHumanProfile: typeof updateHumanProfile
  startRefresh: (input?: StartProfileRefreshInput) => Promise<RefreshJobSnapshot>
}

const DEFAULT_PROFILE_TOOL_DEPS: CommanderProfileToolDeps = {
  listRepoProfiles,
  getRepoProfile,
  updateHumanProfile,
  startRefresh: (input) => commanderProfileExplorer.startRefresh(input),
}

export function registerCommanderProfileTools(
  server: McpServer,
  repoId: string,
  _sessionId?: string,
  deps: CommanderProfileToolDeps = DEFAULT_PROFILE_TOOL_DEPS,
): void {
  const isCommanderWorkspace = repoId === COMMANDER_WORKSPACE_ID
  // ── list_repo_profiles (Layer 1 compact directory) ───────────────────────
  server.registerTool(
    "list_repo_profiles",
    {
      description:
        "Layer 1 compact fleet repository directory. Returns deduplicated logical repositories across all online nodes with one-line summaries, domain groups, environment constraints, profile status, and hosting peer names (omits verbose profileMarkdown and full structuredData). Use this to locate target repositories or plan cross-repo tasks before calling get_repo_profile.",
      inputSchema: z.object({
        query: z
          .string()
          .optional()
          .describe("Optional case-insensitive keyword filter matching repo name, summary, stack, or notes"),
        domain: z.string().optional().describe("Optional domain_group filter (e.g. 'platform', 'uncategorized')"),
        env_tag: z
          .string()
          .optional()
          .describe("Optional environment/stack/platform/node-tag filter (e.g. 'gpu', 'linux', 'postgres')"),
        peer: z.string().optional().describe("Optional peer filter ('local', peerId, or peerName substring)"),
        status: z
          .enum(["empty", "refreshing", "ready", "stale", "failed"])
          .optional()
          .describe("Optional profile status filter"),
      }),
    },
    async ({ query, domain, env_tag, peer, status }) => {
      try {
        const profiles = await deps.listRepoProfiles({
          query,
          domain,
          envTag: env_tag,
          peer,
          status,
        })
        const items = profiles.map((p) => ({
          repoKey: p.repoKey,
          displayName: p.displayName,
          domainGroup: p.domainGroup,
          summaryOneLiner: p.summaryOneLiner,
          envConstraints: p.structuredData?.envConstraints ?? [],
          status: p.status,
          peers: Array.from(new Set(p.instances.map((inst) => inst.peerName))),
        }))
        return textResult({
          total: items.length,
          profiles: items,
        })
      } catch (err) {
        if (err instanceof CommanderError) return errorResult(err.message)
        return errorResult(err instanceof Error ? err.message : String(err))
      }
    },
  )

  // ── get_repo_profile (Layer 2 full single-repo profile) ──────────────────
  server.registerTool(
    "get_repo_profile",
    {
      description:
        "Layer 2 full single-repository profile. Returns the complete 6-section profileMarkdown, structuredData (positioning, capabilities, techStack, envConstraints, relations, verifyCommands, redlines), protected humanNotes, pinnedFields, all online peer instances, and baseline commit/branch metadata. Call this before dispatching work or authoring acceptance_criteria, or when a peer is offline and real-time file inspection is unavailable.",
      inputSchema: z.object({
        repo: z
          .string()
          .min(1)
          .describe(
            "Target repository identifier: repoKey, display name, repoId, or qualified ID (peer~<peerId>~<repoId>)",
          ),
      }),
    },
    async ({ repo }) => {
      try {
        const profile = await deps.getRepoProfile(repo)
        if (!profile) {
          const hint = isCommanderWorkspace
            ? "Call list_repo_profiles to inspect available repositories, or refresh_repo_profile to generate a profile."
            : "Call list_repo_profiles to inspect available repositories."
          return errorResult(`Repository profile not found for "${repo}". ${hint}`)
        }
        return textResult({
          repoKey: profile.repoKey,
          displayName: profile.displayName,
          gitUrl: profile.gitUrl,
          domainGroup: profile.domainGroup,
          summaryOneLiner: profile.summaryOneLiner,
          profileMarkdown: profile.profileMarkdown,
          structuredData: profile.structuredData,
          humanNotes: profile.humanNotes,
          pinnedFields: profile.pinnedFields,
          instances: profile.instances,
          analyzedCommitSha: profile.analyzedCommitSha,
          analyzedBranch: profile.analyzedBranch,
          analyzedPeerId: profile.analyzedPeerId,
          analyzedAt: profile.analyzedAt,
          status: profile.status,
          lastError: profile.lastError,
          persisted: profile.persisted,
        })
      } catch (err) {
        if (err instanceof CommanderError) return errorResult(err.message)
        return errorResult(err instanceof Error ? err.message : String(err))
      }
    },
  )

  // Write-capable profile tools are strictly restricted to the __commander__ workspace
  // to prevent delegated sub-sessions from bypassing MAX_DELEGATION_DEPTH or mutating profiles.
  if (!isCommanderWorkspace) {
    return
  }

  // ── refresh_repo_profile ─────────────────────────────────────────────────
  server.registerTool(
    "refresh_repo_profile",
    {
      description:
        "Trigger asynchronous server-side L0 read-only exploration to generate or refresh persisted repository profiles. Supports refreshing a single repo, all missing/failed repos, stale repos, or the full fleet.",
      inputSchema: z.object({
        mode: z
          .enum(["single", "missing", "stale", "all"])
          .optional()
          .describe("Refresh mode: 'single' (requires repo), 'missing' (empty/failed), 'stale', or 'all'"),
        repo: z
          .string()
          .optional()
          .describe("Target repo identifier (required when mode='single'; implies mode='single' if mode is omitted)"),
        force: z
          .boolean()
          .optional()
          .describe("If true, re-trigger exploration even for repositories currently marked 'refreshing'"),
      }),
    },
    async ({ mode, repo, force }) => {
      try {
        const job = await deps.startRefresh({ mode, repo, force })
        return textResult({
          jobId: job.id,
          mode: job.mode,
          status: job.status,
          total: job.total,
          skipped: job.skipped,
          targets: job.items.map((item) => ({
            repoKey: item.repoKey,
            displayName: item.displayName,
            targetPeerId: item.targetPeerId,
            targetPeerName: item.targetPeerName,
            targetRepoId: item.targetRepoId,
            status: item.status,
            error: item.error,
          })),
        })
      } catch (err) {
        if (err instanceof CommanderError) return errorResult(err.message)
        return errorResult(err instanceof Error ? err.message : String(err))
      }
    },
  )

  // ── update_repo_profile_notes ────────────────────────────────────────────
  server.registerTool(
    "update_repo_profile_notes",
    {
      description:
        "Persist newly discovered redlines, operational caveats, domain grouping, one-line summary, or pinned fields into a repository profile's protected human-maintained section. Future automated profile refreshes will never overwrite human_notes or pinned_fields.",
      inputSchema: z.object({
        repo: z
          .string()
          .min(1)
          .describe(
            "Target repository identifier: repoKey, display name, repoId, or qualified ID (peer~<peerId>~<repoId>)",
          ),
        human_notes: z
          .string()
          .max(10_000)
          .optional()
          .describe("Protected human/commander operational notes and high-risk redlines"),
        domain_group: z
          .string()
          .max(120)
          .optional()
          .describe("Domain/business group label (e.g. 'Potentia核心平台', 'AI与数据')"),
        summary_one_liner: z
          .string()
          .max(500)
          .nullable()
          .optional()
          .describe("Concise one-line positioning summary (pass null to clear)"),
        pinned_fields: z
          .array(z.string().min(1).max(100))
          .max(50)
          .optional()
          .describe("Field names protected from future automated overwrites (e.g. ['domainGroup', 'summaryOneLiner'])"),
      }),
    },
    async ({ repo, human_notes, domain_group, summary_one_liner, pinned_fields }) => {
      if (
        human_notes === undefined &&
        domain_group === undefined &&
        summary_one_liner === undefined &&
        pinned_fields === undefined
      ) {
        return errorResult(
          "At least one of human_notes, domain_group, summary_one_liner, or pinned_fields must be provided.",
        )
      }
      try {
        const updated = await deps.updateHumanProfile(repo, {
          humanNotes: human_notes,
          domainGroup: domain_group,
          summaryOneLiner: summary_one_liner,
          pinnedFields: pinned_fields,
        })
        return textResult({
          ok: true,
          profile: {
            repoKey: updated.repoKey,
            displayName: updated.displayName,
            domainGroup: updated.domainGroup,
            summaryOneLiner: updated.summaryOneLiner,
            humanNotes: updated.humanNotes,
            pinnedFields: updated.pinnedFields,
            status: updated.status,
            updatedAt: updated.updatedAt,
          },
        })
      } catch (err) {
        if (err instanceof CommanderError) return errorResult(err.message)
        return errorResult(err instanceof Error ? err.message : String(err))
      }
    },
  )
}
