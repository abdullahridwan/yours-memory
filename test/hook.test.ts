import assert from 'node:assert/strict'
import cp from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, beforeEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { dbPath, INTERNAL_ENV, VERSION } from '../src/config.ts'
import { openDb } from '../src/db.ts'
import { setupPath } from '../src/lifecycle.ts'

// No test may start a real daemon, here or in a spawned hook.
const realSpawn = cp.spawn
const NO_DAEMON = "data:text/javascript,import cp from 'node:child_process';import{syncBuiltinESMExports as s}from 'node:module';cp.spawn=()=>({on(){},unref(){}});s()"
let spawned = 0
cp.spawn = (() => { spawned++; return { on() {}, unref() {} } }) as unknown as typeof cp.spawn
syncBuiltinESMExports()
const { runHook } = await import('../src/hook.ts')

const HOOK = fileURLToPath(new URL('../src/hook.ts', import.meta.url))
const root = mkdtempSync(join(tmpdir(), 'yours hook '))
let n = 0
let server: Server | undefined
delete process.env[INTERNAL_ENV]

beforeEach(() => {
  process.env.YOURS_HOME = join(root, `d${++n}`)
  process.env.YOURS_USER_HOME = join(root, 'home')
  server?.closeAllConnections()
  server?.close()
  server = undefined
})
after(() => {
  server?.closeAllConnections()
  server?.close()
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

function seed(text = 'Use metric units'): void {
  const db = openDb(dbPath())
  db.prepare(`INSERT INTO items(origin_key, kind, text, quote, scope, checked, created_at, updated_at)
    VALUES('k', 'rule', ?, ?, 'everywhere', 1, 1, 1)`).run(text, text)
  db.close()
  writeFileSync(setupPath(), '{}')
}

/** reply undefined: accept the request and never answer. */
async function daemon(reply?: object, status = 200): Promise<any[]> {
  const seen: any[] = []
  server = createServer((req, res) => {
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => {
      seen.push(JSON.parse(body || 'null'))
      if (reply) res.writeHead(status).end(JSON.stringify(reply))
    })
  })
  await new Promise<void>(done => server!.listen(0, '127.0.0.1', done))
  mkdirSync(process.env.YOURS_HOME!, { recursive: true })
  writeFileSync(join(process.env.YOURS_HOME!, 'daemon.json'),
    JSON.stringify({ pid: process.pid, port: (server!.address() as AddressInfo).port, version: VERSION }))
  return seen
}

const input = (o: object = {}) => JSON.stringify({ session_id: 's1', cwd: resolve('/yours-test/a'), ...o })
const anti = (o: object = {}) => JSON.stringify({ conversationId: 'c1', workspacePaths: [resolve('/yours-test/a')], lastUserInput: 'hi', ...o })

function hook(args: string[], stdin: string | null, env: Record<string, string> = {}) {
  return new Promise<{ out: string; err: string; code: number | null; ms: number }>(done => {
    const start = performance.now()
    const child = realSpawn(process.execPath, ['--import', NO_DAEMON, HOOK, ...args], { env: { ...process.env, ...env } })
    let out = '', err = ''
    child.stdout!.on('data', c => { out += c })
    child.stderr!.on('data', c => { err += c })
    child.stdin!.on('error', () => {})
    child.on('close', code => done({ out, err, code, ms: performance.now() - start }))
    if (stdin !== null) child.stdin!.end(stdin)
  })
}

test('each agent gets its exact JSON from the daemon', async () => {
  const seen = await daemon({ text: 'T', itemIds: [1] })
  const nested = (hookEventName: string) => ({ hookSpecificOutput: { hookEventName, additionalContext: 'T' } })
  const steps = { injectSteps: [{ systemMessage: { systemMessage: 'T' } }] }
  for (const agent of ['claude', 'codex'] as const) {
    assert.deepEqual(JSON.parse(await runHook(agent, 'session', input())), nested('SessionStart'))
    assert.deepEqual(JSON.parse(await runHook(agent, 'prompt', input({ prompt: 'p' }))), nested('UserPromptSubmit'))
  }
  assert.deepEqual(JSON.parse(await runHook('antigravity', 'session', anti())), steps)
  assert.deepEqual(JSON.parse(await runHook('antigravity', 'prompt', anti({ invocationNum: 0 }))), steps)
  const hermes = input({ hook_event_name: 'pre_llm_call', tool_name: null, tool_input: null, extra: { user_message: 'm' } })
  assert.deepEqual(JSON.parse(await runHook('hermes', 'prompt', hermes)), { context: 'T' })
  assert.equal(seen.at(-1).prompt, 'm')
  assert.equal(seen[1].prompt, 'p')
  assert.equal(seen[4].sessionId, 'c1')
  assert.equal(seen[4].cwd, resolve('/yours-test/a'))
  const count = seen.length
  assert.equal(await runHook('antigravity', 'prompt', anti({ invocationNum: 1 })), '{}')
  assert.equal(await runHook('hermes', 'session', input()), '{}')
  assert.equal(seen.length, count)
  await runHook('claude', 'session', input({ source: 'compact' }))
  await runHook('codex', 'session', input({ source: 'startup' }))
  assert.equal(seen.at(-2).reset, true)
  assert.equal(seen.at(-1).reset, false)
})

test('vibe gets its own JSON, and nothing when there is nothing to say', async () => {
  await daemon({ text: 'T', itemIds: [1] })
  for (const moment of ['session', 'prompt'] as const) {
    const out = JSON.parse(await runHook('vibe', moment, input({ prompt: 'p', source: 'startup' })))
    assert.deepEqual(out.hook_specific_output, { additional_context: 'T' })
    assert.equal(typeof out.system_message, 'string')
  }
})

test('empty text is neutral', async () => {
  await daemon({ text: '', itemIds: [] })
  assert.equal(await runHook('claude', 'session', input()), '')
  assert.equal(await runHook('antigravity', 'session', anti()), '{}')
  assert.equal(await runHook('hermes', 'prompt', input()), '{}')
  assert.equal(await runHook('vibe', 'prompt', input({ prompt: 'p' })), '')
})

test('bad input and INTERNAL_ENV are neutral', async () => {
  seed()
  for (const bad of ['', 'not json', 'null', '[]', '{}', '"x"', '{"session_id":5}', 'x'.repeat(6_000_000)]) {
    assert.equal(await runHook('claude', 'session', bad), '')
    assert.equal(await runHook('hermes', 'prompt', bad), '{}')
  }
  assert.equal(await runHook('claude', 'other' as 'session', input()), '')
  process.env[INTERNAL_ENV] = '1'
  try {
    assert.equal(await runHook('claude', 'session', input()), '')
    assert.equal(await runHook('antigravity', 'session', anti()), '{}')
  } finally { delete process.env[INTERNAL_ENV] }
})

test('daemon down or failing falls back to the database', async () => {
  seed()
  assert.match(await runHook('claude', 'session', input()), /Use metric units/)
  await daemon({ error: 'broken' }, 500)
  assert.match(await runHook('codex', 'session', input()), /Use metric units/)
})

test('a session still open after uninstall gets nothing and starts nothing', async () => {
  seed()
  const before = spawned
  await runHook('claude', 'prompt', input())
  assert.equal(spawned, before + 1)
  rmSync(process.env.YOURS_HOME!, { recursive: true })
  assert.equal(await runHook('claude', 'prompt', input()), '')
  assert.equal(await runHook('hermes', 'prompt', input()), '{}')
  assert.equal(spawned, before + 1)
  assert.equal(existsSync(process.env.YOURS_HOME!), false)
})

// Loading any of these costs a third of a second when NODE_USE_SYSTEM_CA is set.
test('the bundle never loads an HTTP client', async () => {
  const { buildSync } = await import('esbuild')
  const { metafile, outputFiles } = buildSync({ entryPoints: [HOOK], bundle: true, format: 'esm', platform: 'node', write: false, metafile: true, outfile: 'hook.js' })
  const loaded = Object.values(metafile.outputs)[0].imports.map(i => i.path.replace('node:', ''))
  assert.ok(loaded.includes('net'))
  for (const name of ['http', 'https', 'http2', 'tls', 'undici']) assert.ok(!loaded.includes(name), name)
  assert.doesNotMatch(outputFiles[0].text, /\b(fetch|WebSocket|EventSource)\s*\(/)
  assert.ok(Object.keys(metafile.inputs).every(f => !f.includes('node_modules')))
})

test('missing database is neutral and not created', async () => {
  assert.equal(await runHook('claude', 'session', input()), '')
  assert.equal(await runHook('antigravity', 'session', anti()), '{}')
  assert.equal(existsSync(dbPath()), false)
})

test('process: flushes a large output, silent stderr, exit 0', async () => {
  await daemon({ text: 'z'.repeat(1_000_000), itemIds: [] })
  const r = await hook(['claude', 'session'], input())
  assert.equal(JSON.parse(r.out).hookSpecificOutput.additionalContext.length, 1_000_000)
  assert.deepEqual([r.code, r.err], [0, ''])
})

test('process: database fallback prints no sqlite warning', async () => {
  seed()
  const r = await hook(['hermes', 'prompt'], input())
  assert.match(JSON.parse(r.out).context, /Use metric units/)
  assert.deepEqual([r.code, r.err], [0, ''])
})

test('process: a daemon that never answers stays under 2.5 s', async t => {
  seed()
  await daemon()
  const r = await hook(['claude', 'session'], input())
  t.diagnostic(`hanging daemon: ${Math.round(r.ms)} ms`)
  assert.match(r.out, /Use metric units/)
  assert.equal(r.code, 0)
  assert.ok(r.ms < 2500, `${r.ms} ms`)
})

test('process: stdin that never ends, huge input and bad arguments', async () => {
  const open = await hook(['antigravity', 'session'], null)
  assert.deepEqual([open.out, open.code], ['{}', 0])
  assert.ok(open.ms < 2500, `${open.ms} ms`)
  const huge = await hook(['claude', 'prompt'], 'x'.repeat(8_000_000))
  assert.deepEqual([huge.out, huge.code], ['', 0])
  assert.ok(huge.ms < 2500, `${huge.ms} ms`)
  const none = await hook([], '')
  assert.deepEqual([none.out, none.code], ['', 0])
})
