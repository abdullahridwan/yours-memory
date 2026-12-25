import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { source } from '../../src/agents/vibe/chats.ts'

const root = mkdtempSync(join(tmpdir(), 'yours vibe '))
const saved = process.env.VIBE_HOME
before(() => { process.env.VIBE_HOME = root })
after(() => { saved === undefined ? delete process.env.VIBE_HOME : (process.env.VIBE_HOME = saved); rmSync(root, { recursive: true, force: true }) })

type Json = Record<string, any>
const T = 1_790_000_000_000
const said = (id: string, role: string, text: string, at: number, more: Json = {}) =>
  ({ type: 'message', id, role, content: [{ type: 'text', text }], createdAt: at, generationStatus: 'completed', ...more })
const ran = (id: string, toolName: string, input: Json, at: number, state: Json = {}) =>
  ({ type: 'effect', id, createdAt: at, generationStatus: 'completed', title: toolName, detail: { kind: 'tool', toolName, input }, state: { status: 'completed', ...state } })

function chat(id: string, o: { chunks?: Json[][]; entries?: Json[]; delta?: Json[]; meta?: Json; owner?: Json; format?: string; made?: Json; latestTurn?: Json }) {
  const dir = join(root, 'logs', 'session', 'unified', id)
  const gen = join(dir, 'generations', 'g1')
  for (const d of [gen, join(dir, 'chunks'), join(dir, 'journal')]) mkdirSync(d, { recursive: true })
  const put = (path: string, v: unknown) => writeFileSync(path, JSON.stringify(v))
  put(join(dir, 'CURRENT'), { store_format: o.format ?? 'mistral.vibe.unified-session-store/v1', store_format_minor: 10, generation: 'g1' })
  // One plain chunk, the rest compressed.
  o.chunks?.forEach((c, i) => i ? writeFileSync(join(dir, 'chunks', `c${i}.json.gz`), gzipSync(JSON.stringify(c))) : put(join(dir, 'chunks', 'c0.json'), c))
  put(join(gen, 'manifest.json'), { projection_state: { chunks: o.chunks ? o.chunks.map((_, i) => `c${i}`) : null }, recovery_journal_segment: { path: 'journal/1.jsonl' } })
  put(join(gen, 'projection-state.json'), { snapshot: { history: { entries: o.entries ?? [] }, latestTurn: o.latestTurn ?? null } })
  put(join(gen, 'runtime-state.json'), { session_metadata: o.made ?? {} })
  put(join(dir, 'meta.json'), { environment: { working_directory: '/work/app' }, ...o.meta })
  put(join(dir, 'owner.json'), o.owner ?? { entrypoint: 'desktop' })
  writeFileSync(join(dir, 'journal', '1.jsonl'), (o.delta ?? []).map((op, i) => JSON.stringify({ sequence: i, type: 'projection_delta', payload: { delta: [op] } }) + '\n').join(''))
}
const read = async (id: string, cursor: string | null = null) => source.read((await source.list(0)).find(u => u.path.endsWith(id))!, cursor)

test('reads the snapshot and what came after it', async () => {
  chat('a', {
    chunks: [[said('u1', 'user', 'Use tabs here', T)], [said('a1', 'assistant', 'Draft', T + 1), said('gone', 'assistant', 'Removed', T + 2)]],
    delta: [
      { op: 'replace_entry', id: 'a1', entry: said('a1', 'assistant', 'Done', T + 1) },
      { op: 'remove_entry', id: 'gone' },
      { op: 'append_entry', entry: ran('t1', 'file_system.edit', { file_path: '/work/app/a.ts', old_string: 'x', new_string: 'y' }, T + 3) },
      { op: 'append_entry', entry: ran('t2', 'file_system.bash', { command: 'npm test' }, T + 4, { output: { structuredContent: { returncode: 1, stderr: 'Error: boom' } } }) },
      { op: 'append_entry', entry: { ...said('a2', 'assistant', 'Still wri', T + 5), generationStatus: 'in_progress' } },
    ],
  })
  const { turns, cursor } = await read('a')
  assert.deepEqual(turns.map(t => [t.key, t.role, t.failed ?? false]), [['u1', 'user', false], ['a1', 'agent', false], ['t1', 'tool', false], ['t2', 'tool', true]])
  assert.equal(turns[1]!.text, 'Done')
  assert.match(turns[2]!.text, /^Edit /)
  assert.deepEqual(turns[2]!.paths, ['/work/app/a.ts'])
  assert.match(turns[3]!.text, /npm test.*FAILED.*boom/s)
  assert.ok(turns.every(t => t.sessionId === 'a' && t.cwd === '/work/app'))
  assert.equal(cursor, String(T + 4))
  // Much later, only what is new.
  assert.equal((await read('a', String(T + 10_000_000))).turns.length, 0)
})

test('keeps only what the person typed', async () => {
  const user = said('u1', 'user', 'Ship it', T)
  user.content.push({ type: 'text', text: 'briefing', _meta: { 'vibe.hookContext': true } } as never)
  chat('b', { entries: [user, said('c1', 'context', 'system notes', T), said('imported-u0', 'user', 'from another chat', T)] })
  assert.deepEqual((await read('b')).turns.map(t => t.text), ['Ship it'])
})

test('skips scripts, helper chats and formats it does not know', async () => {
  const entries = [said('u1', 'user', 'hello', T)]
  chat('script', { entries, owner: { entrypoint: 'programmatic' } })
  chat('helper', { entries, made: { subagent_spawn_key: 'k' } })
  chat('spawned', { entries, meta: { spawned_by_session_id: 'a' } })
  chat('future', { entries, format: 'mistral.vibe.unified-session-store/v2' })
  for (const id of ['script', 'helper', 'spawned', 'future']) assert.equal((await read(id)).turns.length, 0, id)
})

test('running out of usage counts as a stop', async () => {
  chat('limit', { entries: [said('u1', 'user', 'Build the parser', T)], latestTurn: { id: 'x', status: 'failed', completedAt: T + 9, error: { code: 'usage_limit' } } })
  assert.match((await read('limit')).turns.at(-1)!.text, /usage limit/)
})
