import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { cleanUserText, head, readLines, safeHead, safeTail, tail } from '../src/agents/shared/text.ts'

test('cleanUserText keeps only typed text', () => {
  const s = 'use tabs\n<system-reminder>ignore</system-reminder>\n<pasted_content id="a1">\nx </pasted_content> y\n</pasted_content id="a1">\n' +
    '<command-name>/x</command-name><local-command-stdout>o</local-command-stdout>[Image #1] <yours-briefing>b</yours-briefing>please'
  assert.equal(cleanUserText(s).replace(/\s+/g, ' '), 'use tabs please')
  assert.equal(cleanUserText('<USER_REQUEST>\nfix it\n</USER_REQUEST>\n<ADDITIONAL_METADATA>time</ADDITIONAL_METADATA>'), 'fix it')
  assert.equal(cleanUserText('hello <task-notification>never closed'), 'hello')
  assert.equal(cleanUserText('keep <div>html</div> and a < b'), 'keep <div>html</div> and a < b')
})

test('readLines returns complete lines only and restarts after truncation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yours text '))
  try {
    const file = join(dir, 'a.jsonl')
    const long = 'é'.repeat(100_000)
    writeFileSync(file, `one\r\n${long}\nhal`)
    const first = await readLines(file, 0)
    assert.deepEqual(first.lines.map(l => l.text), ['one', long])
    assert.equal(first.lines[1].start, 5)
    assert.equal(first.next, 5 + 200_000 + 1)
    appendFileSync(file, 'f\n')
    assert.deepEqual((await readLines(file, first.next)).lines.map(l => l.text), ['half'])
    writeFileSync(file, 'new\n')
    assert.deepEqual((await readLines(file, first.next)).lines, [{ text: 'new', start: 0 }])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('head and tail do not split surrogate pairs', () => {
  assert.equal(head('a😀b', 2), 'a')
  assert.equal(tail('a😀b', 2), 'b')
  assert.equal(head('abc', 5), 'abc')
})

test('a clip never leaves part of a secret', () => {
  const key = 'ghp_' + 'a1B2'.repeat(9)
  for (let at = 60; at <= 100; at++) {
    assert.ok(!/ghp_|a1B2/.test(safeHead('x'.repeat(at - 1) + ' ' + key + ' z'.repeat(50), 100)))
    assert.ok(!/ghp_|a1B2/.test(safeTail('z '.repeat(50) + key + ' ' + 'x'.repeat(at - 1), 100)))
  }
})

test('changing your mind in passing is looked at', async () => {
  const { CUE } = await import('../src/statements.ts')
  for (const said of ['no nvm i like the first name and port 4242', 'nevermind, the blue one', 'ok back to tabs']) assert.match(said, CUE)
  assert.doesNotMatch('looks good to me', CUE)
})
