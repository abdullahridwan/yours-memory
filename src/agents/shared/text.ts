import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { redact } from '../../redact.ts'

const STRIP = 'system-reminder|pasted_content|command-[\\w-]+|local-command-[\\w-]+|bash-(?:input|stdout|stderr)|task-notification|agent-message|cross-session-message|ci-monitor-event|artifact-view-context|launch-selected-element|ADDITIONAL_METADATA|environment_context|user_instructions|INSTRUCTIONS|yours-briefing|yours-handoff'
const OPEN = new RegExp(`<(${STRIP})(?=[\\s/>])([^>]*)>`)

/** Removes every injected block; a block that never closes is dropped to the end. */
function stripBlocks(s: string): string {
  let out = ''
  for (let open = OPEN.exec(s); open; open = OPEN.exec(s)) {
    out += s.slice(0, open.index)
    s = s.slice(open.index + open[0].length)
    if (open[2].endsWith('/')) continue
    // A pasted block closes with its own id, so a fake closing tag inside the paste is ignored.
    const id = /\sid="[^"]*"/.exec(open[2])?.[0]
    const tags = new RegExp(`<(/?)${open[1]}(?=[\\s/>])([^>]*)>`, 'g')
    let depth = 1
    let end = s.length
    for (let t = tags.exec(s); t; t = tags.exec(s)) {
      if (id && !t[2].includes(id)) continue
      depth += t[1] ? -1 : t[2].endsWith('/') ? 0 : 1
      if (depth === 0) { end = tags.lastIndex; break }
    }
    s = s.slice(end)
  }
  return out + s
}

/** Keeps only what the person typed. */
export function cleanUserText(s: string): string {
  return stripBlocks(s)
    .replace(/<\/?USER_REQUEST>/g, '')
    .replace(/\[Image\b[^\]\n]*\]/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

type Line = { text: string; start: number; next: number }

/** Complete lines from fromByte on, one at a time: a log can be hundreds of MB. `next` is the byte after the line. */
export async function* eachLine(path: string, fromByte: number): AsyncGenerator<Line> {
  const { size } = await stat(path)
  let next = fromByte > size ? 0 : fromByte
  if (next >= size) return
  let parts: Buffer[] = []
  for await (const chunk of createReadStream(path, { start: next, end: size - 1 }) as AsyncIterable<Buffer>) {
    let from = 0
    for (let nl = chunk.indexOf(10); nl >= 0; nl = chunk.indexOf(10, from)) {
      parts.push(chunk.subarray(from, nl))
      const line = Buffer.concat(parts)
      const start = next
      next += line.length + 1
      parts = []
      from = nl + 1
      yield { text: line.toString('utf8').replace(/\r$/, ''), start, next }
    }
    if (from < chunk.length) parts.push(chunk.subarray(from))
  }
}

/** All of them at once. `next` is the byte after the last newline. */
export async function readLines(path: string, fromByte: number): Promise<{ lines: { text: string; start: number }[]; next: number }> {
  const { size } = await stat(path)
  let next = fromByte > size ? 0 : fromByte
  const lines: { text: string; start: number }[] = []
  for await (const line of eachLine(path, next)) {
    lines.push({ text: line.text, start: line.start })
    next = line.next
  }
  return { lines, next }
}

const low = (c: number) => c >= 0xdc00 && c <= 0xdfff

/** First n characters, never splitting a surrogate pair. */
export function head(s: string, n: number): string {
  if (s.length <= n) return s
  return s.slice(0, low(s.charCodeAt(n)) ? n - 1 : n)
}

/** Last n characters, never splitting a surrogate pair. */
export function tail(s: string, n: number): string {
  if (s.length <= n) return s
  const from = s.length - n
  return s.slice(low(s.charCodeAt(from)) ? from + 1 : from)
}

/** Room around a clip, so a secret at the edge is seen whole and removed instead of leaving a fragment. */
const MARGIN = 20_000
export const safeHead = (s: string, n: number): string => head(redact(head(s, n + MARGIN)), n)
export const safeTail = (s: string, n: number): string => tail(redact(tail(s, n + MARGIN)), n)
