// The log: one line per stretch of work, plus a line where one agent picked up from another.
// Everything here is read from the chats as they are. Nothing is summarized or guessed by a model.
import { projectGroup } from './db.ts'
import type { DB } from './db.ts'
import { IMPORT_DAYS } from './config.ts'
import { placeOf, placesOf, stepOf } from './where.ts'
import type { Places, Step } from './where.ts'
import type { Agent, LogLine, Role, WorkState } from './types.ts'

const DAY = 86_400_000
const MINUTE = 60_000
/** How long work waits to be picked up. */
export const PICKUP_DAYS = 3
const TITLE_MAX = 200
/** Longer messages quote other text too often to trust a single word in them. */
const PICKUP_MAX = 200

const OPENS_WITH_CONTINUE = /^\W*(?:(?:sorry|ok|okay|yes|pls|please|can (?:u|you)|now|just)\W+)*(?:continue|carry on|keep going|pick (?:it |this |that )?up|take (?:it |this )?over|finish (?:it|this|that|off))\b/i
const PICKUP = /\b(?:continue|carry on|keep going|pick(?:ed|ing)? (?:it |this |that )?up|tak(?:e|ing) (?:it |this )?over|finish (?:it|this|that|off)|left off)\b/i
const NAMES: Record<Agent, RegExp> = {
  claude: /\b(?:claude|opus|sonnet|fable)\b/i, codex: /\bcodex\b/i, antigravity: /\b(?:antigravity|gemini)\b/i, hermes: /\bhermes\b/i,
}
const LIMIT = /\b(?:hit|reached) your\b.{0,30}\blimit\b/i

export interface Row { id: number; agent: Agent; session: string; role: Role; at: number; project: number | null; text: string | null }
export interface Stretch { first: Row; last: Row; opened: number | null; asks: string[]; steps: Step[]; before?: Stretch; place?: number | null }

/** A short message that asks to carry on with something. */
export const isPickup = (text: string) => { const t = clean(text); return t.length <= PICKUP_MAX && PICKUP.test(t) }
export const namedAgents = (text: string, self: Agent) => (Object.keys(NAMES) as Agent[]).filter((a) => a !== self && NAMES[a].test(text))
/** Not just "continue". */
export const saysSomething = (text: string) => { const t = clean(text); return !!t && !(t.length <= PICKUP_MAX && OPENS_WITH_CONTINUE.test(t) && words(t) < 5) }

const clean = (text: string) => text.replace(/\s+/g, ' ').trim()
const words = (text: string) => text.split(' ').length

/** The latest message that says something. "continue" and "done?" do not tell you what the work was. */
export function titleOf(asks: string[], before = ''): string {
  const real = asks.map(clean).filter(saysSomething)
  const best = real.findLast((t) => words(t) >= 5) ?? real.at(-1) ?? (before || clean(asks.at(-1) ?? ''))
  return best.length > TITLE_MAX ? `${best.slice(0, TITLE_MAX).trimEnd()}…` : best
}

export function stateOf(role: Role, text: string, at: number, now: number): WorkState {
  const said = text.trim()
  if (role === 'agent') {
    if (said.length < 300 && LIMIT.test(said)) return 'limit'
    if (now - at < MINUTE) return 'working'
    return /\?[\s*_")]*$/.test(said) ? 'waiting' : 'replied'
  }
  if (role === 'tool' && said.startsWith('AskUserQuestion')) return 'waiting'
  // A single command can run for minutes without writing anything.
  return now - at < 10 * MINUTE ? 'working' : 'stopped'
}

/** Reading paths out of every command is the slow part and a stored turn never changes, so each is read once. */
const stepCache = new WeakMap<DB, { projects: string; places: Places; steps: Map<number, Step> }>()

function readSteps(db: DB, since: number): { places: Places; steps: Map<number, Step> } {
  const projects = JSON.stringify(db.prepare('SELECT count(*) n, max(id) last, sum(is_git) git FROM projects').get())
  let cache = stepCache.get(db)
  if (!cache || cache.projects !== projects) stepCache.set(db, cache = { projects, places: placesOf(db), steps: new Map() })
  const { places, steps } = cache
  const read = db.prepare('SELECT project_id project, text FROM turns WHERE id=?')
  for (const { id } of db.prepare("SELECT id FROM turns WHERE role='tool' AND created_at >= ?").all(since) as { id: number }[]) {
    if (steps.has(id)) continue
    const turn = read.get(id) as { project: number | null; text: string }
    steps.set(id, stepOf(places, turn.project, turn.text))
  }
  return cache
}

/** stretches and pickups in time order. */
export interface Work { places: Places; stretches: Stretch[]; pickups: { row: Row; from: Agent; stretch: Stretch }[] }

export function readWork(db: DB, now = Date.now()): Work {
  const rows = db.prepare(`SELECT id, agent, session_id session, role, created_at at, project_id project,
      CASE role WHEN 'user' THEN text END text
    FROM turns WHERE created_at >= ? ORDER BY created_at, id`).all(now - IMPORT_DAYS * DAY) as unknown as Row[]
  const { places, steps } = readSteps(db, now - IMPORT_DAYS * DAY)
  // Where each whole chat worked, to know who was in a project when someone says "continue".
  const chats = new Map<string, { opened: number | null; steps: Step[] }>()
  for (const row of rows) {
    const key = `${row.agent}\n${row.session}`
    const chat = chats.get(key) ?? chats.set(key, { opened: null, steps: [] }).get(key)!
    chat.opened = row.project ?? chat.opened
    const step = steps.get(row.id)
    if (step) chat.steps.push(step)
  }
  const home = new Map([...chats].map(([key, c]) => [key, placeOf(places, c.opened, c.steps).id]))
  const at = (row: Row) => {
    const own = places.top(row.project)
    return own === null || places.throwaway(own) ? home.get(`${row.agent}\n${row.session}`) ?? null : own
  }
  const groups = new Map<number, number[]>()
  const groupOf = (id: number) => groups.get(id) ?? groups.set(id, projectGroup(db, id)).get(id)!

  const stretches: Stretch[] = []
  const open = new Map<string, Stretch>()
  const latestBy = new Map<Agent, Stretch>()
  const pickups: Work['pickups'] = []
  const lastOf = new Map<Agent, Row>()
  const lastIn = new Map<string, Row>()

  /** Who this message picks up from: an agent it names, or whoever else worked here since this chat last did. */
  function pickedUpFrom(row: Row): Agent | null {
    let window = DAY
    const text = clean(row.text ?? '')
    if (!text || text.length > PICKUP_MAX || !PICKUP.test(text)) return null
    const recent = (r: Row | undefined): r is Row => !!r && row.at - r.at < window
    const named = [...lastOf.values()].filter((r) => r.agent !== row.agent && recent(r) && NAMES[r.agent].test(text))
    if (named.length) return named.sort((a, b) => b.at - a.at)[0]!.agent
    if (!OPENS_WITH_CONTINUE.test(text) || at(row) === null) return null
    window = PICKUP_DAYS * DAY
    const since = open.get(`${row.agent}\n${row.session}`)?.last.at ?? 0
    const here = groupOf(at(row)!).flatMap((p) => [...lastOf.keys()].map((a) => lastIn.get(`${a}\n${p}`))).filter(recent)
    const latest = here.sort((a, b) => b.at - a.at)[0]
    return latest && latest.agent !== row.agent && latest.at >= since ? latest.agent : null
  }

  for (const row of rows) {
    const key = `${row.agent}\n${row.session}`
    let stretch = open.get(key)
    const from = row.role === 'user' ? pickedUpFrom(row) : null
    if (!stretch || from) {
      stretch = { first: row, last: row, opened: row.project, asks: [], steps: [], before: from ? latestBy.get(from) : undefined }
      stretches.push(stretch)
      open.set(key, stretch)
      if (from) pickups.push({ row, from, stretch })
    }
    latestBy.set(row.agent, stretch)
    stretch.last = row
    stretch.opened = row.project ?? stretch.opened
    const step = steps.get(row.id)
    if (step) stretch.steps.push(step)
    if (row.text) stretch.asks.push(row.text)
    lastOf.set(row.agent, row)
    if (at(row) !== null) lastIn.set(`${row.agent}\n${at(row)}`, row)
  }

  // A pickup that names no files stays with the work it picked up. In time order, so the one before is settled.
  for (const s of stretches) {
    const { id, sure } = placeOf(places, s.opened, s.steps)
    s.place = !sure && s.before && (id === null || places.throwaway(places.top(s.opened))) ? s.before.place ?? id : id
  }
  return { places, stretches, pickups }
}

/** Newest first. */
export function buildLog(db: DB, opts: { now?: number; limit?: number } = {}): LogLine[] {
  const now = opts.now ?? Date.now()
  const { stretches, pickups } = readWork(db, now)
  const names = new Map((db.prepare('SELECT id, name FROM projects').all() as { id: number; name: string }[]).map((p) => [p.id, p.name]))
  const placed = (s: Stretch) => ({ projectId: s.place ?? null, projectName: names.get(s.place ?? -1) ?? null })
  const lines = pickups.map(({ row, from, stretch }): LogLine => ({
    id: `p${row.id}`, type: 'pickup', agent: row.agent, from, at: row.at, ...placed(stretch),
  }))
  // Just "continue": the work is still what the agent before was asked for.
  const title = (s: Stretch): string => titleOf(s.asks, s.before && title(s.before))
  const textOf = db.prepare('SELECT text FROM turns WHERE id=?')
  for (const s of stretches) {
    if (!s.asks.length) continue
    const { text } = textOf.get(s.last.id) as { text: string }
    lines.push({
      id: `w${s.first.id}`, type: 'work', agent: s.last.agent, at: s.last.at, title: title(s),
      state: stateOf(s.last.role, text, s.last.at, now), ...placed(s),
    })
  }
  // On a tie the work sits above the pickup that started it.
  return lines.sort((a, b) => b.at - a.at || (a.type === 'work' ? -1 : 1)).slice(0, opts.limit ?? 500)
}
