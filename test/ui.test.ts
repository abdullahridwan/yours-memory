import assert from 'node:assert/strict'
import { test } from 'node:test'
import { codeIn, isReading, nameProjects, projectIn } from '../ui/src/logic.ts'
import type { Project, Status } from '../src/types.ts'

test('hash routes and the one-time code', () => {
  assert.equal(projectIn('#/12'), 12)
  for (const h of ['', '#', '#/', '#/0', '#/x', '#/-1', '#/rules', '#/tools/3']) assert.equal(projectIn(h), null)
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
    return new Response(JSON.stringify(path === '/api/session' ? { key: 'k1' } : { projects: [], workspaces: [] }), { status: reply })
  }) as typeof fetch
  try {
    const api = await import('../ui/src/api.ts')
    api.signIn()
    assert.equal(address, '#/')
    await api.getProjects()
    assert.deepEqual(calls, [{ path: '/api/session', auth: undefined }, { path: '/api/projects', auth: 'Bearer k1' }])
    assert.equal(api.isLockedOut(), false)
    reply = 401
    await assert.rejects(api.getProjects())
    assert.equal(api.isLockedOut(), true)
    assert.equal(store.size, 0)
    calls.length = 0
    await assert.rejects(api.getProjects())
    assert.equal(calls.length, 0, 'no key, no request')
  } finally { globalThis.fetch = real }
})

test('projects with the same name can be told apart', () => {
  const p = (id: number, root: string, name: string): Project => ({ id, root, name, isGit: true, workspaceId: null, lastSeenAt: 0 })
  assert.deepEqual(nameProjects([p(1, '/work/shop/web', 'web'), p(2, 'C:\\blog\\web', 'web'), p(3, '/work/api', 'api')]).map((x) => x.name),
    ['web (in shop)', 'web (in blog)', 'api'])
})

test('an empty log says it is still reading only at the start', () => {
  const status = (pendingChecks: number, turns: number) => ({ pendingChecks, counts: { turns, items: 0, projects: 0 }, startedAt: 1000 }) as unknown as Status
  assert.equal(isReading(status(0, 0), 2000), true)
  assert.equal(isReading(status(0, 0), 500_000), false)
  assert.equal(isReading(status(0, 5), 2000), false)
})
