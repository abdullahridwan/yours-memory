// The part of setup that asks who should work out what the person decided. Nothing is saved here.
import { askSecret, askText, pick } from './ask.ts'
import type { Option } from './ask.ts'
import { EFFORTS, LOCAL_MODEL, LOCAL_MODEL_SIZE, SUGGESTED, effortsOf, keyWorks, localModels, localThinks, openRouterModels, readChoice, readKey } from './engines.ts'
import type { Choice, LocalModel, Model } from './engines.ts'
import { NAME } from './config.ts'
import { alert, cross, quiet, say, tick, wrap } from './print.ts'

/** key: a new one to save. pull: the model still has to be downloaded. */
export interface Chosen { choice: Choice; key?: string; pull?: boolean }

const money = (n: number) => (n === 0 ? 'free' : `$${n < 0.1 ? n.toFixed(3).replace(/0$/, '') : n.toFixed(2)}`)
export const price = (m: Model) => (m.input === 0 && m.output === 0 ? 'free' : `${money(m.input)} in, ${money(m.output)} out per million tokens`)
const gigabytes = (n: number) => `${(n / 1e9).toFixed(1)} GB`

const EFFORT_NOTE: Record<string, string> = {
  none: 'No thinking first. Fastest and cheapest', low: 'Thinks a little first', high: 'Slower, and costs more',
}

export function findModels(models: Model[], typed: string): Model[] {
  const words = typed.toLowerCase().split(/\s+/).filter(Boolean)
  return models.filter(m => words.every(w => `${m.id} ${m.name}`.toLowerCase().includes(w)))
}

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
    effort = await pick('How hard should it think?', efforts.map(e => ({ label: e, note: EFFORT_NOTE[e], value: e })),
      was?.model === model.id && was.effort ? efforts.indexOf(was.effort) : 0)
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

/** null when the person left without choosing. */
export async function choose(claude: boolean): Promise<Chosen | null> {
  const current = readChoice()
  for (;;) {
    const who = await pick('Who should work out what you decided?', [
      { label: NAME, note: 'Coming soon. We pick the model and keep it tuned', value: 'us' },
      { label: 'Choose my own', note: 'Pick the provider, model and effort. Free', value: 'own' },
    ] as const satisfies Option<string>[], 1)
    if (!who) return null
    if (who === 'us') {
      say(`  ${alert()} This one is not open yet. For now, choose your own.`)
      say()
      continue
    }
    const providers: Option<Choice['who']>[] = [
      { label: 'OpenRouter', note: 'Hundreds of models, with your own key', value: 'openrouter' },
      { label: 'This computer', note: 'A Qwen model through Ollama. Nothing is sent', value: 'local' },
      ...(claude ? [{ label: 'Claude', note: 'With the Claude account you already use', value: 'claude' as const }] : []),
    ]
    const provider = await pick('Which provider?', providers, Math.max(0, providers.findIndex(p => p.value === (current?.who ?? (claude ? 'claude' : 'openrouter')))))
    if (!provider) continue
    if (provider === 'claude') return { choice: { who: 'claude' } }
    const chosen = provider === 'local' ? await chooseLocal(current) : await chooseOpenRouter(current)
    if (chosen) return chosen
  }
}

/** The same choice from the command line, for scripts and AI agents. Throws with what to fix. */
export async function chooseFromFlags(flags: { checker: string; model?: string; effort?: string }, claude: boolean): Promise<Chosen> {
  const { checker, model, effort = null } = flags
  if (checker === 'claude') {
    if (model || effort) throw new Error('--model and --effort only go with openrouter or local')
    if (!claude) throw new Error('Claude Code was not found on this computer')
    return { choice: { who: 'claude' } }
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
  if (checker !== 'openrouter') throw new Error('--checker can be: openrouter, local, claude')
  const given = process.env.OPENROUTER_API_KEY?.trim()
  const key = given || readKey()
  if (!key) throw new Error('Set OPENROUTER_API_KEY to your OpenRouter key first')
  const works = await keyWorks(key)
  if (works === false) throw new Error('OpenRouter did not accept the key')
  if (works === null) throw new Error('OpenRouter could not be reached')
  const id = model ?? SUGGESTED[0]!
  const found = (await openRouterModels()).find(m => m.id === id)
  if (!found) throw new Error(`OpenRouter has no model called ${id}. See https://openrouter.ai/models`)
  const efforts = effortsOf(found)
  if (effort && !efforts.includes(effort)) throw new Error(efforts.length ? `--effort for ${id} can be: ${efforts.join(', ')}` : `${id} has no effort setting`)
  return { choice: { who: 'openrouter', model: id, effort: effort ?? efforts[0] ?? null }, ...(given && given !== readKey() ? { key: given } : {}) }
}

export const describe = (c: Choice) => (c.who === 'claude' ? 'Claude, with your own account'
  : `${c.model}${c.who === 'local' ? ', on this computer' : ', through OpenRouter'}${c.effort ? quiet(`  effort: ${c.effort}`) : ''}`)
