// Hermes keeps hooks in its main config.yaml, so comments and layout have to survive.
import { isDeepStrictEqual } from 'node:util'
import { isMap, isSeq, parseDocument } from 'yaml'
import type { Document } from 'yaml'
import { check, ourHook, styleOf } from '../shared/edit.ts'
import type { Ctx, Format } from '../shared/edit.ts'

function editYaml(doc: Document, ctx: Ctx): void {
  const { agent, events: [[event, moment]], known, want } = ctx
  check(doc.contents == null || isMap(doc.contents), 'the top level is not a mapping')
  const empty = (n: any) => n == null || (n.value === null && !n.items)

  let hooks: any = doc.get('hooks', true)
  if (empty(hooks)) {
    if (!want) return
    hooks = doc.createNode({})
    doc.set('hooks', hooks)
    ctx.made('hooks')
  }
  check(isMap(hooks), '"hooks" is not a mapping')
  let list: any = hooks.get(event, true)
  if (empty(list)) {
    if (!want) return
    list = doc.createNode([])
    hooks.set(event, list)
    ctx.made(`hooks.${event}`)
  }
  check(isSeq(list), `"${event}" is not a list`)

  const found: number[] = []
  list.items.forEach((item: any, i: number) => { if (isMap(item) && ourHook(item.toJSON(), agent, known)) found.push(i) })
  if (want && found.length === 1) {
    const item = list.items[found[0]]
    for (const [k, v] of Object.entries(want(event, moment))) if (String(item.get(k)) !== String(v)) item.set(k, v)
    return
  }
  for (const i of [...found].reverse()) list.delete(i)
  if (want) {
    hooks.flow = false
    list.flow = false
    list.add(doc.createNode(want(event, moment)))
  } else if (found.length) {
    if (!list.items.length && ctx.drop(`hooks.${event}`)) hooks.delete(event)
    if (!hooks.items.length && ctx.drop('hooks')) doc.delete('hooks')
  }
}

/** For comparing documents: a number we added reads back as a bigint. */
const flat = (doc: Document) => JSON.stringify(doc.toJS(), (_, v) => typeof v === 'bigint' || typeof v === 'number' ? String(v) : v)

export const format: Format = {
  rewrite(before, ctx) {
    const { bom, body, eol } = styleOf(before)
    const doc = parseDocument(body, { intAsBigInt: true })
    check(!doc.errors.length, 'it is not valid YAML')
    const old = doc.toJS()
    editYaml(doc, ctx)
    if (isDeepStrictEqual(doc.toJS(), old)) return before
    const indent = body.match(/^( +)[^\s#-]/m)?.[1].length ?? 2
    const seq = body.match(/^( *)[^\s#-][^\n]*:[ \t]*(?:#[^\n]*)?\r?\n(?:[ \t]*(?:#[^\n]*)?\r?\n)*( *)- /m)
    const out = doc.toString({ lineWidth: 0, indent, indentSeq: !seq || seq[2].length > seq[1].length, flowCollectionPadding: false })
    const again = parseDocument(out, { intAsBigInt: true })
    check(!again.errors.length && flat(again) === flat(doc), 'it could not be rewritten safely')
    return bom + (eol === '\n' ? out : out.replace(/\r?\n/g, eol))
  },
  handlers(text, event) {
    const list = parseDocument(text).toJS()?.hooks?.[event]
    return Array.isArray(list) ? list : []
  },
}
