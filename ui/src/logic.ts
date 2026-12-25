// Plain functions with no React or DOM, so they can be tested in Node.
import { AGENT_LABEL } from '../../src/types.ts'
import type { Agent, ItemView, LogLine, Project, Status, TimelineEntry } from '../../src/types.ts'

export interface Change { key: number; id: number; patch: Partial<ItemView> }

/** The server's list with unconfirmed edits drawn over it, newest first. */
export function withChanges(items: ItemView[], changes: Change[]): ItemView[] {
  return items
    .map((item) => changes.reduce((i, c) => (c.id === i.id ? { ...i, ...c.patch } : i), item))
    .filter((i) => i.status === 'active')
    .sort((a, b) => b.createdAt - a.createdAt || b.id - a.id)
}

/** A row being edited keeps its place and its original text, even if a refresh changes or removes it. */
export function holdEdited(list: ItemView[], edited: ItemView[]): ItemView[] {
  if (!edited.length) return list
  const held = new Set(edited.map((i) => i.id))
  return [...list.filter((i) => !held.has(i.id)), ...edited].sort((a, b) => b.createdAt - a.createdAt || b.id - a.id)
}

export interface Feed { entries: TimelineEntry[]; end: boolean }

function merge(page: TimelineEntry[], old: TimelineEntry[]) {
  const byId = new Map([...old, ...page].map((e) => [e.id, e]))
  return [...byId.values()].sort((a, b) => b.createdAt - a.createdAt || b.id - a.id)
}

export function countNew(feed: Feed | null, page: TimelineEntry[]): number {
  const known = new Set(feed?.entries.map((e) => e.id))
  return feed ? page.filter((e) => !known.has(e.id)).length : 0
}

/** Adds the newest page. When it shares nothing with what we have, start over rather than leave a hole. */
export function addLatest(feed: Feed | null, page: TimelineEntry[], size: number): Feed {
  if (!feed || (feed.entries.length > 0 && page.length === size && countNew(feed, page) === size)) {
    return { entries: page, end: page.length < size }
  }
  return { entries: merge(page, feed.entries), end: feed.end && !(page.length === size && feed.entries.length < size) }
}

export function addOlder(feed: Feed, page: TimelineEntry[], size: number): Feed {
  return { entries: merge(page, feed.entries), end: page.length < size }
}

/** The one-time code in the link that `saidonce ui` opens. */
export const codeIn = (hash: string) => /^#code=([^&/]+)/.exec(hash)?.[1] ?? null

export function parseHash(hash: string): { section: string; projectId: number | null } {
  const [, section = '', project = ''] = hash.split('/')
  return { section, projectId: /^[1-9]\d{0,14}$/.test(project) ? Number(project) : null }
}
export const hashFor = (section: string, projectId: number | null) => `#/${section}${projectId === null ? '' : `/${projectId}`}`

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

/** Where focus goes when the focused row disappears: itself if it moved, then its neighbours, then outwards. */
export function focusOrder(id: string, siblings: string[], parent: string | null, all: string[]): string[] {
  const around = (list: string[]) => {
    const at = list.indexOf(id)
    return at < 0 ? [] : [...list.slice(at + 1), ...list.slice(0, at).reverse()]
  }
  return [...new Set([id, ...around(siblings), ...(parent ? [parent] : []), ...around(all)])]
}

/** How many rules and decisions a briefing holds. Each one is a single line starting with a dash. */
export const countLines = (briefing: string) => briefing.split('\n').filter((l) => l.startsWith('- ')).length

export const isReading = (status: Status | undefined, now = Date.now()) =>
  !!status && (status.pendingChecks > 0 || (status.counts.turns === 0 && now - status.startedAt < 120_000))

export function statusLine(status: Status | undefined, failed: boolean): { tone: string; text: string } {
  if (failed) return { tone: 'off', text: 'Not connected' }
  if (!status) return { tone: 'idle', text: 'Connecting' }
  const named = (hook: string) => status.agents.filter((a) => a.hook === hook).map((a) => AGENT_LABEL[a.agent])
  const waiting = named('needs-approval')
  if (waiting.length) return { tone: 'warn', text: waiting.length === 1 ? `${waiting[0]} needs your OK` : `${waiting.length} tools need your OK` }
  if (status.pendingChecks > 0) return { tone: 'busy', text: `${status.pendingChecks.toLocaleString()} ${status.pendingChecks === 1 ? 'message' : 'messages'} to check` }
  const on = named('installed')
  if (!on.length) return { tone: 'idle', text: 'No tools connected yet' }
  return { tone: 'ok', text: on.length > 2 ? `Connected to ${on.length} tools` : `Connected to ${on.join(' and ')}` }
}
