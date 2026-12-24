import { parentPort } from 'node:worker_threads'
import { createEmbedder } from './embed.ts'

const embedder = createEmbedder()
parentPort?.on('message', async ({ id, texts }: { id: number; texts: string[] }) => {
  try {
    parentPort!.postMessage({ id, vectors: await embedder.embed(texts) })
  } catch (e) {
    parentPort!.postMessage({ id, error: e instanceof Error ? e.message : 'embedding failed' })
  }
})
