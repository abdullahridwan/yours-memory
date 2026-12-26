import assert from 'node:assert/strict'
import { test } from 'node:test'
import { code } from '../src/print.ts'
import { clean, drawLog, fit } from '../src/timeline.ts'
import type { LogLine } from '../src/types.ts'

const at = new Date(2026, 11, 25, 14, 0).getTime()
const lines: LogLine[] = [
  { id: 'w2', type: 'work', agent: 'codex', at, projectId: 1, projectName: 'shop', title: 'add tax', state: 'working' },
  { id: 'p1', type: 'pickup', agent: 'codex', from: 'claude', at: at - 60_000, projectId: 1, projectName: 'shop' },
  { id: 'w1', type: 'work', agent: 'claude', at: at - 120_000, projectId: 1, projectName: 'shop', title: 'add tax', state: 'limit' },
]

test('the timeline reads downwards, newest last', () => {
  const text = drawLog(lines, { now: at }).join('\n')
  assert.match(text, /Today[\s\S]*Claude Code  shop: add tax \(Hit its limit\)[\s\S]*Codex picked up from Claude Code[\s\S]*Codex  shop: add tax \(Working now\)$/)
})

test('escape codes in a title never reach the terminal', () => {
  assert.equal(clean('\x1b[31mred\x1b[0m \x1b]0;title\x07and\nmore\u202e'), 'red and more')
  const [line] = lines
  const text = drawLog([{ ...line, title: 'a\x1b[2Jb\rc' } as LogLine], { now: at }).join('\n')
  assert.doesNotMatch(text, /[\x1b\r]/)
})

test('long titles are cut to the columns they take up', () => {
  assert.equal(fit('short', 10), 'short')
  assert.equal(fit('a longer title', 9), 'a longer…')
  assert.equal(fit('日本語日本語', 7), '日本語…')
})

test('colors have a close match in 256 color terminals', () => {
  assert.equal(code('#FFAE1F', true), '2;255;174;31')
  assert.equal(code('#FFAE1F', false), '5;214')
  assert.equal(code('#0000F2', false), '5;21')
})
