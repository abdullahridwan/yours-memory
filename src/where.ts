// Which project a stretch of work was really about. An agent is often opened in one folder and works in another,
// so the files in its commands and edits count, and the folder it was opened in only fills the gaps.
import { existsSync } from 'node:fs'
import { userHome } from './config.ts'
import type { DB } from './db.ts'

interface Known { id: number; root: string; is_git: number }
export interface Places {
  /** The project a folder belongs to: src and docs inside a project are that project. */
  top(id: number | null): number | null
  /** A folder the agent made for one chat, which says nothing about the work. */
  throwaway(id: number | null): boolean
  /** Projects named by a path in this text, as top projects. */
  named(text: string): number[]
}

const win = process.platform === 'win32'
const plain = (p: string) => (win ? p.replace(/\\+/g, '/').toLowerCase() : p.replace(/\\ /g, ' '))
/** Codex desktop starts chats without a project in Documents/Codex/<date>/<first words>. */
const THROWAWAY = /\/documents\/codex\/\d{4}-\d\d-\d\d\/[^/]+$/i
export const isThrowaway = (root: string) => THROWAWAY.test(root.replaceAll('\\', '/'))
const NAME_CHAR = /[\w-]/

const MOVE = /\bmv (?:-\w+ )*(["']?)([/~][^"';&|\n]*?)\1 (["']?)([/~][^"';&|\n]*?)\3\s*(?=$|[;&|\n])/g

/** Folders an agent renamed, old path to new, from its own commands. Only where the old folder is gone and the new one is a project. */
function renames(db: DB, known: Known[], full: (p: string) => string): [string, number][] {
  const out: [string, number][] = []
  for (const { text } of db.prepare("SELECT text FROM turns WHERE role='tool' AND text LIKE '%mv %'").iterate() as Iterable<{ text: string }>) {
    for (const m of text.matchAll(MOVE)) {
      const from = full(m[2]!), to = full(m[4]!)
      const project = known.find((p) => p.root === to)
      if (project && from !== to && !existsSync(from)) out.push([from, project.id])
    }
  }
  return out
}

export function placesOf(db: DB): Places {
  const known = (db.prepare('SELECT id, root, is_git FROM projects').all() as unknown as Known[])
    .map((p) => ({ ...p, root: plain(p.root) }))
    // Longest first, so the nearest folder above is found first.
    .sort((a, b) => b.root.length - a.root.length)
  const home = plain(userHome())
  const moved = renames(db, known, (p) => plain(p.replace(/^~(?=\/)/, userHome())).replace(/\/+$/, ''))
  const tops = new Map(known.map((p) => {
    let at = p
    // A repository is its own project, wherever it sits.
    for (let up: Known | undefined; !at.is_git && (up = known.find((k) => at.root.startsWith(`${k.root}/`))); at = up);
    return [p.id, at.id]
  }))
  for (const [from, id] of moved) {
    const old = known.find((p) => p.root === from)
    if (old) tops.set(old.id, tops.get(id)!)
  }
  const roots = [...known.map((p): [string, number] => [p.root, p.id]), ...moved].sort((a, b) => b[0].length - a[0].length)
  const temporary = new Set(known.filter((p) => THROWAWAY.test(p.root)).map((p) => p.id))
  const top = (id: number | null) => (id === null ? null : tops.get(id) ?? id)

  function named(text: string): number[] {
    let rest = plain(text).replace(/(^|[\s"'`=(:])~(?=\/)/g, (_, before: string) => before + home)
    if (!rest.includes('/')) return []
    const found = new Set<number>()
    for (const [root, id] of roots) {
      for (let i = rest.indexOf(root); i >= 0; i = rest.indexOf(root, i + 1)) {
        const end = i + root.length
        if (NAME_CHAR.test(rest[end] ?? '')) continue
        found.add(tops.get(id)!)
        // Blanked, so the folders above it do not count this path again.
        rest = rest.slice(0, i) + ' '.repeat(root.length) + rest.slice(end)
      }
    }
    return [...found]
  }
  return { top, throwaway: (id) => id !== null && temporary.has(id), named }
}

/** Tools that look things up elsewhere: they say nothing about the folder the agent is in. */
const ELSEWHERE = /^(?:mcp__|ToolSearch|Web|AskUserQuestion|Agent|Skill|Task)/
const CHANGES = /^(?:Edit|MultiEdit|Write|NotebookEdit|write_\w*|replace_\w*|edit_\w*|patch)\b|\npatch /
/** Where the work was left, not where a week-long chat began. */
const RECENT = 150

export interface Step { project: number | null; named: number[]; text: 'change' | 'elsewhere' | 'other' }
export const stepOf = (places: Places, project: number | null, text: string): Step => ({
  project: places.top(project), named: places.named(text),
  text: CHANGES.test(text) ? 'change' : ELSEWHERE.test(text) ? 'elsewhere' : 'other',
})

/** sure is false when only the folder the agent was opened in speaks for it. */
export function placeOf(places: Places, opened: number | null, steps: Step[]): { id: number | null; sure: boolean } {
  const votes = new Map<number, number>()
  let sure = false
  for (const step of steps.slice(-RECENT)) {
    const weight = step.text === 'change' ? 3 : 1
    const ids = step.named.length ? step.named : step.text !== 'elsewhere' && step.project !== null ? [step.project] : []
    for (const id of ids) votes.set(id, (votes.get(id) ?? 0) + weight)
    if (step.named.some((id) => !places.throwaway(id))) sure = true
  }
  const ranked = [...votes].sort((a, b) => b[1] - a[1]).map(([id]) => id)
  // A throwaway folder is the project only when real files were made there and nowhere else.
  const made = steps.some((s) => s.text === 'change' && s.named.some(places.throwaway))
  const id = ranked.find((p) => !places.throwaway(p)) ?? (places.throwaway(places.top(opened)) ? (made ? ranked[0]! : null) : places.top(opened))
  return { id, sure }
}
