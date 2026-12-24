import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import type { Server } from 'node:http'
import { createServer as createTcp } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, before, test } from 'node:test'
import { compilePending } from '../src/compile.ts'
import { openDb } from '../src/db.ts'
import type { DB } from '../src/db.ts'
import { readToken } from '../src/lifecycle.ts'
import { createServer } from '../src/server.ts'
import type { Ctx } from '../src/server.ts'

const home = mkdtempSync(join(tmpdir(), 'yours server '))
const saved = { ...process.env }
let db: DB
let server: Server
let ctx: Ctx
let port = 0
let token = ''
let stopped = 0
let ingest = () => Promise.resolve()

const randomPort = () => 20000 + Math.floor(Math.random() * 30000)
const listen = async (s: Server) => {
  await new Promise((ok, fail) => s.once('listening', ok).once('unavailable', fail))
  return (s.address() as { port: number }).port
}

before(async () => {
  Object.assign(process.env, {
    YOURS_HOME: join(home, 'data'), YOURS_USER_HOME: home, CLAUDE_CONFIG_DIR: join(home, 'claude'),
    CODEX_HOME: join(home, 'codex'), HERMES_HOME: join(home, 'hermes'),
  })
  const ui = join(home, 'ui')
  mkdirSync(ui)
  writeFileSync(join(ui, 'index.html'), '<p>control room</p>')
  writeFileSync(join(home, 'secret.txt'), 'outside the ui folder')
  token = readToken()
  db = openDb(':memory:')
  db.prepare("INSERT INTO projects(id, root, name) VALUES(1, ?, 'rocket')").run(resolve('/yours-test-projects/rocket'))
  db.prepare("INSERT INTO turns(agent, session_id, key, role, text, created_at, project_id) VALUES('codex','s','k','user','use 100% purple rockets',1000,1)").run()
  ctx = {
    db, uiDir: ui,
    embedder: { ready: () => false, embed: async () => [] },
    checker: { mode: 'off', check: async () => ({ items: {}, supersedes: {} }) },
    status: () => ({ app: 'yours' }) as ReturnType<Ctx['status']>,
    onActivity: () => {}, ingest: () => ingest(), stop: () => { stopped++ },
  }
  server = createServer(ctx, randomPort())
  port = await listen(server)
})

after(() => {
  server.closeAllConnections()
  server.close()
  db.close()
  rmSync(home, { recursive: true, force: true })
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
  Object.assign(process.env, saved)
})

interface Reply { status: number; headers: Record<string, any>; body: any; text: string }
function call(method: string, path: string, body?: unknown, headers: Record<string, string | undefined> = {}): Promise<Reply> {
  const data = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body)
  const all = Object.fromEntries(Object.entries({
    host: `127.0.0.1:${port}`, authorization: `Bearer ${token}`, 'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(data)), ...headers,
  }).filter(([, v]) => v !== undefined)) as Record<string, string>
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers: all, agent: false }, (res) => {
      let text = ''
      res.on('data', (c) => { text += c })
      res.on('end', () => {
        let parsed: unknown = null
        try { parsed = JSON.parse(text) } catch {}
        resolve({ status: res.statusCode!, headers: res.headers, body: parsed, text })
      })
    })
    req.on('error', reject)
    req.end(data)
  })
}

test('rejects a wrong Host, a foreign Origin and bad tokens', async () => {
  for (const host of ['evil.test', `evil.test:${port}`, '127.0.0.1:1', '127.0.0.1']) {
    assert.equal((await call('GET', '/api/status', undefined, { host })).status, 403, host)
    assert.equal((await call('GET', '/', undefined, { host })).status, 403, host)
  }
  assert.equal((await call('GET', '/api/status', undefined, { host: `localhost:${port}` })).status, 200)
  for (const origin of ['http://evil.test', 'null', 'http://127.0.0.1:1', `https://127.0.0.1:${port}`]) {
    assert.equal((await call('POST', '/api/stop', {}, { origin })).status, 403, origin)
  }
  assert.equal(stopped, 0)
  for (const authorization of [undefined, 'Bearer nope', `Bearer ${'0'.repeat(64)}`, token]) {
    assert.equal((await call('GET', '/api/status', undefined, { authorization })).status, 401)
  }
  assert.equal((await call('POST', '/api/stop', {}, { authorization: undefined })).status, 401)
  const own = await call('GET', '/api/status', undefined, { origin: `http://127.0.0.1:${port}` })
  assert.equal(own.status, 200)
  assert.equal(own.headers['access-control-allow-origin'], undefined)
  assert.match(own.headers['content-security-policy'], /default-src 'self'/)
  assert.equal((await call('OPTIONS', '/api/items', undefined, { authorization: undefined })).status, 401)
})

const anon = { authorization: undefined }
test('a one-time code buys a key that survives a restart, without cookies', async () => {
  assert.equal((await call('POST', '/api/link', {}, anon)).status, 401)
  const { code } = (await call('POST', '/api/link', {})).body
  assert.match(code, /^[0-9a-f]{64}$/)
  assert.notEqual(code, token)
  assert.equal((await call('GET', '/api/status', undefined, { authorization: `Bearer ${code}` })).status, 401)
  assert.equal((await call('POST', '/api/session', { code }, { ...anon, origin: 'http://evil.test' })).status, 403)
  for (const wrong of [{ code: 'nope' }, { code: 7 }, {}, { code: token }]) assert.equal((await call('POST', '/api/session', wrong, anon)).status, 401)
  const res = await call('POST', '/api/session', { code }, anon)
  assert.equal(res.status, 200)
  assert.equal(res.headers['set-cookie'], undefined)
  const { key } = res.body
  assert.notEqual(key, token)
  assert.equal((await call('POST', '/api/session', { code }, anon)).status, 401)
  assert.equal((await call('GET', '/api/status', undefined, { authorization: `Bearer ${key}` })).status, 200)
  assert.equal((await call('GET', '/api/status', undefined, { ...anon, cookie: `yours_token=${key}` })).status, 401)
  assert.equal((await call('POST', '/api/stop', '{}', { authorization: `Bearer ${key}`, 'content-type': 'text/plain' })).status, 400)
  assert.equal((await call('DELETE', '/api/items/1', undefined, { 'content-type': undefined })).status, 400)
  const next = createServer(ctx, randomPort())
  const nextPort = await listen(next)
  assert.equal((await fetch(`http://127.0.0.1:${nextPort}/api/status`, { headers: { authorization: `Bearer ${key}` } })).status, 200)
  next.closeAllConnections()
  next.close()
})

test('a project lists its own, its workspace and everywhere items; a proposal can be dismissed', async () => {
  const add = (id: number, name: string) => db.prepare('INSERT INTO projects(id, root, name) VALUES(?,?,?)').run(id, `/scope/${name}`, name)
  add(50, 'app'); add(51, 'site'); add(52, 'other')
  const w = (await call('POST', '/api/workspaces', { name: 'pair', projectIds: [50, 51] })).body
  await call('POST', '/api/items', { projectId: 51, text: 'Site rule here' })
  await call('POST', '/api/items', { projectId: 52, text: 'Other rule here' })
  await call('POST', '/api/items', { projectId: 52, text: 'Rule for everything', scope: 'everywhere' })
  const texts = (await call('GET', '/api/items?projectId=50')).body.items.map((i: any) => i.text)
  assert.equal((await call('GET', '/api/search?q=rule&projectId=50')).body.items.length, 2)
  db.prepare("INSERT INTO turns(agent, session_id, key, role, text, created_at, project_id, compiled) VALUES('codex','s2','k2','user','violet comet',1,51,1)").run()
  assert.equal((await call('GET', '/api/search?q=violet&projectId=50')).body.entries.length, 1)
  assert.equal((await call('GET', '/api/search?q=violet&projectId=52')).body.entries.length, 0)
  assert.equal((await call('GET', '/api/search?q=violet&agent=claude')).body.entries.length, 0)
  assert.ok(texts.includes('Site rule here') && texts.includes('Rule for everything') && !texts.includes('Other rule here'))
  db.prepare("INSERT INTO items(id, project_id, origin_key, kind, text, quote, status, created_at, updated_at) VALUES(900, 50, 'p', 'rule', 'x', 'x', 'deleted', 1, 1)").run()
  assert.equal((await call('DELETE', '/api/items/900', {})).status, 200)
  assert.equal((await call('GET', '/api/items?projectId=50&status=deleted')).body.items.find((i: any) => i.id === 900).userLocked, true)
  assert.equal((await call('DELETE', '/api/items/900', {})).status, 404)
  await call('DELETE', `/api/workspaces/${w.id}`, {})
})

test('secrets typed into a rule are removed before it is stored', async () => {
  const made = await call('POST', '/api/items', { projectId: 1, text: 'Log in with password=marigold77' })
  assert.equal(made.body.text, 'Log in with password=[secret removed]')
  const edited = await call('PATCH', `/api/items/${made.body.id}`, { text: 'Use password=bluebird88 now' })
  assert.equal(edited.body.text, 'Use password=[secret removed] now')
  assert.equal(JSON.stringify(db.prepare('SELECT * FROM items').all()).includes('bluebird88'), false)
  db.prepare('DELETE FROM items').run()
})

test('serves the UI and nothing outside it', async () => {
  assert.equal((await call('GET', '/')).text, '<p>control room</p>')
  for (const path of ['/../secret.txt', '/%2e%2e/secret.txt', '/%2E%2E%2Fsecret.txt', '/..%2fsecret.txt',
    '/..\\secret.txt', '/..%5csecret.txt', '/%5c..%5csecret.txt', '/a/../../secret.txt', '/%00', '/%zz', '/C:/secret.txt',
    '/%252e%252e/secret.txt', '/missing.js']) {
    const res = await call('GET', path)
    assert.equal(res.status, 404, path)
    assert.doesNotMatch(res.text, /outside the ui/, path)
  }
  assert.equal((await call('GET', '//etc/passwd')).status, 404)
  assert.equal((await call('POST', '/', {})).status, 404)
})

test('rejects oversize, broken and wrongly typed bodies', async () => {
  assert.equal((await call('POST', '/api/items', 'x'.repeat(300 * 1024))).status, 413)
  for (const body of ['{', '[1]', 'null', '"a"']) assert.equal((await call('POST', '/api/items', body)).status, 400, body)
  const bad: [string, string, unknown][] = [
    ['POST', '/api/items', { projectId: '1', text: 'a' }], ['POST', '/api/items', { text: 'a' }],
    ['POST', '/api/items', { projectId: 1, text: 5 }], ['POST', '/api/items', { projectId: 1, text: ' ' }],
    ['POST', '/api/items', { projectId: 1, text: 'a'.repeat(2001) }],
    ['POST', '/api/items', { projectId: 1, text: 'a', kind: 'wish' }],
    ['POST', '/api/items', { projectId: 1, text: 'a', scope: ['project'] }],
    ['PATCH', '/api/items/1', {}], ['PATCH', '/api/items/1', { pinned: 'yes' }],
    ['POST', '/api/workspaces', { name: 'w', projectIds: 1 }], ['POST', '/api/workspaces', { name: 'w', projectIds: ['1'] }],
    ['PATCH', '/api/workspaces/1', { name: {} }], ['POST', '/api/conflicts/1', { keep: 'neither' }],
    ['POST', '/api/brief', { agent: 'gpt', sessionId: 's', cwd: '', moment: 'session' }],
    ['POST', '/api/brief', { agent: 'claude', sessionId: 7, cwd: '', moment: 'session' }],
    ['POST', '/api/brief', { agent: 'claude', sessionId: 's', cwd: '', moment: 'later' }],
    ['POST', '/api/brief', { agent: 'claude', sessionId: 's', cwd: '', moment: 'session', reset: 'no' }],
    ['GET', '/api/items?projectId=abc', undefined], ['GET', '/api/items?status=gone', undefined],
    ['GET', '/api/timeline?agent=x', undefined], ['GET', '/api/timeline?limit=-1', undefined],
    ['GET', `/api/search?q=${'a'.repeat(2001)}`, undefined],
  ]
  for (const [method, path, body] of bad) {
    assert.equal((await call(method, path, body)).status, 400, `${method} ${path} ${JSON.stringify(body)?.slice(0, 80)}`)
  }
  for (const path of ['/api/items/abc', '/api/items/-1', '/api/items/1.5', '/api/items/%31']) {
    assert.equal((await call('DELETE', path, {})).status, 400, path)
  }
})

test('unknown ids and routes are 404', async () => {
  const missing: [string, string, unknown][] = [
    ['PATCH', '/api/items/999', { pinned: true }], ['DELETE', '/api/items/999', {}], ['POST', '/api/items/999/restore', {}],
    ['POST', '/api/conflicts/999', { keep: 'both' }], ['PATCH', '/api/workspaces/999', { name: 'x' }],
    ['DELETE', '/api/workspaces/999', {}], ['GET', '/api/items?projectId=999', undefined],
    ['GET', '/api/preview?projectId=999', undefined], ['POST', '/api/items', { projectId: 999, text: 'a' }],
    ['GET', '/api/nothing', undefined], ['GET', '/api/items/1/restore/more', undefined], ['GET', '/api', undefined],
  ]
  for (const [method, path, body] of missing) assert.equal((await call(method, path, body)).status, 404, `${method} ${path}`)
})

test('items, workspaces, search, timeline and preview work end to end', async () => {
  const made = await call('POST', '/api/items', { projectId: 1, text: 'Always paint rockets purple' })
  assert.equal(made.status, 200)
  const id = made.body.id
  assert.equal((await call('PATCH', `/api/items/${id}`, { text: 'Always paint rockets green' })).body.text, 'Always paint rockets green')
  assert.equal((await call('GET', '/api/items?projectId=1')).body.items.length, 1)
  assert.equal((await call('GET', '/api/search?q=green')).body.items.length, 1)
  assert.equal((await call('GET', '/api/search?q=100%25&projectId=1')).body.entries.length, 1)
  assert.equal((await call('GET', '/api/search?q=_ockets')).body.entries.length, 0)
  assert.equal((await call('GET', '/api/timeline?projectId=1&agent=codex&limit=5')).body.entries.length, 1)
  assert.match((await call('GET', '/api/preview?projectId=1')).body.text, /paint rockets green/)
  assert.equal((db.prepare('SELECT COUNT(*) n FROM briefed').get() as { n: number }).n, 0)
  assert.equal((await call('DELETE', `/api/items/${id}`, {})).status, 200)
  assert.equal((await call('POST', `/api/items/${id}/restore`, {})).body.status, 'active')
  const ws = await call('POST', '/api/workspaces', { name: 'space', projectIds: [1] })
  assert.equal(ws.status, 200)
  assert.equal((await call('GET', '/api/projects')).body.workspaces.length, 1)
  assert.equal((await call('DELETE', `/api/workspaces/${ws.body.id}`, {})).status, 200)
  assert.deepEqual((await call('GET', '/api/conflicts?projectId=1')).body, { conflicts: [] })
})

test('brief does not wait for a slow ingest, and accepts long prompts', async () => {
  ingest = () => new Promise(() => {})
  const started = Date.now()
  const res = await call('POST', '/api/brief', { agent: 'claude', sessionId: 's1', cwd: '', moment: 'prompt', prompt: 'p'.repeat(50_000) })
  assert.equal(res.status, 200)
  assert.equal(typeof res.body.text, 'string')
  assert.ok(Date.now() - started < 1500)
  ingest = () => Promise.reject(new Error('database is locked'))
  assert.equal((await call('POST', '/api/brief', { agent: 'codex', sessionId: 's2', cwd: '', moment: 'session' })).status, 200)
  ingest = () => Promise.resolve()
})

test('brief answers while a compile is stuck on the checker', async () => {
  db.prepare("INSERT INTO turns(agent, session_id, key, role, text, created_at, project_id) VALUES('claude','c','1','user','Always use tabs, never spaces.',2000,1)").run()
  let release = () => {}
  const stuck = new Promise<void>((r) => { release = r })
  const compiling = compilePending(db, {
    embedder: ctx.embedder,
    checker: { mode: 'api-key', check: async () => { await stuck; throw new Error('gave up') } },
  })
  const started = Date.now()
  assert.equal((await call('POST', '/api/brief', { agent: 'claude', sessionId: 's3', cwd: '', moment: 'session' })).status, 200)
  assert.ok(Date.now() - started < 500)
  release()
  assert.equal((await compiling).compiled, 0)
})

test('stop answers first and then stops', async () => {
  assert.deepEqual((await call('POST', '/api/stop', {})).body, { ok: true })
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(stopped, 1)
})

test('takes the next port when one is busy, and gives up after ten', async () => {
  const start = randomPort()
  const others = [createTcp().listen(start, '127.0.0.1')]
  const second = createServer(ctx, start)
  const got = await listen(second)
  assert.ok(got > start && got < start + 10)
  second.close()
  for (let i = 1; i < 10; i++) others.push(createTcp().on('error', () => {}).listen(start + i, '127.0.0.1'))
  await new Promise((r) => setTimeout(r, 100))
  await assert.rejects(listen(createServer(ctx, start)))
  for (const s of others) s.close()
})
