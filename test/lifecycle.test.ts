import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { VERSION, daemonInfoPath, logPath, tokenPath } from '../src/config.ts'
import { api, daemonInfo, ensureDaemon, pidAlive, pingDaemon, readToken, startStampPath, stopDaemon } from '../src/lifecycle.ts'

const src = (name: string) => fileURLToPath(new URL(`../src/${name}`, import.meta.url))
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
let home = ''
let children: ChildProcess[] = []
const saved = { ...process.env }

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'yours life '))
  Object.assign(process.env, {
    YOURS_HOME: join(home, 'data'), YOURS_USER_HOME: home, CLAUDE_CONFIG_DIR: join(home, 'claude'),
    CODEX_HOME: join(home, 'codex'), HERMES_HOME: join(home, 'hermes'), YOURS_CHECKER: 'off',
    YOURS_PORT: String(20000 + Math.floor(Math.random() * 30000)),
    // If this run is killed, afterEach never happens. A daemon left behind then stops by itself.
    YOURS_IDLE_MS: '20000',
  })
  delete process.env.ANTHROPIC_API_KEY
  readToken()
})

afterEach(async () => {
  const info = daemonInfo()
  if (info && info.pid !== process.pid) try { process.kill(info.pid, 'SIGKILL') } catch {}
  for (const c of children) c.kill('SIGKILL')
  children = []
  await sleep(100)
  rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  // config.ts holds the original process.env object, so restore it key by key.
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
  Object.assign(process.env, saved)
})

function run(args: string[]) {
  const log = openSync(logPath(), 'a')
  const child = spawn(process.execPath, ['--experimental-strip-types', ...args], { stdio: ['ignore', log, log], env: process.env })
  closeSync(log)
  children.push(child)
  return child
}
const daemon = () => run([src('daemon.ts')])
const exited = (c: ChildProcess) => new Promise<number | null>((r) => c.exitCode !== null ? r(c.exitCode) : c.once('exit', r))
const logText = () => existsSync(logPath()) ? readFileSync(logPath(), 'utf8') : ''

async function until<T>(fn: () => T | Promise<T>, ms = 8000): Promise<NonNullable<T>> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) {
    const v = await fn()
    if (v) return v
  }
  throw new Error(`timed out; log: ${logText()}`)
}
const running = () => until(() => pingDaemon(500))

test('token is private, stable, and the same for processes that create it together', async () => {
  const first = readToken()
  assert.match(first, /^[0-9a-f]{64}$/)
  assert.equal(readToken(), first)
  if (process.platform !== 'win32') assert.equal(statSync(tokenPath()).mode & 0o777, 0o600)
  rmSync(tokenPath())
  const code = `import(${JSON.stringify(pathToFileURL(src('lifecycle.ts')).href)}).then(m => require('node:fs').appendFileSync(process.argv[1], m.readToken() + '\\n'))`
  const out = join(home, 'tokens')
  await Promise.all([0, 1, 2, 3, 4].map(() => exited(run(['-e', code, out]))))
  const lines = readFileSync(out, 'utf8').trim().split('\n')
  assert.equal(lines.length, 5)
  assert.equal(new Set(lines).size, 1)
  writeFileSync(tokenPath(), '')
  assert.match(readToken(), /^[0-9a-f]{64}$/)
})

test('daemonInfo ignores junk, dead pids and old files', () => {
  const write = (v: string) => writeFileSync(daemonInfoPath(), v)
  write('{broken')
  assert.equal(daemonInfo(), null)
  write(JSON.stringify({ pid: 999999, port: 5000, version: VERSION }))
  assert.equal(daemonInfo(), null)
  write(JSON.stringify({ pid: process.pid, port: 5000, version: VERSION }))
  assert.equal(daemonInfo()?.port, 5000)
  const old = new Date(Date.now() - 3_600_000)
  utimesSync(daemonInfoPath(), old, old)
  assert.equal(daemonInfo(), null)
})

test('ensureDaemon tries once per 10 s and backs off', () => {
  writeFileSync(startStampPath(), JSON.stringify({ at: Date.now() - 15_000, tries: 4 }))
  ensureDaemon()
  assert.equal(JSON.parse(readFileSync(startStampPath(), 'utf8')).tries, 4)
  writeFileSync(startStampPath(), JSON.stringify({ at: Date.now() - 3000, tries: 1 }))
  ensureDaemon()
  assert.equal(JSON.parse(readFileSync(startStampPath(), 'utf8')).tries, 1)
  assert.equal(existsSync(logPath()), false)
})

test('daemons started at the same instant leave exactly one, with private files', async () => {
  const all = [daemon(), daemon(), daemon(), daemon(), daemon()]
  const status = await running()
  await until(() => all.filter((c) => c.exitCode !== null).length === 4)
  assert.deepEqual(all.filter((c) => c.exitCode !== null).map((c) => c.exitCode), [0, 0, 0, 0])
  assert.equal(status.pid, all.find((c) => c.exitCode === null)!.pid)
  assert.equal(logText().match(/started/g)?.length, 1)
  if (process.platform !== 'win32') {
    assert.equal(statSync(process.env.YOURS_HOME!).mode & 0o777, 0o700)
    for (const f of ['daemon.json', 'token', 'yours.db', 'daemon.lock']) {
      assert.equal(statSync(join(process.env.YOURS_HOME!, f)).mode & 0o077, 0, f)
    }
  }
  assert.equal(await stopDaemon(), true)
  assert.equal(existsSync(daemonInfoPath()), false)
  assert.equal(existsSync(tokenPath()), true)
})

test('the daemon outlives the short process that started it', async () => {
  const code = `import(${JSON.stringify(pathToFileURL(src('lifecycle.ts')).href)}).then(m => { m.ensureDaemon(); process.exit(0) })`
  await Promise.all([0, 1, 2, 3].map(() => exited(run(['-e', code]))))
  const status = await running()
  await sleep(500)
  assert.equal(pidAlive(status.pid), true)
  assert.equal(logText().match(/started/g)?.length, 1)
  assert.equal(await stopDaemon(), true)
  assert.equal(pidAlive(status.pid), false)
})

test('recovers after a crash, and after a reboot reused the pid', async () => {
  const first = daemon()
  await running()
  first.kill('SIGKILL')
  await exited(first)
  assert.equal(daemonInfo(), null)
  daemon()
  const second = await running()
  assert.notEqual(second.pid, first.pid)
  await stopDaemon()

  // This test process stands in for the unrelated program that now has the old pid.
  writeFileSync(daemonInfoPath(), JSON.stringify({ pid: process.pid, port: 1, version: VERSION }))
  const old = new Date(Date.now() - 3_600_000)
  utimesSync(daemonInfoPath(), old, old)
  writeFileSync(join(process.env.YOURS_HOME!, 'daemon.lock'), 'damaged, not a database, left by a crash')
  ensureDaemon()
  assert.notEqual((await running()).pid, process.pid)
})

test('moves on when the port is taken', async () => {
  const port = Number(process.env.YOURS_PORT)
  const other = createServer().listen(port, '127.0.0.1')
  try {
    daemon()
    const status = await running()
    assert.ok(status.port > port && status.port < port + 10)
  } finally { other.close() }
})

/** Holds the lock and answers like an earlier release would. */
const fake = (version: string, stops: boolean) => `
const fs = require('node:fs'), { join } = require('node:path')
const dir = process.env.YOURS_HOME
const lock = new (require('node:sqlite').DatabaseSync)(join(dir, 'daemon.lock'))
lock.exec('BEGIN EXCLUSIVE')
const server = require('node:http').createServer((req, res) => {
  res.end(JSON.stringify({ app: 'yours', version: '${version}', pid: process.pid, ok: true }))
  if (${stops} && req.url === '/api/stop') setTimeout(() => process.exit(0), 50)
}).listen(0, '127.0.0.1', () => fs.writeFileSync(join(dir, 'daemon.json'),
  JSON.stringify({ pid: process.pid, port: server.address().port, version: '${version}' })))
`

for (const stops of [true, false]) {
  test(`replaces an older daemon that ${stops ? 'stops when asked' : 'ignores the request'}`, async () => {
    const old = run(['-e', fake('0.0.1', stops)])
    await until(daemonInfo)
    ensureDaemon()
    await exited(old)
    const status = await until(async () => {
      const s = await pingDaemon(500)
      return s && s.version === VERSION ? s : null
    })
    assert.notEqual(status.pid, old.pid)
  })
}

test('stops when its data folder is deleted', { skip: process.platform === 'win32' }, async () => {
  const child = daemon()
  await running()
  rmSync(process.env.YOURS_HOME!, { recursive: true })
  assert.equal(await exited(child), 0)
  assert.equal(existsSync(process.env.YOURS_HOME!), false)
})

test('leaves a newer daemon alone', async () => {
  const newer = run(['-e', fake('99.0.0', true)])
  await until(daemonInfo)
  ensureDaemon()
  assert.equal(await exited(daemon()), 0)
  assert.equal(newer.exitCode, null)
})

test('keeps running while the database is locked, and stops itself when idle', async () => {
  process.env.YOURS_IDLE_MS = '4000'
  const child = daemon()
  await running()
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(join(process.env.YOURS_HOME!, 'yours.db'))
  db.exec('BEGIN IMMEDIATE')
  await sleep(2500)
  db.exec('COMMIT')
  db.close()
  assert.equal(child.exitCode, null)
  assert.ok(await api('GET', '/api/status'))
  assert.equal(await exited(child), 0)
  assert.equal(existsSync(daemonInfoPath()), false)
})
