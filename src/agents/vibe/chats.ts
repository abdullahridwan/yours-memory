// Mistral Vibe chats, from its desktop app and its CLI: <home>/logs/session/unified/<id>/.
// A chat is a snapshot (CURRENT -> generations/<n>/manifest.json -> chunks) plus a journal of what came after it.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import type { RawTurn, ReadResult, Source, SourceUnit } from '../../types.ts'
import { BENIGN, DENIED, describe, excerpt, pathsOf } from '../shared/steps.ts'
import { cleanUserText, eachLine, head, safeHead } from '../shared/text.ts'
import { home } from './settings.ts'

type Json = Record<string, any>

const FORMAT = 'mistral.vibe.unified-session-store/v1'
/** Entries are read again when they changed this shortly before the last read. Ones already stored are skipped. */
const OVERLAP = 60_000
const NAMES: Record<string, string> = {
  bash: 'Bash', edit: 'Edit', write_file: 'Write', read_file: 'Read', grep: 'Grep',
  ask_user_question: 'AskUserQuestion', web_search: 'WebSearch', web_fetch: 'WebFetch', spawn: 'Agent',
}

const root = () => join(home(), 'logs', 'session', 'unified')
const json = (path: string): Json => JSON.parse(readFileSync(path, 'utf8'))
const optional = (path: string): Json => { try { return json(path) } catch { return {} } }

function chunk(session: string, digest: string): Json[] {
  const path = join(session, 'chunks', `${digest}.json`)
  const items = existsSync(path) ? json(path) : JSON.parse(gunzipSync(readFileSync(`${path}.gz`)).toString('utf8'))
  return Array.isArray(items) ? items : []
}

interface Chat { entries: Json[]; latestTurn: Json | null; subagent: boolean }

async function load(session: string): Promise<Chat | null> {
  const current = json(join(session, 'CURRENT'))
  if (current.store_format !== FORMAT) return null
  const generation = join(session, 'generations', String(current.generation))
  const manifest = json(join(generation, 'manifest.json'))
  const snapshot = json(join(generation, 'projection-state.json')).snapshot
  const digests: string[] | null = manifest.projection_state?.chunks ?? null
  const entries = new Map<string, Json>()
  const put = (e: Json) => { if (typeof e?.id === 'string') entries.set(e.id, e) }
  for (const e of digests ? digests.flatMap(d => chunk(session, d)) : snapshot?.history?.entries ?? []) put(e)
  let latestTurn: Json | null = snapshot?.latestTurn ?? null

  const journal = join(session, String(manifest.recovery_journal_segment?.path))
  if (existsSync(journal)) {
    for await (const { text } of eachLine(journal, 0)) {
      if (!text.includes('"projection_delta"')) continue
      for (const op of JSON.parse(text).payload?.delta ?? []) {
        if (op.op === 'append_entry' || op.op === 'replace_entry') put(op.entry)
        else if (op.op === 'remove_entry') entries.delete(op.id)
        else if (op.op === 'set_history_entries') { entries.clear(); op.entries.forEach(put) }
        else if (op.op === 'set_envelope') latestTurn = op.state?.latestTurn ?? latestTurn
      }
    }
  }
  const made = optional(join(generation, 'runtime-state.json')).session_metadata
  return { entries: [...entries.values()], latestTurn, subagent: !!made?.subagent_spawn_key }
}

const textOf = (content: unknown): string => !Array.isArray(content) ? ''
  // Marked blocks were added by a hook or by Vibe, not typed.
  : content.filter(b => b?.type === 'text' && typeof b.text === 'string' && !b._meta?.['vibe.hookContext'] && !b._meta?.['vibe.injected'])
    .map(b => b.text).join('\n')

function step(entry: Json): { text: string; paths: string[]; failed: boolean } {
  const name = String(entry.detail?.toolName ?? entry.title ?? 'tool')
  const input: Json = entry.detail?.input && typeof entry.detail.input === 'object' ? entry.detail.input : {}
  const state: Json = entry.state ?? {}
  const result: Json = state.output?.structuredContent ?? {}
  const out = [result.stdout, result.stderr].filter(Boolean).join('\n') || textOf(state.output?.content) || String(state.error?.message ?? '')
  const failed = (state.status === 'failed' || (result.returncode ?? 0) !== 0) && !DENIED.test(out.slice(0, 300)) && !BENIGN.test(String(input.command ?? ''))
  const text = describe(NAMES[name.split('.').at(-1)!] ?? name, input) + (failed ? ` -> FAILED: ${excerpt(out)}` : '')
  return { text: head(text, 600), paths: pathsOf(input), failed }
}

async function read(unit: SourceUnit, cursor: string | null): Promise<ReadResult> {
  const from = Number(cursor) || 0
  const none = { turns: [], cursor: String(from) }
  const meta = optional(join(unit.path, 'meta.json'))
  // Started by a script (vibe -p) or by another chat: nobody typed in it.
  if (optional(join(unit.path, 'owner.json')).entrypoint === 'programmatic' || meta.spawned_by_session_id) return none
  const chat = await load(unit.path)
  if (!chat || chat.subagent) return none

  const cwd = typeof meta.environment?.working_directory === 'string' ? meta.environment.working_directory : null
  const turns: RawTurn[] = []
  let latest = from
  for (const e of chat.entries) {
    // A copied chat brings the messages of the first one with it.
    if (e.generationStatus !== 'completed' || String(e.id).startsWith('imported-')) continue
    const createdAt = Number(e.createdAt)
    const changedAt = Number(e.updatedAt) || createdAt
    if (!createdAt || changedAt < from - OVERLAP) continue
    latest = Math.max(latest, changedAt)
    const add = (role: RawTurn['role'], text: string, more: Partial<RawTurn> = {}) => {
      if (text) turns.push({ agent: 'vibe', sessionId: basename(unit.path), key: e.id, role, text, createdAt, cwd, paths: [], ...more })
    }
    if (e.type === 'message' && e.role === 'user') {
      const text = textOf(e.content)
      if (!/^\s*<started_by_session\b/.test(text)) add('user', safeHead(cleanUserText(text), 8000))
    } else if (e.type === 'message' && e.role === 'assistant') add('agent', safeHead(textOf(e.content).trim(), 4000))
    else if (e.type === 'effect') { const { text, ...more } = step(e); add('tool', text, more) }
  }
  // Running out of usage is not a message in the chat, only the way its last turn ended.
  const last = chat.latestTurn
  const endedAt = Number(last?.completedAt)
  if (last?.status === 'failed' && endedAt && JSON.stringify(last).includes('"usage_limit"')) {
    turns.push({ agent: 'vibe', sessionId: basename(unit.path), key: `limit:${last.id}`, role: 'agent', text: "You've hit your usage limit", createdAt: endedAt, cwd, paths: [] })
    latest = Math.max(latest, endedAt)
  }
  return { turns, cursor: String(latest) }
}

export const source: Source = {
  agent: 'vibe',
  async list(sinceMs) {
    let ids: string[]
    try { ids = readdirSync(root()) } catch { return [] }
    const units: SourceUnit[] = []
    for (const id of ids) {
      const path = join(root(), id)
      try {
        const files = [join(path, 'CURRENT'), ...readdirSync(join(path, 'journal')).map(f => join(path, 'journal', f))].map(f => statSync(f))
        const mtimeMs = Math.max(...files.map(f => f.mtimeMs))
        if (mtimeMs >= sinceMs) units.push({ id: path, path, mtimeMs, size: files.reduce((n, f) => n + f.size, 0) })
      } catch { /* a lock file, or a chat that is just being made */ }
    }
    return units
  },
  read,
}
