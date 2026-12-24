import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { openDb } from '../src/db.ts'
import type { DB } from '../src/db.ts'
import { ingestOnce, recentTurns } from '../src/ingest.ts'
import { compilePending } from '../src/compile.ts'
import type { Agent, Checker, RawTurn, Source } from '../src/types.ts'

let base: string
let a: string
let b: string
before(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'yours-ingest-')))
  process.env.YOURS_USER_HOME = base
  process.env.YOURS_HOME = join(base, '.yours')
  a = join(base, 'alpha')
  b = join(base, 'beta')
  for (const d of [a, b]) mkdirSync(join(d, '.git'), { recursive: true })
})
after(() => {
  delete process.env.YOURS_USER_HOME
  delete process.env.YOURS_HOME
  rmSync(base, { recursive: true, force: true })
})

const NOW = Date.now()
const turn = (agent: Agent, key: string, at: number, more: Partial<RawTurn> = {}): RawTurn =>
  ({ agent, sessionId: 's1', key, role: 'user', text: `say ${key}`, createdAt: NOW + at, cwd: null, paths: [], ...more })

/** A source that returns every turn on each read, as if it always started over. */
function fake(agent: Agent, turns: RawTurn[]) {
  const state = { size: 1, reads: 0, cursors: [] as (string | null)[], during: () => {}, turns }
  const unit = () => ({ id: `${agent}-log`, path: 'unused', mtimeMs: 10.5, size: state.size })
  const source: Source = {
    agent,
    list: async () => [unit()],
    read: async (_u, cursor) => {
      state.reads++
      state.cursors.push(cursor)
      const out = [...state.turns]
      state.during()
      return { turns: out, cursor: String(state.reads) }
    },
  }
  return { source, state }
}
const rows = (db: DB) => db.prepare('SELECT t.key, p.name, t.text, t.role FROM turns t LEFT JOIN projects p ON p.id=t.project_id ORDER BY t.id').all().map(r => ({ ...r }))

test('one global order across sources, stored once, redacted, unchanged units skipped', async () => {
  const db = openDb(':memory:')
  const one = fake('claude', [turn('claude', 'c1', 1, { cwd: a }), turn('claude', 'c3', 3, { cwd: a, role: 'tool', text: 'password=hunter2xyz' })])
  const two = fake('codex', [turn('codex', 'x2', 2, { cwd: b, role: 'agent' }), turn('codex', 'old', -999 * 86_400_000, { cwd: b })])
  const broken: Source = { agent: 'hermes', list: async () => { throw new Error('boom') }, read: async () => ({ turns: [], cursor: '' }) }
  const sources = [one.source, broken, two.source]
  const first = await ingestOnce(db, { sources })
  assert.equal(first.added, 3)
  assert.equal(first.projectIds.length, 2)
  assert.deepEqual(rows(db).map(r => [r.key, r.name]), [['c1', 'alpha'], ['x2', 'beta'], ['c3', 'alpha']])
  assert.equal(rows(db)[2]!.text, 'password=[secret removed]')

  assert.equal((await ingestOnce(db, { sources })).added, 0)
  assert.equal(one.state.reads, 1)
  one.state.size = 2
  assert.equal((await ingestOnce(db, { sources })).added, 0)
  assert.deepEqual(one.state.cursors, [null, '1'])
  assert.equal(rows(db).length, 3)

  assert.deepEqual(recentTurns(db).map(e => e.text), ['say x2', 'say c1'])
  assert.deepEqual(recentTurns(db, { agent: 'claude' }).map(e => e.projectName), ['alpha'])
  assert.deepEqual(recentTurns(db, { before: NOW + 2, limit: 5 }).map(e => e.text), ['say c1'])
  assert.deepEqual(recentTurns(db, { projectIds: [] }), [])
  db.close()
})

test('a unit that changes while being read is read again, and runs are shared', async () => {
  const db = openDb(':memory:')
  const f = fake('claude', [turn('claude', 'k1', 1)])
  f.state.during = () => { f.state.size = 2; f.state.turns = [turn('claude', 'k1', 1), turn('claude', 'k2', 2)]; f.state.during = () => {} }
  const [x, y] = await Promise.all([ingestOnce(db, { sources: [f.source] }), ingestOnce(db, { sources: [f.source] })])
  assert.equal(x, y)
  assert.equal(f.state.reads, 1)
  assert.equal((await ingestOnce(db, { sources: [f.source] })).added, 1)
  db.close()
})

test('cursors and turns commit together', async () => {
  const db = openDb(':memory:')
  const f = fake('claude', [turn('claude', 'k1', 1)])
  db.exec("CREATE TRIGGER nope BEFORE INSERT ON cursors BEGIN SELECT RAISE(ABORT, 'nope'); END")
  await assert.rejects(ingestOnce(db, { sources: [f.source] }))
  assert.equal(rows(db).length, 0)
  db.exec('DROP TRIGGER nope')
  assert.equal((await ingestOnce(db, { sources: [f.source] })).added, 1)
  db.close()
})

test('a project found late backfills earlier turns and their items', async () => {
  const db = openDb(':memory:')
  const f = fake('antigravity', [turn('antigravity', 'k1', 1)])
  await ingestOnce(db, { sources: [f.source] })
  db.prepare("INSERT INTO items(origin_key, kind, text, quote, agent, session_id, created_at, updated_at) VALUES('o','rule','r','r','antigravity','s1',1,1)").run()
  f.state.size = 2
  f.state.turns = [turn('antigravity', 'k2', 2, { paths: [join(a, 'one.ts')] }), turn('antigravity', 'k3', 3)]
  const res = await ingestOnce(db, { sources: [f.source] })
  assert.deepEqual(rows(db).map(r => r.name), ['alpha', 'alpha', 'alpha'])
  const item = db.prepare('SELECT project_id FROM items').get()!
  assert.deepEqual(res.projectIds, [item.project_id])
  db.close()
})

test('each turn keeps its own folder, turns without one stay with the last', async () => {
  const db = openDb(':memory:')
  const f = fake('claude', [
    turn('claude', 'k0', 0), turn('claude', 'k1', 1, { cwd: a }), turn('claude', 'k2', 2),
    turn('claude', 'k3', 3, { cwd: b }), turn('claude', 'k4', 4, { paths: [join(a, 'x')] }), turn('claude', 'k5', 5, { cwd: base }),
    turn('claude', 'k6', 6, { cwd: a }),
  ])
  await ingestOnce(db, { sources: [f.source] })
  assert.deepEqual(rows(db).map(r => r.name), ['alpha', 'alpha', 'alpha', 'beta', 'beta', 'beta', 'alpha'])
  const session = db.prepare('SELECT p.name, s.last_seen_at FROM sessions s JOIN projects p ON p.id=s.project_id').get()!
  assert.deepEqual({ ...session }, { name: 'alpha', last_seen_at: NOW + 6 })
  db.close()
})

test('items of a session whose project is found late are checked against that project', async () => {
  const db = openDb(':memory:')
  const judge: Checker = { mode: 'api-key', check: async i => ({
    items: Object.fromEntries(i.statements.map(s => [s.id, { kind: 'rule' as const, text: s.text }])),
    supersedes: Object.fromEntries(i.pairs.map(p => [p.id, true])),
  }) }
  const embedder = { ready: () => true, embed: async (t: string[]) => t.map(() => Float32Array.of(1)) }
  const compile = () => compilePending(db, { embedder, checker: judge })
  const one = fake('claude', [turn('claude', 'c1', 1, { cwd: a, text: 'Use pnpm from now on.' })])
  const two = fake('antigravity', [turn('antigravity', 'k1', 2, { text: 'Switch to yarn instead.' })])
  const sources = [one.source, two.source]
  await ingestOnce(db, { sources })
  await compile()
  two.state.size = 2
  two.state.turns = [turn('antigravity', 'k2', 3, { role: 'tool', paths: [join(a, 'one.ts')] })]
  await ingestOnce(db, { sources })
  await compile()
  const all = db.prepare('SELECT text, status, project_id p FROM items ORDER BY created_at').all().map(r => ({ ...r }))
  assert.deepEqual(all.map(r => [r.text, r.status]), [['Use pnpm from now on.', 'superseded'], ['Switch to yarn instead.', 'active']])
  assert.equal(all[0]!.p, all[1]!.p)
  db.close()
})
