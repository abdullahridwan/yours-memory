import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, beforeEach, test } from 'node:test'
import { drawOptions } from '../src/ask.ts'
import { checkerName, createChecker, detectMode } from '../src/checker.ts'
import { choose, chooseFromFlags, findModels, price } from '../src/choose.ts'
import { checksOffPath, choicePath, keyPath } from '../src/config.ts'
import { LOCAL_MODEL, effortsOf, keyWorks, localModels, openRouterModels, parseChoice, pullLocal, readChoice, readKey, saveChoice, saveKey } from '../src/engines.ts'
import type { Engine, Model } from '../src/engines.ts'
import { batches, emptyScore, grade, overall } from '../scripts/accuracy.ts'
import type { Case } from '../scripts/accuracy.ts'
import type { CheckInput } from '../src/types.ts'

const input: CheckInput = {
  statements: [{ id: 'S0', text: 'Never use purple' }, { id: 'S1', text: 'why is it slow, use what?' }],
  pairs: [{ id: 'P0', older: 'Use purple accents', newer: 'Never use purple' }], context: null,
}
const answer = JSON.stringify({ items: { S0: { kind: 'rule', text: 'Never use purple.' }, S1: { kind: 'none', text: '' } }, supersedes: { P0: 'true' } })
const expected = { items: { S0: { kind: 'rule', text: 'Never use purple.' }, S1: null }, supersedes: { P0: true } }
const qwen: Engine = { who: 'openrouter', model: 'qwen/qwen4-35b-a3b', effort: 'none' }

const priced = (id: string, created: number, more = {}) => ({ id, name: id, created, pricing: { prompt: '0.00000002', completion: '0.00000015' }, architecture: { output_modalities: ['text'] }, ...more })
const MODELS = [
  priced('old/model', 1),
  priced('qwen/qwen4-35b-a3b', 5, { reasoning: { mandatory: false, supported_efforts: ['high', 'low', 'none'] } }),
  priced('qwen/qwen4-35b-a3b:batch', 5), priced('~qwen/latest', 6),
  priced('art/pictures', 7, { architecture: { output_modalities: ['image'] } }),
  priced('openrouter/auto', 8, { pricing: { prompt: '-1', completion: '-1' } }),
]

const root = mkdtempSync(join(tmpdir(), 'yours engines '))
const saved = { ...process.env }
let status = 200
let reply: any
let asked: { url: string; auth?: string; body: any } | undefined
let tags: any[] = []
const server = createServer((req, res) => {
  let body = ''
  req.on('data', d => { body += d }).on('end', () => {
    const send = (code: number, v: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(typeof v === 'string' ? v : JSON.stringify(v)) }
    if (req.url === '/key') return send(req.headers.authorization === 'Bearer good-key' ? 200 : 401, {})
    if (req.url === '/models') return send(200, { data: MODELS })
    if (req.url === '/api/tags') return send(200, { models: tags })
    if (req.url === '/api/show') return send(200, { capabilities: ['completion', 'thinking'] })
    if (req.url === '/api/pull') return send(200, reply)
    asked = { url: req.url!, auth: req.headers.authorization, body: JSON.parse(body) }
    send(status, reply)
  })
})

before(async () => {
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  process.env.YOURS_HOME = join(root, 'data')
  process.env.YOURS_USER_HOME = root
  mkdirSync(join(root, 'data'))
})
beforeEach(() => {
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  process.env.YOURS_TEST_OPENROUTER = url
  process.env.YOURS_TEST_OLLAMA = url
  for (const name of ['OPENROUTER_API_KEY', 'ANTHROPIC_API_KEY', 'YOURS_CHECKER']) delete process.env[name]
  for (const path of [choicePath(), keyPath(), checksOffPath()]) rmSync(path, { force: true })
  status = 200
  asked = undefined
  tags = []
  reply = { choices: [{ finish_reason: 'stop', message: { content: answer } }], usage: { cost: 0.0001 } }
})
after(() => {
  process.env = saved
  server.close()
  server.closeAllConnections()
  rmSync(root, { recursive: true, force: true })
})

test('OpenRouter: asks for private companies and reads the answer', async () => {
  let cost: number | null = 0
  const checker = createChecker('openrouter', { engine: qwen, key: 'good-key', onUsage: u => { cost = u.cost } })
  assert.deepEqual(await checker.check(input), expected)
  assert.equal(asked!.url, '/chat/completions')
  assert.equal(asked!.auth, 'Bearer good-key')
  assert.deepEqual(asked!.body.provider, { zdr: true, data_collection: 'deny' })
  assert.deepEqual(asked!.body.reasoning, { effort: 'none' })
  assert.equal(asked!.body.model, qwen.model)
  assert.equal(cost, 0.0001)
  // Some models add a fence, whatever the schema says.
  reply.choices[0].message.content = '```json\n' + answer + '\n```'
  assert.deepEqual(await checker.check(input), expected)
})

test('OpenRouter: errors say what to do and never repeat text or the key', async () => {
  const check = () => createChecker('openrouter', { engine: qwen, key: 'good-key' }).check(input)
  const error = (more = {}) => ({ error: { message: 'purple good-key', ...more } })
  for (const [code, body, message] of [
    [401, error(), /did not accept your key/], [402, error(), /out of credit/], [429, error(), /limit/], [404, error(), /without keeping your text/],
    [403, error(), /did not allow/], [500, error(), /error 500/], [200, error(), /OpenRouter error$/],
    // These belong to the text, so they must not hold up the rest.
    [403, error({ metadata: { reasons: ['violence'] } }), /^checker output/],
    [200, { choices: [{ finish_reason: 'length', message: { content: '' } }] }, /^checker output/],
  ] as const) {
    status = code
    reply = body
    await assert.rejects(check(), (e: Error) => message.test(e.message) && !/purple|good-key/.test(e.message), String(message))
  }
  await assert.rejects(createChecker('openrouter', { engine: qwen }).check(input), /key is missing/)
})

test('Local: asks for enough room, and never uses a cloud model', async () => {
  reply = { done_reason: 'stop', message: { content: answer } }
  const local: Engine = { who: 'local', model: LOCAL_MODEL, effort: 'none' }
  assert.deepEqual(await createChecker('local', { engine: local }).check(input), expected)
  assert.equal(asked!.url, '/api/chat')
  assert.equal(asked!.body.think, false)
  assert.equal(asked!.body.stream, false)
  assert.equal(asked!.body.options.num_ctx, 8192)
  const long = { ...input, statements: Array.from({ length: 30 }, (_, i) => ({ id: `S${i}`, text: 'word '.repeat(200) })) }
  await createChecker('local', { engine: local }).check(long)
  assert.equal(asked!.body.options.num_ctx, 32_768)
  asked = undefined
  await assert.rejects(createChecker('local', { engine: { ...local, model: 'big:cloud' } }).check(input), /does not run on this computer/)
  assert.equal(asked, undefined)
  status = 404
  await assert.rejects(createChecker('local', { engine: local }).check(input), /does not have/)
  process.env.YOURS_TEST_OLLAMA = 'http://127.0.0.1:1'
  await assert.rejects(createChecker('local', { engine: local }).check(input), /Ollama is not running/)
  assert.equal(await localModels(), null)
})

test('the saved choice decides who checks, and is private', async () => {
  saveChoice(qwen)
  saveKey('good-key')
  assert.deepEqual(readChoice(), qwen)
  assert.equal(readKey(), 'good-key')
  if (process.platform !== 'win32') for (const path of [choicePath(), keyPath()]) assert.equal(statSync(path).mode & 0o777, 0o600)
  process.env.ANTHROPIC_API_KEY = 'other'
  assert.equal(detectMode(), 'openrouter')
  assert.equal(checkerName('openrouter'), 'qwen/qwen4-35b-a3b through OpenRouter')
  assert.deepEqual(await createChecker().check(input), expected)
  writeFileSync(checksOffPath(), '')
  assert.equal(detectMode(), 'off')
  rmSync(checksOffPath())
  saveChoice({ who: 'claude' })
  assert.equal(detectMode(), 'api-key')
  writeFileSync(choicePath(), '{broken')
  assert.equal(readChoice(), null)
  for (const bad of [null, [], { who: 'us' }, { who: 'local' }, { who: 'local', model: ' ' }]) assert.equal(parseChoice(bad), null)
})

test('the list of models leaves out what cannot be used', async () => {
  const models = await openRouterModels()
  assert.deepEqual(models.map(m => m.id), ['qwen/qwen4-35b-a3b', 'old/model'])
  assert.deepEqual(effortsOf(models[0]!), ['none', 'low', 'high'])
  assert.deepEqual(effortsOf({ ...models[0]!, mustThink: true }), ['low', 'high'])
  assert.deepEqual(effortsOf(models[1]!), [])
  assert.equal(price(models[0]!), '$0.02 in, $0.15 out per million tokens')
  assert.deepEqual(findModels(models, 'QWEN 35b').map(m => m.id), ['qwen/qwen4-35b-a3b'])
  assert.equal(await keyWorks('good-key'), true)
  assert.equal(await keyWorks('bad'), false)
  tags = [{ name: 'a:latest', size: 5e9 }, { name: 'b:cloud', size: 1 }, { name: 'c', remote_host: 'https://ollama.com' }]
  assert.deepEqual(await localModels(), [{ id: 'a:latest', size: 5e9 }])
})

test('downloading a local model reports progress and failure', async () => {
  const seen: number[] = []
  reply = [{ status: 'pulling', total: 2e9, completed: 1e9 }, { status: 'pulling', total: 500, completed: 500 }, { status: 'success' }].map(v => JSON.stringify(v)).join('\n')
  await pullLocal('m', done => seen.push(done))
  assert.deepEqual(seen, [1e9])
  reply = JSON.stringify({ error: 'no such model' })
  await assert.rejects(pullLocal('m', () => {}), /no such model/)
  reply = JSON.stringify({ status: 'pulling' })
  await assert.rejects(pullLocal('m', () => {}), /stopped early/)
})

test('choosing with flags', async () => {
  await assert.rejects(chooseFromFlags({ checker: 'openrouter' }, true), /OPENROUTER_API_KEY/)
  process.env.OPENROUTER_API_KEY = 'good-key'
  assert.deepEqual(await chooseFromFlags({ checker: 'openrouter' }, true), { choice: qwen, key: 'good-key' })
  assert.deepEqual((await chooseFromFlags({ checker: 'openrouter', model: 'old/model' }, true)).choice, { who: 'openrouter', model: 'old/model', effort: null })
  await assert.rejects(chooseFromFlags({ checker: 'openrouter', model: 'none/such' }, true), /no model called/)
  await assert.rejects(chooseFromFlags({ checker: 'openrouter', effort: 'max' }, true), /can be: none, low, high/)
  await assert.rejects(chooseFromFlags({ checker: 'magic' }, true), /openrouter, local, claude/)
  await assert.rejects(chooseFromFlags({ checker: 'claude' }, false), /not found/)
  await assert.rejects(chooseFromFlags({ checker: 'local', model: 'x:cloud' }, true), /does not run/)
  assert.deepEqual(await chooseFromFlags({ checker: 'local' }, true), { choice: { who: 'local', model: LOCAL_MODEL, effort: 'none' }, pull: true })
  tags = [{ name: LOCAL_MODEL, size: 1 }]
  assert.deepEqual(await chooseFromFlags({ checker: 'local' }, true), { choice: { who: 'local', model: LOCAL_MODEL, effort: 'none' } })
})

test('the list fits the window', () => {
  const lines = drawOptions([{ label: 'a'.repeat(60), note: 'n'.repeat(60), value: 1 }, { label: 'b', value: 2 }], 0, 50)
  assert.ok(lines.every(l => l.length < 50), lines.join('\n'))
  assert.match(lines[0]!, /› a/)
})

/** Presses each key once the question before it is on the screen. */
async function press<T>(run: () => Promise<T>, steps: [RegExp, ...string[]][]): Promise<{ result: T; screen: string }> {
  const { stdin, stdout } = process
  const raw = stdin.setRawMode, write = stdout.write, log = console.log
  let screen = '', fresh = '', left = [...steps]
  const poke = () => {
    const step = left[0]
    if (!step?.[0].test(fresh)) return
    left.shift()
    fresh = ''
    setImmediate(() => { for (const k of step.slice(1) as string[]) stdin.emit('keypress', k.length === 1 ? k : undefined, k.length === 1 ? { sequence: k } : { name: k }) })
  }
  const add = (s: string) => { screen += s; fresh += s; poke() }
  stdin.setRawMode = (() => stdin) as typeof stdin.setRawMode
  // The test runner reports through the same stream, in bytes: those must get through or a failure would go unseen.
  stdout.write = ((s: string | Uint8Array, ...rest: []) => {
    if (typeof s !== 'string') return write.call(stdout, s, ...rest)
    add(s)
    return true
  }) as typeof stdout.write
  console.log = (s = '') => add(`${s}\n`)
  try {
    const result = await run()
    assert.equal(left.length, 0, `never asked: ${left[0]?.[0]}`)
    return { result, screen }
  } finally {
    stdin.setRawMode = raw
    stdout.write = write
    console.log = log
    stdin.pause()
  }
}
// The last thing each list draws is its last option, so wait for that.
const FIRST = /Choose my own.*\n$/s

test('the picker: ours is not open yet, then OpenRouter with a key, model and effort', { timeout: 10_000 }, async () => {
  const { result, screen } = await press(() => choose(false), [
    [FIRST, 'up', 'return'], [/not open yet.*Choose my own.*\n$/s, 'return'],
    [/This computer.*\n$/s, 'return'],
    [/OpenRouter key: $/, ...'bad', 'return'], [/did not accept.*OpenRouter key: $/s, ...'good-key', 'return'],
    [/Search all 2.*\n$/s, 'return'], [/high.*\n$/s, 'down', 'return'],
  ])
  assert.deepEqual(result, { choice: { ...qwen, effort: 'low' }, key: 'good-key' })
  assert.doesNotMatch(screen, /good-key/)
  assert.equal(existsSync(choicePath()), false)
})

test('the picker: this computer, and leaving', { timeout: 10_000 }, async () => {
  const local = await press(() => choose(true), [[FIRST, 'return'], [/Claude account.*\n$/s, 'up', 'return'], [/to download.*\n$/s, 'return'], [/Yes.*\n$/s, 'return']])
  assert.deepEqual(local.result, { choice: { who: 'local', model: LOCAL_MODEL, effort: 'none' }, pull: true })
  const claude = await press(() => choose(true), [[FIRST, 'return'], [/Claude account.*\n$/s, 'return']])
  assert.deepEqual(claude.result, { choice: { who: 'claude' } })
  assert.equal((await press(() => choose(true), [[FIRST, 'escape']])).result, null)
})

test('accuracy: a missing answer is a wrong one, and every kind counts the same', () => {
  const cases: Case[] = [
    { id: '1', type: 'message', text: 'a', answer: 'rule', reviewed: true }, { id: '2', type: 'message', text: 'b', answer: 'none', reviewed: true },
    { id: '3', type: 'pair', older: 'a', newer: 'b', answer: 'replaces', reviewed: true }, { id: '4', type: 'pair', older: 'a', newer: 'b', answer: 'same', reviewed: true },
  ]
  const [batch] = batches(cases)
  assert.deepEqual(batch!.input.statements.map(s => s.id), ['s0', 's1'])
  const right = emptyScore()
  grade(right, batch!.cases, { items: { s0: { kind: 'decision', text: 'a' }, s1: null }, supersedes: { p0: true, p1: false } })
  assert.equal(overall(right), 1)
  const failed = emptyScore()
  grade(failed, batch!.cases, null)
  assert.equal(overall(failed), 0)
  assert.equal(failed.unanswered, 4)
  assert.equal(batches(Array.from({ length: 20 }, (_, i) => ({ ...cases[0]!, id: String(i) }))).length, 3)
})
