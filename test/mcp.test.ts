import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { openDb } from '../src/db.ts'
import { listItems, restoreItem } from '../src/items.ts'
import { handleMessage } from '../src/mcp.ts'

const temp = mkdtempSync(join(tmpdir(), 'yours mcp '))
process.env.YOURS_HOME = join(temp, 'data')
process.env.YOURS_USER_HOME = temp
after(() => rmSync(temp, { recursive: true, force: true, maxRetries: 5 }))

const rpc = async (method: string, params?: object): Promise<any> => handleMessage({ jsonrpc: '2.0', id: 1, method, params })
const call = async (name: string, args: object) => (await rpc('tools/call', { name, arguments: args })).result

test('initialize echoes a supported version and falls back for others', async () => {
  assert.equal((await rpc('initialize', { protocolVersion: '2025-03-26' })).result.protocolVersion, '2025-03-26')
  assert.equal((await rpc('initialize', { protocolVersion: '1999-01-01' })).result.protocolVersion, '2025-11-25')
})

test('ping, tools/list and notifications', async () => {
  assert.deepEqual((await rpc('ping')).result, {})
  assert.deepEqual((await rpc('tools/list')).result.tools.map((t: any) => t.name), ['get_briefing', 'search_memory', 'pin_rule'])
  assert.equal(await handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null)
})

test('errors use JSON-RPC codes', async () => {
  assert.equal((await rpc('nope')).error.code, -32601)
  assert.equal((await rpc('tools/call', { name: 'nope' })).error.code, -32602)
  assert.equal(((await handleMessage([])) as any).error.code, -32600)
  assert.equal((await call('search_memory', {})).isError, true)
})

test('a rule an agent saves reaches no session until the person approves it', async () => {
  const folder = join(temp, 'garden app')
  mkdirSync(folder)
  const saved = await call('pin_rule', { rule: 'Always label the tomato beds, password=marigold77', folder, everywhere: true })
  assert.equal(saved.isError, undefined, saved.content[0].text)
  assert.match(saved.content[0].text, /not in use until the user approves/)
  assert.doesNotMatch((await call('get_briefing', { folder })).content[0].text, /tomato/)
  assert.doesNotMatch((await call('search_memory', { query: 'tomato' })).content[0].text, /tomato/)
  const db = openDb()
  try {
    const [item] = listItems(db, { status: 'deleted' })
    assert.deepEqual([item!.pinned, item!.userLocked, item!.checked, item!.agent], [false, false, false, 'claude'])
    assert.equal(item!.text, 'Always label the tomato beds, password=[secret removed]')
    restoreItem(db, item!.id)
  } finally { db.close() }
  assert.match((await call('search_memory', { query: 'tomato' })).content[0].text, /tomato beds/)
  assert.match((await call('get_briefing', { folder })).content[0].text, /tomato beds/)
  assert.equal((await call('pin_rule', { rule: 'a'.repeat(2001), folder })).isError, true)
})

test('an open data folder is closed before the database is written', { skip: process.platform === 'win32' }, async () => {
  chmodSync(process.env.YOURS_HOME!, 0o755)
  await call('search_memory', { query: 'tomato' })
  assert.equal(statSync(process.env.YOURS_HOME!).mode & 0o777, 0o700)
})

test('stdio writes only JSON to stdout', () => {
  const input = ['not json', '{"jsonrpc":"2.0","method":"notifications/initialized"}', '{"jsonrpc":"2.0","id":2,"method":"ping"}', ''].join('\r\n')
  const run = spawnSync(process.execPath, [fileURLToPath(new URL('../src/cli.ts', import.meta.url)), 'mcp'], { input, encoding: 'utf8' })
  assert.equal(run.status, 0, run.stderr)
  const lines = run.stdout.trim().split('\n').map(l => JSON.parse(l))
  assert.deepEqual(lines.map(l => [l.id, l.error?.code]), [[null, -32700], [2, undefined]])
})
