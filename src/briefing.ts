// Also bundled into the hook, so nothing here may import embed.ts (it pulls in onnxruntime).
import { projectGroup, toItemView, tx } from './db.ts'
import type { DB } from './db.ts'
import { SETTINGS } from './agents/settings.ts'
import { describeWork, line, spotOf, sourceOf } from './handoff.ts'
import { isPickup, readWork } from './log.ts'
import type { Work } from './log.ts'
import { CUE, splitStatements } from './statements.ts'
import { AGENT_LABEL } from './types.ts'
import type { Agent, BriefRequest, BriefResult, Embedder, ItemKind, ItemView } from './types.ts'

const SESSION_BUDGET = 2000
const PROMPT_BUDGET = 900
const MIN_SIMILARITY = 0.3
const TOP = 4
/** The newest decisions keep a place in a session briefing, however many rules there are. */
const FRESH = 3
/** Messages not compiled yet: how many statements to pass on, and for how long. */
const PENDING_TOP = 3
const PENDING_MS = 24 * 60 * 60_000

const OPEN = '<yours-briefing>'
const CLOSE = '</yours-briefing>'
const INTRO = "The user's own current rules and decisions, gathered from their AI tools. Their messages in this session take priority."
const SECTIONS: [ItemKind, string][] = [['rule', 'RULES'], ['decision', 'DECISIONS'], ['dead_end', 'KNOWN FAILED ATTEMPTS']]
const RANK: Record<ItemKind, number> = { rule: 0, decision: 1, dead_end: 2 }
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const STOP = new Set(('a an and are as at be been but by can could do does for from had has have how i if in into is it its just let lets ' +
  'me my no not now of on or our please should so than that the their them then there these they this to up us use used using was we ' +
  'were what when where which who why will with would you your').split(' '))

type Row = Record<string, any>
type Entry = { item: ItemView; embedding: Uint8Array | null }

function render(item: ItemView): string {
  let out = '- ' + line(item.text)
  if (item.kind === 'decision') {
    const d = new Date(item.createdAt)
    out += ` (${MONTHS[d.getMonth()]} ${d.getDate()}${item.agent ? ', ' + AGENT_LABEL[item.agent] : ''})`
    if (item.replaces.length) out += ` replaces: "${line(item.replaces[0], 120)}"`
  }
  return item.checked || item.userLocked ? out : out + ' (unconfirmed)'
}

function assemble(items: ItemView[], notice: string, pending: string[] = []): string {
  const parts = [OPEN, INTRO]
  if (notice) parts.push(notice)
  for (const [kind, title] of SECTIONS) {
    const own = items.filter(i => i.kind === kind)
    if (own.length) parts.push(title, ...own.map(render))
  }
  parts.push(...pending, CLOSE)
  return parts.join('\n')
}

/** Takes items in the given order while the text fits. Pinned items may use up to `pinnedBudget`. */
function fit(items: ItemView[], budget: number, pinnedBudget: number, notice: string): ItemView[] {
  const chosen: ItemView[] = []
  for (const item of items) {
    if (assemble([...chosen, item], notice).length <= (item.pinned ? pinnedBudget : budget)) chosen.push(item)
  }
  return chosen
}

const byPriority = (a: ItemView, b: ItemView) =>
  Number(b.pinned) - Number(a.pinned) || RANK[a.kind] - RANK[b.kind] || b.createdAt - a.createdAt || b.id - a.id

function words(s: string): Set<string> {
  const out = new Set<string>()
  for (const w of s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (w.length > 1 && !STOP.has(w)) out.add(w.length > 4 ? w.replace(/(ing|ed|es|s)$/, '') : w.replace(/s$/, ''))
  }
  return out
}

function overlap(a: Set<string>, b: Set<string>): number {
  let shared = 0
  for (const w of a) if (b.has(w)) shared++
  // At least two words in the divisor, so a one word prompt cannot score 1 on everything.
  return shared / Math.max(2, Math.min(a.size, b.size))
}

function dot(a: Float32Array, b: Float32Array): number {
  let sum = 0
  for (let i = 0; i < a.length && i < b.length; i++) sum += a[i] * b[i]
  return sum
}

async function scores(entries: Entry[], prompt: string, embedder?: Embedder): Promise<number[]> {
  if (!prompt.trim() || !entries.length) return entries.map(() => 0)
  if (embedder?.ready()) {
    try {
      const missing = entries.filter(e => !e.embedding)
      const [query, ...fresh] = await embedder.embed([prompt, ...missing.map(e => e.item.text)])
      return entries.map(e => dot(query, e.embedding
        ? new Float32Array(e.embedding.slice().buffer) : fresh[missing.indexOf(e)]))
    } catch { /* fall back to word overlap */ }
  }
  const query = words(prompt)
  return entries.map(e => overlap(query, words(e.item.text)))
}

function load(db: DB, group: number[]): Entry[] {
  const inGroup = group.length ? ` OR project_id IN (${group.map(() => '?').join(',')})` : ''
  const rows = db.prepare(`SELECT * FROM items WHERE status='active' AND (scope='everywhere'${inGroup})`).all(...group) as Row[]
  // An edit clears the stored embedding, so one that is there belongs to the text shown.
  return rows.map(r => {
    const item = toItemView(db, r)
    // An item from elsewhere applies everywhere; what it replaced there is that project's business.
    if (r.project_id != null && !group.includes(r.project_id)) item.replaces = []
    return { item, embedding: r.embedding }
  })
}

const ago = (ms: number) => ms < 60_000 ? 'just now' : ms < 3_600_000 ? `${Math.floor(ms / 60_000)} min ago` : `${Math.floor(ms / 3_600_000)} h ago`

/**
 * What the person said in other chats that has not been compiled yet, oldest first, so switching tools right after a
 * decision does not lose it. Same first filter as the compiler. `told` holds what this session heard, as negative turn ids.
 */
function justSaid(db: DB, group: number[], req: BriefRequest, told: Map<number, number>): { ids: number[]; lines: string[] } {
  const ids: number[] = [], lines: string[] = []
  if (!group.length) return { ids, lines }
  const now = Date.now()
  const turns = db.prepare(`SELECT id, agent, text, created_at FROM turns WHERE compiled=0 AND created_at>? AND role='user'
    AND project_id IN (${group.map(() => '?').join(',')}) AND NOT (agent=? AND session_id=?)
    ORDER BY created_at DESC, id DESC LIMIT 20`).all(now - PENDING_MS, ...group, req.agent, req.sessionId) as Row[]
  for (const t of turns) {
    if (told.has(-t.id)) continue
    const said = splitStatements(t.text).filter(s => CUE.test(s) && !s.endsWith('?')).slice(-(PENDING_TOP - lines.length))
    if (!said.length) continue
    ids.push(-t.id)
    for (const s of said.reverse()) lines.push(`[${now - t.created_at < 3_600_000 ? 'Just said' : 'Said earlier'} (pending check): "${line(s, 200)}" (${ago(Math.max(0, now - t.created_at))}, ${AGENT_LABEL[t.agent as Agent]})]`)
    if (lines.length >= PENDING_TOP) break
  }
  return { ids, lines: lines.reverse() }
}

/** Follows replacements to the item that holds now, or to the one that was deleted. */
function endOf(db: DB, id: number): Row {
  const get = db.prepare('SELECT id, status, superseded_by, repeat FROM items WHERE id=?')
  let at = get.get(id) as Row
  while (at.status === 'superseded' && at.superseded_by != null) at = get.get(at.superseded_by) as Row
  return at
}
/** The entry that speaks for this one: itself, unless it was merged as a repeat. */
function keptAs(db: DB, id: number): Row {
  const get = db.prepare('SELECT id, status, superseded_by, repeat FROM items WHERE id=?')
  let at = get.get(id) as Row
  while (at.repeat && at.superseded_by != null) at = get.get(at.superseded_by) as Row
  return at
}

/** An empty sessionId (a preview) is never recorded. */
export async function buildBriefing(db: DB, req: BriefRequest, opts: { embedder?: Embedder; budgetChars?: number } = {}): Promise<BriefResult> {
  const { agent, sessionId } = req
  const stateKey = `briefed|${agent}|${sessionId}`
  if (req.reset && sessionId) {
    db.prepare('DELETE FROM briefed WHERE agent=? AND session_id=?').run(agent, sessionId)
    db.prepare('DELETE FROM settings WHERE key=?').run(stateKey)
  }
  // Taken with the items: whatever changes while the prompt is ranked counts as new next time.
  const seen = { at: Date.now(), maxId: (db.prepare('SELECT COALESCE(MAX(id), 0) m FROM items').get() as Row).m as number }
  let read: Work | undefined
  const work = () => read ??= readWork(db)
  const spot = spotOf(db, req, work)
  const { project } = spot
  // Only when the person says to carry on: the briefing is otherwise their own words and nothing else.
  const source = req.moment === 'prompt' && isPickup(req.prompt ?? '') ? sourceOf(db, req, spot, work()) : null
  // Continuing work from another folder: that project's decisions are the ones that count, and none were told yet.
  const moved = source?.place != null && source.place !== (project === null ? null : work().places.top(project))
  const group = projectGroup(db, moved ? source!.place! : project)
  const entries = load(db, group)
  const full = req.moment === 'session' || !SETTINGS[agent].events.some(([, moment]) => moment === 'session') || moved
  let chosen: ItemView[]
  let notice = ''
  let allTold = true
  let heard = new Map<number, number>()
  const gone: number[] = []

  if (full) {
    const budget = opts.budgetChars ?? SESSION_BUDGET
    const all = entries.map(e => e.item).sort(byPriority)
    const fresh = all.filter(i => i.kind === 'decision' && !i.pinned).slice(0, FRESH)
    const first = (i: ItemView) => i.pinned ? 0 : fresh.includes(i) ? 1 : 2
    chosen = fit([...all].sort((a, b) => first(a) - first(b)), budget, budget * 2, '').sort(byPriority)
  } else {
    const told = new Map((db.prepare('SELECT item_id, version FROM briefed WHERE agent=? AND session_id=?').all(agent, sessionId) as Row[])
      .map(r => [r.item_id as number, r.version as number]))
    heard = told
    const saved = db.prepare('SELECT value FROM settings WHERE key=?').get(stateKey) as Row | undefined
    const last: { at: number; maxId: number } = saved ? JSON.parse(saved.value) : { at: 0, maxId: 0 }

    const stale: string[] = []
    const replacements = new Set<number>()
    for (const r of db.prepare(`SELECT i.id, COALESCE(i.edited_text, i.text) t FROM briefed b JOIN items i ON i.id=b.item_id
      WHERE b.agent=? AND b.session_id=? AND i.status<>'active' ORDER BY i.id`).all(agent, sessionId) as Row[]) {
      // Said again since, so still current.
      if (keptAs(db, r.id).status === 'active') continue
      gone.push(r.id)
      stale.push(`"${line(r.t, 90)}"`)
      replacements.add(endOf(db, r.id).id)
    }
    if (stale.length) {
      const more = stale.length > 3 ? ` and ${stale.length - 3} more` : ''
      notice = `No longer current: ${stale.slice(0, 3).join('; ')}${more}.`
    }

    const open = entries.filter(({ item }) =>
      told.get(item.id) !== item.updatedAt && !(item.agent === agent && item.sessionId === sessionId))
    const changed = open.filter(({ item }) => replacements.has(item.id) ||
      (item.kind === 'rule' && (told.has(item.id) || item.id > last.maxId || item.updatedAt >= last.at)))
    const rest = open.filter(e => !changed.includes(e))
    const score = await scores(rest, req.prompt ?? '', opts.embedder)
    const relevant = rest.map((e, i) => ({ item: e.item, score: score[i] }))
      .filter(x => x.score >= MIN_SIMILARITY)
      .sort((a, b) => b.score - a.score || byPriority(a.item, b.item))
      .slice(0, TOP)
    const budget = opts.budgetChars ?? PROMPT_BUDGET
    chosen = fit([...changed.map(e => e.item).sort(byPriority), ...relevant.map(x => x.item)], budget, budget, notice)
    // Without a session briefing to start from, everything looks changed: tell the best once, not all of it in slices.
    allTold = !saved || changed.every(e => chosen.includes(e.item))
  }

  const pending = justSaid(db, group, req, heard)
  const handoff = source ? await describeWork(db, source) : ''
  const text = [chosen.length || notice || pending.lines.length ? assemble(chosen, notice, pending.lines) : '', handoff].filter(Boolean).join('\n')
  if (sessionId) {
    try {
      tx(db, () => {
        const add = db.prepare('INSERT INTO briefed VALUES(?,?,?,?) ON CONFLICT(agent,session_id,item_id) DO UPDATE SET version=excluded.version')
        for (const item of chosen) add.run(agent, sessionId, item.id, item.updatedAt)
        for (const id of pending.ids) add.run(agent, sessionId, id, 0)
        const drop = db.prepare('DELETE FROM briefed WHERE agent=? AND session_id=? AND item_id=?')
        for (const id of gone) drop.run(agent, sessionId, id)
        if (allTold) db.prepare('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
          .run(stateKey, JSON.stringify(seen))
      })
    } catch { /* a busy database must not cost the briefing */ }
  }
  return { text, itemIds: chosen.map(i => i.id) }
}
