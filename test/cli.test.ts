import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { isTemporary, nodeSupported, openCommand, sends } from '../src/cli.ts'
import { short, wrap } from '../src/print.ts'

const temp = mkdtempSync(join(tmpdir(), 'yours cli '))
after(() => rmSync(temp, { recursive: true, force: true, maxRetries: 5 }))

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
const env = {
  ...process.env,
  YOURS_HOME: join(temp, 'data'), YOURS_USER_HOME: temp, YOURS_CHECKER: 'off',
  CLAUDE_CONFIG_DIR: join(temp, '.claude'), CODEX_HOME: join(temp, '.codex'), HERMES_HOME: join(temp, '.hermes'),
}
const runWith = (more: NodeJS.ProcessEnv, ...args: string[]) => spawnSync(process.execPath, [cli, ...args], { env: { ...env, ...more }, input: '', encoding: 'utf8' })
const run = (...args: string[]) => runWith({}, ...args)

test('help works and unknown commands fail', () => {
  const help = run('help')
  assert.equal(help.status, 0, help.stderr)
  assert.match(help.stdout, /chat history/)
  assert.doesNotMatch(help.stdout, /\x1b\[/)
  assert.equal(run('frobnicate').status, 1)
  assert.equal(run('init', '--frobnicate').status, 1)
})

test('init without a terminal explains and changes nothing', () => {
  mkdirSync(join(temp, '.claude'))
  // The key is never used: with no one to answer, setup stops before anything is sent.
  const init = runWith({ YOURS_CHECKER: '', ANTHROPIC_API_KEY: 'test', ANTHROPIC_BASE_URL: '' }, 'init')
  assert.equal(init.status, 1, init.stderr)
  for (const part of [/Claude Code/, /last 14 days/, /Anthropic/, /--checker claude, codex, openrouter or local/, /--yes/]) assert.match(init.stdout, part)
  assert.equal(existsSync(join(temp, 'data')), false)
  assert.deepEqual(readdirSync(join(temp, '.claude')), [])
  assert.equal(init.stderr, '')
  assert.doesNotMatch(init.stdout, /\x1b\[/)
  assert.match(run('init').stdout, /Sends +nothing\n/)
  assert.match(run('init', '--model', 'x').stderr, /need --checker/)
  assert.match(run('init', '--checker', 'claude', '--local-only').stderr, /cannot go with/)
})

test('setup says truthfully what is sent', () => {
  assert.match(sends('claude-cli', false, ''), /to Claude \(Anthropic\) through your own account/)
  assert.match(sends('api-key', false, ''), /to Claude \(Anthropic\),.*Billed to your ANTHROPIC_API_KEY/)
  assert.match(sends('api-key', false, 'https://api.anthropic.com'), /to Claude \(Anthropic\),/)
  assert.match(sends('api-key', false, 'https://proxy.test'), /to https:\/\/proxy\.test/)
  assert.equal(sends('off', true, ''), 'nothing')
  assert.match(sends('local', false, ''), /^nothing\./)
  assert.match(sends('openrouter', false, '', 'qwen/x'), /to qwen\/x through OpenRouter/)
  assert.match(sends('codex', false, '', 'gpt-x'), /to gpt-x \(OpenAI\) through your own Codex account/)
  // Off only because Claude Code is missing: it starts once that is installed.
  assert.match(sends('off', false, ''), /nothing yet.*Anthropic/)
})

test('long text wraps under itself, and only in a terminal', () => {
  const text = 'one two three four five six seven eight nine ten'
  assert.equal(wrap(text, 4, Infinity), text)
  const lines = wrap(text, 4, 30).split('\n')
  assert.ok(lines.length > 1 && lines.every(l => l.length <= 30))
  assert.ok(lines.slice(1).every(l => l.startsWith('    ')))
  assert.equal(short('/home/me/.yours', '/home/me'), process.platform === 'win32' ? '/home/me/.yours' : '~/.yours')
})

test('status before setup creates nothing', () => {
  const status = run('status')
  assert.equal(status.status, 0, status.stderr)
  assert.match(status.stdout, /not set up/)
  assert.equal(existsSync(join(temp, 'data')), false)
})

test('purge deletes our files and nothing else', () => {
  const data = join(temp, 'data')
  mkdirSync(join(data, 'models', 'all-MiniLM-L6-v2'), { recursive: true })
  mkdirSync(join(data, 'backups'))
  writeFileSync(join(data, 'daemon.log'), '')
  assert.match(run('uninstall', '--purge').stdout, /No Yours Memory data was found/)
  for (const f of ['yours.db', 'yours.db-wal', 'token', 'mine.txt']) writeFileSync(join(data, f), '')
  assert.equal(run('uninstall', '--purge').status, 0)
  assert.deepEqual(readdirSync(data), ['mine.txt'])
  rmSync(join(data, 'mine.txt'))
  writeFileSync(join(data, 'yours.db'), '')
  assert.equal(run('uninstall', '--purge').status, 0)
  assert.equal(existsSync(data), false)
})

test('a hook for an unknown tool stays silent', () => {
  const hook = run('hook', 'nope', 'session')
  assert.equal(hook.status, 0)
  assert.equal(hook.stdout, '')
})

test('a copy that will be cleared later is spotted', () => {
  for (const p of ['/Users/a/.npm/_npx/3f/node_modules/yours-memory/dist/cli.js', 'C:\\npm-cache\\_npx\\3f\\node_modules\\yours-memory\\dist\\cli.js',
    '/Users/a/Library/Caches/pnpm/dlx-12/node_modules/yours-memory/dist/cli.js', '/tmp/bunx-501-yours-memory/node_modules/yours-memory/dist/cli.js']) assert.ok(isTemporary(p), p)
  for (const p of ['/usr/local/lib/node_modules/yours-memory/dist/cli.js', '/Users/a/code/yours-memory/dist/cli.js']) assert.ok(!isTemporary(p), p)
})

test('node version check', () => {
  assert.equal(nodeSupported('22.12.0'), false)
  assert.equal(nodeSupported('22.13.0'), true)
  assert.equal(nodeSupported('23.3.0'), false)
  assert.equal(nodeSupported('24.0.0'), true)
})

test('the address reaches the browser as one argument on every system', () => {
  const url = 'http://127.0.0.1:4242/?t=a&b=1'
  for (const platform of ['darwin', 'linux', 'win32'] as const) {
    const [file, args] = openCommand(url, platform)
    assert.notEqual(file, 'cmd')
    assert.equal(args.at(-1), url)
  }
})
