import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { outputFailed, source } from '../../src/agents/codex/chats.ts'

const root = mkdtempSync(join(tmpdir(), 'yours codex '))
const dir = join(root, 'sessions', '2026', '01', '02')
const work = join(root, 'work')
before(() => { process.env.CODEX_HOME = root; mkdirSync(dir, { recursive: true }) })
after(() => { delete process.env.CODEX_HOME; rmSync(root, { recursive: true, force: true }) })

const line = (type: string, payload: object) => JSON.stringify({ timestamp: '2026-01-02T10:00:00.000Z', type, payload }) + '\n'
const item = (payload: object) => line('response_item', payload)
const msg = (role: string, id: string, texts: string[], kinds?: string[]) => item({
  type: 'message', role, id,
  content: texts.map(text => ({ type: role === 'user' ? 'input_text' : 'output_text', text })),
  ...(kinds && { internal_chat_message_metadata_passthrough: { content_item_kinds: kinds } }),
})
const meta = (id: string, extra: object = {}) => line('session_meta', { id, session_id: id, cwd: work, thread_source: 'user', source: 'vscode', ...extra })
const unit = async (name: string) => (await source.list(0)).find(u => u.id === name)!
const write = (name: string, body: string) => writeFileSync(join(dir, name), body)

test('keeps typed text only, and resumes with session, folder and pending call', async () => {
  const name = 'rollout-a-s1.jsonl'
  const patch = 'const p = "*** Begin Patch\\n*** Update File: src/app.ts\\n*** End Patch"; await tools.apply_patch(p)'
  write(name, meta('s1')
    + msg('user', 'u0', ['<environment_context>x</environment_context>'], ['environments.environment_context'])
    + msg('user', 'u1', ['Use tabs here', '<image name=a path="b">'], ['user.text', 'user.text'])
    + msg('user', 'u2', ['# AGENTS.md instructions for x\nrules'])
    + msg('user', 'u3', ['# Files mentioned by the user:\n\n## a: /a\n\n## My request:\nShip it'], ['user.text'])
    + msg('developer', 'd', ['be careful'])
    + line('turn_context', { cwd: join(work, 'sub') })
    + msg('assistant', 'a1', ['Done'])
    + item({ type: 'custom_tool_call', id: 'c1', call_id: 'k1', name: 'exec', input: patch }))
  const one = await source.read(await unit(name), null)
  assert.deepEqual(one.turns.map(t => [t.role, t.text]), [['user', 'Use tabs here'], ['user', 'Ship it'], ['agent', 'Done']])
  assert.ok(one.turns.every(t => t.sessionId === 's1'))

  appendFileSync(join(dir, name), item({ type: 'custom_tool_call_output', call_id: 'k1', output: [{ type: 'input_text', text: '{"exit_code":2}' }] })
    + item({ type: 'custom_tool_call', call_id: 'k2', name: 'exec', input: 'await tools.exec_command({cmd:"npm test"})' })
    + item({ type: 'custom_tool_call_output', call_id: 'k2', output: 'Process exited with code 0' })
    + '{"half')
  const two = await source.read(await unit(name), one.cursor)
  assert.deepEqual(two.turns.map(t => [t.key, t.failed]), [['c1', true], ['k2', false]])
  assert.deepEqual(two.turns[0].paths, [join(work, 'sub', 'src', 'app.ts')])
  assert.equal(two.turns[1].text, 'npm test')
  assert.equal(two.turns[1].cwd, join(work, 'sub'))
  assert.equal((await source.read(await unit(name), two.cursor)).turns.length, 0)
})

test('skips subagents and reviewers', async () => {
  write('rollout-b-g.jsonl', meta('g', { thread_source: 'guardian_review', source: { subagent: {} } }) + msg('user', 'x', ['review this'], ['user.text']))
  assert.equal((await source.read(await unit('rollout-b-g.jsonl'), null)).turns.length, 0)
})

test('a fork does not repeat its parent history', async () => {
  write('rollout-c-p1.jsonl', meta('p1') + msg('user', 'm1', ['first']))
  write('rollout-d-f1.jsonl', meta('f1', { forked_from_id: 'p1' }) + msg('user', 'm1', ['first']) + msg('user', 'm2', ['second']))
  assert.deepEqual((await source.read(await unit('rollout-d-f1.jsonl'), null)).turns.map(t => t.text), ['second'])
})

test('a refused permission is not a failure', () => {
  assert.equal(outputFailed([{ text: 'Script failed\n' }, { text: 'patch rejected by user' }]), false)
  assert.equal(outputFailed([{ text: 'Script failed\n' }, { text: 'patch did not apply' }]), true)
})

test('secrets are gone from clipped text and from calls waiting in the cursor', async () => {
  const key = 'ghp_' + 'a1B2'.repeat(9)
  const at = (n: number) => 'x'.repeat(n - 11) + ' ' + key
  const name = 'rollout-e-k.jsonl'
  write(name, meta('k') + msg('user', 'u1', [at(8000)], ['user.text']) + msg('assistant', 'a1', [key + ' ' + 'x'.repeat(3985)])
    + item({ type: 'function_call', call_id: 'k1', name: 'shell', arguments: JSON.stringify({ command: ['curl', '-H', key] }) })
    + item({ type: 'function_call', call_id: 'k2', name: 'shell', arguments: JSON.stringify({ command: at(600) }) }))
  const got = await source.read(await unit(name), null)
  assert.equal(got.turns.length, 2)
  assert.equal(Object.keys(JSON.parse(got.cursor).calls).length, 2)
  assert.doesNotMatch(JSON.stringify(got), /ghp_|a1B2/)
})
