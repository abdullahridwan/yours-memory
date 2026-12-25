import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { madeProjects } from './agents/antigravity/settings.ts'
import { AGENTS } from './agents/index.ts'
import { SETTINGS } from './agents/settings.ts'
import { dataDir, userHome } from './config.ts'
import { tx } from './db.ts'
import type { DB } from './db.ts'
import type { Project, Workspace } from './types.ts'

type Root = { root: string; isGit: boolean }
type Row = Record<string, any>

const MARKERS = ['package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'index.html']
const TTL = 60_000
const cache = new Map<string, { at: number; value: Root | null }>()
const win = process.platform === 'win32'

const fold = (p: string) => (win ? p.toLowerCase() : p)
const inside = (p: string, dir: string) => fold(p) === fold(dir) || fold(p).startsWith(fold(dir.endsWith(sep) ? dir : dir + sep))

/** Real path of the nearest existing ancestor, with the missing rest appended. */
function real(p: string): string {
  const full = resolve(p)
  const rest: string[] = []
  for (let cur = full; ; cur = dirname(cur)) {
    try { return join(realpathSync.native(cur), ...rest) } catch {}
    if (dirname(cur) === cur) return full
    rest.unshift(basename(cur))
  }
}

function limits() {
  const home = real(userHome())
  const temps = [tmpdir(), ...(win ? [] : ['/tmp', '/var/tmp', '/var/folders'])].map(real)
  // Antigravity keeps the projects it creates here, so each folder inside is a real project.
  const made = madeProjects().map(real)
  const broad = [home, ...['Desktop', 'Documents', 'Downloads'].map(d => join(home, d)), ...temps, ...made]
  // A home folder that lives in a temp folder (a sandbox) does not make its contents temporary.
  const scratch = temps
  const data = [...AGENTS.map(a => SETTINGS[a].home()), join(home, '.hermes'), dataDir()].map(real)
  const project = (p: string) => made.some(m => inside(p, m) && fold(p) !== fold(m))
  return {
    broad: (p: string) => dirname(p) === p || broad.some(b => fold(b) === fold(p)),
    excluded: (p: string) => dirname(p) === p || broad.some(b => fold(b) === fold(p)) || (!project(p) && (scratch.some(d => inside(p, d) && !inside(p, home)) || data.some(d => inside(p, d)))),
  }
}

/** The main repository a `.git` file points to, or the folder holding it (submodules, unknown layouts). */
function fromGitFile(dir: string, file: string): string {
  try {
    const m = /^gitdir:[ \t]*(.+?)[ \t\r]*$/m.exec(readFileSync(file, 'utf8'))
    if (!m) return dir
    const gitdir = resolve(dir, m[1]!)
    let common: string
    try { common = resolve(gitdir, readFileSync(join(gitdir, 'commondir'), 'utf8').trim()) } catch {
      if (basename(dirname(gitdir)) !== 'worktrees') return dir
      common = dirname(dirname(gitdir))
    }
    return basename(common) === '.git' ? real(dirname(common)) : dir
  } catch { return dir }
}

/** Walks up from dir, never looking inside home, Desktop and other broad folders. */
function walkUp(dir: string, broad: (p: string) => boolean, test: (d: string) => string | null): string | null {
  for (let cur = dir; !broad(cur); cur = dirname(cur)) {
    const found = test(cur)
    if (found) return found
  }
  return null
}

function gitAt(dir: string): string | null {
  const dot = join(dir, '.git')
  try {
    const st = statSync(dot)
    return st.isDirectory() ? dir : fromGitFile(dir, dot)
  } catch { return null }
}

const markerAt = (dir: string) => (MARKERS.some(m => existsSync(join(dir, m))) ? dir : null)

export function resolveRoot(folder: string): Root | null {
  if (!folder || !isAbsolute(folder)) return null
  const key = [userHome(), dataDir(), folder].join('\0')
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < TTL) return hit.value
  const value = findRoot(folder)
  if (cache.size > 5000) cache.clear()
  cache.set(key, { at: Date.now(), value })
  return value
}

function findRoot(folder: string): Root | null {
  const { broad, excluded } = limits()
  let dir = real(folder)
  let git: string | null = null
  if (existsSync(dir)) git = walkUp(dir, broad, gitAt)
  else {
    // A removed agent worktree still belongs to its repository.
    const tree = /^(.+?)[\\/]\.claude[\\/]worktrees[\\/]/.exec(dir)
    if (tree && !broad(tree[1]!)) git = gitAt(tree[1]!)
  }
  const root = git ?? dir
  return excluded(root) ? null : { root, isGit: !!git }
}

/** Git root, else nearest folder with a project file, for a touched file or folder. */
function rootOfPath(path: string): Root | null {
  if (!isAbsolute(path)) return null
  const { broad, excluded } = limits()
  let dir = real(path)
  try { if (!statSync(dir).isDirectory()) dir = dirname(dir) } catch { dir = dirname(dir) }
  const git = walkUp(dir, broad, gitAt)
  const root = git ?? walkUp(dir, broad, markerAt)
  return root && !excluded(root) ? { root, isGit: !!git } : null
}

function upsert(db: DB, r: Root): number {
  const found = db.prepare(`SELECT id, is_git FROM projects WHERE root=?${win ? ' COLLATE NOCASE' : ''}`).get(r.root) as Row | undefined
  if (found) {
    if (r.isGit && !found.is_git) db.prepare('UPDATE projects SET is_git=1 WHERE id=?').run(found.id)
    return found.id
  }
  return Number(db.prepare('INSERT INTO projects(root, name, is_git) VALUES(?,?,?)')
    .run(r.root, basename(r.root) || r.root, r.isGit ? 1 : 0).lastInsertRowid)
}

export function projectFor(db: DB, folder: string | null, paths: string[]): number | null {
  const own = folder ? resolveRoot(folder) : null
  if (own) return upsert(db, own)
  const seen = new Map<string, Root | null>()
  const counts = new Map<string, { n: number; r: Root }>()
  for (const p of paths) {
    let r = seen.get(p)
    if (r === undefined) seen.set(p, r = rootOfPath(p))
    if (!r) continue
    const c = counts.get(fold(r.root))
    if (c) c.n++
    else counts.set(fold(r.root), { n: 1, r })
  }
  let best: { n: number; r: Root } | null = null
  for (const c of counts.values()) if (!best || c.n > best.n) best = c
  return best ? upsert(db, best.r) : null
}

export function listProjects(db: DB): Project[] {
  const rows = db.prepare('SELECT * FROM projects ORDER BY last_seen_at DESC, name').all() as Row[]
  return rows.map(r => ({ id: r.id, root: r.root, name: r.name, isGit: !!r.is_git, workspaceId: r.workspace_id, lastSeenAt: r.last_seen_at }))
}

function workspace(db: DB, id: number): Workspace | null {
  const row = db.prepare('SELECT id, name FROM workspaces WHERE id=?').get(id) as Row | undefined
  if (!row) return null
  const members = db.prepare('SELECT id FROM projects WHERE workspace_id=? ORDER BY id').all(id) as Row[]
  return { id: row.id, name: row.name, projectIds: members.map(m => m.id) }
}

export function listWorkspaces(db: DB): Workspace[] {
  return (db.prepare('SELECT id FROM workspaces ORDER BY name, id').all() as Row[]).map(r => workspace(db, r.id)!)
}

function setMembers(db: DB, id: number, projectIds: number[]): void {
  db.prepare('UPDATE projects SET workspace_id=NULL WHERE workspace_id=?').run(id)
  const set = db.prepare('UPDATE projects SET workspace_id=? WHERE id=?')
  for (const p of projectIds) set.run(id, p)
}

export function createWorkspace(db: DB, name: string, projectIds: number[]): Workspace {
  return tx(db, () => {
    const id = Number(db.prepare('INSERT INTO workspaces(name) VALUES(?)').run(name).lastInsertRowid)
    setMembers(db, id, projectIds)
    return workspace(db, id)!
  })
}

export function updateWorkspace(db: DB, id: number, change: { name?: string; projectIds?: number[] }): Workspace | null {
  return tx(db, () => {
    if (!workspace(db, id)) return null
    if (change.name !== undefined) db.prepare('UPDATE workspaces SET name=? WHERE id=?').run(change.name, id)
    if (change.projectIds) setMembers(db, id, change.projectIds)
    return workspace(db, id)
  })
}

export function deleteWorkspace(db: DB, id: number): boolean {
  return tx(db, () => {
    setMembers(db, id, [])
    return db.prepare('DELETE FROM workspaces WHERE id=?').run(id).changes > 0
  })
}
