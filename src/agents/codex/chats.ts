import { createReadStream } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import type { RawTurn, ReadResult, Source, SourceUnit } from '../../types.ts'
import { cleanUserText, eachLine, safeHead, safeTail } from '../shared/text.ts'
import { settings } from './settings.ts'

type Obj = Record<string, any>
type Call = { key: string; text: string; paths: string[]; createdAt: number; cwd: string | null }
/** The cursor is this as JSON: byte offset, latest folder, tool calls still waiting for output. */
type State = { o: number; cwd: string | null; calls: Record<string, Call> }

const ROOTS = ['sessions', 'archived_sessions']
const PATCH_FILE = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+?)\s*$/gm
const INJECTED = /^\s*(# AGENTS\.md instructions|<(environment_context|user_instructions|permissions|turn_aborted|recommended_plugins|skill|subagent_notification)\b)/

const parse = (s: string): any => { try { return JSON.parse(s) } catch { return null } }

async function files(): Promise<string[]> {
  const out: string[] = []
  for (const root of ROOTS) {
    const dir = join(settings.home(), root)
    const names = await readdir(dir, { recursive: true }).catch(() => [] as string[])
    for (const n of names) if (n.endsWith('.jsonl')) out.push(join(dir, n))
  }
  return out
}

async function firstLine(path: string): Promise<string> {
  const input = createReadStream(path, 'utf8')
  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) return line
    return ''
  } finally { input.destroy() }
}

/** True for anything a person did not drive: subagents, guardian reviews, exec runs. */
export function isAutomated(meta: Obj): boolean {
  return !!meta.parent_thread_id || (!!meta.thread_source && meta.thread_source !== 'user')
    || (typeof meta.source === 'object' && meta.source !== null) || meta.source === 'exec'
}

/** A fork copies its parent's history under a new session id, so those ids are skipped. */
async function inheritedIds(meta: Obj): Promise<Set<string>> {
  const ids = new Set<string>()
  if (!meta.forked_from_id) return ids
  const parent = (await files()).find(f => f.endsWith(`-${meta.forked_from_id}.jsonl`))
  if (!parent) return ids
  for await (const { text } of eachLine(parent, 0)) {
    const p = parse(text)?.payload
    for (const id of [p?.id, p?.call_id]) if (typeof id === 'string') ids.add(id)
  }
  return ids
}

/** Only what the person typed; empty when the message is injected context. */
export function userText(p: Obj): string {
  const content: Obj[] = Array.isArray(p.content) ? p.content : []
  const kinds: string[] | undefined = p.internal_chat_message_metadata_passthrough?.content_item_kinds
  const parts: string[] = []
  content.forEach((c, i) => {
    let t: string = c?.type === 'input_text' ? c.text ?? '' : ''
    if (kinds && kinds[i] !== 'user.text') return
    if (/^\s*<\/?image\b/.test(t) || INJECTED.test(t)) return
    if (/^\s*# Files (mentioned|pasted)/.test(t)) t = t.split(/^## My request[^\n]*$/m)[1] ?? ''
    const reply = /^\s*<send_user_message_question_reply[^>]*>([\s\S]*?)<\/send_user_message_question_reply>/.exec(t)
    if (reply) {
      const list = parse(reply[1])
      t = Array.isArray(list) ? list.map(a => [a?.answer].flat().filter(x => typeof x === 'string').join(', ')).join('\n') : ''
    }
    if (t.trim()) parts.push(t)
  })
  return safeHead(cleanUserText(parts.join('\n')).trim(), 8000)
}

/** String literals assigned to `cmd` inside an exec script. */
function scriptCommands(src: string): string[] {
  const re = /\bcmd["']?\s*:\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)/g
  return [...src.matchAll(re)].map(m => m[1].slice(1, -1)
    .replace(/\\(.)/g, (_, c) => c === 'n' ? '\n' : c === 't' ? '\t' : c))
}

function toolCall(p: Obj, cwd: string | null): { text: string; paths: string[] } | null {
  let input = ''
  let commands: string[] = []
  let dir = cwd
  if (p.type === 'custom_tool_call') {
    if (p.name !== 'exec' && p.name !== 'apply_patch') return null
    input = String(p.input ?? '')
    commands = scriptCommands(input)
  } else {
    if (!/^(shell|shell_command|exec_command|apply_patch)$/.test(p.name)) return null
    const a = parse(p.arguments) ?? {}
    const c = a.cmd ?? a.command
    input = String(a.input ?? (Array.isArray(c) ? c.join(' ') : c ?? ''))
    commands = [input]
    dir = a.workdir ?? cwd
  }
  const paths: string[] = []
  if (input.includes('*** Begin Patch')) {
    const plain = input.replace(/\\(\\|n|"|')/g, (_, c) => c === 'n' ? '\n' : c)
    for (const m of plain.matchAll(PATCH_FILE)) {
      if (isAbsolute(m[1])) paths.push(m[1])
      else if (dir) paths.push(resolve(dir, m[1]))
    }
    commands = commands.filter(c => !c.startsWith('*** Begin Patch'))
  }
  const unique = [...new Set(paths)]
  const text = [...commands, unique.length ? `patch ${unique.join(', ')}` : ''].filter(Boolean).join('\n')
  // Redacted here already: a waiting call is stored in the cursor.
  return text ? { text: safeHead(text, 600), paths: unique } : null
}

function nonZero(v: unknown, depth = 0): boolean {
  if (!v || typeof v !== 'object' || depth > 2) return false
  const code = (v as Obj).exit_code ?? (v as Obj).metadata?.exit_code
  if (typeof code === 'number' && code !== 0) return true
  return Object.values(v).some(x => nonZero(x, depth + 1))
}

export function outputFailed(output: unknown): boolean {
  const parts: string[] = Array.isArray(output) ? output.map(c => String(c?.text ?? '')) : [String(output ?? '')]
  if (parts.some(t => nonZero(parse(t)) || /^(Exit code:|Process exited with code) *-?[1-9]/m.test(t))) return true
  return parts[0].startsWith('Script failed') && !/rejected|aborted by user|denied|not approved/i.test(parts.join('\n'))
}

async function list(sinceMs: number): Promise<SourceUnit[]> {
  const units: SourceUnit[] = []
  for (const path of await files()) {
    const s = await stat(path).catch(() => null)
    if (s?.isFile() && s.mtimeMs >= sinceMs) units.push({ id: basename(path), path, mtimeMs: s.mtimeMs, size: s.size })
  }
  return units
}

async function read(unit: SourceUnit, cursor: string | null): Promise<ReadResult> {
  const unchanged = { turns: [], cursor: cursor ?? '' }
  const first = parse(await firstLine(unit.path).catch(() => ''))
  if (first?.type !== 'session_meta') return unchanged
  const meta: Obj = first.payload ?? {}
  // A hook receives the thread's session_id, which equals id for every session a person drives.
  const sessionId: string | undefined = meta.session_id ?? meta.id
  if (!sessionId) return unchanged
  const size = (await stat(unit.path)).size
  if (isAutomated(meta)) return { turns: [], cursor: JSON.stringify({ o: size, cwd: null, calls: {} }) }

  let state: State = parse(cursor ?? '') ?? { o: 0, cwd: null, calls: {} }
  if (size < state.o) state = { o: 0, cwd: null, calls: {} }
  let cwd = state.cwd ?? meta.cwd ?? null
  const calls = state.calls
  let next = state.o
  let skip: Set<string> | undefined
  const turns: RawTurn[] = []

  for await (const { text: line, start, next: end } of eachLine(unit.path, state.o)) {
    next = end
    skip ??= await inheritedIds(meta)
    const o = parse(line)
    const p: Obj | undefined = o?.payload
    if (!p) continue
    if (o.type === 'turn_context') cwd = p.cwd ?? cwd
    if (o.type !== 'response_item' || skip.has(p.id) || skip.has(p.call_id)) continue
    const createdAt = Date.parse(o.timestamp)
    if (Number.isNaN(createdAt)) continue
    const key = String(p.id ?? p.call_id ?? (o.ordinal != null ? `o${o.ordinal}` : `b${start}`))
    const turn = { agent: 'codex' as const, sessionId, key, createdAt, cwd, paths: [] as string[] }

    if (p.type === 'message' && p.role === 'user') {
      const text = userText(p)
      if (text) turns.push({ ...turn, role: 'user', text })
    } else if (p.type === 'message' && p.role === 'assistant') {
      const content: Obj[] = Array.isArray(p.content) ? p.content : []
      const text = content.filter(c => c.type === 'output_text').map(c => c.text).join('\n').trim()
      if (text) turns.push({ ...turn, role: 'agent', text: safeTail(text, 4000) })
    } else if (p.type === 'function_call' || p.type === 'custom_tool_call') {
      const call = toolCall(p, cwd)
      if (call) calls[p.call_id ?? key] = { key, createdAt, cwd, ...call }
    } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
      const call = calls[p.call_id]
      if (!call) continue
      delete calls[p.call_id]
      turns.push({ ...turn, ...call, role: 'tool', failed: outputFailed(p.output) })
    }
  }
  // Calls that never got output (aborted turns) must not grow the cursor forever.
  for (const id of Object.keys(calls).slice(0, -20)) delete calls[id]
  return { turns, cursor: JSON.stringify({ o: next, cwd, calls }) }
}

export const source: Source = { agent: 'codex', list, read }
