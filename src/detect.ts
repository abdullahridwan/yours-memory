// Which AIs this person already has. Only asks each one whether it is signed in: no key or token is read or shown.
import { findClaude, findCodex, run } from './commands.ts'
import type { Command } from './commands.ts'
import { EFFORTS, keyWorks, localModels, readKey } from './engines.ts'

export interface Found {
  claude: 'key' | 'ready' | 'signed-out' | 'missing'
  codex: 'ready' | 'signed-out' | 'missing'
  /** ready: a key that works. unsure: there is one, but OpenRouter could not be reached. */
  openrouter: 'ready' | 'unsure' | 'missing'
  /** Models already downloaded. null when Ollama is not running. */
  local: number | null
}
export type Look = () => Promise<Found>

async function claude(): Promise<Found['claude']> {
  if (process.env.ANTHROPIC_API_KEY) return 'key'
  const command = findClaude()
  if (!command) return 'missing'
  // An older Claude Code cannot say. Then the first check will.
  try { return JSON.parse((await run(command, ['auth', 'status', '--json'], { timeoutMs: 5000 })).out).loggedIn === false ? 'signed-out' : 'ready' } catch { return 'ready' }
}

async function codex(): Promise<Found['codex']> {
  const command = findCodex()
  if (!command) return 'missing'
  try { return (await run(command, ['login', 'status'], { timeoutMs: 5000 })).code === 0 ? 'ready' : 'signed-out' } catch { return 'signed-out' }
}

async function openrouter(): Promise<Found['openrouter']> {
  const keys = [process.env.OPENROUTER_API_KEY?.trim(), readKey()].filter((k): k is string => !!k)
  const works = await Promise.all(keys.map((k) => keyWorks(k)))
  return works.includes(true) ? 'ready' : works.includes(null) ? 'unsure' : 'missing'
}

export const detect: Look = async () => {
  const [a, b, c, d] = await Promise.all([claude(), codex(), openrouter(), localModels()])
  return { claude: a, codex: b, openrouter: c, local: d?.length ?? null }
}

export interface CodexModel { id: string; note: string; efforts: string[] }

/** Read from Codex itself, so new models show up on their own. */
export async function codexModels(command: Command | null = findCodex()): Promise<CodexModel[]> {
  if (!command) throw new Error('Codex was not found on this computer')
  try {
    const { models } = JSON.parse((await run(command, ['debug', 'models'], { timeoutMs: 15_000 })).out) as { models: Record<string, any>[] }
    const usable = models.filter((m) => typeof m.slug === 'string' && m.visibility === 'list').map((m) => ({
      id: m.slug as string, note: String(m.description ?? ''),
      // "ultra" and the like start helpers of their own, which are turned off here.
      efforts: EFFORTS.filter((e) => (m.supported_reasoning_levels ?? []).some((l: any) => (l?.effort ?? l) === e)),
    }))
    if (usable.length) return usable
  } catch { /* said below */ }
  throw new Error('Codex did not list its models. Update it and try again')
}
