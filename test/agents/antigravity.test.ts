import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { source } from '../../src/agents/antigravity/chats.ts'

let home = ''
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'yours ag '))
  process.env.YOURS_USER_HOME = home
})
afterEach(() => {
  delete process.env.YOURS_USER_HOME
  rmSync(home, { recursive: true, force: true })
})

const line = (step_index: number, src: string, type: string, extra: object = {}) => JSON.stringify({
  step_index, source: src, type, status: 'DONE', created_at: `2026-01-02T03:04:${String(step_index).padStart(2, '0')}Z`, ...extra,
}) + '\n'

function write(id: string, content: string, variant = 'antigravity'): string {
  const dir = join(home, '.gemini', variant, 'brain', id, '.system_generated', 'logs')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'transcript.jsonl'), content)
  return join(dir, 'transcript.jsonl')
}

const person = line(0, 'USER_EXPLICIT', 'USER_INPUT', {
  content: '<USER_REQUEST>\nuse tabs here\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnoise\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nx\n</USER_SETTINGS_CHANGE>',
})

test('reads what the person typed, the agent and tool results', async () => {
  const app = join(home, 'my app')
  write('c1', person
    + line(1, 'MODEL', 'PLANNER_RESPONSE', { content: 'Running it.', tool_calls: [
      { name: 'run_command', args: { CommandLine: `"cd \\"${app.replaceAll('\\', '\\\\')}\\" && npm test"` } },
      { name: 'read_file', args: { Path: join(home, '.gemini', 'antigravity', 'brain', 'c1', 'n.md') } },
    ] })
    + line(2, 'MODEL', 'GENERIC', { content: 'Created At: now\nboom', exit_code: 1 })
    + line(3, 'MODEL', 'GENERIC', { content: 'partial', status: 'RUNNING' })
    + line(4, 'SYSTEM', 'SYSTEM_MESSAGE', { content: 'ignored' }))
  const [unit] = await source.list(0)
  const { turns } = await source.read(unit, null)
  assert.deepEqual(turns.map(t => t.role), ['user', 'agent', 'tool'])
  assert.equal(turns[0].text, 'use tabs here')
  assert.equal(turns[0].sessionId, 'c1')
  assert.equal(turns[2].failed, true)
  assert.match(turns[2].text, /npm test[\s\S]*boom$/)
  assert.deepEqual(turns[2].paths, [app])
  assert.deepEqual(turns[1].paths, [app])
})

test('skips conversations started by an agent', async () => {
  write('c2', line(0, 'SYSTEM', 'SYSTEM_MESSAGE', { content: 'task' }) + line(1, 'MODEL', 'PLANNER_RESPONSE', { content: 'ok' }))
  const [unit] = await source.list(0)
  assert.deepEqual((await source.read(unit, null)).turns, [])
})

test('skips one-shot agent runs that end with finish', async () => {
  write('c5', person + line(1, 'MODEL', 'PLANNER_RESPONSE', { tool_calls: [{ name: 'finish', args: { result: 'ok' } }] }))
  const [unit] = await source.list(0)
  assert.deepEqual((await source.read(unit, null)).turns, [])
})

test('waits for a result before moving past its call, and leaves half lines', async () => {
  const call = line(1, 'MODEL', 'PLANNER_RESPONSE', { tool_calls: [{ name: 'write_file', args: { Path: join(home, 'a.ts') } }] })
  const path = write('c3', person + call)
  const [unit] = await source.list(0)
  const first = await source.read(unit, null)
  assert.equal(first.cursor, String(Buffer.byteLength(person)))
  appendFileSync(path, line(2, 'MODEL', 'GENERIC', { content: 'done' }) + '{"step_index":3')
  const second = await source.read(unit, first.cursor)
  assert.deepEqual(second.turns.map(t => [t.role, t.failed]), [['tool', false]])
  assert.deepEqual((await source.read(unit, second.cursor)).turns, [])
})

test('takes the workspace folder from the conversation summaries', async () => {
  const work = join(home, 'work')
  write('c4', person, 'antigravity-ide')
  const db = new DatabaseSync(join(home, '.gemini', 'antigravity-ide', 'conversation_summaries.db'))
  db.exec('CREATE TABLE conversation_summaries (conversation_id text, workspace_uris text, parent_conversation_id text, agent_name text)')
  db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)').run('c4', JSON.stringify([pathToFileURL(work).href]), '', '')
  db.close()
  const [unit] = await source.list(0)
  assert.equal((await source.read(unit, null)).turns[0].cwd, work)
})

test('missing folders list nothing', async () => {
  assert.deepEqual(await source.list(0), [])
})

test('a secret cut by a length limit leaves nothing behind', async () => {
  const key = 'ghp_' + 'a1B2'.repeat(9)
  const at = (n: number) => 'x'.repeat(n - 11) + ' ' + key
  write('c6', line(0, 'USER_EXPLICIT', 'USER_INPUT', { content: at(8000) })
    + line(1, 'MODEL', 'PLANNER_RESPONSE', { content: key + ' ' + 'x'.repeat(3985), tool_calls: [{ name: 'run_command', args: { CommandLine: at(200) } }] })
    + line(2, 'MODEL', 'GENERIC', { content: key + ' ' + 'x'.repeat(390) }))
  const { turns } = await source.read((await source.list(0))[0]!, null)
  assert.equal(turns.length, 3)
  for (const t of turns) assert.doesNotMatch(t.text, /ghp_|a1B2/)
})
