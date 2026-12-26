// The log as a timeline in the terminal. It reads downwards like a story, so the newest line sits next to the prompt.
import { stripVTControlCharacters } from 'node:util'
import { AGENT_INFO } from './agents/index.ts'
import { byDay } from './days.ts'
import { bold, colorful, paint, quiet } from './print.ts'
import { AGENT_LABEL, STATE_LABEL } from './types.ts'
import type { Agent, LogLine, WorkState } from './types.ts'

const AMBER = '#FFAE1F'
const DOT: Partial<Record<WorkState, string>> = { working: '#2CB552', waiting: AMBER, limit: '#E5484D' }
const CHIP = Math.max(...Object.values(AGENT_LABEL).map(l => l.length)) + 2
const TIME = 8

/** Titles are typed or pasted text: escape codes in them must never reach the terminal. */
export const clean = (s: string) => stripVTControlCharacters(s).replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim()

const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|\p{Emoji_Presentation}/u
const widthOf = (s: string) => [...s].reduce((n, c) => n + (/\p{Mn}/u.test(c) ? 0 : WIDE.test(c) ? 2 : 1), 0)
/** Cuts text to a number of columns. */
export function fit(s: string, room: number): string {
  if (widthOf(s) <= room) return s
  let out = '', used = 0
  for (const c of s) {
    const w = widthOf(c)
    if (used + w > room - 1) break
    out += c
    used += w
  }
  return out.trimEnd() + '…'
}

const clock = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }).replace(/\s/g, ' ').padStart(TIME)
/** The tool's name on its own color, like the spine of a book. */
const chip = (agent: Agent) => paint(` ${AGENT_LABEL[agent]}`.padEnd(CHIP), AGENT_INFO[agent].ink, AGENT_INFO[agent].color)

function state(s: WorkState, lit: boolean): string {
  const tone = DOT[s]
  return tone ? `${lit || s !== 'working' ? paint('●', tone) : ' '} ${paint(STATE_LABEL[s], tone)}` : quiet(STATE_LABEL[s])
}

/** Takes lines newest first, as buildLog gives them. lit turns the green dot on and off in the live view. */
export function drawLog(lines: LogLine[], { columns = 80, now = Date.now(), lit = true } = {}): string[] {
  const story = [...lines].reverse()
  if (!colorful()) {
    return byDay(story, now).flatMap(day => ['', day.label, ...day.lines.map(l => {
      const where = l.projectName ? `${clean(l.projectName)}: ` : ''
      return l.type === 'pickup' ? `${clock(l.at)}  ${AGENT_LABEL[l.agent]} picked up from ${AGENT_LABEL[l.from]}`
        : `${clock(l.at)}  ${AGENT_LABEL[l.agent]}  ${where}${clean(l.title)} (${STATE_LABEL[l.state]})`
    })])
  }
  const wide = Math.max(56, Math.min(columns, 100))
  const left = 2 + TIME + 2
  const room = wide - left - CHIP - 2 - 1
  const out: string[] = []
  for (const day of byDay(story, now)) {
    out.push('', `  ${bold(day.label)} ${quiet('─'.repeat(wide - 4 - day.label.length))}`)
    for (const l of day.lines) {
      const start = `\n  ${quiet(clock(l.at))}  `
      if (l.type === 'pickup') {
        out.push(...`${start}${chip(l.from)}${paint('━━▶', AMBER)}${chip(l.agent)}  ${paint('picked up', AMBER)}`.split('\n'))
        continue
      }
      const label = STATE_LABEL[l.state].length + (DOT[l.state] ? 2 : 0)
      const title = clean(l.title)
      const name = l.projectName ? fit(clean(l.projectName), room - label - 2) : ''
      const head = name || fit(title, room - label - 2)
      out.push(...`${start}${chip(l.agent)}  ${bold(head)}${' '.repeat(Math.max(2, room - widthOf(head) - label))}${state(l.state, lit)}`.split('\n'))
      if (name) out.push(' '.repeat(left + CHIP + 2) + fit(title, room))
    }
  }
  return out
}
