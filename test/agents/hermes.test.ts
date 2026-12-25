import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, test } from 'node:test'
import { source } from '../../src/agents/hermes/chats.ts'

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'yours hermes '))
  process.env.HERMES_HOME = home
})
afterEach(() => {
  delete process.env.HERMES_HOME
  rmSync(home, { recursive: true, force: true })
})

const SESSION_COLUMNS = `id TEXT PRIMARY KEY, source TEXT, created_source TEXT, model_config TEXT,
  parent_session_id TEXT, started_at REAL, ended_at REAL, end_reason TEXT, title TEXT, cwd TEXT, git_repo_root TEXT`
const MESSAGE_COLUMNS = `id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT,
  tool_call_id TEXT, tool_calls TEXT, tool_name TEXT, timestamp REAL`
const EXTRA = `, observed INTEGER DEFAULT 0, active INTEGER DEFAULT 1, compacted INTEGER DEFAULT 0,
  _compressed_summary INTEGER DEFAULT 0, display_kind TEXT, display_metadata TEXT`

function create(dir = home, sessions = SESSION_COLUMNS, messages = MESSAGE_COLUMNS + EXTRA) {
  mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(join(dir, 'state.db'))
  db.exec(`PRAGMA journal_mode = WAL; CREATE TABLE sessions (${sessions}); CREATE TABLE messages (${messages})`)
  return db
}
function insert(db: DatabaseSync, table: string, row: Record<string, string | number | null>) {
  const keys = Object.keys(row)
  db.prepare(`INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
    .run(...Object.values(row))
}
const session = (db: DatabaseSync, id: string, extra: Record<string, string | number> = {}) =>
  insert(db, 'sessions', { id, source: 'cli', started_at: 1000, ...extra })
let clock = 1000
const message = (db: DatabaseSync, session_id: string, role: string, content: string, extra: Record<string, string | number> = {}) =>
  insert(db, 'messages', { session_id, role, content, timestamp: ++clock, ...extra })

async function readAll(cursor: string | null = null) {
  const [unit] = await source.list(0)
  return source.read(unit!, cursor)
}
const userTexts = async () => (await readAll()).turns.filter(t => t.role === 'user').map(t => t.text)

test('missing folder lists nothing and creates nothing', async () => {
  process.env.HERMES_HOME = join(home, 'absent')
  assert.deepEqual(await source.list(0), [])
  assert.throws(() => statSync(join(home, 'absent')))
})

test('reads turns, tool failures and resumes from the cursor', async () => {
  const db = create()
  session(db, 'a', { cwd: '/work/kite' })
  message(db, 'a', 'user', 'Always use pnpm here')
  message(db, 'a', 'assistant', 'Running it', {
    tool_calls: JSON.stringify([{ id: 'c1', function: { name: 'terminal', arguments: '{"command":"pnpm test","workdir":"/work/kite"}' } }]),
  })
  message(db, 'a', 'tool', '{"output":"boom","exit_code":1}', { tool_call_id: 'c1', tool_name: 'terminal' })
  message(db, 'a', 'tool', '{"error":"Command denied by user","exit_code":-1}', { tool_name: 'terminal' })
  message(db, 'a', 'system', 'system prompt')
  const first = await readAll()
  assert.deepEqual(first.turns.map(t => t.role), ['user', 'agent', 'tool', 'tool'])
  assert.equal(first.turns[0]!.cwd, '/work/kite')
  assert.equal(first.turns[2]!.failed, true)
  assert.match(first.turns[2]!.text, /^terminal: pnpm test\n/)
  assert.deepEqual(first.turns[2]!.paths, ['/work/kite'])
  assert.equal(first.turns[3]!.failed, undefined)
  assert.equal(first.cursor, '5')
  message(db, 'a', 'user', 'Switch to bun')
  assert.deepEqual((await readAll(first.cursor)).turns.map(t => t.text), ['Switch to bun'])
  db.close()
})

test('mtime and size follow the write-ahead log', async () => {
  const db = create()
  session(db, 'a')
  const [before] = await source.list(0)
  message(db, 'a', 'user', 'hello there')
  const [after] = await source.list(0)
  assert.ok(after!.size > before!.size)
  assert.ok(after!.size > statSync(join(home, 'state.db')).size)
  db.close()
})

test('finds profile databases under their own unit ids', async () => {
  create().close()
  create(join(home, 'profiles', 'coder')).close()
  const units = await source.list(0)
  assert.equal(units.length, 2)
  assert.ok(units[1]!.id.includes('coder'))
  assert.deepEqual(await source.list(Date.now() + 60_000), [])
})

test('only typed text is a user turn', async () => {
  const db = create()
  session(db, 'a')
  message(db, 'a', 'user', '[CONTEXT COMPACTION \u2014 REFERENCE ONLY] use npm')
  message(db, 'a', 'user', 'summary', { _compressed_summary: 1 })
  message(db, 'a', 'user', 'switched model', { display_kind: 'model_switch' })
  message(db, 'a', 'user', 'job done', { display_metadata: '{"presentation":"notice"}' })
  message(db, 'a', 'user', 'group chatter', { observed: 1 })
  message(db, 'a', 'user', 'undone', { active: 0 })
  message(db, 'a', 'user', '<yours-briefing>old rules</yours-briefing>\nUse tabs')
  message(db, 'a', 'user', '[Tue 2026-04-28 13:40:53 CEST] No semicolons')
  message(db, 'a', 'user', '\0json:' + JSON.stringify([{ type: 'text', text: 'Match this mock' }, { type: 'image_url', image_url: { url: 'data:x' } }]))
  message(db, 'a', 'user', 'kept after compaction', { active: 0, compacted: 1 })
  assert.deepEqual(await userTexts(), ['Use tabs', 'No semicolons', 'Match this mock', 'kept after compaction'])
  db.close()
})

test('delegated and automated sessions are skipped, continuations keep the first id', async () => {
  const db = create()
  session(db, 'root', { end_reason: 'compression', ended_at: 2000 })
  session(db, 'next', { parent_session_id: 'root', started_at: 2000 })
  session(db, 'marked', { parent_session_id: 'root', started_at: 2001, model_config: '{"_delegate_from":"root"}' })
  session(db, 'unmarked', { parent_session_id: 'next', started_at: 2002 })
  session(db, 'agentmade', { created_source: 'subagent' })
  session(db, 'cron_job_1', { source: 'cron' })
  session(db, 'branch', { parent_session_id: 'next', model_config: '{"_branched_from":"next"}' })
  for (const id of ['root', 'next', 'marked', 'unmarked', 'agentmade', 'cron_job_1', 'branch']) message(db, id, 'user', id)
  const { turns } = await readAll()
  assert.deepEqual(turns.map(t => [t.text, t.sessionId]), [['root', 'root'], ['next', 'root'], ['branch', 'root']])
  db.close()
})

test('a message copied by compaction keeps its key', async () => {
  const db = create()
  session(db, 'a')
  for (const active of [0, 1]) {
    insert(db, 'messages', { session_id: 'a', role: 'user', content: 'Use uv', timestamp: 5, active, compacted: 1 - active })
  }
  const { turns } = await readAll()
  assert.equal(turns[0]!.key, turns[1]!.key)
  db.close()
})

test('messaging chats count only when tied to a folder or files', async () => {
  const db = create()
  session(db, 'chat', { source: 'telegram' })
  session(db, 'placed', { source: 'telegram', cwd: '/work/kite' })
  session(db, 'files', { source: 'discord' })
  message(db, 'chat', 'user', 'what is the weather')
  message(db, 'placed', 'user', 'deploy on Fridays never')
  message(db, 'files', 'user', 'fix the header')
  message(db, 'files', 'assistant', '', {
    tool_calls: JSON.stringify([{ id: 'c', function: { name: 'read_file', arguments: '{"path":"/work/kite/a.ts"}' } }]),
  })
  assert.deepEqual(await userTexts(), ['deploy on Fridays never', 'fix the header'])
  db.close()
})

test('copes with a schema that predates cwd and the newer columns', async () => {
  const db = create(home, 'id TEXT PRIMARY KEY, source TEXT, parent_session_id TEXT, started_at REAL, title TEXT', MESSAGE_COLUMNS)
  session(db, 'old')
  session(db, 'kid', { parent_session_id: 'old' })
  message(db, 'old', 'user', 'Prefer small functions')
  message(db, 'kid', 'user', 'delegated goal')
  const { turns } = await readAll()
  assert.deepEqual(turns.map(t => [t.text, t.cwd]), [['Prefer small functions', null]])
  db.close()
})

test('a secret cut by a length limit leaves nothing behind', async () => {
  const key = 'ghp_' + 'a1B2'.repeat(9)
  const at = (n: number) => 'x'.repeat(n - 11) + ' ' + key
  const db = create()
  session(db, 'a', { cwd: '/work/kite' })
  message(db, 'a', 'user', at(8000))
  message(db, 'a', 'assistant', key + ' ' + 'x'.repeat(3985), {
    tool_calls: JSON.stringify([{ id: 'c1', function: { name: 'terminal', arguments: JSON.stringify({ command: at(200) }) } }]),
  })
  message(db, 'a', 'tool', key + ' ' + 'x'.repeat(370), { tool_call_id: 'c1', tool_name: 'terminal' })
  const { turns } = await readAll()
  db.close()
  assert.equal(turns.length, 3)
  for (const t of turns) assert.doesNotMatch(t.text, /ghp_|a1B2/)
})
