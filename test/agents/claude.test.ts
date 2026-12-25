import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { source } from '../../src/agents/claude/chats.ts'

let dir = ''
let file = ''
let n = 0
const entry = (type: string, content: unknown, extra: object = {}) => JSON.stringify({
  type, uuid: `u${++n}`, sessionId: 's1', timestamp: '2026-01-02T03:04:05.000Z', cwd: '/work/app',
  entrypoint: 'claude-desktop', message: { content }, ...extra,
}) + '\n'
const use = (id: string, name: string, input: object) => entry('assistant', [{ type: 'tool_use', id, name, input }])
const result = (id: string, content: unknown, is_error = false) =>
  entry('user', [{ type: 'tool_result', tool_use_id: id, content, is_error }])

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'yours claude '))
  process.env.CLAUDE_CONFIG_DIR = dir
  mkdirSync(join(dir, 'projects', 'p', 's1', 'subagents'), { recursive: true })
  file = join(dir, 'projects', 'p', 's1.jsonl')
  writeFileSync(join(dir, 'projects', 'p', 's1', 'subagents', 'agent-a.jsonl'), entry('user', 'sub'))
})
after(() => {
  delete process.env.CLAUDE_CONFIG_DIR
  rmSync(dir, { recursive: true, force: true })
})

test('reads typed prompts, agent text and tool turns only', async () => {
  writeFileSync(file, [
    entry('user', 'always use tabs', { turnOrigin: 'human', origin: { kind: 'human' }, promptSource: 'sdk' }),
    entry('user', 'meta', { isMeta: true }),
    entry('user', 'side', { isSidechain: true }),
    entry('user', 'summary', { isCompactSummary: true }),
    entry('user', 'This session is being continued from a previous conversation that ran out.'),
    entry('user', [{ type: 'text', text: '[Request interrupted by user]' }]),
    entry('user', 'spawned prompt', { turnOrigin: 'sdk' }),
    entry('user', 'headless', { entrypoint: 'sdk-cli' }),
    entry('user', 'peer text', { origin: { kind: 'peer' } }),
    entry('attachment', undefined, { attachment: { type: 'queued_command', commandMode: 'prompt', origin: { kind: 'human' }, prompt: 'also use pnpm' } }),
    entry('assistant', [{ type: 'thinking', thinking: 'x' }, { type: 'text', text: 'Done.' }]),
    use('t1', 'Bash', { command: 'npm test' }),
    result('t1', 'Exit code 1\nError: boom', true),
    use('t2', 'Bash', { command: 'rm x' }),
    result('t2', 'This command requires approval', true),
    use('t3', 'Edit', { file_path: '/work/app/a.ts', old_string: 'const a = 1', new_string: 'const a = 2' }),
    'not json\n',
  ].join(''))
  const [unit, ...rest] = await source.list(0)
  assert.equal(rest.length, 0)
  const first = await source.read(unit, null)
  assert.deepEqual(first.turns.map(t => [t.role, t.text]), [
    ['user', 'always use tabs'],
    ['user', 'also use pnpm'],
    ['agent', 'Done.'],
    ['tool', 'Bash: npm test -> FAILED: Exit code 1 / Error: boom'],
    ['tool', 'Bash: rm x'],
  ])
  assert.deepEqual(first.turns.slice(3).map(t => t.failed), [true, false])

  // The result arrives after the cursor passed its call.
  appendFileSync(file, result('t3', 'ok') + '{"type":"user"')
  const next = await source.read(unit, first.cursor)
  assert.equal(next.turns.length, 1)
  assert.equal(next.turns[0].text, 'Edit /work/app/a.ts: "const a = 1" -> "const a = 2"')
  assert.deepEqual(next.turns[0].paths, ['/work/app/a.ts'])
  assert.deepEqual((await source.read(unit, next.cursor)).turns, [])
})

test('missing folder lists nothing', async () => {
  process.env.CLAUDE_CONFIG_DIR = join(dir, 'none')
  assert.deepEqual(await source.list(0), [])
  process.env.CLAUDE_CONFIG_DIR = dir
})

test('a secret cut by a length limit leaves nothing behind', async () => {
  const key = 'ghp_' + 'a1B2'.repeat(9)
  const at = (n: number) => 'x'.repeat(n - 11) + ' ' + key + ' end'
  writeFileSync(file, entry('user', at(8000)) + entry('assistant', [{ type: 'text', text: at(4000) }]) +
    use('k1', 'Bash', { command: at(280) }) + result('k1', 'ok') + use('k2', 'Write', { file_path: '/w/a', content: at(150) }) + result('k2', 'ok') +
    use('k3', 'Edit', { file_path: '/w/a', old_string: `t ${key}`, new_string: `t ${key.slice(0, -4)}Zz99` }) + result('k3', 'ok') +
    use('k4', 'Bash', { command: 'go' }) + result('k4', `Exit code 1\nerror ${at(299)}`, true))
  const { turns } = await source.read((await source.list(0))[0]!, null)
  assert.equal(turns.length, 6)
  for (const t of turns) assert.doesNotMatch(t.text, /ghp_|a1B2/)
})
