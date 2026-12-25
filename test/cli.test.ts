import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { nodeSupported, openCommand } from '../src/cli.ts'

const temp = mkdtempSync(join(tmpdir(), 'yours cli '))
after(() => rmSync(temp, { recursive: true, force: true, maxRetries: 5 }))

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
const env = {
  ...process.env,
  YOURS_HOME: join(temp, 'data'), YOURS_USER_HOME: temp, YOURS_CHECKER: 'off',
  CLAUDE_CONFIG_DIR: join(temp, '.claude'), CODEX_HOME: join(temp, '.codex'), HERMES_HOME: join(temp, '.hermes'),
}
const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { env, input: '', encoding: 'utf8' })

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
  const init = run('init')
  assert.equal(init.status, 1, init.stderr)
  for (const part of [/Claude Code/, /last 14 days/, /Anthropic/, /init --local-only/, /--yes/]) assert.match(init.stdout, part)
  assert.equal(existsSync(join(temp, 'data')), false)
  assert.deepEqual(readdirSync(join(temp, '.claude')), [])
  assert.equal(init.stderr, '')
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
