// Also bundled into the hook, so nothing here may import embed.ts (it pulls in onnxruntime).
import { projectGroup, toItemView, tx } from './db.ts'
import type { DB } from './db.ts'
import { resolveRoot } from './projects.ts'
import { AGENT_LABEL } from './types.ts'
import type { BriefRequest, BriefResult, Embedder, ItemKind, ItemView } from './types.ts'

const SESSION_BUDGET = 2000
const PROMPT_BUDGET = 900
const MIN_SIMILARITY = 0.3
const TOP = 4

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

/** One line of plain text that cannot open or close the wrapper. */
function line(s: string, max = 400): string {
  const flat = s.replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, ' ').trim().replace(/<(?=\s*\/?\s*yours-briefing)/gi, '\u2039')
  return flat.length > max ? flat.slice(0, max - 3) + '...' : flat
}

function render(item: ItemView): string {
  let out = '- ' + line(item.text)
  if (item.kind === 'decision') {
    const d = new Date(item.createdAt)
    out += ` (${MONTHS[d.getMonth()]} ${d.getDate()}${item.agent ? ', ' + AGENT_LABEL[item.agent] : ''})`
    if (item.replaces.length) out += ` replaces: "${line(item.replaces[0], 120)}"`
  }
  return item.checked || item.userLocked ? out : out + ' (unconfirmed)'
}

function assemble(items: ItemView[], notice: string): string {
  const parts = [OPEN, INTRO]
  if (notice) parts.push(notice)
  for (const [kind, title] of SECTIONS) {
    const own = items.filter(i => i.kind === kind)
    if (own.length) parts.push(title, ...own.map(render))
  }
  parts.push(CLOSE)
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

function load(db: DB, cwd: string): Entry[] {
  const root = cwd ? resolveRoot(cwd)?.root : undefined
  const project = root ? db.prepare('SELECT id FROM projects WHERE root=?').get(root) as Row | undefined : undefined
  const group = projectGroup(db, project?.id ?? null)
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
  const entries = load(db, req.cwd)
  const full = req.moment === 'session' || agent === 'hermes'
  let chosen: ItemView[]
  let notice = ''
  let allTold = true
  const gone: number[] = []

  if (full) {
    const budget = opts.budgetChars ?? SESSION_BUDGET
    chosen = fit(entries.map(e => e.item).sort(byPriority), budget, budget * 2, '')
  } else {
    const told = new Map((db.prepare('SELECT item_id, version FROM briefed WHERE agent=? AND session_id=?').all(agent, sessionId) as Row[])
      .map(r => [r.item_id as number, r.version as number]))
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

  const text = chosen.length || notice ? assemble(chosen, notice) : ''
  if (sessionId) {
    try {
      tx(db, () => {
        const add = db.prepare('INSERT INTO briefed VALUES(?,?,?,?) ON CONFLICT(agent,session_id,item_id) DO UPDATE SET version=excluded.version')
        for (const item of chosen) add.run(agent, sessionId, item.id, item.updatedAt)
        const drop = db.prepare('DELETE FROM briefed WHERE agent=? AND session_id=? AND item_id=?')
        for (const id of gone) drop.run(agent, sessionId, id)
        if (allTold) db.prepare('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
          .run(stateKey, JSON.stringify(seen))
      })
    } catch { /* a busy database must not cost the briefing */ }
  }
  return { text, itemIds: chosen.map(i => i.id) }
}
