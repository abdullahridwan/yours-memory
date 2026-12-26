// Questions in the terminal. Every answer is null when the person leaves with Ctrl-C or Esc.
import { createInterface, emitKeypressEvents } from 'node:readline'
import { bold, paint, quiet, say } from './print.ts'

export interface Option<T> { label: string; note?: string; value: T }
interface Key { name?: string; ctrl?: boolean; meta?: boolean; sequence?: string }

const cut = (s: string, n: number) => (s.length > n ? s.slice(0, Math.max(0, n - 1)) + '…' : s)

/** The lines of a list. Each fits on one row, because the list is redrawn by moving the cursor up. */
export function drawOptions(options: Option<unknown>[], at: number, columns: number): string[] {
  const wide = Math.max(...options.map(o => o.label.length)) + 3
  return options.map((o, i) => {
    const label = cut(o.label, columns - 5)
    const note = cut(o.note ?? '', columns - 5 - wide)
    const text = i === at ? bold(label) : label
    return `  ${i === at ? paint('›', '#EE7A10') : ' '} ${text}${note.length > 1 ? ' '.repeat(wide - label.length) + quiet(note) : ''}`
  })
}

function keys(on: (text: string, key: Key) => void): () => void {
  const { stdin } = process
  emitKeypressEvents(stdin)
  const listen = (text: string | undefined, key: Key) => on(text ?? '', key ?? {})
  stdin.on('keypress', listen)
  stdin.setRawMode(true)
  stdin.resume()
  return () => {
    stdin.off('keypress', listen)
    stdin.setRawMode(false)
    stdin.pause()
  }
}
const leaves = (key: Key) => key.name === 'escape' || (!!key.ctrl && (key.name === 'c' || key.name === 'd'))

export function pick<T>(title: string, options: Option<T>[], start = 0): Promise<T | null> {
  let at = Math.max(0, Math.min(start, options.length - 1))
  const draw = (again: boolean) => {
    const lines = drawOptions(options, at, process.stdout.columns || 80)
    process.stdout.write((again ? `\x1b[${lines.length}A` : '') + lines.map(l => `\r\x1b[K${l}\n`).join(''))
  }
  say(`  ${bold(title)} ${quiet('(arrows, then Enter)')}`)
  say()
  draw(false)
  return new Promise(done => {
    const stop = keys((text, key) => {
      const end = (value: T | null) => { stop(); say(); done(value) }
      if (leaves(key)) return end(null)
      if (key.name === 'return' || key.name === 'enter') return end(options[at]!.value)
      if (key.name === 'up' || key.name === 'k') at = (at + options.length - 1) % options.length
      else if (key.name === 'down' || key.name === 'j' || key.name === 'tab') at = (at + 1) % options.length
      else if (Number(text) >= 1 && Number(text) <= options.length) at = Number(text) - 1
      else return
      draw(true)
    })
  })
}

export function askText(question: string): Promise<string | null> {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  return new Promise(done => {
    rl.on('close', () => done(null))
    rl.question(question, answer => {
      done(answer.trim())
      rl.close()
    })
  })
}

export const askYes = async (question: string) => /^y(es)?$/i.test(await askText(question) ?? '')

/** Shows dots, so a key never stays readable in the terminal. */
export function askSecret(question: string): Promise<string | null> {
  process.stdout.write(question)
  let typed = ''
  return new Promise(done => {
    const stop = keys((text, key) => {
      const end = (value: string | null) => { stop(); say(); done(value) }
      if (leaves(key)) return end(null)
      if (key.name === 'return' || key.name === 'enter') return end(typed.trim())
      if (key.name === 'backspace') typed = typed.slice(0, -1)
      else if (!key.ctrl && !key.meta && /^[\x21-\x7e]+$/.test(text)) typed += text
      const dots = '•'.repeat(Math.min(typed.length, 24))
      process.stdout.write(`\r\x1b[K${question}${dots}`)
    })
  })
}
