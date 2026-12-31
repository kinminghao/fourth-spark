import type { DelegationPhaseEntry, DelegationStatus, RiskLevel, TaskDelegation } from "./api-client"

/** Two phase launches within this window are treated as the same parallel orchestration round. */
export const ORCHESTRATION_WAVE_GAP_MS = 60_000

const STATUS_PRIORITY: Record<DelegationStatus, number> = {
  running: 5,
  needs_input: 4,
  failed: 3,
  completed: 2,
  cancelled: 1,
}

export function pickAggregateStatus(statuses: readonly DelegationStatus[]): DelegationStatus {
  let best: DelegationStatus = "completed"
  let bestScore = 0
  for (const status of statuses) {
    const score = STATUS_PRIORITY[status] ?? 0
    if (score > bestScore) {
      bestScore = score
      best = status
    }
  }
  return best
}

export interface ClusteredPhaseStep {
  key: string
  delegation: TaskDelegation
  /** 1-indexed sequential phase number inside this Session cluster. */
  phase: number
  /** 1-indexed global orchestration wave/round across all Sessions. */
  globalRound: number
  /** 1-indexed chronological Session cluster index (会话 #1, 会话 #2...). */
  sessionIndex: number
  title: string
  riskLevel: RiskLevel
  status: DelegationStatus
  followupCount: number
  maxRounds: number
  startedAt: number
  finishedAt: number | null
  summaryPreview: string | null
  isLatestInDelegation: boolean
}

export interface OrchestrationWave {
  waveIndex: number
  startedAt: number
  status: DelegationStatus
  steps: ClusteredPhaseStep[]
}

export interface DelegationSessionCluster {
  sessionKey: string
  sessionIndex: number
  childSessionId: string
  shortSessionId: string
  targetRepoName: string
  qualifiedRepoId: string
  targetPeerName: string
  isRemote: boolean
  customAgentName: string | null
  runtimeType: string | null
  overallStatus: DelegationStatus
  isReused: boolean
  firstStartedAt: number
  lastUpdatedAt: number
  roundRange: [number, number]
  delegations: TaskDelegation[]
  primaryDelegation: TaskDelegation
  steps: ClusteredPhaseStep[]
}

export interface DelegationOrchestrationView {
  clusters: DelegationSessionCluster[]
  waves: OrchestrationWave[]
  totalPhases: number
  reusedSessionCount: number
}

function getEffectivePhases(item: TaskDelegation): DelegationPhaseEntry[] {
  if (Array.isArray(item.phaseHistory) && item.phaseHistory.length > 0) {
    return item.phaseHistory
  }
  return [
    {
      phase: 1,
      title: item.title,
      riskLevel: item.riskLevel ?? "L1",
      status: item.status,
      followupCount: item.followupCount ?? 0,
      maxRounds: item.maxRounds ?? 3,
      startedAt: item.createdAt,
      finishedAt: item.finishedAt ?? null,
      summaryPreview: item.resultSummary ? item.resultSummary.slice(0, 240) : null,
    },
  ]
}

/**
 * Cluster delegations by `childSessionId` (preserving every named phase when a
 * session is reused across multiple phases) while assigning global chronological
 * orchestration round numbers (`第 1 轮`, `第 2 轮`, ...) across all sessions.
 */
export function buildDelegationOrchestrationView(
  items: readonly TaskDelegation[],
  waveGapMs = ORCHESTRATION_WAVE_GAP_MS,
): DelegationOrchestrationView {
  if (items.length === 0) {
    return { clusters: [], waves: [], totalPhases: 0, reusedSessionCount: 0 }
  }

  const chronologicalDelegations = [...items].sort((a, b) => a.createdAt - b.createdAt)

  // 1. Group delegations by childSessionId (or delegation id if childSessionId absent)
  const sessionOrder: string[] = []
  const bySession = new Map<string, TaskDelegation[]>()
  for (const item of chronologicalDelegations) {
    const key = item.childSessionId?.trim() || `delegation:${item.id}`
    const existing = bySession.get(key)
    if (existing) {
      existing.push(item)
    } else {
      sessionOrder.push(key)
      bySession.set(key, [item])
    }
  }

  // 2. Flatten all phase entries with their chronological sessionIndex
  type RawStep = Omit<ClusteredPhaseStep, "globalRound" | "phase"> & { sessionKey: string }
  const rawSteps: RawStep[] = []
  const sessionIndexMap = new Map<string, number>()

  sessionOrder.forEach((sessionKey, idx) => {
    const sessionIndex = idx + 1
    sessionIndexMap.set(sessionKey, sessionIndex)
    const delegations = bySession.get(sessionKey) ?? []
    for (const delegation of delegations) {
      const phases = getEffectivePhases(delegation)
      phases.forEach((entry, pIdx) => {
        rawSteps.push({
          key: `${delegation.id}:p${entry.phase || pIdx + 1}`,
          sessionKey,
          delegation,
          sessionIndex,
          title: entry.title || delegation.title,
          riskLevel: (entry.riskLevel as RiskLevel) ?? delegation.riskLevel ?? "L1",
          status: (entry.status as DelegationStatus) ?? delegation.status,
          followupCount: entry.followupCount ?? 0,
          maxRounds: entry.maxRounds ?? delegation.maxRounds ?? 3,
          startedAt: entry.startedAt ?? delegation.createdAt,
          finishedAt: entry.finishedAt ?? null,
          summaryPreview: entry.summaryPreview ?? null,
          isLatestInDelegation: pIdx === phases.length - 1,
        })
      })
    }
  })

  // 3. Assign global orchestration rounds (waves) across all sessions chronologically
  const sortedByStart = [...rawSteps].sort((a, b) => a.startedAt - b.startedAt)
  const waveIndexByKey = new Map<string, number>()
  const wavesRaw: Array<{ waveIndex: number; startedAt: number; lastStartedAt: number; keys: string[] }> = []

  for (const step of sortedByStart) {
    const prevWave = wavesRaw[wavesRaw.length - 1]
    if (!prevWave || step.startedAt - prevWave.lastStartedAt > waveGapMs) {
      const nextWaveIdx = wavesRaw.length + 1
      wavesRaw.push({
        waveIndex: nextWaveIdx,
        startedAt: step.startedAt,
        lastStartedAt: step.startedAt,
        keys: [step.key],
      })
      waveIndexByKey.set(step.key, nextWaveIdx)
    } else {
      prevWave.lastStartedAt = Math.max(prevWave.lastStartedAt, step.startedAt)
      prevWave.keys.push(step.key)
      waveIndexByKey.set(step.key, prevWave.waveIndex)
    }
  }

  // 4. Assemble per-session clusters with sequential phase indices & global round numbers
  const stepByKey = new Map<string, ClusteredPhaseStep>()
  const clusters: DelegationSessionCluster[] = sessionOrder.map((sessionKey) => {
    const sessionIndex = sessionIndexMap.get(sessionKey) ?? 1
    const delegations = bySession.get(sessionKey) ?? []
    const sessionRawSteps = rawSteps
      .filter((s) => s.sessionKey === sessionKey)
      .sort((a, b) => a.startedAt - b.startedAt)

    const steps: ClusteredPhaseStep[] = sessionRawSteps.map((s, idx) => {
      const built: ClusteredPhaseStep = {
        key: s.key,
        delegation: s.delegation,
        phase: idx + 1,
        globalRound: waveIndexByKey.get(s.key) ?? 1,
        sessionIndex,
        title: s.title,
        riskLevel: s.riskLevel,
        status: s.status,
        followupCount: s.followupCount,
        maxRounds: s.maxRounds,
        startedAt: s.startedAt,
        finishedAt: s.finishedAt,
        summaryPreview: s.summaryPreview,
        isLatestInDelegation: s.isLatestInDelegation,
      }
      stepByKey.set(built.key, built)
      return built
    })

    const primaryDelegation = delegations[delegations.length - 1]
    const rounds = steps.map((s) => s.globalRound)
    const minRound = rounds.length > 0 ? Math.min(...rounds) : 1
    const maxRound = rounds.length > 0 ? Math.max(...rounds) : 1
    const firstStartedAt = Math.min(...delegations.map((d) => d.createdAt))
    const lastUpdatedAt = Math.max(...delegations.map((d) => d.updatedAt))
    const overallStatus = pickAggregateStatus(steps.map((s) => s.status))

    return {
      sessionKey,
      sessionIndex,
      childSessionId: primaryDelegation.childSessionId,
      shortSessionId: primaryDelegation.childSessionId
        ? primaryDelegation.childSessionId.slice(0, 8)
        : primaryDelegation.id.slice(0, 10),
      targetRepoName: primaryDelegation.targetRepoName,
      qualifiedRepoId: primaryDelegation.qualifiedRepoId,
      targetPeerName: primaryDelegation.targetPeerName,
      isRemote: primaryDelegation.isRemote,
      customAgentName: primaryDelegation.customAgentName,
      runtimeType: primaryDelegation.runtimeType,
      overallStatus,
      isReused: steps.length > 1 || delegations.length > 1,
      firstStartedAt,
      lastUpdatedAt,
      roundRange: [minRound, maxRound],
      delegations,
      primaryDelegation,
      steps,
    }
  })

  // Sort clusters so active/most-recently-updated sessions stay easy to spot while preserving chronological #1..#N labels
  const waves: OrchestrationWave[] = wavesRaw.map((w) => {
    const waveSteps = w.keys.map((k) => stepByKey.get(k)).filter((x): x is ClusteredPhaseStep => Boolean(x))
    return {
      waveIndex: w.waveIndex,
      startedAt: w.startedAt,
      status: pickAggregateStatus(waveSteps.map((s) => s.status)),
      steps: waveSteps,
    }
  })

  return {
    clusters,
    waves,
    totalPhases: rawSteps.length,
    reusedSessionCount: clusters.filter((c) => c.isReused).length,
  }
}

export function formatRoundRange(range: [number, number]): string {
  return range[0] === range[1] ? `第 ${range[0]} 轮` : `第 ${range[0]}–${range[1]} 轮`
}
