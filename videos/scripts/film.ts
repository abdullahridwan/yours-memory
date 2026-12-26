// stills <seconds...>: pictures to look at. render: the loop for the page, in two formats, and its poster.
import { mkdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { bundle } from '@remotion/bundler'
import { renderMedia, renderStill, selectComposition } from '@remotion/renderer'

const [what, ...times] = process.argv.slice(2)
const root = resolve(import.meta.dirname, '..'), out = join(root, 'out')
mkdirSync(out, { recursive: true })
const browser = process.env.CHROME ? { browserExecutable: process.env.CHROME, chromeMode: 'chrome-for-testing' as const } : {}
const serveUrl = await bundle({ entryPoint: join(root, 'src/index.ts'), publicDir: join(root, 'public') })
const composition = await selectComposition({ ...browser, serveUrl, id: 'OpenBook' })
const still = (seconds: number, output: string, imageFormat: 'png' | 'jpeg' = 'png') =>
  renderStill({ ...browser, serveUrl, composition, frame: Math.min(composition.durationInFrames - 1, Math.round(seconds * 60)), output, imageFormat, overwrite: true, ...(imageFormat === 'jpeg' ? { jpegQuality: 88 } : {}) })
if (what === 'stills') for (const s of times) await still(Number(s), join(out, `still-${s}.png`))
else {
  const files = [join(out, 'open-book.mp4'), join(out, 'poster.jpg')]
  // Few at a time: this is meant to run on a laptop.
  await renderMedia({ ...browser, serveUrl, composition, codec: 'h264', crf: 20, pixelFormat: 'yuv420p', colorSpace: 'bt709', muted: true, concurrency: 3, outputLocation: files[0]! })
  await still(12.8, files[1]!, 'jpeg')
  for (const f of files) console.log(f, `${(statSync(f).size / 1e6).toFixed(2)} MB`)
}
