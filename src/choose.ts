// The part of setup that asks who should work out what the person decided. Nothing is saved here.
import { askSecret, askText, pick } from './ask.ts'
import type { Option } from './ask.ts'
import { codexModels } from './detect.ts'
import type { CodexModel, Found, Look } from './detect.ts'
import { claudeName } from './checker.ts'
import { CLAUDE_DEFAULT, CLAUDE_MODELS, EFFORTS, LOCAL_MODEL, LOCAL_MODEL_SIZE, SUGGESTED, claudeEfforts, effortsOf, keyWorks, localModels, localThinks, openRouterModels, readChoice, readKey } from './engines.ts'
import type { Choice, LocalModel, Model } from './engines.ts'
import { alert, cross, quiet, say, tick, wrap } from './print.ts'

/** key: a new one to save. pull: the model still has to be downloaded. */
export interface Chosen { choice: Choice; key?: string; pull?: boolean }

const money = (n: number) => (n === 0 ? 'free' : `$${n < 0.1 ? n.toFixed(3).replace(/0$/, '') : n.toFixed(2)}`)
export const price = (m: Model) => (m.input === 0 && m.output === 0 ? 'free' : `${money(m.input)} in, ${money(m.output)} out per million tokens`)
const gigabytes = (n: number) => `${(n / 1e9).toFixed(1)} GB`

const EFFORT_NOTE: Record<string, string> = {
  none: 'No thinking first. Fastest and cheapest', low: 'Thinks a little first', high: 'Slower, and uses more', max: 'Slowest, and uses the most',
}

export function findModels(models: Model[], typed: string): Model[] {
  const words = typed.toLowerCase().split(/\s+/).filter(Boolean)
  return models.filter(m => words.every(w => `${m.id} ${m.name}`.toLowerCase().includes(w)))
}

const chooseEffort = (efforts: string[], current: string | null) =>
  pick('How hard should it think?', efforts.map(e => ({ label: e, note: EFFORT_NOTE[e], value: e })), current ? efforts.indexOf(current) : 0)

async function askKey(): Promise<{ key: string; isNew: boolean } | null> {
  const saved = readKey()
  const given = process.env.OPENROUTER_API_KEY?.trim()
  if (given && given !== saved && await keyWorks(given)) {
    say(`  ${tick()} Using the key in OPENROUTER_API_KEY`)
    say()
    return { key: given, isNew: true }
  }
  if (!saved) say(`  Get a key at https://openrouter.ai/keys and paste it here. It is saved only on this computer.`)
  for (;;) {
    const typed = await askSecret(`  OpenRouter key${saved ? ' (Enter keeps the saved one)' : ''}: `)
    if (typed === null || (!typed && !saved)) return null
    const key = typed || saved!
    const works = await keyWorks(key)
    if (works) {
      say(`  ${tick()} The key works`)
      say()
      return { key, isNew: key !== saved }
    }
    if (works === null) {
      say(`  ${alert()} OpenRouter could not be reached. Check your internet connection and try again.`)
      return null
    }
    say(`  ${cross()} OpenRouter did not accept that key. Try again, or press Esc to go back.`)
  }
}

async function chooseModel(models: Model[], current: string | null): Promise<Model | null> {
  const option = (m: Model): Option<Model> => ({ label: m.id, note: price(m), value: m })
  const first = [...new Set([...(current ? [current] : []), ...SUGGESTED])].flatMap(id => models.filter(m => m.id === id))
  for (;;) {
    const got = await pick<Model | 'search'>('Which model?', [...first.map(option), { label: `Search all ${models.length}`, value: 'search' }])
    if (got !== 'search') return got
    const typed = await askText('  Part of its name: ')
    if (typed === null) return null
    const found = findModels(models, typed)
    say()
    if (!typed || !found.length) {
      say(`  ${alert()} Nothing matches. Try something shorter, like "qwen" or "gemini".`)
      say()
      continue
    }
    const model = await pick<Model | 'search'>(found.length > 12 ? `The newest 12 of ${found.length}` : 'Which one?',
      [...found.slice(0, 12).map(option), { label: 'Search again', value: 'search' }])
    if (model !== 'search') return model
  }
}

async function chooseOpenRouter(current: Choice | null): Promise<Chosen | null> {
  const key = await askKey()
  if (!key) return null
  let models: Model[]
  try { models = await openRouterModels() } catch (e) {
    say(`  ${alert()} ${(e as Error).message}. Try again in a moment.`)
    return null
  }
  const was = current?.who === 'openrouter' ? current : null
  const model = await chooseModel(models, was?.model ?? null)
  if (!model) return null
  const efforts = effortsOf(model)
  let effort: string | null = null
  if (efforts.length > 1) {
    effort = await chooseEffort(efforts, was?.model === model.id ? was.effort : null)
    if (!effort) return null
  }
  return { choice: { who: 'openrouter', model: model.id, effort }, ...(key.isNew ? { key: key.key } : {}) }
}

async function chooseLocal(current: Choice | null): Promise<Chosen | null> {
  const have = await localModels()
  if (!have) {
    say(`  ${alert()} ${wrap('This needs Ollama, a free app that runs AI models on your computer. Get it at https://ollama.com/download, open it, then choose this again.', 4)}`)
    say()
    return null
  }
  const was = current?.who === 'local' ? current : null
  const options: Option<LocalModel | null>[] = have.map(m => ({ label: m.id, note: `${gigabytes(m.size)}, already here`, value: m }))
  if (!have.some(m => m.id === LOCAL_MODEL)) options.unshift({ label: LOCAL_MODEL, note: `${LOCAL_MODEL_SIZE} to download. Fits most computers`, value: { id: LOCAL_MODEL, size: 0 } })
  const model = await pick('Which model?', options, Math.max(0, options.findIndex(o => o.value?.id === (was?.model ?? LOCAL_MODEL))))
  if (!model) return null
  const pull = !have.some(m => m.id === model.id)
  let effort: string | null = null
  if (pull || await localThinks(model.id)) {
    effort = await pick('Should it think first?', [
      { label: 'No', note: 'Much faster', value: 'none' }, { label: 'Yes', note: 'Can take minutes for each check', value: 'on' },
    ], was?.model === model.id && was.effort !== 'none' ? 1 : 0)
    if (!effort) return null
  }
  return { choice: { who: 'local', model: model.id, effort }, ...(pull ? { pull } : {}) }
}

const CLAUDE_NOTE: Record<string, string> = { haiku: 'Fastest, and uses the least of your plan', fable: 'The most capable, and uses the most' }

async function chooseClaude(current: Choice | null): Promise<Chosen | null> {
  const was = current?.who === 'claude' ? current : CLAUDE_DEFAULT
  const options: Option<string>[] = CLAUDE_MODELS.map(m => ({ label: m.name, note: CLAUDE_NOTE[m.id], value: m.id }))
  if (!CLAUDE_MODELS.some(m => m.id === was.model)) options.unshift({ label: was.model, value: was.model })
  const model = await pick('Which model?', options, options.findIndex(o => o.value === was.model))
  if (!model) return null
  const effort = await chooseEffort(claudeEfforts(model), was.model === model ? was.effort : null)
  return effort ? { choice: { who: 'claude', model, effort } } : null
}

/** A small, cheap one: the checks are easy work. */
const CODEX_SUGGESTED = /luna|mini/
const suggested = (models: CodexModel[]) => models.find(m => CODEX_SUGGESTED.test(m.id)) ?? models[0]!

async function chooseCodex(current: Choice | null): Promise<Chosen | null> {
  let models: CodexModel[]
  try { models = await codexModels() } catch (e) {
    say(`  ${alert()} ${(e as Error).message}.`)
    say()
    return null
  }
  const was = current?.who === 'codex' ? current : null
  const start = models.find(m => m.id === was?.model) ?? suggested(models)
  const model = await pick('Which model?', models.map(m => ({ label: m.id, note: m.note, value: m })), models.indexOf(start))
  if (!model) return null
  let effort: string | null = null
  if (model.efforts.length > 1) {
    effort = await chooseEffort(model.efforts, was?.model === model.id ? was.effort : null)
    if (!effort) return null
  }
  return { choice: { who: 'codex', model: model.id, effort } }
}

interface Provider { who: Choice['who']; label: string; note: string; ready: boolean }

/** What can be used right away comes first. */
export function providers(found: Found): Provider[] {
  const all: Provider[] = [
    ...(found.claude === 'missing' ? [] : [{ who: 'claude' as const, label: 'Claude', ready: found.claude !== 'signed-out',
      note: found.claude === 'key' ? 'Uses your ANTHROPIC_API_KEY' : found.claude === 'ready' ? 'Signed in, uses your own plan' : 'Not signed in yet' }]),
    ...(found.codex === 'missing' ? [] : [{ who: 'codex' as const, label: 'Codex', ready: found.codex === 'ready',
      note: found.codex === 'ready' ? 'Signed in, uses your own plan' : 'Not signed in yet' }]),
    { who: 'openrouter', label: 'OpenRouter', ready: found.openrouter === 'ready',
      note: found.openrouter === 'missing' ? 'Hundreds of models. Needs a key' : 'Hundreds of models. You have a key' },
    { who: 'local', label: 'This computer', ready: !!found.local,
      note: found.local === null ? 'Nothing is sent. Needs Ollama, a free app' : found.local ? `Nothing is sent. ${found.local} ${found.local === 1 ? 'model' : 'models'} in Ollama` : 'Nothing is sent. Ollama is running' },
  ]
  return all.sort((a, b) => Number(b.ready) - Number(a.ready))
}

/** null when the person left without choosing. */
export async function choose(look: Look): Promise<Chosen | null> {
  const current = readChoice()
  for (;;) {
    // Looked at again each time: they may have just signed in.
    const list = providers(await look())
    const got = await pick('Which AI should remember your decisions?', list.map(p => ({ label: p.label, note: p.note, value: p })), Math.max(0, list.findIndex(p => p.who === current?.who)))
    if (!got) return null
    if (!got.ready && (got.who === 'claude' || got.who === 'codex')) {
      say(`  ${alert()} Open ${got.who === 'claude' ? 'Claude Code' : 'Codex'} and sign in, then choose it again.`)
      say()
      continue
    }
    const chosen = await { claude: chooseClaude, codex: chooseCodex, openrouter: chooseOpenRouter, local: chooseLocal }[got.who](current)
    if (chosen) return chosen
  }
}

const allowed = (effort: string | undefined, efforts: string[], id: string) => {
  if (effort && !efforts.includes(effort)) throw new Error(efforts.length ? `--effort for ${id} can be: ${efforts.join(', ')}` : `${id} has no effort setting`)
  return effort ?? efforts[0] ?? null
}

/** The same choice from the command line, for scripts and AI agents. Throws with what to fix. */
export async function chooseFromFlags(flags: { checker: string; model?: string; effort?: string }, look: Look): Promise<Chosen> {
  const { checker, model, effort } = flags
  if (checker === 'claude') {
    const { claude } = await look()
    if (claude === 'missing') throw new Error('Claude Code was not found on this computer')
    if (claude === 'signed-out') throw new Error('Claude Code is not signed in. Open it and sign in first')
    const id = model ?? CLAUDE_DEFAULT.model
    if (!CLAUDE_MODELS.some(m => m.id === id) && !/^claude-[\w.[\]-]+$/.test(id)) throw new Error(`--model for claude can be: ${CLAUDE_MODELS.map(m => m.id).join(', ')}, or a full name like ${CLAUDE_MODELS[0]!.api}`)
    return { choice: { who: 'claude', model: id, effort: allowed(effort, claudeEfforts(id), id) } }
  }
  if (checker === 'codex') {
    const { codex } = await look()
    if (codex === 'missing') throw new Error('Codex was not found on this computer')
    if (codex === 'signed-out') throw new Error('Codex is not signed in. Open it and sign in first')
    const models = await codexModels()
    const found = model ? models.find(m => m.id === model) : suggested(models)
    if (!found) throw new Error(`--model for codex can be: ${models.map(m => m.id).join(', ')}`)
    return { choice: { who: 'codex', model: found.id, effort: allowed(effort, found.efforts, found.id) } }
  }
  if (checker === 'local') {
    const have = await localModels()
    if (!have) throw new Error('Ollama is not running. Get it at https://ollama.com/download')
    const id = model ?? LOCAL_MODEL
    if (/[:-]cloud$/.test(id)) throw new Error(`${id} does not run on this computer`)
    if (effort && effort !== 'on' && !EFFORTS.includes(effort)) throw new Error(`--effort can be: ${['on', ...EFFORTS].join(', ')}`)
    const found = have.find(m => m.id === id || m.id === `${id}:latest`)
    return { choice: { who: 'local', model: found?.id ?? id, effort: effort ?? (id === LOCAL_MODEL ? 'none' : null) }, ...(found ? {} : { pull: true }) }
  }
  if (checker !== 'openrouter') throw new Error('--checker can be: claude, codex, openrouter, local')
  const given = process.env.OPENROUTER_API_KEY?.trim()
  const key = given || readKey()
  if (!key) throw new Error('Set OPENROUTER_API_KEY to your OpenRouter key first')
  const works = await keyWorks(key)
  if (works === false) throw new Error('OpenRouter did not accept the key')
  if (works === null) throw new Error('OpenRouter could not be reached')
  const id = model ?? SUGGESTED[0]!
  const found = (await openRouterModels()).find(m => m.id === id)
  if (!found) throw new Error(`OpenRouter has no model called ${id}. See https://openrouter.ai/models`)
  return { choice: { who: 'openrouter', model: id, effort: allowed(effort, effortsOf(found), id) }, ...(given && given !== readKey() ? { key: given } : {}) }
}

const THROUGH: Record<Choice['who'], string> = { claude: 'with your own account', codex: 'through Codex, with your own account', openrouter: 'through OpenRouter', local: 'on this computer' }
export const describe = (c: Choice) => `${c.who === 'claude' ? claudeName(c.model) : c.model}, ${THROUGH[c.who]}${c.effort ? quiet(`  effort: ${c.effort}`) : ''}`
