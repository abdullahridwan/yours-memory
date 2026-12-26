// Measures how well a model does the checks, on the developer's own messages. Not part of the package.
//   npm run accuracy collect     pick messages from ~/.yours and draft the answers
//   npm run accuracy review      go through the drafts and correct them
//   npm run accuracy run -- --checker openrouter --model qwen/qwen4-35b-a3b --effort none
//   npm run accuracy report      every run so far, best first
// The messages are private: they stay in the data folder, never in this repository. "run" sends them to the chosen model.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { pick } from '../src/ask.ts'
import { claudeMode, createChecker } from '../src/checker.ts'
import { dataDir, dbPath } from '../src/config.ts'
import { cosine, fromBlob } from '../src/embed.ts'
import { parseChoice, readKey } from '../src/engines.ts'
import { CUE, splitStatements } from '../src/statements.ts'
import type { CheckInput, CheckOutput, Checker } from '../src/types.ts'

export type Label = 'rule' | 'decision' | 'none'
export type Link = 'replaces' | 'same' | 'neither'
export type Case = { id: string; reviewed: boolean } & (
  | { type: 'message'; text: string; answer: Label }
  | { type: 'pair'; older: string; newer: string; answer: Link })
export interface Score {
  /** Of the messages worth keeping, how many were kept. */ kept: [number, number]
  /** Of the rest, how many were left out. */ ignored: [number, number]
  /** Of the changes of mind, how many were noticed. */ noticed: [number, number]
  /** Of the pairs where nothing was replaced, how many were left alone. */ spared: [number, number]
  unanswered: number
}
interface Run { name: string; at: string; cases: number; reviewed: number; score: Score; seconds: number; calls: number; failed: number; cost: number | null }

const casesPath = () => join(dataDir(), 'accuracy-cases.json')
const runsPath = () => join(dataDir(), 'accuracy-runs.json')
const load = <T>(path: string, none: T): T => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as T : none)
const save = (path: string, v: unknown) => writeFileSync(path, JSON.stringify(v, null, 2) + '\n', { mode: 0o600 })
const sha = (s: string) => createHash('sha1').update(s).digest('hex').slice(0, 12)
/** A shuffle that comes out the same every time. */
const mixed = <T extends { id: string }>(list: T[]) => list.sort((a, b) => sha(a.id).localeCompare(sha(b.id)))

type Row = Record<string, any>

/** Balanced on purpose: in real use most messages are neither, and a model that kept nothing would look good. */
export function collect(db: DatabaseSync, each = 40): Case[] {
  const items = db.prepare(`SELECT id, turn_id, kind, COALESCE(edited_text, text) text, quote, status, superseded_by, repeat, project_id, embedding, created_at
    FROM items WHERE checked=1 AND kind IN ('rule','decision') AND status!='deleted'`).all() as Row[]
  const quotes = new Map<number, Set<string>>()
  for (const i of items) quotes.set(i.turn_id, (quotes.get(i.turn_id) ?? new Set()).add(i.quote))
  const seen = new Set<string>()
  const message = (text: string, answer: Label): Case[] => {
    const id = `m-${sha(text)}`
    if (seen.has(id)) return []
    seen.add(id)
    return [{ id, type: 'message', text, answer, reviewed: false }]
  }
  // A short "yes, do that" was judged with the message before it, so it says nothing by itself.
  const long = items.filter(i => i.quote.length >= 12 && CUE.test(i.quote))
  const kept = (kind: Label) => long.filter(i => i.kind === kind).flatMap(i => message(i.quote, kind))
  const rules = kept('rule'), decisions = kept('decision')
  const known = new Set(items.map(i => i.quote))
  const rest = (db.prepare("SELECT id, text FROM turns WHERE role='user' AND compiled=1").all() as Row[])
    .flatMap(t => splitStatements(t.text).filter(s => CUE.test(s) && !s.endsWith('?')).slice(0, 8))
    .filter(s => !known.has(s)).flatMap(s => message(s, 'none'))

  const byId = new Map(items.map(i => [i.id, i]))
  const pair = (older: Row, newer: Row, answer: Link): Case => ({ id: `p-${sha(`${older.text}|${newer.quote}`)}`, type: 'pair', older: older.text, newer: newer.quote, answer, reviewed: false })
  const linked = items.flatMap(o => {
    const n = o.superseded_by == null ? undefined : byId.get(o.superseded_by)
    return n && n.quote.length >= 12 ? [pair(o, n, o.repeat ? 'same' : 'replaces')] : []
  })
  // The hard ones: about nearly the same thing, but both still true.
  const active = items.filter(i => i.status === 'active' && i.embedding).map(i => ({ ...i, vec: fromBlob(i.embedding) }) as Row)
  const near: { score: number; c: Case }[] = []
  active.forEach((a, k) => {
    for (const b of active.slice(k + 1)) {
      if (a.project_id !== b.project_id || a.turn_id === b.turn_id) continue
      const score = cosine(a.vec, b.vec)
      if (score < 0.45) continue
      const [older, newer] = a.created_at <= b.created_at ? [a, b] : [b, a]
      if (newer.quote.length >= 12) near.push({ score, c: pair(older, newer, 'neither') })
    }
  })
  near.sort((a, b) => b.score - a.score)
  const once = new Map([...linked, ...near.slice(0, each * 4).map(n => n.c)].reverse().map(c => [c.id, c]))
  const pairs = mixed([...once.values()])
  const some = (answer: Link, n: number) => pairs.filter(p => p.answer === answer).slice(0, n)
  return mixed([
    ...mixed(rules).slice(0, each), ...mixed(decisions).slice(0, each), ...mixed(rest).slice(0, each),
    ...some('replaces', each), ...some('same', Math.ceil(each / 4)), ...some('neither', each),
  ])
}

/** The same size of request as in real use. Ids say nothing about the answer. */
export function batches(cases: Case[]): { input: CheckInput; cases: Case[] }[] {
  const out: { input: CheckInput; cases: Case[] }[] = []
  const messages = cases.filter(c => c.type === 'message'), pairs = cases.filter(c => c.type === 'pair')
  for (let m = 0, p = 0; m < messages.length || p < pairs.length; m += 8, p += 8) {
    const ms = messages.slice(m, m + 8), ps = pairs.slice(p, p + 8)
    out.push({
      cases: [...ms, ...ps],
      input: {
        context: null,
        statements: ms.map((c, i) => ({ id: `s${i}`, text: c.type === 'message' ? c.text : '' })),
        pairs: ps.flatMap((c, i) => (c.type === 'pair' ? [{ id: `p${i}`, older: c.older, newer: c.newer }] : [])),
      },
    })
  }
  return out
}

export const emptyScore = (): Score => ({ kept: [0, 0], ignored: [0, 0], noticed: [0, 0], spared: [0, 0], unanswered: 0 })

/** An answer that never came counts as wrong. */
export function grade(score: Score, cases: Case[], out: CheckOutput | null): void {
  const count = (on: [number, number], right: boolean) => { on[1]++; if (right) on[0]++ }
  let m = 0, p = 0
  for (const c of cases) {
    if (c.type === 'message') {
      const got = out?.items[`s${m++}`]
      if (got === undefined) score.unanswered++
      count(c.answer === 'none' ? score.ignored : score.kept, got !== undefined && (got !== null) === (c.answer !== 'none'))
    } else {
      const id = `p${p++}`
      const got = out?.supersedes[id]
      if (got === undefined) score.unanswered++
      count(c.answer === 'replaces' ? score.noticed : score.spared, got !== undefined && got === (c.answer === 'replaces'))
    }
  }
}

const share = ([right, all]: [number, number]) => (all ? right / all : null)
/** Each of the four counts the same, however many cases it had. */
export function overall(s: Score): number {
  const parts = [s.kept, s.ignored, s.noticed, s.spared].map(share).filter(v => v !== null)
  return parts.length ? parts.reduce((a, b) => a + b, 0) / parts.length : 0
}

async function test(checker: Checker, cases: Case[], progress: (done: number, all: number) => void) {
  const todo = batches(cases)
  const score = emptyScore()
  const errors = new Map<string, number>()
  let next = 0, done = 0, seconds = 0
  const work = async () => {
    while (next < todo.length) {
      const { input, cases } = todo[next++]!
      const from = performance.now()
      let out: CheckOutput | null = null
      try { out = await checker.check(input) } catch (e) {
        const why = (e as Error).message
        errors.set(why, (errors.get(why) ?? 0) + 1)
      }
      seconds += (performance.now() - from) / 1000
      grade(score, cases, out)
      progress(++done, todo.length)
      // Nothing but errors: the setup is wrong, so do not spend more on it.
      if (done === 3 && [...errors.values()].reduce((a, b) => a + b, 0) === 3) throw new Error([...errors.keys()][0])
    }
  }
  await Promise.all(Array.from({ length: checker.mode === 'local' ? 1 : 4 }, work))
  return { score, errors, calls: todo.length, seconds: seconds / todo.length }
}

const percent = (v: number | null) => (v === null ? 'none' : `${Math.round(v * 100)}%`)

function report(runs: Run[]): void {
  if (!runs.length) return console.log('No runs yet.')
  const rows = runs.sort((a, b) => overall(b.score) - overall(a.score)).map(r => [
    r.name, percent(overall(r.score)), percent(share(r.score.kept)), percent(share(r.score.ignored)), percent(share(r.score.noticed)), percent(share(r.score.spared)),
    `${r.seconds.toFixed(1)}s`, r.cost === null ? 'unknown' : `$${(r.cost / r.calls * 1000).toFixed(2)}`, `${r.failed}/${r.calls}`, `${r.reviewed}/${r.cases}`,
  ])
  const head = ['model', 'overall', 'kept', 'ignored', 'noticed', 'spared', 'per call', 'per 1,000', 'failed', 'reviewed']
  const wide = head.map((h, i) => Math.max(h.length, ...rows.map(r => r[i]!.length)))
  for (const r of [head, ...rows]) console.log(r.map((c, i) => c.padEnd(wide[i]!)).join('  '))
  console.log('\nkept: found the rules and decisions. ignored: left out everything else.')
  console.log('noticed: saw a change of mind. spared: did not call it one when both still hold.')
}

async function review(cases: Case[]): Promise<void> {
  const left = cases.filter(c => !c.reviewed)
  console.log(`${cases.length - left.length} of ${cases.length} reviewed. Enter accepts the draft, Esc stops and keeps what you did.\n`)
  for (const [i, c] of left.entries()) {
    console.log(`${i + 1} of ${left.length}`)
    if (c.type === 'message') {
      console.log(`\n  "${c.text}"\n`)
      const all: Label[] = ['rule', 'decision', 'none']
      const got = await pick('What is this?', [
        { label: 'Rule', note: 'Future work must keep following it', value: 'rule' as Label },
        { label: 'Decision', note: 'A choice about this project', value: 'decision' as Label },
        { label: 'Neither', note: 'A question, a task, a complaint, an idea', value: 'none' as Label },
      ], all.indexOf(c.answer))
      if (!got) return
      c.answer = got
    } else {
      console.log(`\n  Before: "${c.older}"\n  After:  "${c.newer}"\n`)
      const all: Link[] = ['replaces', 'same', 'neither']
      const got = await pick('Does the second one cancel the first?', [
        { label: 'Yes', note: 'They cannot both be true', value: 'replaces' as Link },
        { label: 'Same thing', note: 'Said again in other words', value: 'same' as Link },
        { label: 'No', note: 'Both still hold', value: 'neither' as Link },
      ], all.indexOf(c.answer))
      if (!got) return
      c.answer = got
    }
    c.reviewed = true
    save(casesPath(), cases)
  }
  console.log('All reviewed.')
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    checker: { type: 'string' }, model: { type: 'string' }, effort: { type: 'string' }, drafts: { type: 'boolean' }, each: { type: 'string' }, again: { type: 'boolean' },
  } })
  const what = positionals[0]
  if (what === 'collect') {
    const old = load<Case[]>(casesPath(), [])
    if (old.some(c => c.reviewed) && !values.again) throw new Error('You already reviewed some cases. Add --again to pick new ones and keep those.')
    const db = new DatabaseSync(dbPath(), { readOnly: true })
    const kept = old.filter(c => c.reviewed), have = new Set(kept.map(c => c.id))
    const cases = [...kept, ...collect(db, Number(values.each) || 40).filter(c => !have.has(c.id))]
    db.close()
    save(casesPath(), cases)
    const count = new Map<string, number>()
    for (const c of cases) count.set(`${c.type}, ${c.answer}`, (count.get(`${c.type}, ${c.answer}`) ?? 0) + 1)
    console.log(`${cases.length} cases saved in ${casesPath()}`)
    for (const [k, n] of [...count].sort()) console.log(`  ${k}: ${n}`)
    return console.log('The answers are drafts by the model that judged them first. Correct them with: npm run accuracy review')
  }
  if (what === 'report') return report(load<Run[]>(runsPath(), []))
  const cases = load<Case[]>(casesPath(), [])
  if ((what === 'review' || what === 'run') && !cases.length) throw new Error('There are no cases yet. Start with: npm run accuracy collect')
  if (what === 'review') return review(cases)
  if (what !== 'run') return console.log('Use: npm run accuracy collect, review, run or report')

  const use = values.drafts ? cases : cases.filter(c => c.reviewed)
  if (!use.length) throw new Error('No case is reviewed yet. Review some, or add --drafts to score against the unchecked drafts.')
  const choice = parseChoice({ who: values.checker, model: values.model, effort: values.effort ?? 'none' })
  if (!choice) throw new Error('Add --checker openrouter --model <name>, --checker local --model <name>, or --checker claude')
  let cost: number | null = null
  const checker = choice.who === 'claude' ? createChecker(claudeMode())
    : createChecker(choice.who, { engine: choice, key: process.env.OPENROUTER_API_KEY?.trim() || readKey(), onUsage: u => { if (u.cost !== null) cost = (cost ?? 0) + u.cost } })
  if (checker.mode === 'off') throw new Error('Claude was not found')
  const result = await test(checker, use, (done, all) => process.stderr.write(`\r${done} of ${all} calls`))
  process.stderr.write('\r' + ' '.repeat(30) + '\r')
  for (const [why, n] of result.errors) console.log(`${n} failed: ${why}`)
  const failed = [...result.errors.values()].reduce((a, b) => a + b, 0)
  const name = choice.who === 'claude' ? 'Claude Haiku, own account' : `${choice.model} (${choice.who === 'local' ? 'local, ' : ''}${choice.effort})`
  if (choice.who === 'local') cost = 0
  const runs = load<Run[]>(runsPath(), []).filter(r => r.name !== name)
  runs.push({ name, at: new Date().toISOString(), cases: use.length, reviewed: use.filter(c => c.reviewed).length, score: result.score, seconds: result.seconds, calls: result.calls, failed, cost })
  save(runsPath(), runs)
  report(runs)
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await main().catch(e => { console.error((e as Error).message); process.exitCode = 1 })
}
