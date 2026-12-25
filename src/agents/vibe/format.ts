// Vibe reads hooks.toml: a list of [[hooks]] blocks. Only our own blocks are added or removed,
// so everything else in the file stays as it was, letter for letter.
import { isDeepStrictEqual } from 'node:util'
import { parse } from 'smol-toml'
import { check, ourHook, styleOf, Unexpected } from '../shared/edit.ts'
import type { Format, Obj } from '../shared/edit.ts'

const BLOCK = /^\s*\[\[\s*hooks\s*\]\]\s*(#.*)?$/
const HEADER = /^\s*\[/
const EMPTY = /^\s*(#.*)?$/

function read(text: string): { hooks: Obj[]; rest: Obj } {
  let root: Obj
  try { root = parse(text) } catch { throw new Unexpected('it is not valid TOML') }
  const { hooks = [], ...rest } = root
  check(Array.isArray(hooks), '"hooks" is not a list')
  return { hooks, rest }
}

const block = (entry: Obj) => ['[[hooks]]', ...Object.entries(entry).map(([key, value]) => `${key} = ${JSON.stringify(value)}`)]

/** The lines without the blocks at these positions, counted among the [[hooks]] blocks. */
function without(lines: string[], positions: number[], total: number): string[] {
  const starts = lines.flatMap((l, i) => BLOCK.test(l) ? [i] : [])
  check(starts.length === total, 'its hooks are not written as [[hooks]] blocks')
  const out = [...lines]
  for (const p of [...positions].reverse()) {
    let from = starts[p]!
    let to = lines.findIndex((l, i) => i > from && HEADER.test(l))
    if (to < 0) to = lines.length
    // Comments and space at the end belong to what follows.
    while (EMPTY.test(lines[to - 1]!)) to--
    while (from > 0 && !lines[from - 1]!.trim()) from--
    out.splice(from, to - from)
  }
  return out
}

export const format: Format = {
  rewrite(before, { agent, events, known, want }) {
    const { bom, body, eol } = styleOf(before)
    const { hooks, rest } = read(body)
    const mine = hooks.flatMap((h, i) => ourHook(h, agent, known) === null ? [] : [i])
    const wanted = want ? events.map(([event, moment]) => want(event, moment)) : []
    if (isDeepStrictEqual(mine.map(i => ({ ...hooks[i] })), wanted)) return before

    const lines = body.split(/\r?\n/)
    const kept = (mine.length ? without(lines, mine, hooks.length) : lines).join('\n').trimEnd()
    const out = [kept, ...wanted.map(w => block(w).join('\n'))].filter(Boolean).join('\n\n') + '\n'
    const again = read(out)
    check(isDeepStrictEqual(again.rest, rest)
      && isDeepStrictEqual(again.hooks.map(h => ({ ...h })), [...hooks.filter((_, i) => !mine.includes(i)).map(h => ({ ...h })), ...wanted]), 'it could not be rewritten safely')
    return bom + out.replaceAll('\n', eol)
  },
  handlers: (text, event) => read(text).hooks.filter(h => h.type === event),
}
