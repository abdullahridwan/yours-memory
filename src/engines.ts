// The AI a person chose to do the checks, and the two that are asked over HTTP: any model on OpenRouter, or one on this computer through Ollama.
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { choicePath, keyPath } from './config.ts'

/** Effort null means the model's own default. "none" turns thinking off. */
export interface Choice { who: 'claude' | 'codex' | 'openrouter' | 'local'; model: string; effort: string | null }
export interface Ask { system: string; user: string; schema: object }
export interface Usage { cost: number | null }
export interface Model { id: string; name: string; input: number; output: number; efforts: string[] | null; thinks: boolean; mustThink: boolean }
export interface LocalModel { id: string; size: number }

/** A small Qwen that fits a computer with 8 GB of memory: ollama.com/library/qwen3.5/tags */
export const LOCAL_MODEL = 'qwen3.5:4b'
export const LOCAL_MODEL_SIZE = '3.3 GB'
export const SUGGESTED = ['qwen/qwen4-35b-a3b', 'anthropic/claude-haiku-5.5']
/** Claude Code knows these short names and keeps them on the newest version. The API needs the full one. */
export const CLAUDE_MODELS = [
  { id: 'haiku', name: 'Claude Haiku', api: 'claude-haiku-5-5' }, { id: 'sonnet', name: 'Claude Sonnet', api: 'claude-sonnet-5-6' },
  { id: 'opus', name: 'Claude Opus', api: 'claude-opus-5-6' }, { id: 'fable', name: 'Claude Fable', api: 'claude-fable-5-2' },
]
export const CLAUDE_DEFAULT: Choice = { who: 'claude', model: 'haiku', effort: 'none' }
/** Only Haiku can answer without thinking first. */
export const claudeEfforts = (model: string) => [...(/haiku/.test(model) ? ['none'] : []), 'low', 'medium', 'high', 'xhigh', 'max']
/** What a model may be told when OpenRouter does not list its levels. */
export const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

// The addresses can only be changed for tests.
const openRouter = () => process.env.YOURS_TEST_OPENROUTER || 'https://openrouter.ai/api/v1'
const ollama = () => process.env.YOURS_TEST_OLLAMA || 'http://127.0.0.1:11434'

type Json = Record<string, any>
const record = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)

export function parseChoice(v: unknown): Choice | null {
  if (!record(v)) return null
  // Earlier versions saved only the name for Claude.
  if (v.who === 'claude' && v.model === undefined) return CLAUDE_DEFAULT
  if ((v.who !== 'claude' && v.who !== 'codex' && v.who !== 'openrouter' && v.who !== 'local') || typeof v.model !== 'string' || !v.model.trim()) return null
  return { who: v.who, model: v.model.trim(), effort: typeof v.effort === 'string' && v.effort ? v.effort : null }
}

export function readChoice(): Choice | null {
  try { return parseChoice(JSON.parse(readFileSync(choicePath(), 'utf8'))) } catch { return null }
}

function writePrivate(path: string, text: string): void {
  const tmp = `${path}.${process.pid}`
  try {
    writeFileSync(tmp, text, { mode: 0o600 })
    renameSync(tmp, path)
  } finally { if (existsSync(tmp)) rmSync(tmp, { force: true }) }
}
export const saveChoice = (choice: Choice) => writePrivate(choicePath(), JSON.stringify(choice, null, 2) + '\n')
/** In a file of its own: the background helper is started by AI tools, which do not see the terminal's settings. */
export const saveKey = (key: string) => writePrivate(keyPath(), key + '\n')
export function readKey(): string | null {
  try { return readFileSync(keyPath(), 'utf8').trim() || null } catch { return null }
}

const timedOut = (e: unknown) => e instanceof Error && e.name === 'TimeoutError'

// Error messages are fixed texts: a reply can quote what was judged, or the key.
// "checker output" at the start blames the text and not the setup, so the caller may pass it over.
async function askOpenRouter(engine: Choice, key: string, ask: Ask, timeoutMs: number, onUsage?: (u: Usage) => void): Promise<string> {
  let status: number
  let body: unknown
  try {
    const res = await fetch(`${openRouter()}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: engine.model,
        messages: [{ role: 'system', content: ask.system }, { role: 'user', content: ask.user }],
        max_tokens: engine.effort === 'none' ? 4096 : 16_000,
        ...(engine.effort ? { reasoning: { effort: engine.effort } } : {}),
        response_format: { type: 'json_schema', json_schema: { name: 'labels', strict: true, schema: ask.schema } },
        // Only companies that do not keep or train on the text.
        provider: { zdr: true, data_collection: 'deny' },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    status = res.status
    body = await res.json().catch(() => null)
  } catch (e) {
    throw new Error(timedOut(e) ? 'OpenRouter timed out' : 'OpenRouter could not be reached')
  }
  const error = record(body) && record(body.error) ? body.error : null
  const about = record(error?.metadata) ? error.metadata : {}
  if (status === 401) throw new Error('OpenRouter did not accept your key')
  if (status === 402) throw new Error('your OpenRouter account is out of credit')
  if (status === 403 && (Array.isArray(about.reasons) || /refusal|content_policy|moderation/.test(String(about.error_type)))) throw new Error('checker output was refused')
  if (status === 403) throw new Error('OpenRouter did not allow this request')
  if (status === 429) throw new Error('OpenRouter limit reached')
  if (status === 404 || status === 503) throw new Error('OpenRouter has no company that runs this model without keeping your text')
  if (status !== 200 || error || !record(body)) throw new Error(`OpenRouter error ${error && status === 200 ? '' : status}`.trim())
  if (record(body.usage)) onUsage?.({ cost: typeof body.usage.cost === 'number' ? body.usage.cost : null })
  const choice = Array.isArray(body.choices) ? body.choices[0] : null
  if (!record(choice) || choice.finish_reason === 'error') throw new Error('OpenRouter error')
  if (choice.finish_reason === 'length' || choice.finish_reason === 'content_filter') throw new Error('checker output was cut short or refused')
  if (!record(choice.message) || typeof choice.message.content !== 'string') throw new Error('checker output was not valid')
  return choice.message.content
}

/** Ollama gives most computers 4,096 tokens and silently cuts off the rest, so the room is asked for each time. Two sizes, since a change reloads the model. */
const room = (chars: number, reply: number) => (chars / 3 + reply <= 8192 ? 8192 : 32_768)

async function askOllama(engine: Choice, ask: Ask, timeoutMs: number): Promise<string> {
  const reply = engine.effort === 'none' ? 3000 : 12_000
  let status: number
  let body: unknown
  try {
    const res = await fetch(`${ollama()}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: engine.model, stream: false,
        messages: [{ role: 'system', content: ask.system }, { role: 'user', content: ask.user }],
        format: ask.schema,
        ...(engine.effort ? { think: engine.effort === 'none' ? false : engine.effort === 'on' ? true : engine.effort } : {}),
        options: { temperature: 0, num_ctx: room(ask.system.length + ask.user.length, reply), num_predict: reply },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    status = res.status
    body = await res.json().catch(() => null)
  } catch (e) {
    throw new Error(timedOut(e) ? 'the model on this computer took too long' : 'Ollama is not running')
  }
  if (status === 404) throw new Error(`Ollama does not have ${engine.model}`)
  if (status !== 200 || !record(body)) throw new Error(`Ollama error ${status}`)
  if (body.done_reason === 'length') throw new Error('checker output was cut short')
  if (!record(body.message) || typeof body.message.content !== 'string') throw new Error('checker output was not valid')
  return body.message.content
}

export function askEngine(engine: Choice, key: string | null, ask: Ask, timeoutMs: number, onUsage?: (u: Usage) => void): Promise<string> {
  if (engine.who === 'local') {
    if (isCloud(engine.model)) return Promise.reject(new Error(`${engine.model} does not run on this computer`))
    return askOllama(engine, ask, timeoutMs)
  }
  if (!key) return Promise.reject(new Error('the OpenRouter key is missing'))
  return askOpenRouter(engine, key, ask, timeoutMs, onUsage)
}

async function get(url: string, headers: Record<string, string> = {}, timeoutMs = 15_000): Promise<{ status: number; body: any }> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) })
  return { status: res.status, body: await res.json().catch(() => null) }
}

/** null when OpenRouter could not be reached. */
export async function keyWorks(key: string): Promise<boolean | null> {
  try {
    const { status } = await get(`${openRouter()}/key`, { authorization: `Bearer ${key}` })
    return status === 200 ? true : status === 401 || status === 403 ? false : null
  } catch { return null }
}

/** Models that answer in text, newest first. Versions with a ":" ending are other ways to buy the same model. */
export async function openRouterModels(): Promise<Model[]> {
  const { status, body } = await get(`${openRouter()}/models`)
  if (status !== 200 || !Array.isArray(body?.data)) throw new Error('OpenRouter did not send its list of models')
  return (body.data as Json[])
    .filter(m => typeof m.id === 'string' && !/^~|:/.test(m.id) && (m.architecture?.output_modalities ?? ['text']).join() === 'text')
    // Routers have no price of their own: they show -1.
    .filter(m => Number(m.pricing?.prompt) >= 0)
    .sort((a, b) => (b.created ?? 0) - (a.created ?? 0))
    .map(m => ({
      id: m.id, name: String(m.name ?? m.id),
      input: Number(m.pricing.prompt) * 1e6, output: Number(m.pricing.completion) * 1e6,
      efforts: Array.isArray(m.reasoning?.supported_efforts) ? m.reasoning.supported_efforts.map(String) : null,
      thinks: record(m.reasoning), mustThink: m.reasoning?.mandatory === true,
    }))
}

/** The levels to offer, least first. Empty when there is nothing to choose. */
export function effortsOf(m: Model): string[] {
  if (!m.thinks) return []
  const known = m.efforts ?? ['none', 'low', 'medium', 'high']
  const at = (e: string) => EFFORTS.indexOf(e)
  return known.filter(e => at(e) >= 0 && !(m.mustThink && e === 'none')).sort((a, b) => at(a) - at(b))
}

/** Ollama can also pass text on to its cloud. Those models are never offered as running here. */
const isCloud = (id: string) => /[:-]cloud$/.test(id)

/** null when Ollama is not running. */
export async function localModels(): Promise<LocalModel[] | null> {
  try {
    const { status, body } = await get(`${ollama()}/api/tags`, {}, 3000)
    if (status !== 200 || !Array.isArray(body?.models)) return null
    return (body.models as Json[])
      .filter(m => typeof m.name === 'string' && !m.remote_host && !m.remote_model && !isCloud(m.name))
      .map(m => ({ id: m.name, size: Number(m.size) || 0 }))
  } catch { return null }
}

export async function localThinks(model: string): Promise<boolean> {
  try {
    const res = await fetch(`${ollama()}/api/show`, { method: 'POST', body: JSON.stringify({ model }), signal: AbortSignal.timeout(5000) })
    const body = await res.json() as Json
    return Array.isArray(body.capabilities) && body.capabilities.includes('thinking')
  } catch { return false }
}

export async function pullLocal(model: string, onProgress: (done: number, total: number) => void): Promise<void> {
  const res = await fetch(`${ollama()}/api/pull`, { method: 'POST', body: JSON.stringify({ model }) })
  if (!res.ok || !res.body) throw new Error(`Ollama error ${res.status}`)
  let rest = ''
  let last = ''
  const read = (line: string) => {
    if (!line.trim()) return
    const step = JSON.parse(line) as Json
    if (step.error) throw new Error(String(step.error))
    last = String(step.status ?? '')
    // The small files after the model itself would make the bar jump back.
    if (step.total > 100_000_000) onProgress(step.completed ?? 0, step.total)
  }
  const text = new TextDecoder()
  for await (const chunk of res.body) {
    const lines = (rest + text.decode(chunk, { stream: true })).split('\n')
    rest = lines.pop()!
    lines.forEach(read)
  }
  read(rest)
  if (last !== 'success') throw new Error('the download stopped early')
}
