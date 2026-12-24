import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { modelDir } from '../src/config.ts'
import { cosine, createEmbedder, createWorkerEmbedder, downloadModel, fromBlob, lexicalSimilarity, modelReady, toBlob } from '../src/embed.ts'

async function withHome(run: () => Promise<void> | void) {
  const home = mkdtempSync(join(tmpdir(), 'yours embed '))
  const before = process.env.YOURS_HOME
  process.env.YOURS_HOME = home
  try {
    await run()
  } finally {
    if (before === undefined) delete process.env.YOURS_HOME
    else process.env.YOURS_HOME = before
    rmSync(home, { recursive: true, force: true })
  }
}

test('cosine', () => {
  const a = Float32Array.of(1, 0), b = Float32Array.of(0, 2)
  assert.equal(cosine(a, a), 1)
  assert.equal(cosine(a, b), 0)
  assert.equal(cosine(a, new Float32Array(2)), 0)
})

test('blobs survive unaligned bytes and are copies', () => {
  const v = Float32Array.of(0.25, -1.5, 3)
  const shifted = new Uint8Array(13)
  shifted.set(toBlob(v), 1)
  const back = fromBlob(shifted.subarray(1))
  assert.deepEqual(back, v)
  shifted.fill(0)
  assert.deepEqual(back, v)
})

test('lexical similarity', () => {
  assert.equal(lexicalSimilarity('Deploy the app', 'deploying apps'), 1)
  assert.equal(lexicalSimilarity('always use it', 'always use it'), 0)
  assert.equal(lexicalSimilarity('use pnpm for packages', 'the sky is blue'), 0)
  const s = lexicalSimilarity('store data in SQLite', 'SQLite stores the settings')
  assert.ok(s > 0.3 && s < 1)
})

async function serve(body: string, run: (base: string) => Promise<void>) {
  const server = createServer((_req, res) => res.end(body))
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`)
  } finally {
    server.closeAllConnections()
    server.close()
  }
}

test('a wrong checksum is rejected and leaves no model behind', () => withHome(() => serve('not a model', async (base) => {
  assert.equal(createEmbedder().ready(), false)
  await assert.rejects(downloadModel(undefined, base), /Checksum mismatch/)
  assert.equal(modelReady(), false)
  assert.equal(createEmbedder().ready(), false)
  assert.deepEqual(readdirSync(modelDir()).sort(), ['tokenizer.json', 'tokenizer_config.json'])
})))

const real = process.env.YOURS_TEST_MODEL_HOME

test('real model ranks related sentences higher', { skip: !real }, async () => {
  const before = process.env.YOURS_HOME
  process.env.YOURS_HOME = real
  try {
    const embedder = createEmbedder()
    const texts = ['Use pnpm to install packages.', 'Install dependencies with pnpm.', 'The cat slept on the windowsill.']
    const [a, b, c] = await embedder.embed(texts)
    assert.equal(a!.length, 384)
    assert.ok(cosine(a!, b!) > cosine(a!, c!) + 0.3)
    assert.ok(cosine(a!, (await embedder.embed([texts[0]!]))[0]!) > 0.9999)
  } finally {
    if (before === undefined) delete process.env.YOURS_HOME
    else process.env.YOURS_HOME = before
  }
})

test('the worker embedder reports a missing model instead of hanging, and can be asked again', () => withHome(async () => {
  const embedder = createWorkerEmbedder(10)
  assert.equal(embedder.ready(), false)
  assert.deepEqual(await embedder.embed([]), [])
  const hold = setInterval(() => {}, 1000)
  try {
    for (let i = 0; i < 2; i++) {
      await assert.rejects(embedder.embed(['a']))
      await new Promise(r => setTimeout(r, 40))
    }
  } finally { clearInterval(hold) }
}))
