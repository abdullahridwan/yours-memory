import { createHash } from 'node:crypto'
import { createWriteStream, existsSync } from 'node:fs'
import { mkdir, readFile, rename, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pipeline } from 'node:stream/promises'
import { setImmediate as yieldToLoop } from 'node:timers/promises'
import { Worker } from 'node:worker_threads'
import { modelDir } from './config.ts'
import type { Embedder } from './types.ts'

const BASE = 'https://huggingface.co/Xenova/all-MiniLM-L6-v2/resolve/751bff37182d3f1213fa05d7196b954e230abad9/'
const SHA256 = 'afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1'
// The model goes last: it is the only large file, so it is the one that reports progress.
const FILES = ['tokenizer.json', 'tokenizer_config.json', 'onnx/model_quantized.onnx']
const MODEL = 'model_quantized.onnx'
const WASM = 'ort-wasm-simd-threaded.wasm'
const MAX_TOKENS = 128

const local = (file: string) => join(modelDir(), file.slice(file.lastIndexOf('/') + 1))

export const modelReady = (): boolean => FILES.every((f) => existsSync(local(f)))

export async function downloadModel(onProgress?: (done: number, total: number) => void, base = BASE): Promise<void> {
  await mkdir(modelDir(), { recursive: true })
  for (const file of FILES) {
    const dest = local(file)
    const temp = `${dest}.${process.pid}.tmp`
    const isModel = dest.endsWith(MODEL)
    try {
      const res = await fetch(base + file, {
        headers: { 'accept-encoding': 'identity' },
        signal: AbortSignal.timeout(600_000),
      })
      if (!res.ok || !res.body) throw new Error(`Could not download ${file}: HTTP ${res.status}`)
      const total = Number(res.headers.get('content-length')) || 0
      const hash = createHash('sha256')
      let done = 0
      const out = createWriteStream(temp)
      await pipeline(res.body, async function* (chunks: AsyncIterable<Uint8Array>) {
        for await (const chunk of chunks) {
          hash.update(chunk)
          done += chunk.length
          if (isModel) onProgress?.(done, total || done)
          yield chunk
        }
      }, out)
      if (total && done !== total) throw new Error(`Incomplete download of ${file}: ${done} of ${total} bytes`)
      if (isModel && hash.digest('hex') !== SHA256) throw new Error(`Checksum mismatch for ${file}`)
      await rename(temp, dest)
    } finally {
      await rm(temp, { force: true })
    }
  }
}

/** Beside the bundle in dist/, else in node_modules when run from source. */
function wasmFile(): string {
  const beside = join(dirname(fileURLToPath(import.meta.url)), WASM)
  return existsSync(beside) ? beside : createRequire(import.meta.url).resolve(`onnxruntime-web/${WASM}`)
}

async function load() {
  const [ort, { Tokenizer }, wasm, model, tokenizerJson, config] = await Promise.all([
    import('onnxruntime-web/wasm'),
    import('@huggingface/tokenizers'),
    readFile(wasmFile()),
    readFile(local(MODEL)),
    readFile(local('tokenizer.json'), 'utf8'),
    readFile(local('tokenizer_config.json'), 'utf8'),
  ])
  ort.env.wasm.numThreads = 1
  ort.env.wasm.wasmBinary = wasm
  const session = await ort.InferenceSession.create(model, { executionProviders: ['wasm'] })
  const tokenizer = new Tokenizer(JSON.parse(tokenizerJson), JSON.parse(config))
  return { ort, session, tokenizer }
}

let loaded: { dir: string; model: ReturnType<typeof load> } | null = null

function loadOnce() {
  const dir = modelDir()
  if (loaded?.dir !== dir) {
    const model = load()
    loaded = { dir, model }
    model.catch(() => { loaded = null })
  }
  return loaded.model
}

/** One text per run: the quantized model scales by the whole tensor, so batching changes the vectors and is no faster. */
async function embedOne(text: string): Promise<Float32Array> {
  const { ort, session, tokenizer } = await loadOnce()
  const { ids } = tokenizer.encode(text.slice(0, 2000), { truncation: true, max_length: MAX_TOKENS })
  const tensor = (data: BigInt64Array) => new ort.Tensor('int64', data, [1, ids.length])
  const { last_hidden_state: hidden } = await session.run({
    input_ids: tensor(BigInt64Array.from(ids, (id) => BigInt(id))),
    attention_mask: tensor(new BigInt64Array(ids.length).fill(1n)),
    token_type_ids: tensor(new BigInt64Array(ids.length)),
  })
  const data = hidden!.data as Float32Array
  const n = hidden!.dims[2]!
  const v = new Float32Array(n)
  for (let i = 0; i < data.length; i++) v[i % n]! += data[i]!
  const norm = Math.hypot(...v) || 1
  return v.map((x) => x / norm)
}

export function createEmbedder(): Embedder {
  let queue: Promise<unknown> = Promise.resolve()
  return {
    ready: modelReady,
    async embed(texts) {
      const out: Float32Array[] = []
      for (const text of texts) {
        // One inference at a time, with a turn of the event loop before each, so requests stay served.
        const run = queue.then(() => yieldToLoop()).then(() => embedOne(text))
        queue = run.catch(() => {})
        out.push(await run)
      }
      return out
    },
  }
}

export function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0, aa = 0, bb = 0
  for (let i = 0; i < a.length && i < b.length; i++) {
    dot += a[i]! * b[i]!
    aa += a[i]! * a[i]!
    bb += b[i]! * b[i]!
  }
  return aa && bb ? dot / Math.sqrt(aa * bb) : 0
}

export const toBlob = (v: Float32Array): Uint8Array => new Uint8Array(v.buffer, v.byteOffset, v.byteLength).slice()
export const fromBlob = (b: Uint8Array): Float32Array => new Float32Array(new Uint8Array(b).buffer)

const STOP = new Set(('a an and are as at be but by can do does don for from had has have how i if in into is it its ' +
  'just let me my never no not now of on or our please should so than that the their them then there these they ' +
  'this to too us use used using was we what when which will with would you your always must instead').split(' '))

function stem(w: string): string {
  if (w.length > 4 && w.endsWith('ies')) return w.slice(0, -3) + 'y'
  let s = w.length > 5 && w.endsWith('ing') ? w.slice(0, -3)
    : w.length > 4 && w.endsWith('ed') ? w.slice(0, -2)
    : w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1)
    : w
  if (s.length > 3 && s.at(-1) === s.at(-2) && !'lsz'.includes(s.at(-1)!)) s = s.slice(0, -1)
  return s.length > 3 && s.endsWith('e') ? s.slice(0, -1) : s
}

const words = (s: string) =>
  new Set((s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => !STOP.has(w) && w.length > 1).map(stem))

/** Shared-word overlap (binary cosine), used while the model is not downloaded. */
export function lexicalSimilarity(a: string, b: string): number {
  const x = words(a), y = words(b)
  let shared = 0
  for (const w of x) if (y.has(w)) shared++
  return shared ? shared / Math.sqrt(x.size * y.size) : 0
}

const IDLE_UNLOAD_MS = 60_000

/** The same embedder in a worker thread: the event loop stays free, and stopping the worker gives its memory back. */
export function createWorkerEmbedder(idleMs = IDLE_UNLOAD_MS): Embedder {
  const self = fileURLToPath(import.meta.url)
  const file = join(dirname(self), self.endsWith('.ts') ? 'embed-worker.ts' : 'embed-worker.js')
  let worker: Worker | null = null
  let idle: NodeJS.Timeout | undefined
  let nextId = 0
  const waiting = new Map<number, { resolve(v: Float32Array[]): void; reject(e: Error): void }>()
  const drop = (w: Worker, why: string) => {
    if (worker !== w) return
    worker = null
    clearTimeout(idle)
    for (const p of waiting.values()) p.reject(new Error(why))
    waiting.clear()
    void w.terminate()
  }
  const start = (): Worker => {
    const w = new Worker(file)
    w.unref()
    w.on('message', (m: { id: number; vectors?: Float32Array[]; error?: string }) => {
      const p = waiting.get(m.id)
      waiting.delete(m.id)
      if (m.vectors) p?.resolve(m.vectors)
      else p?.reject(new Error(m.error ?? 'embedding failed'))
      if (waiting.size) return
      clearTimeout(idle)
      idle = setTimeout(() => { if (!waiting.size) drop(w, 'idle') }, idleMs)
      idle.unref()
    })
    w.on('error', (e) => drop(w, e instanceof Error ? e.message : 'embedding failed'))
    w.on('exit', () => drop(w, 'embedding worker stopped'))
    return w
  }
  return {
    ready: modelReady,
    embed(texts) {
      if (!texts.length) return Promise.resolve([])
      worker ??= start()
      const id = nextId++
      return new Promise((resolve, reject) => {
        waiting.set(id, { resolve, reject })
        worker!.postMessage({ id, texts })
      })
    },
  }
}
