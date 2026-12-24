import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { openDb } from '../src/db.ts'
import { createWorkspace, deleteWorkspace, listProjects, listWorkspaces, projectFor, resolveRoot, updateWorkspace } from '../src/projects.ts'

let base: string
let home: string
const dir = (...p: string[]) => { const d = join(home, ...p); mkdirSync(d, { recursive: true }); return d }
const file = (path: string, text = '') => writeFileSync(path, text)

before(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'yours projects ')))
  home = join(base, 'home')
  mkdirSync(home)
  process.env.YOURS_USER_HOME = home
  process.env.YOURS_HOME = join(home, '.yours')
})
after(() => {
  delete process.env.YOURS_USER_HOME
  delete process.env.YOURS_HOME
  rmSync(base, { recursive: true, force: true })
})

test('git root, else the folder, even when it is gone', () => {
  const repo = dir('code', 'my app')
  dir('code', 'my app', '.git')
  const sub = dir('code', 'my app', 'src', 'deep')
  assert.deepEqual(resolveRoot(sub), { root: repo, isGit: true })
  const plain = dir('code', 'notes')
  assert.deepEqual(resolveRoot(plain + '/'), { root: plain, isGit: false })
  assert.deepEqual(resolveRoot(join(home, 'code', 'gone')), { root: join(home, 'code', 'gone'), isGit: false })
  assert.deepEqual(resolveRoot(join(repo, '.claude', 'worktrees', 'old')), { root: repo, isGit: true })
})

test('worktrees map to the main repo, submodules stay themselves', () => {
  const main = dir('code', 'main')
  const gitdir = dir('code', 'main', '.git', 'worktrees', 'wt')
  file(join(gitdir, 'commondir'), '../..\n')
  const wt = dir('.codex', 'worktrees', 'abc', 'main')
  file(join(wt, '.git'), `gitdir: ${gitdir}\n`)
  assert.deepEqual(resolveRoot(wt), { root: main, isGit: true })
  dir('code', 'main', '.git', 'modules', 'lib')
  const lib = dir('code', 'main', 'lib')
  file(join(lib, '.git'), 'gitdir: ../.git/modules/lib\n')
  assert.deepEqual(resolveRoot(lib), { root: lib, isGit: true })
})

test('broad, temporary and agent folders are not projects', () => {
  for (const p of [home, '/', dir('Desktop'), dir('Documents'), dir('Downloads'), dir('.claude', 'x'), dir('.gemini', 'y'), dir('.hermes'), dir('.yours'), 'relative/path', '']) {
    assert.equal(resolveRoot(p), null, p)
  }
  if (process.platform !== 'win32') assert.equal(resolveRoot('/tmp/scratch-thing'), null)
  assert.ok(resolveRoot(dir('Desktop', 'site')))
})

test('a repository at home does not swallow folders below it', () => {
  dir('.git')
  const d = dir('Desktop', 'toy')
  assert.deepEqual(resolveRoot(d), { root: d, isGit: false })
  rmSync(join(home, '.git'), { recursive: true })
})

test('symlinks resolve to the real folder', { skip: process.platform === 'win32' }, () => {
  const target = dir('code', 'real')
  symlinkSync(target, join(home, 'link'))
  assert.equal(resolveRoot(join(home, 'link'))!.root, target)
})

test('projectFor uses cwd, else the root most paths fall under', () => {
  const db = openDb(':memory:')
  const a = dir('p', 'a')
  const b = dir('p', 'b')
  file(join(a, 'package.json'), '{}')
  file(join(b, 'go.mod'))
  const bFiles = [join(dir('p', 'b', 'x'), 'one.go'), join(b, 'two.go')]
  const id = projectFor(db, null, [join(a, 'i.js'), ...bFiles, '/no/such/place', join(home, 'loose.txt')])
  assert.equal(listProjects(db).find(p => p.id === id)!.root, b)
  assert.equal(projectFor(db, a, bFiles), projectFor(db, a, []))
  assert.equal(projectFor(db, home, bFiles), id)
  assert.equal(projectFor(db, null, [join(home, 'loose.txt')]), null)
  assert.equal(projectFor(db, null, []), null)
  assert.equal(listProjects(db).length, 2)
  db.close()
})

test('workspaces', () => {
  const db = openDb(':memory:')
  const one = projectFor(db, dir('w', 'one'), [])!
  const two = projectFor(db, dir('w', 'two'), [])!
  const ws = createWorkspace(db, 'Both', [one, two])
  assert.deepEqual(ws.projectIds, [one, two])
  assert.deepEqual(updateWorkspace(db, ws.id, { name: 'Just two', projectIds: [two] }), { id: ws.id, name: 'Just two', projectIds: [two] })
  assert.equal(updateWorkspace(db, 999, { name: 'x' }), null)
  assert.equal(listWorkspaces(db).length, 1)
  assert.equal(deleteWorkspace(db, ws.id), true)
  assert.equal(deleteWorkspace(db, ws.id), false)
  assert.ok(listProjects(db).every(p => p.workspaceId === null))
  db.close()
})

test('a project inside the Antigravity scratch folder counts, its data folders do not', async () => {
  const { mkdtempSync, mkdirSync, realpathSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { resolveRoot } = await import('../src/projects.ts')
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'yours-scratch-')))
  const old = process.env.YOURS_USER_HOME
  process.env.YOURS_USER_HOME = home
  try {
    const app = join(home, '.gemini', 'antigravity', 'scratch', 'app')
    mkdirSync(app, { recursive: true })
    mkdirSync(join(home, '.gemini', 'antigravity', 'brain', 'x'), { recursive: true })
    assert.equal(resolveRoot(app)?.root, realpathSync.native(app))
    assert.equal(resolveRoot(join(home, '.gemini', 'antigravity', 'scratch')), null)
    assert.equal(resolveRoot(join(home, '.gemini', 'antigravity', 'brain', 'x')), null)
    // A repository around the scratch folder does not swallow the projects in it.
    mkdirSync(join(home, '.gemini', '.git'))
    mkdirSync(join(home, '.gemini', 'antigravity', 'scratch', 'two'))
    assert.equal(resolveRoot(join(home, '.gemini', 'antigravity', 'scratch', 'two'))?.root, realpathSync.native(join(home, '.gemini', 'antigravity', 'scratch', 'two')))
  } finally {
    if (old === undefined) delete process.env.YOURS_USER_HOME
    else process.env.YOURS_USER_HOME = old
    rmSync(home, { recursive: true, force: true })
  }
})
