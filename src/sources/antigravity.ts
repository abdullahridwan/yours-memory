import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs'
import { isAbsolute, join, normalize, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { geminiDir } from '../config.ts'
import type { RawTurn, Source, SourceUnit } from '../types.ts'
import { cleanUserText, head, readLines, safeHead, safeTail } from './text.ts'

const VARIANTS = ['antigravity', 'antigravity-cli', 'antigravity-ide']
const FILE_TOOLS = ['read_file', 'edit_file', 'write_file']
const REFUSED = /permission (was )?denied by|denied by (the )?user|user (denied|rejected|declined)/i

type Call = { name: string; args?: Record<string, unknown> }
type Line = {
  step_index: number; source: string; type: string; status: string; created_at: string
  content?: string; tool_calls?: Call[]; exit_code?: number
}

/** Tool args are sometimes JSON strings inside strings. */
function unquote(v: unknown): string {
  if (typeof v !== 'string') return ''
  if (v.length < 2 || !v.startsWith('"') || !v.endsWith('"')) return v
  try { return String(JSON.parse(v)) } catch { return v.slice(1, -1) }
}

function folder(v: string): string | null {
  try {
    const p = v.startsWith('file:') ? fileURLToPath(v) : v
    if (!isAbsolute(p)) return null
    const n = normalize(p)
    const inBrain = VARIANTS.some(x => n.startsWith(join(geminiDir(), x, 'brain') + sep))
    return inBrain ? null : n
  } catch { return null }
}

const unique = (values: (string | null)[]) => [...new Set(values.filter((v): v is string => v !== null))]

function callPaths(call: Call): string[] {
  const args = call.args ?? {}
  if (FILE_TOOLS.includes(call.name)) return unique([folder(unquote(args.Path))])
  if (call.name !== 'run_command') return []
  const cds = unquote(args.CommandLine).matchAll(/(?:^|&&|;)\s*cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&]+))/g)
  return unique([unquote(args.Cwd), ...[...cds].map(m => m[1] ?? m[2] ?? m[3])].map(folder))
}

function toolTurn(call: Call, o: Line): { text: string; failed: boolean } | null {
  const isCommand = call.name === 'run_command'
  if (!isCommand && !FILE_TOOLS.includes(call.name)) return null
  const output = (o.content ?? '').replace(/^(?:(?:Created|Completed) At:.*\n)+/, '').trim()
  const failed = (o.status === 'ERROR' || (o.exit_code ?? 0) !== 0) && !REFUSED.test(output)
  const what = isCommand
    ? safeHead(unquote(call.args?.CommandLine), 200)
    : `${call.name} ${safeHead(unquote(call.args?.Path), 200)}`
  const rest = isCommand || failed ? safeTail(output, Math.max(0, 599 - what.length)) : ''
  return { text: head(rest ? `${what}\n${rest}` : what, 600), failed }
}

/** Opens without creating side files: a database nobody has open is read as immutable. */
function openSummaries(path: string): DatabaseSync {
  if (existsSync(`${path}-wal`)) return new DatabaseSync(path, { readOnly: true })
  const url = pathToFileURL(path)
  url.searchParams.set('immutable', '1')
  return new DatabaseSync(url.href, { readOnly: true })
}

/** The workspace folder Antigravity recorded, and whether an agent (not a person) ran the conversation. */
function summary(variant: string, id: string): { workspace: string | null; byAgent: boolean } {
  const path = join(geminiDir(), variant, 'conversation_summaries.db')
  const none = { workspace: null, byAgent: false }
  if (!existsSync(path)) return none
  let db: DatabaseSync | undefined
  try {
    db = openSummaries(path)
    const row = db.prepare('SELECT workspace_uris, parent_conversation_id, agent_name FROM conversation_summaries WHERE conversation_id = ?').get(id)
    if (!row) return none
    let uris: unknown = []
    try { uris = JSON.parse(String(row.workspace_uris || '[]')) } catch { /* no workspace */ }
    const first = Array.isArray(uris) && typeof uris[0] === 'string' ? folder(uris[0]) : null
    return { workspace: first, byAgent: Boolean(row.parent_conversation_id || row.agent_name) }
  } catch {
    return none
  } finally {
    db?.close()
  }
}

/** A conversation another agent started opens with a system message, not with a person. */
function startedByAgent(path: string): boolean {
  const buf = Buffer.alloc(256)
  const fd = openSync(path, 'r')
  try {
    const start = buf.toString('utf8', 0, readSync(fd, buf, 0, buf.length, 0)).split('\n')[0]
    return /"type":\s*"SYSTEM_MESSAGE"/.test(start)
  } finally { closeSync(fd) }
}

export const source: Source = {
  agent: 'antigravity',

  async list(sinceMs) {
    const units: SourceUnit[] = []
    for (const variant of VARIANTS) {
      const brain = join(geminiDir(), variant, 'brain')
      let ids: string[]
      try { ids = readdirSync(brain) } catch { continue }
      for (const id of ids) {
        const path = join(brain, id, '.system_generated', 'logs', 'transcript.jsonl')
        try {
          const s = statSync(path)
          if (s.mtimeMs >= sinceMs) units.push({ id: `${variant}/${id}`, path, mtimeMs: s.mtimeMs, size: s.size })
        } catch { /* a conversation without a transcript */ }
      }
    }
    return units
  },

  async read(unit, cursor) {
    const [variant, sessionId] = unit.id.split('/')
    const from = Number(cursor) || 0
    const { lines, next } = await readLines(unit.path, from)
    const info = summary(variant, sessionId)
    const finishes = lines.some(l => /"tool_calls":\[[^\n]*"name":"finish"/.test(l.text))
    if (info.byAgent || finishes || startedByAgent(unit.path)) return { turns: [], cursor: String(next) }

    const turns: RawTurn[] = []
    let calls: Call[] = []
    let callStep = 0
    let callStart = 0
    let answered = 0
    for (const { text: raw, start } of lines) {
      let o: Line
      try { o = JSON.parse(raw) } catch { continue }
      if (!o || typeof o !== 'object') continue
      const add = (role: RawTurn['role'], text: string, paths: string[], cwd = info.workspace, failed?: boolean) => {
        const createdAt = Date.parse(o.created_at)
        if (!text || Number.isNaN(createdAt)) return
        turns.push({
          agent: 'antigravity', sessionId, key: `${o.step_index}:${o.type}:${o.created_at}`,
          role, text, createdAt, cwd, paths, ...(failed === undefined ? {} : { failed }),
        })
      }
      if (o.source === 'USER_EXPLICIT' && o.type === 'USER_INPUT') {
        calls = []
        if (o.status !== 'DONE') continue
        const content = o.content ?? ''
        const request = /<USER_REQUEST>([\s\S]*?)(?:<\/USER_REQUEST>|$)/.exec(content)?.[1] ?? content
        const active = /^\s*Active Document:\s*(.+?)(?:\s+\(LANGUAGE_\w+\))?\s*$/m.exec(content)?.[1]
        add('user', safeHead(cleanUserText(request).trim(), 8000), unique([folder(active ?? '')]))
      } else if (o.source === 'MODEL' && o.type === 'PLANNER_RESPONSE') {
        calls = o.tool_calls ?? []
        callStep = o.step_index
        callStart = start
        answered = 0
        if (o.status === 'DONE') add('agent', safeTail((o.content ?? '').trim(), 4000), unique(calls.flatMap(callPaths)))
      } else if (o.source === 'MODEL' && o.type === 'GENERIC') {
        const call = calls[o.step_index - callStep - 1]
        if (!call) continue
        answered++
        if (o.status !== 'DONE' && o.status !== 'ERROR') continue
        const result = toolTurn(call, o)
        if (!result) continue
        const cwd = folder(unquote(call.args?.Cwd)) ?? info.workspace
        add('tool', result.text, callPaths(call), cwd, result.failed)
      }
    }
    // Results do not name their tool, so keep an unanswered call to be read again with them.
    return { turns, cursor: String(answered < calls.length ? callStart : next) }
  },
}
