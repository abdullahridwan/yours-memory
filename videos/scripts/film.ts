// stills <film> <seconds...>: pictures to look at. render: the two hub loops for the page, and the picture shown before each plays.
import { mkdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { bundle } from '@remotion/bundler'
import { renderMedia, renderStill, selectComposition } from '@remotion/renderer'

const [what, film, ...times] = process.argv.slice(2)
const root = resolve(import.meta.dirname, '..'), out = join(root, 'out'), docs = resolve(root, '../docs')
mkdirSync(out, { recursive: true })
const browser = process.env.CHROME ? { browserExecutable: process.env.CHROME, chromeMode: 'chrome-for-testing' as const } : {}
const serveUrl = await bundle({ entryPoint: join(root, 'src/index.ts'), publicDir: join(root, 'public') })
if (what === 'stills') {
  const composition = await selectComposition({ ...browser, serveUrl, id: film! })
  for (const s of times) await renderStill({ ...browser, serveUrl, composition, frame: Math.min(composition.durationInFrames - 1, Math.round(Number(s) * composition.fps)), output: join(out, `${film}-${s}.png`), overwrite: true })
} else for (const [id, name] of [['HubWide', 'hub'], ['HubTall', 'hub-phone']] as const) {
  const composition = await selectComposition({ ...browser, serveUrl, id })
  const files = [join(docs, `${name}.mp4`), join(docs, `${name}.jpg`)]
  // Few at a time: this is meant to run on a laptop.
  await renderMedia({ ...browser, serveUrl, composition, codec: 'h264', crf: 18, pixelFormat: 'yuv420p', colorSpace: 'bt709', muted: true, concurrency: 3, outputLocation: files[0]! })
  await renderStill({ ...browser, serveUrl, composition, frame: 0, output: files[1]!, imageFormat: 'jpeg', jpegQuality: 90, overwrite: true })
  for (const f of files) console.log(f, `${(statSync(f).size / 1e6).toFixed(2)} MB`)
}
