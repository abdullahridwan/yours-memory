import { readdir, stat } from 'node:fs/promises'
import { join, win32 } from 'node:path'
import type { RawTurn, ReadResult, Source, SourceUnit } from '../../types.ts'
import { redact } from '../../redact.ts'
import { cleanUserText, eachLine, head, safeHead, safeTail } from '../shared/text.ts'
import { BENIGN, DENIED, describe, excerpt, pathsOf } from '../shared/steps.ts'
import { settings } from './settings.ts'

/** How far behind the cursor to look for the call that a new result answers. */
const LOOKBACK = 4 * 1024 * 1024

type Json = Record<string, any>

function parse(line: string): Json | null {
  try {
    const j = JSON.parse(line)
    return j && typeof j === 'object' ? j : null
  } catch {
    return null
  }
}

const blocksOf = (content: unknown): Json[] =>
  typeof content === 'string' ? [{ type: 'text', text: content }]
    : Array.isArray(content) ? content.filter(b => b && typeof b === 'object') : []

const textOf = (content: unknown) =>
  blocksOf(content).filter(b => b.type === 'text' && typeof b.text === 'string').map(b => b.text as string)

/** What the person typed, or '' when the entry is a notice the app wrote. */
function typed(content: unknown): string {
  const text = textOf(content)
    .filter(t => !/^\s*(\[Request interrupted by user|This session is being continued from a previous conversation)/.test(t))
    .join('\n')
  return safeHead(cleanUserText(text), 8000)
}

async function list(sinceMs: number): Promise<SourceUnit[]> {
  const root = join(settings.home(), 'projects')
  const units: SourceUnit[] = []
  const entries = (dir: string) => readdir(dir, { withFileTypes: true }).catch(() => [])
  // Only files directly inside a project folder: subagent logs sit in nested folders.
  for (const folder of await entries(root)) {
    if (!folder.isDirectory()) continue
    for (const file of await entries(join(root, folder.name))) {
      if (!file.isFile() || !file.name.endsWith('.jsonl')) continue
      const path = join(root, folder.name, file.name)
      const info = await stat(path).catch(() => null)
      if (info && info.mtimeMs >= sinceMs) units.push({ id: path, path, mtimeMs: info.mtimeMs, size: info.size })
    }
  }
  return units
}

async function read(unit: SourceUnit, cursor: string | null): Promise<ReadResult> {
  const from = Number(cursor) || 0
  let next = from
  const turns: RawTurn[] = []
  const calls = new Map<string, { name: string; input: Json }>()
  const remember = (j: Json) => {
    for (const b of blocksOf(j.message?.content)) {
      if (b.type === 'tool_use') calls.set(b.id, { name: String(b.name), input: b.input ?? {} })
    }
  }
  let lookedBack = false
  const callFor = async (id: string) => {
    if (!calls.has(id) && !lookedBack && from > 0) {
      lookedBack = true
      for await (const l of eachLine(unit.path, Math.max(0, from - LOOKBACK))) {
        if (l.start >= from) break
        const j = l.text.includes('"tool_use"') ? parse(l.text) : null
        if (j) remember(j)
      }
    }
    return calls.get(id)
  }

  for await (const line of eachLine(unit.path, from)) {
    next = line.next
    const j = parse(line.text)
    if (!j || j.isMeta || j.isSidechain || /^sdk/.test(j.entrypoint ?? '')) continue
    const createdAt = Date.parse(j.timestamp)
    if (!createdAt || typeof j.uuid !== 'string' || typeof j.sessionId !== 'string') continue
    const add = (role: RawTurn['role'], text: string, key = j.uuid as string, paths: string[] = [], failed?: boolean) => {
      if (!text) return
      turns.push({
        agent: 'claude', sessionId: j.sessionId, key, role, text, createdAt,
        cwd: typeof j.cwd === 'string' && j.cwd ? j.cwd : null, paths,
        ...(failed === undefined ? {} : { failed }),
      })
    }

    // A message typed while the agent was working is stored as an attachment, not as a user entry.
    const queued = j.type === 'attachment' ? j.attachment : null
    if (queued?.type === 'queued_command') {
      if (queued.commandMode === 'prompt' && queued.origin?.kind === 'human') add('user', typed(queued.prompt))
    } else if (j.type === 'assistant') {
      remember(j)
      add('agent', safeHead(textOf(j.message?.content).join('\n').trim(), 4000))
    } else if (j.type === 'user' && !j.isCompactSummary && !j.isVisibleInTranscriptOnly) {
      const content = j.message?.content
      const results = blocksOf(content).filter(b => b.type === 'tool_result')
      for (const r of results) {
        const call = await callFor(r.tool_use_id)
        if (!call) continue
        const out = textOf(r.content).join('\n')
        const failed = r.is_error === true && out.startsWith('Exit code') &&
          !DENIED.test(out.slice(0, 300)) && !BENIGN.test(String(call.input.command ?? ''))
        const text = describe(call.name, call.input) + (failed ? ` -> FAILED: ${excerpt(out)}` : '')
        add('tool', head(text, 600), `${j.uuid}:${r.tool_use_id}`, pathsOf(call.input), failed)
      }
      // Absent fields mean an older log. Anything else but a human marker was sent by a program.
      const byPerson = (j.turnOrigin ?? 'human') === 'human' && (j.origin?.kind ?? 'human') === 'human' &&
        j.promptSource !== 'system'
      if (!results.length && byPerson) add('user', typed(content))
    }
  }
  return { turns, cursor: String(next) }
}

export const source: Source = { agent: 'claude', list, read }
