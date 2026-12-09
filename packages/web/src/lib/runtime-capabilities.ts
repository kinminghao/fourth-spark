import type { Repo, RuntimeCapabilities, RuntimeInfo } from "./api-client"

export function resolveCapabilities(
  runtimeType: string | undefined,
  repo: Repo | undefined,
  runtimes: readonly RuntimeInfo[],
): RuntimeCapabilities | undefined {
  if (runtimeType) {
    const runtime = runtimes.find((item) => item.id === runtimeType)
    if (runtime) return runtime.capabilities
  }
  return repo?.capabilities
}
