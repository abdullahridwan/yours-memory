// Plain functions with no React or DOM, so they can be tested in Node.
import type { Agent, LogLine, Project, Status } from '../../src/types.ts'

/** The one-time code in the link that `yours-memory ui` opens. */
export const codeIn = (hash: string) => /^#code=([^&/]+)/.exec(hash)?.[1] ?? null

/** The project in the address, as in #/12. */
export function projectIn(hash: string): number | null {
  const id = Number(/^#\/(\d+)$/.exec(hash)?.[1])
  return id > 0 ? id : null
}
export const hashFor = (projectId: number | null) => `#/${projectId ?? ''}`

/** The projects that have something in the log, the one worked on last first, each with its agents in the same order. Lines come newest first. */
export function loggedProjects(lines: LogLine[], projects: Project[]): { project: Project; working: boolean; agents: Agent[] }[] {
  const byId = new Map(projects.map((p) => [p.id, p]))
  const ids = [...new Set(lines.map((l) => l.projectId))]
  const working = new Set(lines.filter((l) => l.type === 'work' && l.state === 'working').map((l) => l.projectId))
  return ids.flatMap((id) => {
    const project = id === null ? undefined : byId.get(id)
    return project ? [{ project, working: working.has(project.id), agents: [...new Set(lines.filter((l) => l.projectId === id).map((l) => l.agent))] }] : []
  })
}

/** Newest day first, in the person's own time zone. */
export function byDay(lines: LogLine[], now = Date.now()): { label: string; lines: LogLine[] }[] {
  const today = new Date(now)
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1)
  const days: { key: string; label: string; lines: LogLine[] }[] = []
  for (const line of lines) {
    const date = new Date(line.at)
    const key = date.toDateString()
    if (days.at(-1)?.key !== key) {
      const label = key === today.toDateString() ? 'Today' : key === yesterday.toDateString() ? 'Yesterday'
        : date.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' })
      days.push({ key, label, lines: [] })
    }
    days.at(-1)!.lines.push(line)
  }
  return days
}

/** Two folders with the same name get their parent folder added, so they can be told apart. */
export function nameProjects(projects: Project[]): Project[] {
  const seen = new Map<string, number>()
  for (const p of projects) seen.set(p.name, (seen.get(p.name) ?? 0) + 1)
  return projects.map((p) => {
    const parent = p.root.split(/[\\/]/).filter(Boolean).at(-2)
    return seen.get(p.name)! > 1 && parent ? { ...p, name: `${p.name} (in ${parent})` } : p
  })
}

export const isReading = (status: Status | undefined, now = Date.now()) =>
  !!status && (status.pendingChecks > 0 || (status.counts.turns === 0 && now - status.startedAt < 120_000))
