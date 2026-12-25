// Hermes Agent sessions: <home>/state.db and <home>/profiles/<name>/state.db (SQLite, WAL).
import { createHash } from 'node:crypto'
import { readdirSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { RawTurn, ReadResult, Source, SourceUnit } from '../../types.ts'
import { cleanUserText, head, safeHead, safeTail } from '../shared/text.ts'
import { settings } from './settings.ts'

type Row = Record<string, unknown>

const BATCH = 500
const AUTOMATED = new Set(['cron', 'tool', 'subagent', 'oneshot', 'batch', 'rl', 'api_server', 'webhook', 'kanban'])
const LOCAL = new Set(['cli', 'tui', 'gui', 'desktop', 'acp', 'local'])
// Text Hermes itself writes into user rows: compaction handoffs, notices and nudges.
const RUNTIME_TEXT = /^(\[(CONTEXT|PRIOR CONTEXT|System|IMPORTANT:|ASYNC DELEGATION|Your active task list)|Cronjob Response: )/
const STAMP = /^(\[(?:[A-Z][a-z]{2} \d{4}-\d\d-\d\d \d\d:\d\d:\d\d[^\]\n]*|\d{4}-\d\d-\d\dT[^\]\n]+)\]\s*)+/
const REFUSED = /permission denied by|denied by (the )?user|user (denied|rejected)|not approved|approval[_ ]required|"status": ?"blocked"|BLOCKED:/i

const str = (v: unknown) => (typeof v === 'string' ? v : '')
const decoder = new TextDecoder()

function json(s: unknown): any {
  try { return JSON.parse(str(s)) } catch { return null }
}

/** Visible text of a content column, which may hold multimodal parts as JSON. */
function contentText(v: unknown): string {
  let s = str(v)
  const marked = s.startsWith('\0json:')
  if (marked) s = s.slice(6)
  if (!marked && !/^\s*\[\s*\{\s*"type"/.test(s)) return s
  const parsed = json(s)
  if (parsed === null) return s
  return [parsed].flat()
    .map(p => (typeof p === 'string' ? p : /image|audio/.test(str(p?.type)) ? '' : str(p?.text)))
    .filter(Boolean).join('\n')
}

function userText(row: Row): string {
  const presentation = json(row.display_metadata)?.presentation
  if (presentation === 'notice' || (row.display_kind && presentation !== 'user')) return ''
  if (row._compressed_summary || row.observed) return ''
  const raw = contentText(row.content)
    .replace(/<memory-context>[\s\S]*?(<\/memory-context>|$)/g, '')
    .trim().replace(STAMP, '')
  if (RUNTIME_TEXT.test(raw)) return ''
  return safeHead(cleanUserText(raw).trim(), 8000)
}

function calls(v: unknown): { id: string; name: string; args: Row }[] {
  const list = json(v)
  if (!Array.isArray(list)) return []
  return list.map(c => ({
    id: str(c?.id || c?.call_id),
    name: str(c?.function?.name || c?.name),
    args: json(c?.function?.arguments) ?? {},
  }))
}

const absolute = (p: string) => (isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p)) && !p.startsWith('/dev/')

function pathsOf(args: Row): string[] {
  const found = ['path', 'file_path', 'workdir', 'cwd'].map(k => str(args[k]))
  for (const m of str(args.patch).matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)) found.push(m[1]!.trim())
  return [...new Set(found.filter(absolute))]
}

function failed(content: string): boolean {
  if (REFUSED.test(content)) return false
  const r = json(content)
  if (!r || typeof r !== 'object') return false
  return (typeof r.exit_code === 'number' && r.exit_code !== 0) || r.success === false || Boolean(r.error)
}

function columns(db: DatabaseSync, table: 'sessions' | 'messages', wanted: string[]): string[] {
  const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(r => str(r.name)))
  return wanted.filter(c => have.has(c))
}

/**
 * Which chat a session belongs to, or null when no person typed in it.
 * parent_session_id alone is ambiguous: compression splits, branches and resets are the same person
 * carrying on, delegation is not. Delegates carry model_config._delegate_from or a 'subagent' source.
 * Unmarked children from older versions count only if the parent ended for a reason that hands the
 * chat on, and the child did not start before that. Compression and branch children keep the first
 * session's id, so the history Hermes copies into them is stored once.
 */
function lineage(sessions: Map<string, Row>, id: string, seen = new Set<string>()): { id: string; chain: string[] } | null {
  const s = sessions.get(id)
  if (!s || id.startsWith('cron_') || AUTOMATED.has(str(s.source)) || AUTOMATED.has(str(s.created_source))) return null
  seen.add(id)
  const own = { id, chain: [id] }
  const config = json(s.model_config) ?? {}
  if (config._reset_from || config._chat_adopted) return own
  if (config._delegate_from) return null
  const parentId = str(s.parent_session_id)
  if (!parentId || seen.has(parentId)) return own
  const parent = sessions.get(parentId)
  if (!parent) return config._branched_from ? own : null
  const reason = str(parent.end_reason)
  if (!config._branched_from) {
    const early = typeof parent.ended_at === 'number' && Number(s.started_at) < parent.ended_at - 1
    if (early || !/^(compression|branched|session_reset|session_switch|new_session)$/.test(reason)) return null
    if (reason !== 'compression' && reason !== 'branched') return own
  }
  const up = lineage(sessions, parentId, seen)
  return up && { id: up.id, chain: [...up.chain, id] }
}

function readDb(path: string, cursor: string | null): ReadResult {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout = 2000')
    const sCols = columns(db, 'sessions', ['id', 'source', 'created_source', 'model_config', 'parent_session_id',
      'started_at', 'ended_at', 'end_reason', 'cwd', 'git_repo_root'])
    const mCols = columns(db, 'messages', ['id', 'session_id', 'role', 'content', 'tool_call_id', 'tool_calls',
      'tool_name', 'timestamp', 'observed', 'active', 'compacted', '_compressed_summary', 'display_kind',
      'display_metadata'])
    if (!sCols.includes('id') || !['id', 'session_id', 'role', 'content', 'timestamp'].every(c => mCols.includes(c))) {
      return { turns: [], cursor: cursor ?? '0' }
    }
    // One read transaction, so sessions and messages come from the same moment.
    db.exec('BEGIN')
    const sessions = new Map(db.prepare(`SELECT ${sCols.join(', ')} FROM sessions`).all().map(r => [str(r.id), r as Row]))
    let last = Number(cursor) || 0
    if (last > Number(db.prepare('SELECT max(id) AS n FROM messages').get()?.n ?? 0)) last = 0

    // Hermes marks multimodal content with a leading NUL, which node:sqlite would cut a string at.
    const select = mCols.map(c => (c === 'content' ? 'CAST(content AS BLOB) AS content' : c))
    const next = db.prepare(`SELECT ${select.join(', ')} FROM messages WHERE id > ? ORDER BY id LIMIT ${BATCH}`)
    const withCalls = mCols.includes('tool_calls')
      ? db.prepare('SELECT tool_calls FROM messages WHERE session_id = ? AND tool_calls IS NOT NULL')
      : null
    const cache = new Map<string, Map<string, ReturnType<typeof calls>[number]>>()
    const callsOf = (id: string) => {
      let known = cache.get(id)
      if (!known) {
        known = new Map(withCalls?.all(id).flatMap(r => calls(r.tool_calls)).map(c => [c.id, c]))
        cache.set(id, known)
      }
      return known
    }
    const touchesFiles = (chain: string[]) =>
      chain.some(id => [...callsOf(id).values()].some(c => pathsOf(c.args).length))

    const turns: RawTurn[] = []
    for (let rows = next.all(last); rows.length; rows = next.all(last)) {
      for (const m of rows as Row[]) {
        last = Number(m.id)
        m.content = m.content instanceof Uint8Array ? decoder.decode(m.content) : ''
        // active=0 without compacted=1 is an undone or rewound row.
        if (m.active === 0 && !m.compacted) continue
        const sid = str(m.session_id)
        const chat = lineage(sessions, sid)
        if (!chat) continue
        const s = sessions.get(sid)!
        const cwd = str(s.cwd) || str(s.git_repo_root) || null
        if (!cwd && s.source && !LOCAL.has(str(s.source)) && !touchesFiles(chat.chain)) continue

        const role = m.role === 'assistant' ? 'agent' : m.role === 'user' || m.role === 'tool' ? m.role : null
        if (!role) continue
        let text = ''
        let paths: string[] = []
        let isFailed = false
        if (role === 'user') text = userText(m)
        else if (role === 'agent') {
          if (!m._compressed_summary && !m.display_kind) {
            const said = contentText(m.content).trim()
            if (!RUNTIME_TEXT.test(said)) text = safeTail(said, 4000)
          }
          paths = [...new Set(calls(m.tool_calls).flatMap(c => pathsOf(c.args)))]
        } else {
          const result = contentText(m.content)
          const call = callsOf(sid).get(str(m.tool_call_id))
          const what = call ? str(call.args.command) || str(call.args.path) || str(call.args.file_path) : ''
          paths = call ? pathsOf(call.args) : []
          isFailed = failed(result)
          const label = `${str(m.tool_name) || call?.name || 'tool'}: ${safeHead(what, 200)}`
          text = head(`${label}\n${safeTail(result, Math.max(0, 599 - label.length))}`, 600)
        }
        if (!text) continue
        // Compaction re-inserts retained messages under new row ids with the same time and content.
        const key = createHash('sha1')
          .update(JSON.stringify([m.role, m.timestamp, m.content, m.tool_call_id ?? null])).digest('hex')
        const turn: RawTurn = {
          agent: 'hermes', sessionId: chat.id, key, role, text,
          createdAt: Math.round(Number(m.timestamp) * 1000), cwd, paths,
        }
        if (isFailed) turn.failed = true
        turns.push(turn)
      }
    }
    return { turns, cursor: String(last) }
  } finally {
    db.close()
  }
}

/** The database plus its write-ahead log, where new messages land first. */
function unit(path: string): SourceUnit | null {
  try {
    const main = statSync(path)
    let { mtimeMs, size } = main
    try {
      const wal = statSync(`${path}-wal`)
      if (wal.size > 0) {
        mtimeMs = Math.max(mtimeMs, wal.mtimeMs)
        size += wal.size
      }
    } catch {}
    return { id: `hermes:${path}`, path, mtimeMs, size }
  } catch {
    return null
  }
}

export const source: Source = {
  agent: 'hermes',
  async list(sinceMs) {
    const root = settings.home()
    const paths = [join(root, 'state.db')]
    try {
      for (const name of readdirSync(join(root, 'profiles'))) paths.push(join(root, 'profiles', name, 'state.db'))
    } catch {}
    return paths.map(unit).filter(u => u !== null).filter(u => u.mtimeMs >= sinceMs)
  },
  async read(u, cursor) {
    return readDb(u.path, cursor)
  },
}
