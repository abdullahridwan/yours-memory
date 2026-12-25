// Shared by the settings editors: finding our own hook in a file, and refusing files that look unexpected.
import { APP } from '../../config.ts'
import type { BriefMoment } from '../../types.ts'
import type { Agent } from '../index.ts'

export type Obj = Record<string, any>

export interface Format {
  /** The new file content, or `before` itself when nothing needs to change. */
  rewrite(before: string | null, ctx: Ctx): string | null
  /** Every hook set for this event, ours or not. */
  handlers(text: string, event: string): unknown[]
}

/** Its message is shown to the person, so it never quotes the file. */
export class Unexpected extends Error {}
export const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)
export function check(ok: boolean, what: string): void { if (!ok) throw new Unexpected(what) }

export type Ctx = {
  agent: Agent
  events: [event: string, moment: BriefMoment][]
  known: string[]
  /** null when uninstalling. */
  want: ((event: string, moment: BriefMoment) => Obj) | null
  /** May an emptied container be removed? Yes unless it was there before we were. */
  drop: (key: string) => boolean
  made: (key: string) => void
}

/** The byte order mark and line endings of a file, so they can be put back. */
export function styleOf(before: string | null): { bom: string; body: string; eol: string } {
  const bom = before?.startsWith('\uFEFF') ? '\uFEFF' : ''
  const body = (before ?? '').slice(bom.length)
  return { bom, body, eol: body.includes('\r\n') ? '\r\n' : '\n' }
}

function words(command: string): string[] {
  const out: string[] = []
  for (const m of command.matchAll(/(?:'[^']*'|"[^"]*"|\\'|[^\s'"\\]|\\)+/g)) {
    out.push(m[0].replace(/'([^']*)'|"([^"]*)"|\\'/g, (_, s, d) => s ?? d ?? "'"))
  }
  return out
}

/** The hook.js path if this handler is ours, else null. Someone else's hook.js is never claimed. */
export function ourHook(handler: unknown, agent: Agent, known: string[]): string | null {
  const h = handler as Obj | null
  if (!h || typeof h.command !== 'string') return null
  let parts: string[]
  if (Array.isArray(h.args)) parts = h.args
  else {
    parts = words(h.command)
    if (parts[0] === 'call') parts.shift()
    parts.shift()
  }
  const [hook, who, moment] = parts
  if (parts.length !== 3 || typeof hook !== 'string' || who !== agent || (moment !== 'session' && moment !== 'prompt')) return null
  const seg = hook.split(/[\\/]/)
  if (seg.at(-1) !== 'hook.js') return null
  const looksOurs = seg.at(-2) === 'dist' && !!seg.at(-3)?.toLowerCase().includes(APP)
  return looksOurs || known.includes(hook) ? hook : null
}
