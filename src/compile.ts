import { createHash } from 'node:crypto'
import { projectGroup, tx } from './db.ts'
import type { DB } from './db.ts'
import { cosine, fromBlob, lexicalSimilarity, toBlob } from './embed.ts'
import type { CheckInput, CheckOutput, Checker, Embedder } from './types.ts'

export const CUE = /\b(use[sd]?|using|switch\w*|instead|no longer|always|never|must|do not|don['’]?t|prefer\w*|decid\w+|let['’]?s|go(?:ing)? with|drop\w*|remove[sd]?|rename\w*|replac\w+|migrat\w+|revert\w*|moved? to|from now on|actually|only|scrap\w*|deprecat\w+|supersed\w+|convention|rule|keep|stick|make sure|avoid|should|chang\w+|chose|choose|stop)\b/i

type Kind = 'rule' | 'decision'
type Row = Record<string, any>

export function splitStatements(text: string): string[] {
  const plain = text.replace(/(```|~~~)[\s\S]*?(\1|$)/g, '\n')
  const out: string[] = []
  for (const raw of plain.split(/\r?\n/)) {
    if (/^\s*>/.test(raw)) continue
    const line = raw.replace(/^\s*(?:(?:[-*+•#]+|\d+[.)])\s+|\[[ xX]\]\s*)+/, '')
    for (const part of line.split(/(?<=[.!?])(?<!\b(?:e\.g|i\.e|vs|etc)\.)\s+/i)) {
      const s = part.trim()
      if (s.length >= 8 && /\p{L}/u.test(s)) out.push(s.slice(0, 400))
    }
  }
  return out
}

const YES = String.raw`yes|yep|yeah|yup|sure|ok|okay|sounds good|looks good|lgtm|perfect|great|agreed|approved|correct|go ahead|do it|do that|do this|do so|ship it|proceed|go for it|go with (?:that|it|this)|use that|lets do (?:it|that|this)|that works|works for me`
const APPROVAL = new RegExp(`^(?:(?:${YES})(?: |$))+$`)

export function isApproval(text: string): boolean {
  if (text.length > 60 || text.includes('?')) return false
  const s = text.toLowerCase().replace(/['’]/g, '').replace(/[^a-z]+/g, ' ')
    .replace(/\b(please|pls|thanks|then)\b/g, '').replace(/ +/g, ' ').trim()
  return APPROVAL.test(s)
}

// Used only while the checker is off, so both are deliberately narrow.
const LEAD = String.raw`^(?:(?:please|also|and|ok|okay|no|actually)[, ]+)*`
const RULE = new RegExp(`${LEAD}(?:always|never|from now on|do not|don['’]t|you must|we must|must)\\b|\\bmust (?:always|never|not)\\b`, 'i')
const DECISION = new RegExp(`${LEAD}(?:let['’]?s (?:use|switch|go with)|switch (?:to|from)|we(?:['’]ll| will)? (?:use|switch to|go with|decided)|we(?:['’]re| are) (?:using|switching)|use|go with|decided to|no longer)\\b`, 'i')
// Without the checker, a one-off request ("use this file", "use the dark one here") must not become a lasting decision.
const POINTS = /\b(?:this|that|these|those|it|them|here|above|below|attached|ur)\b|https?:/i
const BARE_USE = new RegExp(`${LEAD}use\\b`, 'i')
const CHOICE = /\b(?:instead|not|rather than|over)\b|\buse \S+(?: \S+){0,3} for (?!me\b|now\b)\S+/i

function lasting(s: string): boolean {
  if (POINTS.test(s.replace(/\b(?:in|for|across) this (?:project|repo|repository|app|codebase)\b/gi, ''))) return false
  if (RULE.test(s)) return true
  return s.length <= 160 && DECISION.test(s) && (!BARE_USE.test(s) || CHOICE.test(s))
}

const normal = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').replace(/[.!\s]+$/, '').trim()
const sha = (s: string) => createHash('sha1').update(s).digest('hex')
const refOf = (originKey: string) => originKey.slice(0, originKey.lastIndexOf('|'))
const tail = (s: string, n: number) => (s.length > n ? s.slice(-n) : s)

/** Total order over items: time said, then turn, then position in the turn (ids follow it). Pointers only go forward in it, so they cannot cycle. */
function before(a: Row, b: Row): boolean {
  if (a.created_at !== b.created_at) return a.created_at < b.created_at
  const x = refOf(a.origin_key), y = refOf(b.origin_key)
  return x === y ? a.id < b.id : x < y
}

interface Statement { originKey: string; quote: string; query: string; vec: Float32Array | null }
interface Candidate { originKey: string; text: string; createdAt: number; active: boolean; score: number }
type Result = { ok: true; out: CheckOutput; pairs: { id: string; statement: number; other: string }[] } | { ok: false }
interface Job { turn: Row; statements: Statement[]; context: string | null; approval: boolean; group?: string; result?: Promise<Result> }

function prepare(db: DB, turn: Row, off: boolean): Job {
  const job: Job = { turn, statements: [], context: null, approval: false }
  if (turn.role !== 'user') return job
  let texts: string[]
  if (isApproval(turn.text)) {
    // Only the message right before counts: after the person's own message, "ok" does not answer the agent.
    const prev = db.prepare(`SELECT role, text FROM turns WHERE agent=? AND session_id=? AND role IN ('user','agent') AND id!=? AND created_at<=?
      ORDER BY created_at DESC, id DESC LIMIT 1`).get(turn.agent, turn.session_id, turn.id, turn.created_at) as Row | undefined
    if (off || prev?.role !== 'agent') return job
    job.approval = true
    job.context = tail(prev.text, 1500)
    texts = [turn.text.trim()]
  } else {
    texts = splitStatements(turn.text).filter(s => CUE.test(s) && !s.endsWith('?'))
    if (off) texts = texts.filter(lasting)
  }
  const seen = new Set<string>()
  const exists = db.prepare('SELECT 1 FROM items WHERE origin_key=?')
  for (const quote of texts) {
    const originKey = `${turn.agent}|${turn.session_id}|${turn.key}|${sha(normal(quote))}`
    if (seen.has(originKey) || exists.get(originKey)) continue
    seen.add(originKey)
    // "yes, do that" means nothing on its own: judge and rank it with what it approves.
    const query = job.approval ? `${quote} (approving: ${tail(job.context!, 400)})` : quote
    job.statements.push({ originKey, quote, query, vec: null })
    if (job.statements.length === 8) break
  }
  return job
}

/** The projects a turn is compared with, as text. A turn whose value changed during the check must be checked again. */
const groupKey = (db: DB, projectId: number | null) => `${projectId}:${projectGroup(db, projectId)}`

/** Items and their vectors, read once per run or call: decoding thousands of rows per statement would block everything else. */
type Vectors = Map<number, { text: string; vec: Float32Array | null }>
type Rows = Map<string, Row[]>

function comparable(db: DB, turn: Row, group: number[], rows: Rows, vectors: Vectors): Row[] {
  const key = group.length ? group.join() : `${turn.agent}|${turn.session_id}`
  let list = rows.get(key)
  if (!list) {
    const where = group.length ? `project_id IN (${group.map(() => '?').join(',')})` : 'project_id IS NULL AND agent=? AND session_id=?'
    list = db.prepare(`SELECT id, origin_key, COALESCE(edited_text, text) t, created_at, status FROM items
      WHERE kind!='dead_end' AND status!='deleted' AND ${where}`).all(...(group.length ? group : [turn.agent, turn.session_id])) as Row[]
    const stored = db.prepare('SELECT embedding FROM items WHERE id=?')
    for (const r of list) {
      const have = vectors.get(r.id)
      if (have?.vec && have.text === r.t) continue
      const blob = (stored.get(r.id) as Row).embedding
      vectors.set(r.id, { text: r.t, vec: blob ? fromBlob(blob) : null })
    }
    rows.set(key, list)
  }
  return list
}

/** Older and newer items or earlier pending statements that statement i might conflict with. */
function candidates(db: DB, job: Job, i: number, pending: Job[], rows: Rows, vectors: Vectors): Candidate[] {
  const st = job.statements[i]!
  const { turn } = job
  const group = projectGroup(db, turn.project_id)
  const found: Candidate[] = []
  const add = (c: Omit<Candidate, 'score'>, vec: Float32Array | null) => {
    const semantic = st.vec !== null && vec !== null
    const score = semantic ? cosine(st.vec!, vec) : lexicalSimilarity(st.query, c.text)
    if (score >= (semantic ? 0.33 : 0.3)) found.push({ ...c, score })
  }
  for (const r of comparable(db, turn, group, rows, vectors)) {
    add({ originKey: r.origin_key, text: r.t, createdAt: r.created_at, active: r.status === 'active' }, vectors.get(r.id)!.vec)
  }
  const sameGroup = (other: Row) => group.length
    ? group.includes(other.project_id)
    : other.project_id == null && other.agent === turn.agent && other.session_id === turn.session_id
  for (const p of [...pending.filter(p => sameGroup(p.turn)), job]) {
    for (const s of p === job ? p.statements.slice(0, i) : p.statements) {
      add({ originKey: s.originKey, text: s.query, createdAt: p.turn.created_at, active: true }, s.vec)
    }
  }
  found.sort((a, b) => b.score - a.score || Number(b.active) - Number(a.active) || b.createdAt - a.createdAt)
  // Keep room for current items even when many replaced ones look closer.
  const current = found.filter(c => c.active).slice(0, 3)
  return [...current, ...found.filter(c => !current.includes(c))].slice(0, 5)
}

const PER_CALL = 12
/**
 * Unusable replies per turn, and how many good replies there had been at the first one. After three the turn is
 * passed over, so it cannot block the rest, but only if other turns got answers meanwhile: else the checker is at fault.
 */
const garbled = new Map<number, { n: number; answered: number }>()
let answered = 0
function countGarbled(id: number): boolean {
  const seen = garbled.get(id) ?? { n: 0, answered }
  garbled.set(id, { ...seen, n: seen.n + 1 })
  return seen.n + 1 >= 3 && answered > seen.answered
}

let checkError: string | null = null
/** Why the latest check failed, or null when it worked. Checker messages are fixed texts, never what was judged. */
export const lastCheckError = (): string | null => checkError

/** One checker call for one or more turns. Ids carry the turn's place in the batch. */
function launch(db: DB, jobs: Job[], before: (job: Job) => Job[], vectors: Vectors, checker: Checker): void {
  const rows: Rows = new Map()
  const input: CheckInput = { statements: [], pairs: [], context: jobs[0]!.context }
  const pairsOf = jobs.map((job, k) => {
    const pairs: { id: string; statement: number; other: string }[] = []
    const pending = before(job)
    job.group = groupKey(db, job.turn.project_id)
    job.statements.forEach((st, i) => {
      input.statements.push({ id: `t${k}s${i}`, text: st.quote })
      const ref = refOf(st.originKey)
      for (const c of candidates(db, job, i, pending, rows, vectors)) {
        const at = job.turn.created_at
        // Same turn: a candidate is always an earlier statement.
        const older = c.createdAt < at || (c.createdAt === at && (refOf(c.originKey) === ref || refOf(c.originKey) < ref))
        const id = `t${k}p${pairs.length}`
        pairs.push({ id, statement: i, other: c.originKey })
        input.pairs.push({ id, older: older ? c.text : st.query, newer: older ? st.query : c.text })
      }
    })
    return pairs
  })
  const off = checker.mode === 'off'
  const run = async (): Promise<CheckOutput> => {
    if (!off) return checker.check(input)
    const items: CheckOutput['items'] = {}
    jobs.forEach((job, k) => job.statements.forEach((st, i) => {
      items[`t${k}s${i}`] = { kind: RULE.test(st.quote) ? 'rule' : 'decision', text: st.quote.slice(0, 300) }
    }))
    return { items, supersedes: Object.fromEntries(input.pairs.map(p => [p.id, true])) }
  }
  const call = run()
  call.then(() => { answered++; checkError = null }, (e) => { checkError = e instanceof Error ? e.message : 'unknown error' })
  jobs.forEach((job, k) => {
    job.result = call.then(
      (out): Result => {
        const left = job.statements.some((_, i) => out.items[`t${k}s${i}`] === undefined) || pairsOf[k]!.some(p => out.supersedes[p.id] === undefined)
        if (left && jobs.length > 1) {
          countGarbled(job.turn.id)
          return { ok: false }
        }
        const items: CheckOutput['items'] = {}
        job.statements.forEach((_, i) => { items[`s${i}`] = out.items[`t${k}s${i}`] ?? null })
        return { ok: true, out: { items, supersedes: out.supersedes, same: out.same }, pairs: pairsOf[k]! }
      },
      (e): Result => {
        const message = e instanceof Error ? e.message : 'unknown error'
        if (k === 0) console.error('compile: check failed:', message)
        if (message.startsWith('checker output')) {
          if (countGarbled(job.turn.id) && jobs.length === 1) return { ok: true, out: { items: {}, supersedes: {} }, pairs: [] }
        }
        return { ok: false }
      })
  })
}

function conflict(db: DB, older: Row, newer: Row): void {
  db.prepare('INSERT OR IGNORE INTO conflicts(older_id, newer_id, created_at) VALUES(?,?,?)').run(older.id, newer.id, Date.now())
}

function supersede(db: DB, older: Row, newer: Row): void {
  if (older.user_locked || older.pinned) {
    if (older.status === 'active') conflict(db, older, newer)
    return
  }
  // An already replaced item points at its earliest replacement, whatever order the turns were compiled in.
  if (older.status === 'superseded' && older.superseded_by != null) {
    const current = db.prepare('SELECT * FROM items WHERE id=?').get(older.superseded_by) as Row
    if (!before(newer, current)) return
  }
  db.prepare("UPDATE items SET status='superseded', superseded_by=?, repeat=0, updated_at=? WHERE id=?").run(newer.id, Date.now(), older.id)
}

const plain = (s: string) => normal(s.replace(/[\u2018\u2019]/g, "'").replace(/[`"\u201c\u201d]/g, '').replace(/,(?=\s)/g, '').replace(/\bplease\b/gi, ''))
/** The same words in the same order. Anything looser is for the checker to say. */
const sameWords = (a: string, b: string) => plain(a) === plain(b)

/** Whether new item `row` only repeats `other`: what it says now, or what it said before the person changed or deleted it. */
function repeats(row: Row, other: Row): boolean {
  if (other.status === 'active' && sameWords(row.text, other.edited_text ?? other.text)) return true
  return !!other.user_locked && other.updated_at > row.created_at && (sameWords(row.text, other.text) || sameWords(row.quote, other.quote))
}

/** Saying the same thing again keeps one entry: the latest, or the one the person edited or pinned. */
function mergeRepeat(db: DB, a: Row, b: Row): Row {
  const fixed = (r: Row) => r.user_locked || r.pinned
  const [old, kept] = fixed(a) !== fixed(b) ? (fixed(a) ? [b, a] : [a, b]) : before(a, b) ? [a, b] : [b, a]
  if (!fixed(old)) db.prepare("UPDATE items SET status='superseded', superseded_by=?, repeat=1, updated_at=? WHERE id=?").run(kept.id, Date.now(), old.id)
  return old
}

function applyUser(db: DB, job: Job, result: Extract<Result, { ok: true }>, vecs: Map<number, Float32Array>, off: boolean): void {
  const { turn } = job
  const byKey = db.prepare("SELECT * FROM items WHERE origin_key=? AND status!='deleted' AND kind!='dead_end'")
  const insert = db.prepare(`INSERT OR IGNORE INTO items(project_id, turn_id, origin_key, kind, text, quote, checked, agent, session_id, embedding, created_at, updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
  const mine = new Set<number>()
  // Only within one project: in a workspace each project keeps its own copy, or leaving the workspace would lose it.
  const others = db.prepare(`SELECT id, origin_key, kind, text, edited_text, quote, status, pinned, user_locked, created_at, updated_at FROM items
    WHERE id!=? AND kind!='dead_end' AND project_id IS ? AND (project_id IS NOT NULL OR (agent=? AND session_id=?))
    AND (status='active' OR (user_locked=1 AND updated_at>?))`)
  job.statements.forEach((st, i) => {
    const verdict = result.out.items[`s${i}`]
    if (!verdict) return
    const kind: Kind = job.approval ? 'decision' : verdict.kind
    const vec = vecs.get(i)
    const done = insert.run(turn.project_id, turn.id, st.originKey, kind, verdict.text, st.quote, off ? 0 : 1,
      turn.agent, turn.session_id, vec ? toBlob(vec) : null, turn.created_at, Date.now())
    if (!done.changes) return
    mine.add(i)
    const row = byKey.get(st.originKey) as Row
    for (const other of others.all(row.id, turn.project_id, turn.agent, turn.session_id, turn.created_at) as Row[]) {
      if (repeats(row, other) && mergeRepeat(db, row, other) === row) break
    }
  })
  for (const pair of result.pairs) {
    const same = result.out.same?.[pair.id] === true
    if ((!same && result.out.supersedes[pair.id] !== true) || !mine.has(pair.statement)) continue
    const a = byKey.get(job.statements[pair.statement]!.originKey) as Row | undefined
    const b = byKey.get(pair.other) as Row | undefined
    if (!a || !b) continue
    if (same) {
      if (a.status === 'active' && b.status === 'active' && a.project_id === b.project_id) mergeRepeat(db, a, b)
      continue
    }
    const [older, newer] = before(a, b) ? [a, b] : [b, a]
    if (!off) supersede(db, older, newer)
    else if (older.status === 'active' && newer.status === 'active' && normal(older.quote) !== normal(newer.quote)) conflict(db, older, newer)
  }
}

const BECAUSE = /\b(because|since|due to|does(?:n['’]t| not) support|is(?:n['’]t| not) supported)\b/i
const BROKEN = /\b(does(?:n['’]t| not) work|did(?:n['’]t| not) work|won['’]t work|can(?:['’]t|not) work|fail(?:s|ed|ing)?|broken|not working|(?:does(?:n['’]t| not)) support|(?:is(?:n['’]t| not)) supported)\b/i
const COMMON = new Set('npm npx pnpm yarn node run test build the and for with git bash python cargo make install'.split(' '))

// Claude tool turns are one line with the error after "-> FAILED:"; others put output below the call.
const attempted = (s: string) => s.split(' -> FAILED: ')[0]!.split('\n', 1)[0]!.replace(/^Bash: /, '').trim()
const wordsOf = (s: string) => (s.toLowerCase().match(/[a-z0-9_.-]{3,}/g) ?? []).map(w => w.replace(/[.-]+$/, '')).filter(w => !COMMON.has(w))

/** A failed attempt whose cause the person named. Never uses tool output or an agent's words: a page or file could have written those. */
function deadEnd(db: DB, turn: Row): void {
  const said = splitStatements(turn.text).find(s => !s.endsWith('?') && BECAUSE.test(s) && BROKEN.test(s))
  if (!said) return
  const recent = db.prepare(`SELECT * FROM turns WHERE agent=? AND session_id=? AND role='tool' AND created_at<=? AND created_at>=?
    ORDER BY created_at DESC, id DESC LIMIT 10`).all(turn.agent, turn.session_id, turn.created_at, turn.created_at - 30 * 60_000) as Row[]
  const named = new Set(wordsOf(said))
  // Only the latest run of a command counts: one that passed since is not a dead end.
  const ran = new Set<string>()
  const origin = recent.find(p => {
    const line = attempted(p.text)
    if (ran.has(line)) return false
    ran.add(line)
    return p.failed && wordsOf(line).some(w => named.has(w))
  })
  if (!origin) return
  const what = attempted(origin.text)
  if (!what) return
  const text = `${what.slice(0, 120)} failed: ${said.slice(0, 170)}`
  const known = db.prepare(`SELECT 1 FROM items WHERE kind='dead_end' AND project_id IS ? AND substr(text, 1, ?)=?`)
  const prefix = `${what.slice(0, 120)} failed: `
  if (known.get(turn.project_id, [...prefix].length, prefix)) return
  db.prepare(`INSERT OR IGNORE INTO items(project_id, turn_id, origin_key, kind, text, quote, checked, agent, session_id, created_at, updated_at)
    VALUES(?,?,?,'dead_end',?,?,1,?,?,?,?)`).run(turn.project_id, turn.id, `${turn.agent}|${turn.session_id}|${origin.key}|${sha(normal(what))}`,
    text, said, turn.agent, turn.session_id, turn.created_at, Date.now())
}

async function compile(db: DB, embedder: Embedder, checker: Checker, limit: number): Promise<number> {
  const off = checker.mode === 'off'
  const turns = db.prepare('SELECT * FROM turns WHERE compiled=0 ORDER BY created_at, agent, session_id, key LIMIT ?').all(limit) as Row[]
  const jobs = turns.map(t => prepare(db, t, off))
  const vectors: Vectors = new Map()
  /** Without vectors the comparison falls back to shared words, so a broken model never stops the work. */
  const embed = async (texts: string[]): Promise<Float32Array[]> => {
    if (!texts.length || !embedder.ready()) return []
    try { return await embedder.embed(texts) } catch (e) {
      console.error('compile: embedding failed:', e instanceof Error ? e.message : 'unknown error')
      return []
    }
  }
  const all = jobs.flatMap(j => j.statements)
  const vecs = await embed(all.map(s => s.query))
  all.forEach((s, i) => { s.vec = vecs[i] ?? null })
  if (vecs.length) {
    // Items written, edited or imported without a vector.
    const bare = db.prepare("SELECT id, COALESCE(edited_text, text) t FROM items WHERE embedding IS NULL AND status!='deleted' AND kind!='dead_end'").all() as Row[]
    const keep = db.prepare('UPDATE items SET embedding=? WHERE id=? AND embedding IS NULL AND COALESCE(edited_text, text)=?')
    for (let at = 0; at < bare.length; at += 50) {
      const part = bare.slice(at, at + 50)
      const made = await embed(part.map(r => r.t))
      if (!made.length) break
      made.forEach((v, i) => keep.run(toBlob(v), part[i]!.id, part[i]!.t))
    }
  }

  let compiled = 0
  let next = 0
  let flying = 0
  const calls = new Map<Job, Job[]>()
  const fill = (applied: number) => {
    while (next < jobs.length && flying < 2) {
      const batch: Job[] = []
      let size = 0
      for (; next < jobs.length; next++) {
        const job = jobs[next]!
        if (!job.statements.length) continue
        // A short approval is judged with its own context, and a turn that failed before is judged alone.
        const alone = job.context !== null || garbled.has(job.turn.id)
        if (batch.length && (alone || off || size + job.statements.length > PER_CALL)) break
        batch.push(job)
        size += job.statements.length
        if (alone) { next++; break }
      }
      if (!batch.length) break
      flying++
      calls.set(batch.at(-1)!, batch)
      launch(db, batch, job => jobs.slice(applied, jobs.indexOf(job)), vectors, checker)
    }
  }
  try {
    for (let i = 0; i < jobs.length; i++) {
      fill(i)
      const job = jobs[i]!
      let result: Result | null = null
      const vecs = new Map<number, Float32Array>()
      if (job.result) {
        result = await job.result
        if (calls.has(job)) flying--
        if (!result.ok) break
        const made = Object.entries(result.out.items).flatMap(([id, v]) => (v ? [{ n: Number(id.slice(1)), text: v.text }] : []))
        ;(await embed(made.map(m => m.text))).forEach((v, k) => vecs.set(made[k]!.n, v))
      }
      tx(db, () => {
        // Re-read: ingest may have found the project since the turn was loaded.
        const now = db.prepare('SELECT * FROM turns WHERE id=? AND compiled=0').get(job.turn.id) as Row | undefined
        if (!now || (result && groupKey(db, now.project_id) !== job.group)) return
        if (result?.ok) applyUser(db, { ...job, turn: now }, result, vecs, off)
        if (now.role === 'user') deadEnd(db, now)
        // 2: judged by patterns only, so it is looked at again once the checker is on.
        db.prepare('UPDATE turns SET compiled=? WHERE id=?').run(off && now.role === 'user' ? 2 : 1, now.id)
        garbled.delete(now.id)
        compiled++
      })
    }
  } finally {
    await Promise.all(jobs.map(j => j.result))
  }
  return compiled
}

const running = new WeakMap<DB, Promise<{ compiled: number; pending: number }>>()

export function compilePending(db: DB, { embedder, checker, limit = 50 }: { embedder: Embedder; checker: Checker; limit?: number }): Promise<{ compiled: number; pending: number }> {
  let run = running.get(db)
  if (!run) {
    run = (async () => {
      let compiled = 0
      try {
        compiled = await compile(db, embedder, checker, limit)
      } catch (e) {
        console.error('compile: stopped:', e instanceof Error ? e.message : 'unknown error')
      }
      const pending = (db.prepare('SELECT COUNT(*) n FROM turns WHERE compiled=0').get() as Row).n as number
      return { compiled, pending }
    })().finally(() => running.delete(db))
    running.set(db, run)
  }
  return run
}
