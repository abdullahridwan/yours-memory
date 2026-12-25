import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openDb } from '../src/db.ts'
import { buildLog, stateOf, titleOf } from '../src/log.ts'
import type { Agent, Role } from '../src/types.ts'
import { userHome } from '../src/config.ts'
import { byDay, loggedProjects } from '../ui/src/logic.ts'

const NOW = Date.UTC(2026, 11, 24, 18)
const MIN = 60_000

/** Each turn: agent, session, role, text, minutes ago, project. */
function log(...turns: [Agent, string, Role, string, number, (number | null)?][]) {
  const db = openDb(':memory:')
  db.exec("INSERT INTO projects(id, root, name) VALUES (1, '/shop', 'shop'), (2, '/blog', 'blog')")
  const add = db.prepare('INSERT INTO turns(agent, session_id, key, role, text, created_at, project_id) VALUES (?,?,?,?,?,?,?)')
  turns.forEach(([agent, session, role, text, ago, project = 1], i) => add.run(agent, session, `k${i}`, role, text, NOW - ago * MIN, project))
  return buildLog(db, { now: NOW }).map((l) => l.type === 'pickup' ? `${l.agent} < ${l.from}` : `${l.agent}: ${l.title} (${l.state})`)
}
const LIMIT = "You've hit your 5-hour limit · resets 5pm"

test('a limit, a switch and a switch back read as a story', () => {
  assert.deepEqual(log(
    ['claude', 'a', 'user', 'build the checkout page with cards', 200], ['claude', 'a', 'agent', LIMIT, 180],
    ['codex', 'b', 'user', 'continue', 170], ['codex', 'b', 'agent', 'The page is built.', 100],
    ['claude', 'a', 'user', 'Codex did some work, finish it off please', 30], ['claude', 'a', 'agent', 'Ship it?', 20],
  ), [
    'claude: Codex did some work, finish it off please (waiting)', 'claude < codex',
    'codex: build the checkout page with cards (replied)', 'codex < claude', 'claude: build the checkout page with cards (limit)',
  ])
})

test('"continue" is no pickup when nobody else worked here since', () => {
  const pickups = (lines: string[]) => lines.filter((l) => l.includes(' < '))
  assert.deepEqual(pickups(log(['claude', 'a', 'user', 'build the checkout page', 90], ['claude', 'a', 'user', 'continue', 20])), [])
  assert.deepEqual(pickups(log(['codex', 'b', 'user', 'write a post', 90, 2], ['claude', 'a', 'user', 'continue', 20])), [], 'another project')
  assert.deepEqual(pickups(log(['codex', 'b', 'user', 'old work', 5000], ['claude', 'a', 'user', 'continue', 20])), [], 'days ago')
  assert.deepEqual(pickups(log(['codex', 'b', 'user', 'add tax', 90], ['claude', 'a', 'user', 'add shipping rates', 20])), [], 'other work')
  assert.deepEqual(pickups(log(['codex', 'b', 'user', 'add tax', 90], ['claude', 'a', 'user', 'which resume should i continue with', 20])), [], 'just the word')
  assert.deepEqual(pickups(log(['codex', 'b', 'user', 'add tax', 90, 2], ['claude', 'a', 'user', 'take over from codex pls', 20])), ['claude < codex'], 'named, so any project')
})

test('state comes from the last message only', () => {
  assert.equal(stateOf('tool', 'Bash: npm test', NOW - 5 * MIN, NOW), 'working')
  assert.equal(stateOf('tool', 'Bash: npm test', NOW - 60 * MIN, NOW), 'stopped')
  assert.equal(stateOf('tool', 'AskUserQuestion: ', NOW - MIN, NOW), 'waiting')
  assert.equal(stateOf('agent', LIMIT, NOW, NOW), 'limit')
  assert.equal(stateOf('agent', 'Your plan has a limit of 5.', NOW - 5 * MIN, NOW), 'replied')
  assert.equal(stateOf('agent', '**Want me to push it?**', NOW - 5 * MIN, NOW), 'waiting')
})

test('the title is the last message that says something', () => {
  assert.equal(titleOf(['build the new\n checkout page', 'done?', 'continue']), 'build the new checkout page')
  assert.equal(titleOf(['continue']), 'continue')
  assert.equal(titleOf(['fix it', 'x '.repeat(500)]).length <= 201, true)
})

test('days are named the way people say them', () => {
  const at = (day: number) => new Date(2026, 11, day, 9).getTime()
  const line = (day: number) => ({ id: `${day}`, type: 'work' as const, agent: 'codex' as const, at: at(day), projectId: null, projectName: null, title: 't', state: 'replied' as const })
  const days = byDay([line(24), line(24), line(23), line(20)], at(24))
  assert.deepEqual(days.map((d) => d.lines.length), [2, 1, 1])
  assert.deepEqual(days.slice(0, 2).map((d) => d.label), ['Today', 'Yesterday'])
})

test('the sidebar lists projects with a log, the latest first', () => {
  const project = (id: number) => ({ id, root: `/${id}`, name: `${id}`, isGit: true, workspaceId: null, lastSeenAt: 0 })
  const line = (projectId: number | null, state: 'working' | 'replied', agent: Agent = 'codex') =>
    ({ id: `${projectId}${state}`, type: 'work' as const, agent, at: 1, projectId, projectName: null, title: 't', state })
  const listed = loggedProjects([line(2, 'replied'), line(null, 'replied'), line(1, 'working'), line(2, 'replied', 'claude'), line(2, 'replied')], [project(1), project(2), project(3)])
  assert.deepEqual(listed.map((l) => [l.project.id, l.working, l.agents]), [[2, false, ['codex', 'claude']], [1, true, ['codex']]])
})

/** Where each stretch landed, newest first. Projects are given by path, under the home folder. */
function places(roots: string[], ...turns: [Agent, string, Role, string, string | null][]) {
  const db = openDb(':memory:')
  const full = (p: string) => p.replaceAll('~/', `${userHome().replaceAll('\\', '/')}/`)
  roots.forEach((root, i) => db.prepare('INSERT INTO projects(id, root, name, is_git) VALUES (?,?,?,?)').run(i + 1, full(root.replace(/^git:/, '')), root.split('/').at(-1)!, root.startsWith('git:') ? 1 : 0))
  const add = db.prepare('INSERT INTO turns(agent, session_id, key, role, text, created_at, project_id) VALUES (?,?,?,?,?,?,?)')
  turns.forEach(([agent, session, role, text, root], i) => add.run(agent, session, `k${i}`, role, full(text), NOW - (100 - i) * MIN, root === null ? null : roots.indexOf(root) + 1))
  return buildLog(db, { now: NOW }).map((l) => `${l.type === 'pickup' ? '< ' : ''}${l.agent}: ${l.projectName}`)
}
const THROWAWAY = '~/Documents/Codex/2026-12-24/i-was'

test('a chat belongs to the files it worked on, not the folder made for it', () => {
  assert.deepEqual(places(['~/code/shop', THROWAWAY],
    ['claude', 'a', 'user', 'build the checkout page with cards', '~/code/shop'], ['claude', 'a', 'tool', 'Bash: npm test', '~/code/shop'],
    ['codex', 'b', 'user', 'i was doing this with claude, take over pls', THROWAWAY], ['codex', 'b', 'tool', 'cat ~/code/shop/src/pay.ts', THROWAWAY],
  ), ['codex: shop', '< codex: shop', 'claude: shop'])
  assert.deepEqual(places([THROWAWAY], ['codex', 'b', 'user', 'what is a rube goldberg machine', THROWAWAY]), ['codex: null'])
  assert.deepEqual(places([THROWAWAY], ['codex', 'b', 'user', 'make me a little board game', THROWAWAY], ['codex', 'b', 'tool', `patch ${THROWAWAY}/index.html`, THROWAWAY]), ['codex: i-was'])
})

test('a pickup that names no files stays with the work it picked up', () => {
  assert.deepEqual(places(['~/code/shop', THROWAWAY],
    ['claude', 'a', 'user', 'build the checkout page with cards', '~/code/shop'],
    ['codex', 'b', 'user', 'take over from claude', THROWAWAY]), ['codex: shop', '< codex: shop', 'claude: shop'])
})

test('reading elsewhere does not move a chat, and a chat with no folder is placed by its paths', () => {
  const work = Array.from({ length: 5 }, (): [Agent, string, Role, string, string] => ['claude', 'a', 'tool', 'Bash: npm test', '~/code/shop'])
  assert.deepEqual(places(['~/code/shop', '~/code/shop-old'], ['claude', 'a', 'user', 'copy the old cart over', '~/code/shop'], ...work,
    ['claude', 'a', 'tool', 'Read: ~/code/shop-old/cart.ts', '~/code/shop']), ['claude: shop'])
  assert.deepEqual(places(['~/code/shop', '~/code/shop-old'], ['antigravity', 'a', 'user', 'fix the old cart page', null],
    ['antigravity', 'a', 'tool', 'read_file ~/code/shop-old/cart.ts', null]), ['antigravity: shop-old'])
})

test('folders inside a project are that project, unless they are a repository', () => {
  const said = (root: string): [Agent, string, Role, string, string] => ['claude', root, 'user', 'fix the thing in here now', root]
  assert.deepEqual(places(['~/code/shop', '~/code/shop/web', '~/code/shop/web/src', 'git:~/code/shop/lib'], said('~/code/shop/web/src'), said('git:~/code/shop/lib')),
    ['claude: lib', 'claude: shop'])
})

test('a folder an agent renamed is still the same project', () => {
  assert.deepEqual(places(['~/code/new-name'], ['antigravity', 'a', 'user', 'make the sidebar snappy please', null], ['antigravity', 'a', 'tool', 'write_file ~/code/yours-old-name-gone/a.ts', null],
    ['antigravity', 'b', 'user', 'rename the folder to the new name', null], ['antigravity', 'b', 'tool', 'run_command mv ~/code/yours-old-name-gone ~/code/new-name && ls', null],
  ), ['antigravity: new-name', 'antigravity: new-name'])
})
