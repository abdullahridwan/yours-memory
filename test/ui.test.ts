import assert from 'node:assert/strict'
import { test } from 'node:test'
import { addLatest, addOlder, codeIn, countLines, focusOrder, holdEdited, isReading, nameProjects, parseHash, statusLine, withChanges } from '../ui/src/logic.ts'
import type { ItemView, Project, Status, TimelineEntry } from '../src/types.ts'

const item = (id: number, more: Partial<ItemView> = {}): ItemView => ({
  id, projectId: 1, kind: 'rule', text: `rule ${id}`, quote: '', scope: 'project', status: 'active', pinned: false, userLocked: false,
  checked: true, supersededBy: null, agent: 'codex', sessionId: 's', createdAt: id, updatedAt: id, projectName: 'app', replaces: [], ...more,
})
const entry = (id: number, createdAt = id): TimelineEntry =>
  ({ id, agent: 'claude', sessionId: 's', role: 'user', text: 'x', createdAt, projectId: null, projectName: null })
const ids = (list: { id: number }[]) => list.map((x) => x.id)
const range = (from: number, to: number) => Array.from({ length: from - to + 1 }, (_, i) => entry(from - i))

test('a refresh cannot bring back a row whose delete is still being saved', () => {
  const server = [item(1), item(2)]
  const changes = [{ key: 1, id: 2, patch: { status: 'deleted' as const } }]
  assert.deepEqual(ids(withChanges(server, changes)), [1])
  assert.deepEqual(ids(withChanges(server, [])), [2, 1], 'dropping the change rolls it back')
})

test('a row being edited stays put when a refresh changes or removes it', () => {
  const edited = item(2, { text: 'before' })
  assert.deepEqual(ids(holdEdited([item(3), item(1)], [edited])), [3, 2, 1])
  assert.equal(holdEdited([item(3), item(2, { text: 'after' })], [edited])[1]!.text, 'before')
})

test('timeline pages join without holes or repeats', () => {
  const first = addLatest(null, range(20, 11), 10)
  assert.equal(first.end, false)
  assert.equal(addLatest(first, range(22, 13), 10).entries.length, 12)
  assert.deepEqual(ids(addLatest(first, range(50, 41), 10).entries), ids(range(50, 41)), 'a gap starts over')
  const older = addOlder(first, range(11, 5), 10)
  assert.equal(older.entries.length, 16)
  assert.equal(older.end, true)
  assert.equal(addLatest(older, range(21, 12), 10).end, true)
})

test('older messages imported later can still be reached', () => {
  const early = addLatest(null, range(20, 17), 10)
  assert.equal(early.end, true)
  assert.equal(addLatest(early, range(20, 11), 10).end, false)
})

test('hash routes and the one-time code', () => {
  assert.deepEqual(parseHash('#/timeline/12'), { section: 'timeline', projectId: 12 })
  for (const h of ['', '#', '#/rules/0', '#/rules/x', '#/rules/-1']) assert.equal(parseHash(h).projectId, null)
  assert.equal(codeIn('#code=abc'), 'abc')
  assert.equal(codeIn('#/rules'), null)
})

test('signing in clears the code from the address and sends the key', async () => {
  const calls: { path: string; auth: string | undefined }[] = []
  const store = new Map<string, string>()
  let address = ''
  let reply = 200
  Object.assign(globalThis, {
    location: { hash: '#code=one' },
    history: { replaceState: (_: unknown, __: string, url: string) => { address = url } },
    sessionStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) },
  })
  const real = globalThis.fetch
  globalThis.fetch = (async (path: string, init: RequestInit) => {
    calls.push({ path, auth: (init.headers as Record<string, string>).Authorization })
    return new Response(JSON.stringify(path === '/api/session' ? { key: 'k1' } : { items: [] }), { status: reply })
  }) as typeof fetch
  try {
    const api = await import('../ui/src/api.ts')
    api.signIn()
    assert.equal(address, '#/rules')
    await api.getItems()
    assert.deepEqual(calls, [{ path: '/api/session', auth: undefined }, { path: '/api/items', auth: 'Bearer k1' }])
    assert.equal(api.isLockedOut(), false)
    reply = 401
    await assert.rejects(api.getItems())
    assert.equal(api.isLockedOut(), true)
    assert.equal(store.size, 0)
    calls.length = 0
    await assert.rejects(api.getItems())
    assert.equal(calls.length, 0, 'no key, no request')
  } finally { globalThis.fetch = real }
})

test('projects with the same name can be told apart', () => {
  const p = (id: number, root: string, name: string): Project => ({ id, root, name, isGit: true, workspaceId: null, lastSeenAt: 0 })
  assert.deepEqual(nameProjects([p(1, '/work/shop/web', 'web'), p(2, 'C:\\blog\\web', 'web'), p(3, '/work/api', 'api')]).map((x) => x.name),
    ['web (in shop)', 'web (in blog)', 'api'])
})

test('focus goes to a neighbour, then the row around it', () => {
  assert.deepEqual(focusOrder('b', ['a', 'b', 'c'], null, ['a', 'b', 'c', 'd']), ['b', 'c', 'a', 'd'])
  assert.deepEqual(focusOrder('w1p1', ['w1p1'], 'w1', ['w1', 'w1p1', 'w2']), ['w1p1', 'w1', 'w2'])
})

test('status in plain words', () => {
  const status = (hook: string, pendingChecks = 0, turns = 5) => ({
    agents: [{ agent: 'codex', hook }], pendingChecks, counts: { turns, items: 0, projects: 0 }, startedAt: 1000,
  }) as unknown as Status
  assert.equal(statusLine(status('needs-approval', 3), false).text, 'Codex needs your OK')
  assert.equal(statusLine(status('installed', 1), false).text, '1 message to check')
  assert.equal(statusLine(status('installed'), true).text, 'Not connected')
  assert.equal(isReading(status('installed', 0, 0), 2000), true)
  assert.equal(isReading(status('installed', 0, 0), 1_000_000), false)
  assert.equal(countLines('RULES\n- one\n- two (Dec 20)\nend'), 2)
})
