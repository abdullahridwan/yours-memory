import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { CUE, compilePending, isApproval, lastCheckError, splitStatements } from '../src/compile.ts'
import { openDb, recheckGuesses } from '../src/db.ts'
import type { DB } from '../src/db.ts'
import { createItem, deleteItem, listConflicts, listItems, restoreItem, updateItem } from '../src/items.ts'
import type { CheckInput, Checker, Embedder } from '../src/types.ts'

// Each topic is one axis; within a topic, a different value replaces the older one.
const TOPICS = [['pnpm', 'yarn', 'bun'], ['tabs', 'spaces'], ['postgres', 'sqlite']]
const topic = (s: string) => TOPICS.findIndex(t => t.some(v => s.toLowerCase().includes(v)))
const value = (s: string) => TOPICS.flat().find(v => s.toLowerCase().includes(v))

const embedder: Embedder = {
  ready: () => true,
  async embed(texts) {
    return texts.map(t => {
      const v = new Float32Array(TOPICS.length + 1)
      v[topic(t) < 0 ? TOPICS.length : topic(t)] = 1
      return v
    })
  },
}

function fake(options: { fail?: (input: CheckInput) => boolean; kind?: 'rule' | 'decision' } = {}) {
  const calls: CheckInput[] = []
  let live = 0, peak = 0
  const checker: Checker = {
    mode: 'api-key',
    async check(input) {
      calls.push(input)
      peak = Math.max(peak, ++live)
      await new Promise(r => setTimeout(r, Math.random() * 3))
      live--
      if (options.fail?.(input)) throw new Error('boom')
      return {
        items: Object.fromEntries(input.statements.map(s => [s.id, { kind: options.kind ?? 'rule', text: input.context ? `approved ${value(input.context)}` : s.text }])),
        supersedes: Object.fromEntries(input.pairs.map(p => {
          const older = value(p.older), newer = value(p.newer)
          return [p.id, !!older && !!newer && older !== newer && topic(p.older) === topic(p.newer)]
        })),
      }
    },
  }
  return { checker, calls, peak: () => peak }
}

const opened: DB[] = []
afterEach(() => { for (const db of opened.splice(0)) db.close() })
function fresh(): DB {
  const db = openDb(':memory:')
  opened.push(db)
  db.exec("INSERT INTO workspaces VALUES(1,'w')")
  db.exec("INSERT INTO projects(id,root,name,workspace_id) VALUES(1,'/a','a',NULL),(2,'/b','b',NULL),(3,'/c','c',1),(4,'/d','d',1)")
  return db
}
let n = 0
function turn(db: DB, text: string, at: number, extra: { role?: string; project?: number; session?: string; failed?: number } = {}) {
  db.prepare('INSERT INTO turns(agent,session_id,key,role,text,created_at,project_id,failed) VALUES(?,?,?,?,?,?,?,?)')
    .run('claude', extra.session ?? 's', `k${++n}`, extra.role ?? 'user', text, at, extra.project ?? 1, extra.failed ?? 0)
}
const run = (db: DB, checker = fake().checker) => compilePending(db, { embedder, checker })
const active = (db: DB) => listItems(db, { status: 'active' }).map(i => i.quote).sort()
const rows = (db: DB, sql: string) => db.prepare(sql).all() as Record<string, any>[]
function noCycles(db: DB) {
  const next = new Map(rows(db, 'SELECT id, superseded_by s FROM items').map(r => [r.id, r.s]))
  for (const id of next.keys()) {
    const seen = new Set()
    for (let at = id; at != null; at = next.get(at)) { assert.ok(!seen.has(at), 'cycle'); seen.add(at) }
  }
}

test('a reversal leaves only the new item active', async () => {
  const db = fresh()
  turn(db, 'Use pnpm for this project.', 1)
  await run(db)
  turn(db, 'Switch to yarn instead.', 2)
  assert.deepEqual(await run(db), { compiled: 1, pending: 0 })
  assert.deepEqual(active(db), ['Switch to yarn instead.'])
  const [old] = listItems(db, { status: 'superseded' })
  const [now] = listItems(db, { status: 'active' })
  assert.equal(old!.supersededBy, now!.id)
  assert.deepEqual(now!.replaces, ['Use pnpm for this project.'])
})

const CHAIN = ['Use pnpm from now on.', 'Switch to yarn instead.', 'Actually use bun now.']

test('chain A -> B -> C, pending together, at most two checks at once', async () => {
  const db = fresh()
  CHAIN.forEach((t, i) => turn(db, t, i + 1))
  const f = fake()
  await run(db, f.checker)
  assert.ok(f.peak() <= 2)
  assert.deepEqual(active(db), [CHAIN[2]])
  const [a, b, c] = rows(db, 'SELECT id, superseded_by s FROM items ORDER BY created_at')
  assert.equal(a!.s, b!.id)
  assert.equal(b!.s, c!.id)
  noCycles(db)
})

test('reversing back to the first wording', async () => {
  const db = fresh()
  ;['Use pnpm from now on.', 'Switch to yarn instead.', 'Use pnpm from now on.'].forEach((t, i) => turn(db, t, i + 1))
  await run(db)
  assert.deepEqual(rows(db, "SELECT created_at c FROM items WHERE status='active'").map(r => r.c), [3])
  noCycles(db)
})

test('same turns in any compile order give the same active set', async () => {
  const said = [...CHAIN, 'Always indent with tabs.', 'Always use spaces.', 'We use postgres here.', 'Use pnpm from now on.']
  const expected = ['Always use spaces.', 'Use pnpm from now on.', 'We use postgres here.']
  for (let round = 0; round < 40; round++) {
    const db = fresh()
    const order = said.map((t, i) => ({ t, at: i + 1 })).sort(() => Math.random() - 0.5)
    // Arrive one at a time, so each is compiled in this order, or all at once.
    for (const { t, at } of order) { turn(db, t, at); if (round % 2) await run(db) }
    await run(db)
    assert.deepEqual(active(db), expected, order.map(o => o.at).join())
    noCycles(db)
  }
})

test('a late old turn ends up superseded', async () => {
  const db = fresh()
  turn(db, 'Switch to yarn instead.', 20)
  await run(db)
  turn(db, 'Use pnpm from now on.', 10)
  await run(db)
  assert.deepEqual(active(db), ['Switch to yarn instead.'])
})

test('deleted items never come back after recompiling', async () => {
  const db = fresh()
  turn(db, 'Use pnpm from now on.', 1)
  await run(db)
  deleteItem(db, listItems(db)[0]!.id)
  db.exec('UPDATE turns SET compiled=0')
  const f = fake()
  await run(db, f.checker)
  assert.equal(f.calls.length, 0)
  assert.equal(listItems(db).length, 0)
  assert.equal(rows(db, 'SELECT * FROM items').length, 1)
})

test('edited and pinned items are never changed; a conflict is raised', async () => {
  for (const patch of [{ pinned: true }, { text: 'Use pnpm, I mean it.' }]) {
    const db = fresh()
    turn(db, 'Use pnpm from now on.', 1)
    await run(db)
    const before = updateItem(db, listItems(db)[0]!.id, patch)!
    turn(db, 'Switch to yarn instead.', 2)
    await run(db)
    const after = listItems(db).find(i => i.id === before.id)!
    assert.deepEqual([after.text, after.status, after.kind, after.updatedAt, after.supersededBy], [before.text, 'active', before.kind, before.updatedAt, null])
    assert.equal(listConflicts(db, 1).length, 1)
    assert.equal(listConflicts(db, 1)[0]!.olderItem.id, before.id)
  }
})

test('checker error leaves the turn pending and keeps order', async () => {
  const db = fresh()
  CHAIN.forEach((t, i) => turn(db, t, i + 1))
  const f = fake({ fail: input => input.statements.some(s => s.text.includes('yarn')) })
  // The turns share one call, so they wait together.
  assert.deepEqual(await run(db, f.checker), { compiled: 0, pending: 3 })
  assert.deepEqual(active(db), [])
  assert.equal(f.calls.length, 1)
  assert.deepEqual(await run(db), { compiled: 3, pending: 0 })
  assert.deepEqual(active(db), [CHAIN[2]])
})

test('checker off: strict patterns only, unchecked, close pairs become conflicts', async () => {
  const db = fresh()
  const off: Checker = { mode: 'off', check: () => Promise.reject(new Error('not called')) }
  turn(db, 'Always use tabs.', 1)
  turn(db, 'I wonder if spaces would be only marginally nicer.', 2)
  turn(db, 'Always use spaces.', 3)
  turn(db, 'Always use tabs.', 4, { project: 2 })
  await run(db, off)
  const items = listItems(db, { projectId: 1 })
  assert.equal(items.length, 2)
  assert.ok(items.every(i => !i.checked && i.status === 'active' && i.kind === 'rule'))
  assert.equal(listConflicts(db).length, 1)
})

test('checker off: one-off requests are not saved as decisions', async () => {
  const db = fresh()
  const off: Checker = { mode: 'off', check: () => Promise.reject(new Error('not called')) }
  const kept = ['Use pnpm, not yarn.', 'We are switching to postgres.', "let's go with Paddle for payments", 'never add a co-author line in this repo',
    'use mermaid JS for diagrams', 'use inter not satoshi then:']
  const dropped = ['use this code', 'use the dark side bar in this as well', 'use the design canvas pls and build', 'Use those files as they are.',
    'use ur canvas to make it better using html css', "Don't redraw or restyle them.", 'You must comply with our [Policies](https://example.com/p)',
    'use the browser again to find free museum tickets', 'use a new screenshot for me']
  for (const [i, text] of [...kept, ...dropped].entries()) turn(db, text, i + 1)
  await run(db, off)
  assert.deepEqual(active(db), [...kept].sort())
})

test('messages judged while the checker was off are judged again once it is on', async () => {
  const db = fresh()
  const off: Checker = { mode: 'off', check: () => Promise.reject(new Error('not called')) }
  turn(db, 'Always use tabs.', 1)
  turn(db, 'Always use pnpm.', 2)
  turn(db, 'You should keep spaces from now on instead.', 3)
  await run(db, off)
  const pnpm = listItems(db).find(i => i.quote.includes('pnpm'))!
  deleteItem(db, pnpm.id)
  recheckGuesses(db)
  assert.equal(listItems(db).length, 0)
  await run(db)
  assert.deepEqual(active(db), ['You should keep spaces from now on instead.'])
  assert.ok(listItems(db).every(i => i.checked))
  const f = fake()
  recheckGuesses(db)
  await run(db, f.checker)
  assert.equal(f.calls.length, 0)
})

test('a short approval gives a decision, never a rule', async () => {
  const db = fresh()
  turn(db, 'I suggest moving storage to sqlite. Shall I?', 1, { role: 'agent' })
  turn(db, 'yes, do that', 2)
  const f = fake({ kind: 'rule' })
  await run(db, f.checker)
  assert.ok(f.calls[0]!.context!.includes('sqlite'))
  assert.deepEqual(listItems(db).map(i => [i.kind, i.text]), [['decision', 'approved sqlite']])
  turn(db, 'sounds good', 3, { session: 'other' })
  await run(db, f.checker)
  assert.equal(f.calls.length, 1)
})

test('contradictory statements inside one turn: the later wins', async () => {
  const db = fresh()
  turn(db, 'Indent with tabs, always. Actually, use spaces instead.', 1)
  await run(db)
  assert.deepEqual(active(db), ['Actually, use spaces instead.'])
  noCycles(db)
})

test('unrelated projects never interact, a workspace does', async () => {
  const db = fresh()
  turn(db, 'Use pnpm from now on.', 1, { project: 1 })
  turn(db, 'Switch to yarn instead.', 2, { project: 2 })
  turn(db, 'Always indent with tabs.', 3, { project: 3 })
  turn(db, 'Always use spaces.', 4, { project: 4 })
  const f = fake()
  await run(db, f.checker)
  assert.equal(f.calls.flatMap(c => c.pairs).length, 1)
  assert.deepEqual(active(db), ['Always use spaces.', 'Switch to yarn instead.', 'Use pnpm from now on.'])
})

test('a dead end needs the person to name the cause, and holds no tool output or agent words', async () => {
  const db = fresh()
  turn(db, 'npm install sharp\ngyp error: INJECTED', 1, { role: 'tool', failed: 1 })
  turn(db, 'Installing sharp does not work because INJECTED.', 2, { role: 'agent' })
  turn(db, 'cargo build\nerror: INJECTED', 3, { role: 'tool', failed: 1 })
  turn(db, 'cargo build\nerror: INJECTED', 4, { role: 'tool', failed: 1 })
  turn(db, 'That failed.', 5)
  await run(db)
  assert.deepEqual(listItems(db), [])
  turn(db, 'Installing sharp does not work because there is no compiler here.', 6)
  turn(db, `docker run ${'x'.repeat(300)} -> FAILED: INJECTED`, 7, { role: 'tool', failed: 1 })
  turn(db, 'docker is broken because the daemon is off.', 8)
  turn(db, 'tsc\nerror TS1: nope', 9, { role: 'tool', failed: 1 })
  turn(db, 'tsc\nok', 10, { role: 'tool' })
  turn(db, 'tsc is broken because of the config.', 11)
  await run(db)
  const texts = listItems(db).filter(i => i.kind === 'dead_end').map(i => i.text)
  assert.deepEqual(texts, [`docker run ${'x'.repeat(109)} failed: docker is broken because the daemon is off.`,
    'npm install sharp failed: Installing sharp does not work because there is no compiler here.'])
})

test('lastCheckError tells why checks fail and clears after a success', async () => {
  const db = fresh()
  turn(db, 'Use pnpm from now on.', 1)
  await run(db, { mode: 'claude-cli', check: () => Promise.reject(new Error('Claude Code is not signed in')) })
  assert.equal(lastCheckError(), 'Claude Code is not signed in')
  await run(db)
  assert.equal(lastCheckError(), null)
})

test('code and quoted lines are not statements, bullet markers are removed', () => {
  assert.deepEqual(splitStatements('- Use pnpm here.\n> never use this\n```\nalways do that\n```\n2. Keep it small. Then stop!\n~~~\nmust not'),
    ['Use pnpm here.', 'Keep it small.', 'Then stop!'])
  assert.ok(CUE.test("let's go with sqlite") && !CUE.global)
  assert.ok(isApproval('Yes, do that please.') && isApproval('sounds good'))
  assert.ok(!isApproval('yes but use yarn') && !isApproval('thanks') && !isApproval('ok?'))
})

test('repeats merge into one entry, near misses do not', async () => {
  const { openDb } = await import('../src/db.ts')
  const { listItems } = await import('../src/items.ts')
  const { compilePending } = await import('../src/compile.ts')
  const db = openDb(':memory:')
  db.prepare("INSERT INTO projects(id, root, name) VALUES(1, '/p', 'p')").run()
  const say = db.prepare("INSERT INTO turns(agent, session_id, key, role, text, created_at, project_id) VALUES('claude', ?, ?, 'user', ?, ?, 1)")
  const lines = ['Always use tabs in this repo.', 'always use tabs in this repo', 'Always listen on port 4000.', 'Always listen on port 4001.', 'Never use tabs in this repo.']
  lines.forEach((t, i) => say.run(`s${i}`, `k${i}`, t, 1000 + i))
  let calls = 0
  const same = new Float32Array(384).fill(1)
  await compilePending(db, {
    embedder: { ready: () => true, embed: async t => t.map(() => same) },
    checker: { mode: 'claude-cli', check: async input => {
      calls++
      return { items: Object.fromEntries(input.statements.map(s => [s.id, { kind: 'rule' as const, text: s.text }])), supersedes: Object.fromEntries(input.pairs.map(p => [p.id, false])) }
    } },
  })
  assert.equal(calls, 1, 'one call covers several turns')
  assert.deepEqual(listItems(db, { status: 'active' }).map(i => i.text), [lines[4], lines[3], lines[2], lines[1]])
  assert.deepEqual(listItems(db, { status: 'superseded' }), [])
  assert.deepEqual(listItems(db, { status: 'active' }).at(-1)!.replaces, [])
  db.close()
})

test('a turn the checker cannot answer is passed over after three tries', async () => {
  const { openDb } = await import('../src/db.ts')
  const { compilePending } = await import('../src/compile.ts')
  const db = openDb(':memory:')
  db.prepare("INSERT INTO turns(agent, session_id, key, role, text, created_at) VALUES('claude', 's', 'bad', 'user', 'Always use POISON here.', 1)").run()
  db.prepare("INSERT INTO turns(agent, session_id, key, role, text, created_at) VALUES('claude', 's', 'good', 'user', 'Always use tabs here.', 2)").run()
  const opts = {
    embedder: { ready: () => false, embed: async () => [] },
    checker: { mode: 'claude-cli' as const, check: async (input: any) => {
      if (input.statements.some((s: any) => s.text.includes('POISON'))) throw new Error('checker output was not JSON')
      return { items: Object.fromEntries(input.statements.map((s: any) => [s.id, { kind: 'rule' as const, text: s.text }])), supersedes: {} }
    } },
  }
  let last = { compiled: 0, pending: 2 }
  for (let i = 0; i < 5 && last.pending; i++) last = await compilePending(db, opts)
  assert.equal(last.pending, 0)
  assert.equal((db.prepare('SELECT COUNT(*) n FROM items').get() as any).n, 1)
  db.close()
})

test('the checker can say two wordings are the same; a locked entry survives', async () => {
  for (const locked of [false, true]) {
    const db = fresh()
    const same: Checker = { mode: 'api-key', check: async input => ({
      items: Object.fromEntries(input.statements.map(s => [s.id, { kind: 'rule' as const, text: s.text }])),
      supersedes: {}, same: Object.fromEntries(input.pairs.map(p => [p.id, true])),
    }) }
    turn(db, 'Always indent with tabs.', 1)
    await run(db, same)
    if (locked) updateItem(db, listItems(db)[0]!.id, { pinned: true })
    turn(db, 'Indentation must always be tabs.', 2)
    await run(db, same)
    assert.deepEqual(active(db), [locked ? 'Always indent with tabs.' : 'Indentation must always be tabs.'])
    assert.equal(listConflicts(db).length, 0)
  }
})

const judge = (o: { supersedes?: (older: string, newer: string) => boolean; same?: (a: string, b: string) => boolean } = {}): Checker => ({
  mode: 'api-key',
  check: async input => ({
    items: Object.fromEntries(input.statements.map(s => [s.id, { kind: 'rule' as const, text: s.text }])),
    supersedes: Object.fromEntries(input.pairs.map(p => [p.id, o.supersedes?.(p.older, p.newer) ?? false])),
    same: Object.fromEntries(input.pairs.map(p => [p.id, o.same?.(p.older, p.newer) ?? false])),
  }),
})

test('statements that differ in one letter, digit, "can\'t" or word order are not repeats', async () => {
  for (const [a, b] of [
    ['Always use plan A for invoices.', 'Always use plan B for invoices.'],
    ['Keep 3 backups of the ledger.', 'Keep 5 backups of the ledger.'],
    ['Make sure editors can delete posts.', "Make sure editors can't delete posts."],
    ['Always copy data from staging to production.', 'Always copy data from production to staging.'],
  ] as const) {
    const db = fresh()
    turn(db, a, 1)
    turn(db, b, 2)
    await run(db, judge())
    assert.deepEqual(active(db), [a, b].sort())
  }
})

test('the reverse of a pinned rule raises a conflict instead of vanishing', async () => {
  const db = fresh()
  turn(db, 'Use yarn instead of pnpm.', 1)
  await run(db, judge())
  updateItem(db, listItems(db)[0]!.id, { pinned: true })
  turn(db, 'Use pnpm instead of yarn.', 2)
  await run(db, judge({ supersedes: () => true }))
  assert.equal(active(db).length, 2)
  assert.equal(listConflicts(db).length, 1)
})

test('A, a repeat of A, then the B said between them arrives late: the history stays visible', async () => {
  const db = fresh()
  const c = judge({ supersedes: (x, y) => value(x) !== value(y) })
  turn(db, 'Use pnpm from now on.', 1)
  turn(db, 'Use pnpm from now on.', 3)
  await run(db, c)
  turn(db, 'Switch to yarn instead.', 2)
  await run(db, c)
  assert.deepEqual(rows(db, "SELECT created_at c FROM items WHERE status='active'").map(r => r.c), [3])
  assert.deepEqual(listItems(db, { status: 'superseded' }).map(i => i.createdAt), [2, 1])
  assert.deepEqual(listItems(db, { status: 'superseded' })[0]!.replaces, ['Use pnpm from now on.'])
})

test('a repeat keeps showing what the first wording replaced', async () => {
  const db = fresh()
  const c = judge({ supersedes: (x, y) => value(x) !== value(y) })
  turn(db, 'Use pnpm from now on.', 1)
  turn(db, 'Switch to yarn instead.', 2)
  await run(db, c)
  turn(db, 'Switch to yarn instead.', 3)
  await run(db, c)
  const [now] = listItems(db, { status: 'active' })
  assert.deepEqual([now!.createdAt, now!.replaces], [3, ['Use pnpm from now on.']])
})

test('the same rule in two projects of a workspace stays in both', async () => {
  const db = fresh()
  turn(db, 'Always indent with tabs.', 1, { project: 3 })
  turn(db, 'Always indent with tabs.', 2, { project: 4 })
  await run(db, judge({ same: () => true }))
  assert.equal(listItems(db, { projectId: 3, status: 'active' }).length, 1)
  assert.equal(listItems(db, { projectId: 4, status: 'active' }).length, 1)
})

test('repeats said before the person deleted or edited a rule do not bring it back', async () => {
  for (const change of ['delete', 'edit'] as const) {
    const db = fresh()
    turn(db, 'Use pnpm from now on.', 1)
    await run(db, judge())
    const { id } = listItems(db)[0]!
    if (change === 'delete') deleteItem(db, id)
    else updateItem(db, id, { text: 'Use yarn from now on.' })
    turn(db, 'Use pnpm from now on.', 2)
    await run(db, judge())
    assert.deepEqual(listItems(db, { status: 'active' }).map(i => i.text), change === 'delete' ? [] : ['Use yarn from now on.'])
    // Said again afterwards, it counts.
    turn(db, 'Use pnpm from now on.', Date.now() + 1000)
    await run(db, judge())
    assert.equal(active(db).length, change === 'delete' ? 1 : 2)
  }
})

test('a rule an agent proposed is never revived by a compile and does not hide the person saying it', async () => {
  const db = fresh()
  const proposed = createItem(db, { projectId: 1, text: 'Use pnpm from now on.' })
  db.prepare("UPDATE items SET status='deleted', pinned=0, user_locked=0, checked=0, agent='claude', updated_at=? WHERE id=?").run(Date.now() + 1000, proposed.id)
  turn(db, 'Use pnpm from now on.', 2)
  turn(db, 'Switch to yarn instead.', 3)
  await run(db, judge({ supersedes: (x, y) => value(x) !== value(y), same: (x, y) => value(x) === value(y) }))
  assert.deepEqual(active(db), ['Switch to yarn instead.'])
  assert.equal(listItems(db, { status: 'deleted' })[0]!.id, proposed.id)
  const back = restoreItem(db, proposed.id)!
  assert.deepEqual([back.status, back.userLocked], ['active', true])
})

test('a turn whose project changes during the check is checked again, against the right items', async () => {
  const db = fresh()
  turn(db, 'Use pnpm from now on.', 1)
  await run(db)
  turn(db, 'Switch to yarn instead.', 2, { project: 2 })
  const inner = fake().checker
  await run(db, { mode: 'api-key', check: async i => { db.exec('UPDATE turns SET project_id=1'); return inner.check(i) } })
  await run(db)
  assert.deepEqual(active(db), ['Switch to yarn instead.'])
})

test('when every reply is garbled nothing is passed over', async () => {
  const db = fresh()
  turn(db, 'Use pnpm from now on.', 1)
  turn(db, 'Always use spaces.', 2)
  const broken: Checker = { mode: 'api-key', check: () => Promise.reject(new Error('checker output was not JSON')) }
  for (let i = 0; i < 8; i++) await run(db, broken)
  assert.equal((await run(db)).pending, 0)
  assert.equal(active(db).length, 2)
})

test('a statement missing from a batched reply is asked again', async () => {
  const db = fresh()
  turn(db, 'Use pnpm from now on.', 1)
  turn(db, 'Always use spaces.', 2)
  const c = judge()
  const forgetful: Checker = { mode: 'api-key', check: async i => {
    const out = await c.check(i)
    if (i.statements.length > 1) delete out.items[i.statements[1]!.id]
    return out
  } }
  for (let i = 0; i < 3; i++) await run(db, forgetful)
  assert.equal(active(db).length, 2)
})

test('an embedder that fails does not stop compiling', async () => {
  const db = fresh()
  turn(db, 'Use pnpm from now on.', 1)
  await compilePending(db, { embedder: { ready: () => true, embed: () => Promise.reject(new Error('bad model')) }, checker: judge() })
  assert.equal(active(db).length, 1)
})

test('items without a vector are embedded once', async () => {
  const db = fresh()
  turn(db, 'Use pnpm from now on.', 1)
  await compilePending(db, { embedder: { ready: () => false, embed: async () => [] }, checker: judge() })
  const asked: string[] = []
  const counting: Embedder = { ready: () => true, embed: t => { asked.push(...t); return embedder.embed(t) } }
  for (let i = 2; i < 5; i++) { turn(db, `Always use tabs in part ${i}.`, i); await compilePending(db, { embedder: counting, checker: judge() }) }
  assert.equal(asked.filter(t => t.includes('pnpm')).length, 1)
})

test('"ok" after the person\'s own message approves nothing the agent said before it', async () => {
  const db = fresh()
  turn(db, 'I suggest moving storage to sqlite. Shall I?', 1, { role: 'agent' })
  turn(db, 'No, use postgres.', 2)
  turn(db, 'ok go ahead', 3)
  await run(db)
  assert.deepEqual(listItems(db).map(i => i.text), ['No, use postgres.'])
})

test('newest first: a message that arrives during a backlog is judged next', async () => {
  const db = fresh()
  for (let i = 1; i <= 60; i++) turn(db, `Always keep note number ${i} short.`, i)
  const order: string[] = []
  const f = fake()
  const checker: Checker = { mode: 'api-key', async check(input) {
    order.push(input.statements[0]!.text)
    if (order.length === 1) turn(db, 'Always use pnpm.', 1000)
    return f.checker.check(input)
  } }
  await run(db, checker)
  assert.match(order[0]!, /number 60/)
  assert.ok(order.length <= 2, 'stops handing out old work')
  await run(db, checker)
  assert.match(order.find(s => s.includes('pnpm')) ?? '', /pnpm/)
  assert.ok(order.findIndex(s => s.includes('pnpm')) <= 2)
  while ((await run(db, checker)).pending) { /* the rest still gets done */ }
  assert.equal(active(db).length, 61)
})

test('newest first: an older choice compiled later still ends up replaced', async () => {
  const db = fresh()
  turn(db, 'Use pnpm.', 1)
  turn(db, 'Use yarn instead.', 2)
  turn(db, 'Use bun instead.', 3)
  for (let i = 0; i < 3; i++) await compilePending(db, { embedder, checker: fake().checker, limit: 1 })
  assert.deepEqual(active(db), ['Use bun instead.'])
  noCycles(db)
})
