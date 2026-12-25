import { isDeepStrictEqual } from 'node:util'
import { check, isObj, ourHook, styleOf, Unexpected } from './edit.ts'
import type { Ctx, Format, Obj } from './edit.ts'

/** Edits a JSON settings object in place. */
function editJson(root: Obj, ctx: Ctx, rootKey: string, grouped: boolean): void {
  const { agent, events: ours, known, want } = ctx
  if (root[rootKey] === undefined) {
    if (!want) return
    root[rootKey] = {}
    ctx.made(rootKey)
  }
  const events = root[rootKey]
  check(isObj(events), `"${rootKey}" is not an object`)

  const mine = (h: unknown) => ourHook(h, agent, known) !== null
  let removed = false
  const names = new Set([...Object.keys(events), ...(want ? ours.map(e => e[0]) : [])])
  for (const event of names) {
    const moment = want ? ours.find(e => e[0] === event)?.[1] : undefined
    let list = events[event]
    if (list === undefined) {
      list = events[event] = []
      ctx.made(`${rootKey}.${event}`)
    }
    if (!Array.isArray(list)) { check(!moment, `"${event}" is not a list`); continue }

    const found: { list: any[]; i: number }[] = []
    for (const entry of list) {
      const inner = grouped ? entry?.hooks : list
      if (!Array.isArray(inner)) continue
      inner.forEach((h, i) => { if (mine(h)) found.push({ list: inner, i }) })
      if (!grouped) break
    }
    const next = moment ? want!(event, moment) : null
    if (next && found.length === 1) { found[0].list[found[0].i] = next; continue }
    for (const f of found.reverse()) {
      f.list.splice(f.i, 1)
      removed = true
      if (grouped && !f.list.length) list.splice(list.findIndex((g: Obj) => g?.hooks === f.list), 1)
    }
    if (next) list.push(grouped ? { hooks: [next] } : next)
    else if (found.length && !list.length && ctx.drop(`${rootKey}.${event}`)) delete events[event]
  }
  if (!want && removed && !Object.keys(events).length && ctx.drop(rootKey)) delete root[rootKey]
}

/** Numbers JavaScript would rewrite (long ids, 1.0) keep their exact text. */
const parseJson = (text: string) => JSON.parse(text, ((_key: string, value: unknown, at: { source: string }) =>
  typeof value === 'number' && String(value) !== at.source ? (JSON as any).rawJSON(at.source) : value) as (key: string, value: unknown) => unknown)

/** rootKey holds the events. grouped: each event lists groups that each hold hooks, as in Claude Code. */
export const jsonFormat = (rootKey: string, grouped: boolean): Format => ({
  rewrite(before, ctx) {
    const { bom, body, eol } = styleOf(before)
    const parse = () => body.trim() ? parseJson(body) : {}
    let root: any
    try { root = parse() } catch { throw new Unexpected('it is not valid JSON') }
    check(isObj(root), 'the top level is not an object')
    editJson(root, ctx, rootKey, grouped)
    if (isDeepStrictEqual(root, parse())) return before
    const indent = body.match(/^([ \t]+)\S/m)?.[1] ?? 2
    const out = JSON.stringify(root, null, indent) + (body.trim() && !body.endsWith('\n') ? '' : '\n')
    return bom + out.replaceAll('\n', eol)
  },
  handlers(text, event) {
    const list = JSON.parse(text)?.[rootKey]?.[event]
    if (!Array.isArray(list)) return []
    return grouped ? list.flatMap(g => g?.hooks ?? []) : list
  },
})
