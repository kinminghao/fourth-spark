export const MAX_SESSION_TITLE_LENGTH = 60

export function deriveSessionTitle(message: string): string {
  const collapsed = message.replace(/\s+/g, " ").trim()
  if (!collapsed) return ""
  if (collapsed.length <= MAX_SESSION_TITLE_LENGTH) return collapsed
  return `${collapsed.slice(0, MAX_SESSION_TITLE_LENGTH - 1).trimEnd()}…`
}
