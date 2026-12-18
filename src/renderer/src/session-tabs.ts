/** Move an already open SSH tab into another tab without touching either connection. */
export function mergeSessionTabs<S extends { sessionId: string; groupId?: string }, G extends { id: string; title: string }>(
  sessions: S[], groups: G[], tabs: string[], sourceId: string, targetKey: string, newGroup: G
): { sessions: S[]; groups: G[]; tabs: string[]; activeTab: string; groupId: string } | undefined {
  const source = sessions.find((s) => s.sessionId === sourceId)
  if (!source || source.groupId || sourceId === targetKey || !tabs.includes(sourceId)) return
  let groupId: string
  let nextGroups = groups
  let nextTabs: string[]
  if (targetKey.startsWith('g:')) {
    groupId = targetKey.slice(2)
    if (!groups.some((g) => g.id === groupId) || !tabs.includes(targetKey)) return
    nextTabs = tabs.filter((key) => key !== sourceId)
  } else {
    const target = sessions.find((s) => s.sessionId === targetKey)
    if (!target || target.groupId || !tabs.includes(targetKey)) return
    groupId = newGroup.id
    nextGroups = [...groups, newGroup]
    nextTabs = tabs.filter((key) => key !== sourceId).map((key) => key === targetKey ? `g:${groupId}` : key)
  }
  return {
    sessions: sessions.map((s) => s.sessionId === sourceId || s.sessionId === targetKey && !targetKey.startsWith('g:') ? { ...s, groupId } : s),
    groups: nextGroups,
    tabs: nextTabs,
    activeTab: `g:${groupId}`,
    groupId
  }
}

/** A saved Workspace must reopen as many connections per host as its live group contains. */
export function ensureHostMultiplicity(saved: string[], live: string[]): string[] {
  const have = new Map<string, number>()
  for (const id of saved) have.set(id, (have.get(id) ?? 0) + 1)
  const seen = new Map<string, number>()
  const next = [...saved]
  for (const id of live) {
    const count = (seen.get(id) ?? 0) + 1
    seen.set(id, count)
    if (count > (have.get(id) ?? 0)) next.push(id)
  }
  return next
}
