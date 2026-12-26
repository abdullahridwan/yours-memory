// Shared by the page and the terminal log. No Node imports.
import type { LogLine } from './types.ts'

/** Lines in order, split into days in the person's own time zone. */
export function byDay(lines: LogLine[], now = Date.now()): { label: string; lines: LogLine[] }[] {
  const today = new Date(now)
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1)
  const days: { key: string; label: string; lines: LogLine[] }[] = []
  for (const line of lines) {
    const date = new Date(line.at)
    const key = date.toDateString()
    if (days.at(-1)?.key !== key) {
      const label = key === today.toDateString() ? 'Today' : key === yesterday.toDateString() ? 'Yesterday'
        : date.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' })
      days.push({ key, label, lines: [] })
    }
    days.at(-1)!.lines.push(line)
  }
  return days
}
