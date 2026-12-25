// One line for each thing an agent did, in the words of Claude Code's tools: the log and the pickup read these.
import { win32 } from 'node:path'
import { redact } from '../../redact.ts'
import { head, safeHead, safeTail } from './text.ts'

type Json = Record<string, any>

/** Commands whose failure means nothing: a search without a match exits with an error too. */
export const BENIGN = /^\s*(cd [^&;]+(&&|;)\s*)?(grep|rg|ls|cat|find|diff|git (diff|status|log|show)|which|test |\[|kill|pkill|lsof)/
export const DENIED = /requires approval|permission|hook error|FILE BUSY|haven't granted|was blocked/i
const CAUSE = /\b\w*error\b|\bERR_[A-Z_]+|\bfail|Exit code|expected|actual|EADDRINUSE|not found/i

export const pathsOf = (input: Json): string[] =>
  [input.file_path, input.notebook_path, input.path].filter((p): p is string => typeof p === 'string' && win32.isAbsolute(p))

const oneLine = (s: unknown, n: number) => head(safeHead(String(s ?? ''), n + 20_000).replace(/\s+/g, ' ').trim(), n)

/** The part of an edit that differs, with a little context. */
function changed(before: unknown, after: unknown): string {
  // Redacted before the difference is cut out, which could split a secret.
  const a = redact(String(before ?? ''))
  const b = redact(String(after ?? ''))
  const max = Math.min(a.length, b.length)
  let start = 0
  while (start < max && a[start] === b[start]) start++
  let end = 0
  while (end < max - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++
  const cut = (s: string) => oneLine(s.slice(Math.max(0, start - 25), s.length - end + Math.min(end, 25)), 150)
  return `"${cut(a)}" -> "${cut(b)}"`
}

export function describe(name: string, input: Json): string {
  if (typeof input.command === 'string') return `${name}: ${oneLine(input.command, 280)}`
  const file = input.file_path ?? input.notebook_path
  if (name === 'Edit') return `Edit ${file}: ${changed(input.old_string, input.new_string)}`
  if (name === 'MultiEdit' && Array.isArray(input.edits)) {
    return `MultiEdit ${file}: ${input.edits.map((e: Json) => changed(e?.old_string, e?.new_string)).join('; ')}`
  }
  if (name === 'Write') return `Write ${file}: ${oneLine(input.content, 150)}`
  if (name === 'NotebookEdit') return `NotebookEdit ${file}: ${oneLine(input.new_source, 150)}`
  return `${name}: ${oneLine(file ?? input.pattern ?? input.path ?? input.url ?? input.query ?? input.description, 200)}`
}

/** The lines of an output that say what went wrong. */
export function excerpt(out: string): string {
  const keep = [...new Set(redact(out).split('\n').map(l => l.trim()).filter(l => CAUSE.test(l)))].join(' / ')
  return oneLine(keep, 300) || safeTail(out.trim(), 250)
}
