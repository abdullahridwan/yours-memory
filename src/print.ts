// How the terminal output looks. Without a terminal, or with NO_COLOR, everything comes out as plain text.
import { sep } from 'node:path'
import { userHome } from './config.ts'

const terminal = () => !!process.stdout.isTTY
const color = () => terminal() && !process.env.NO_COLOR && process.env.TERM !== 'dumb'
const style = (on: string, off: string) => (s: string) => color() ? `\x1b[${on}m${s}\x1b[${off}m` : s

export const bold = style('1', '22')
export const quiet = style('2', '22')
const good = style('32', '39')
const wait = style('33', '39')
const bad = style('31', '39')

export const colorful = color
const rich = () => /truecolor|24bit/.test(process.env.COLORTERM ?? '')
/** The code for a color like #FFAE1F, or the closest of the 256 colors every terminal has. */
export function code(hex: string, full = rich()): string {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number]
  if (full) return `2;${r};${g};${b}`
  const step = (v: number) => v < 48 ? 0 : v < 115 ? 1 : Math.floor((v - 35) / 40)
  return `5;${16 + 36 * step(r) + 6 * step(g) + step(b)}`
}
export const paint = (s: string, ink: string, back?: string) =>
  color() ? `\x1b[38;${code(ink)}${back ? `;48;${code(back)}` : ''}m${s}\x1b[39;49m` : s

export const say = (s = '') => console.log(s)
export const tick = () => good('✓')
export const alert = () => wait('!')
export const cross = () => bad('✗')

/** Breaks long text to fit the window, so it lines up under itself. Piped output stays on one line. */
export function wrap(text: string, indent: number, columns = terminal() ? process.stdout.columns || 80 : Infinity): string {
  const room = Math.max(24, Math.min(columns, 88) - indent - 1)
  if (columns === Infinity || text.length <= room) return text
  const lines = ['']
  for (const word of text.split(' ')) {
    const last = lines.at(-1)!
    if (last && last.length + 1 + word.length > room) lines.push(word)
    else lines[lines.length - 1] = last ? `${last} ${word}` : word
  }
  return lines.join('\n' + ' '.repeat(indent))
}

const LABEL = 11
/** One "label  text" line. */
export const row = (label: string, text: string) => say(`  ${quiet(label.padEnd(LABEL))}${wrap(text, LABEL + 2)}`)

/** A path the way people write it. */
export function short(path: string, home = userHome()): string {
  return path.startsWith(home + sep) ? '~' + path.slice(home.length) : path
}

// The bookmark, as in ui/src/shared.tsx: amber, orange, brown.
const MARK = ['aaaaaaa', 'aaoooaa', 'aobbboa', 'aobbboa', 'aobbboa', 'aaoooaa', 'aaaaaaa', 'aaa.aaa', 'aa...aa', '.......']
const FULL: Record<string, string> = { a: '2;255;174;31', o: '2;238;122;16', b: '2;90;45;20' }
/** For terminals with 256 colors. */
const NEAR: Record<string, string> = { a: '5;214', o: '5;208', b: '5;94' }

/** The bookmark with text beside it. One character is two pixels tall, so the pixels stay square. */
export function banner(lines: string[]): void {
  if (!color()) return lines.forEach(l => say(l))
  const tone = rich() ? FULL : NEAR
  say()
  for (let y = 0; y < MARK.length; y += 2) {
    const pixels = [...MARK[y]!].map((top, x) => {
      const under = MARK[y + 1]![x]!
      if (top === '.') return under === '.' ? ' ' : `\x1b[38;${tone[under]}m▄\x1b[0m`
      return under === '.' ? `\x1b[38;${tone[top]}m▀\x1b[0m` : `\x1b[38;${tone[top]};48;${tone[under]}m▀\x1b[0m`
    }).join('')
    say(`  ${pixels}   ${lines[y / 2 - 1] ?? ''}`.trimEnd())
  }
}

/** Redraws one progress line. Call end() when finished. */
export function progress(label: string) {
  let shown = -1
  return {
    at(done: number, total: number) {
      const percent = total ? Math.min(100, Math.floor(done / total * 100)) : 0
      if (!terminal() || percent === shown) return
      shown = percent
      const full = Math.round(percent / 5)
      process.stdout.write(`\r  ${label}  ${'━'.repeat(full)}${quiet('━'.repeat(20 - full))} ${percent}% `)
    },
    end() { if (shown >= 0) process.stdout.write('\r' + ' '.repeat(label.length + 32) + '\r') },
  }
}
