import { chmodSync, copyFileSync, existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { build as viteBuild } from 'vite'

const root = fileURLToPath(new URL('..', import.meta.url))
const at = (...parts) => join(root, ...parts)
const dist = at('dist')
const HOOK_LIMIT = 200 * 1024
const WASM = 'ort-wasm-simd-threaded.wasm'

const missing = ['src/cli.ts', 'src/daemon.ts', 'src/hook.ts', 'ui/index.html', 'ui/vite.config.ts']
  .filter((f) => !existsSync(at(f)))
if (missing.length) {
  console.error(`Build failed, missing: ${missing.join(', ')}`)
  process.exit(1)
}

rmSync(dist, { recursive: true, force: true })

const options = {
  absWorkingDir: root,
  outdir: dist,
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  metafile: true,
  legalComments: 'none',
  // Bundled CommonJS packages (yaml) call require for Node built-ins.
  banner: { js: "import { createRequire as __createRequire } from 'node:module';\nconst require = __createRequire(import.meta.url);" },
  logLevel: 'warning',
}
// The hook is built alone so it never pulls in shared chunks and stays fast to load.
const results = await Promise.all([
  build({ ...options, entryPoints: ['src/cli.ts', 'src/daemon.ts', 'src/embed-worker.ts'], splitting: true, chunkNames: '[name]-[hash]' }),
  build({ ...options, entryPoints: ['src/hook.ts'], minify: true }),
])

const cli = join(dist, 'cli.js')
const source = readFileSync(cli, 'utf8')
if (!source.startsWith('#!')) writeFileSync(cli, `#!/usr/bin/env node\n${source}`)
chmodSync(cli, 0o755)

const require = createRequire(import.meta.url)
copyFileSync(require.resolve(`onnxruntime-web/${WASM}`), join(dist, WASM))

const uiModules = new Set()
await viteBuild({
  root: at('ui'),
  configFile: at('ui', 'vite.config.ts'),
  logLevel: 'warn',
  build: { outDir: join(dist, 'ui'), emptyOutDir: true },
  plugins: [{ name: 'collect-packages', generateBundle() { for (const id of this.getModuleIds()) uiModules.add(id) } }],
})

// Third party licenses for everything that ends up in dist.
const packages = new Set(['onnxruntime-web', '@fontsource-variable/inter'])
for (const path of [...results.flatMap((r) => Object.keys(r.metafile.inputs)), ...uiModules]) {
  const name = path.replaceAll('\\', '/').match(/.*node_modules\/((?:@[^/]+\/)?[^/]+)/)?.[1]
  if (name) packages.add(name)
}

const mit = (owner) => `MIT License

Copyright (c) ${owner}

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`

const sections = [...packages].sort().map((name) => {
  const folder = at('node_modules', name)
  const { version, license } = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8'))
  const files = readdirSync(folder).filter((f) => /^(licen[cs]e|notice|copying)/i.test(f))
  let text = files.map((f) => readFileSync(join(folder, f), 'utf8').trim()).join('\n\n')
  if (!text && name.startsWith('onnxruntime-')) text = mit('Microsoft Corporation')
  // The icon package leaves out its license file: github.com/lobehub/lobe-icons/blob/master/LICENSE
  if (!text && name === '@lobehub/icons-static-svg') text = mit('2023 LobeHub')
  if (!text) throw new Error(`No license file for bundled package ${name}`)
  const label = name === '@fontsource-variable/inter' ? 'Inter font' : name
  return `${label} ${version} (${license})\n\n${text}`
})
const apache = readFileSync(at('node_modules', 'flatbuffers', 'LICENSE'), 'utf8').trim()
sections.push(`all-MiniLM-L6-v2 model (Apache-2.0), downloaded at setup, not part of this package
By the sentence-transformers authors, ONNX conversion by Xenova
https://huggingface.co/Xenova/all-MiniLM-L6-v2

${apache}`)
writeFileSync(join(dist, 'THIRD_PARTY_LICENSES.txt'), sections.join(`\n\n${'-'.repeat(72)}\n\n`) + '\n')

const kb = (file) => `${(statSync(join(dist, file)).size / 1024).toFixed(1)} KB`
for (const file of readdirSync(dist).sort()) if (file !== 'ui') console.log(`dist/${file}  ${kb(file)}`)
console.log(`Licenses: ${[...packages].sort().join(', ')}`)
if (statSync(join(dist, 'hook.js')).size > HOOK_LIMIT) {
  console.error(`Build failed: dist/hook.js is ${kb('hook.js')}, the limit is 200 KB`)
  process.exit(1)
}
