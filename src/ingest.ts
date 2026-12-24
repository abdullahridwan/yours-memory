import { IMPORT_DAYS } from './config.ts'
import { tx } from './db.ts'
import type { DB } from './db.ts'
import { projectFor, resolveRoot } from './projects.ts'
import { redact } from './redact.ts'
import type { Agent, RawTurn, Source, SourceUnit, TimelineEntry } from './types.ts'

type Row = Record<string, any>
type Result = { added: number; projectIds: number[] }
type Done = { agent: Agent; unit: SourceUnit; cursor: string }

const running = new WeakMap<DB, Promise<Result>>()

export function ingestOnce(db: DB, opts: { sinceMs?: number; sources?: Source[] } = {}): Promise<Result> {
  let run = running.get(db)
  if (!run) {
    run = ingest(db, opts).finally(() => running.delete(db))
    running.set(db, run)
  }
  return run
}

async function ingest(db: DB, opts: { sinceMs?: number; sources?: Source[] }): Promise<Result> {
  const since = opts.sinceMs ?? Date.now() - IMPORT_DAYS * 86_400_000
  const sources = opts.sources ?? (await import('./sources/index.ts')).SOURCES
  const turns: RawTurn[] = []
  const done: Done[] = []
  const known = db.prepare('SELECT cursor, mtime, size FROM cursors WHERE agent=? AND unit=?')
  const report = (agent: Agent, e: unknown) => console.error(`ingest: ${agent} failed: ${e instanceof Error ? e.message : 'unknown error'}`)

  for (const source of sources) {
    let units: SourceUnit[] = []
    try { units = await source.list(since) } catch (e) { report(source.agent, e) }
    for (const unit of units) {
      try {
        const last = known.get(source.agent, unit.id) as Row | undefined
        if (last && last.mtime === Math.trunc(unit.mtimeMs) && last.size === unit.size) continue
        // mtime and size were taken before this read, so a file that grows meanwhile is read again.
        const seen = { ...unit }
        const { turns: read, cursor } = await source.read(unit, last?.cursor ?? null)
        for (const t of read) {
          if (t.createdAt >= since && t.sessionId && t.key && typeof t.text === 'string') turns.push({ ...t, text: redact(t.text) })
        }
        done.push({ agent: source.agent, unit: seen, cursor })
      } catch (e) { report(source.agent, e) }
    }
  }

  turns.sort((a, b) => a.createdAt - b.createdAt)
  return done.length ? tx(db, () => store(db, turns, done)) : { added: 0, projectIds: [] }
}

/** Synchronous: runs inside one transaction, so turns and the cursors covering them commit together. */
function store(db: DB, turns: RawTurn[], done: Done[]): Result {
  const id = (t: RawTurn) => `${t.agent}\0${t.sessionId}`
  const usable = (t: RawTurn) => !!t.cwd && !!resolveRoot(t.cwd)

  // For sessions that never state a folder, all their paths vote together.
  const stated = new Set(turns.filter(usable).map(id))
  const votes = new Map<string, string[]>()
  for (const t of turns) {
    if (stated.has(id(t))) continue
    let list = votes.get(id(t))
    if (!list) votes.set(id(t), list = [])
    for (const p of t.paths ?? []) list.push(p)
  }

  const found = db.prepare('SELECT project_id FROM sessions WHERE agent=? AND session_id=?')
  const insert = db.prepare('INSERT OR IGNORE INTO turns(agent, session_id, key, role, text, created_at, project_id, failed) VALUES(?,?,?,?,?,?,?,?)')
  const fillTurns = db.prepare('UPDATE turns SET project_id=? WHERE agent=? AND session_id=? AND project_id IS NULL')
  // Items made before the project was known were compared with nothing in it, so their turns are compiled again.
  const again = db.prepare(`SELECT id, turn_id FROM items WHERE agent=? AND session_id=? AND project_id IS NULL AND turn_id IS NOT NULL
    AND user_locked=0 AND pinned=0 AND kind!='dead_end'`)
  const recompile = db.prepare('UPDATE turns SET compiled=0 WHERE id=?')
  const forget = ['UPDATE items SET superseded_by=NULL WHERE superseded_by=?', 'DELETE FROM conflicts WHERE ?1 IN (older_id, newer_id)',
    'DELETE FROM briefed WHERE item_id=?', 'DELETE FROM items WHERE id=?'].map(sql => db.prepare(sql))
  const fillItems = db.prepare('UPDATE items SET project_id=? WHERE agent=? AND session_id=? AND project_id IS NULL')
  const session = db.prepare(`INSERT INTO sessions(agent, session_id, project_id, last_seen_at) VALUES(?,?,?,?)
    ON CONFLICT(agent, session_id) DO UPDATE SET project_id=COALESCE(excluded.project_id, project_id), last_seen_at=MAX(last_seen_at, excluded.last_seen_at)`)
  const seenProject = db.prepare('UPDATE projects SET last_seen_at=MAX(last_seen_at, ?) WHERE id=?')

  const current = new Map<string, number | null>()
  const lastSeen = new Map<string, RawTurn>()
  const touched = new Set<number>()
  let added = 0
  for (const t of turns) {
    const s = id(t)
    let have = current.get(s)
    if (have === undefined) {
      have = (found.get(t.agent, t.sessionId) as Row | undefined)?.project_id ?? null
      if (have == null && votes.has(s)) have = projectFor(db, null, votes.get(s)!)
      current.set(s, have!)
      if (have != null) backfill(have, t)
    }
    // The turn's own folder wins; without one the session stays where it was.
    const project: number | null = usable(t) ? projectFor(db, t.cwd, []) : have!
    if (project != null && have == null) backfill(project, t)
    current.set(s, project)
    lastSeen.set(s, t)
    const n = Number(insert.run(t.agent, t.sessionId, t.key, t.role, t.text, Math.trunc(t.createdAt), project, t.failed ? 1 : 0).changes)
    added += n
    if (project != null) {
      seenProject.run(Math.trunc(t.createdAt), project)
      if (n) touched.add(project)
    }
  }
  for (const [s, t] of lastSeen) session.run(t.agent, t.sessionId, current.get(s)!, Math.trunc(t.createdAt))

  const save = db.prepare('INSERT OR REPLACE INTO cursors(agent, unit, cursor, mtime, size) VALUES(?,?,?,?,?)')
  for (const d of done) save.run(d.agent, d.unit.id, d.cursor, Math.trunc(d.unit.mtimeMs), d.unit.size)
  return { added, projectIds: [...touched] }

  function backfill(project: number, t: RawTurn): void {
    for (const item of again.all(t.agent, t.sessionId) as Row[]) {
      recompile.run(item.turn_id)
      for (const f of forget) f.run(item.id)
    }
    const changed = Number(fillTurns.run(project, t.agent, t.sessionId).changes) + Number(fillItems.run(project, t.agent, t.sessionId).changes)
    if (changed) touched.add(project)
  }
}

export function recentTurns(db: DB, opts: { projectIds?: number[]; before?: number; limit?: number; agent?: Agent } = {}): TimelineEntry[] {
  if (opts.projectIds && !opts.projectIds.length) return []
  const where = ["t.role IN ('user','agent')"]
  const args: (string | number)[] = []
  if (opts.projectIds) {
    where.push(`t.project_id IN (${opts.projectIds.map(() => '?').join(',')})`)
    args.push(...opts.projectIds)
  }
  if (opts.before !== undefined) { where.push('t.created_at < ?'); args.push(opts.before) }
  if (opts.agent) { where.push('t.agent = ?'); args.push(opts.agent) }
  args.push(Math.max(1, Math.min(500, Math.trunc(opts.limit ?? 50))))
  const rows = db.prepare(`SELECT t.id, t.agent, t.session_id, t.role, t.text, t.created_at, t.project_id, p.name
    FROM turns t LEFT JOIN projects p ON p.id = t.project_id
    WHERE ${where.join(' AND ')} ORDER BY t.created_at DESC, t.id DESC LIMIT ?`).all(...args) as Row[]
  return rows.map(r => ({ id: r.id, agent: r.agent, sessionId: r.session_id, role: r.role, text: r.text, createdAt: r.created_at, projectId: r.project_id, projectName: r.name }))
}
