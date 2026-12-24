import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { dbPath } from './config.ts'
import type { Agent, Item, ItemKind, ItemScope, ItemStatus, ItemView } from './types.ts'

export type DB = DatabaseSync

const SCHEMA = `
CREATE TABLE IF NOT EXISTS workspaces(id INTEGER PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS projects(
  id INTEGER PRIMARY KEY, root TEXT NOT NULL UNIQUE, name TEXT NOT NULL, is_git INTEGER NOT NULL DEFAULT 0,
  workspace_id INTEGER REFERENCES workspaces(id) ON DELETE SET NULL, last_seen_at INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS cursors(agent TEXT NOT NULL, unit TEXT NOT NULL, cursor TEXT NOT NULL, mtime INTEGER NOT NULL, size INTEGER NOT NULL, PRIMARY KEY(agent, unit));
CREATE TABLE IF NOT EXISTS sessions(agent TEXT NOT NULL, session_id TEXT NOT NULL, project_id INTEGER REFERENCES projects(id), last_seen_at INTEGER NOT NULL, PRIMARY KEY(agent, session_id));
CREATE TABLE IF NOT EXISTS turns(
  id INTEGER PRIMARY KEY, agent TEXT NOT NULL, session_id TEXT NOT NULL, key TEXT NOT NULL, role TEXT NOT NULL,
  text TEXT NOT NULL, created_at INTEGER NOT NULL, project_id INTEGER REFERENCES projects(id),
  failed INTEGER NOT NULL DEFAULT 0, compiled INTEGER NOT NULL DEFAULT 0, UNIQUE(agent, session_id, key));
CREATE INDEX IF NOT EXISTS turns_time ON turns(project_id, created_at);
CREATE INDEX IF NOT EXISTS turns_todo ON turns(compiled, created_at);
CREATE TABLE IF NOT EXISTS items(
  id INTEGER PRIMARY KEY, project_id INTEGER REFERENCES projects(id), turn_id INTEGER REFERENCES turns(id),
  origin_key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, text TEXT NOT NULL, edited_text TEXT, quote TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'project', status TEXT NOT NULL DEFAULT 'active', pinned INTEGER NOT NULL DEFAULT 0,
  user_locked INTEGER NOT NULL DEFAULT 0, checked INTEGER NOT NULL DEFAULT 0, superseded_by INTEGER REFERENCES items(id),
  repeat INTEGER NOT NULL DEFAULT 0, agent TEXT, session_id TEXT, embedding BLOB, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS items_scope ON items(status, project_id);
CREATE INDEX IF NOT EXISTS items_replaced ON items(superseded_by);
CREATE TABLE IF NOT EXISTS conflicts(
  id INTEGER PRIMARY KEY, older_id INTEGER NOT NULL REFERENCES items(id), newer_id INTEGER NOT NULL REFERENCES items(id),
  resolved INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, UNIQUE(older_id, newer_id));
CREATE TABLE IF NOT EXISTS briefed(agent TEXT NOT NULL, session_id TEXT NOT NULL, item_id INTEGER NOT NULL, version INTEGER NOT NULL, PRIMARY KEY(agent, session_id, item_id));
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
`

export function openDb(path = dbPath()): DB {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(path)
  db.exec('PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON;')
  db.exec(SCHEMA)
  if (version(db) < 2) upgrade(db)
  return db
}

const version = (db: DB) => (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version

/** The daemon and a hook may open the same old database at once, so the version is read again inside the transaction. */
function upgrade(db: DB): void {
  tx(db, () => {
    const from = version(db)
    if (from >= 2) return
    if (from < 1) toV1(db)
    // Without the checker, one-off requests used to be saved as decisions. Judge those messages again.
    db.exec(`UPDATE turns SET compiled=2 WHERE role='user' AND compiled=1 AND EXISTS (SELECT 1 FROM items WHERE ${GUESSED})`)
    dropGuesses(db)
    db.exec('PRAGMA user_version=2')
  })
}

function toV1(db: DB): void {
  const columns = db.prepare('PRAGMA table_info(items)').all().map(c => c.name)
  if (!columns.includes('repeat')) db.exec('ALTER TABLE items ADD COLUMN repeat INTEGER NOT NULL DEFAULT 0')
  // Dead ends were once built from tool output and agent text, which must never reach a briefing.
  db.exec(`DELETE FROM items WHERE kind='dead_end' AND user_locked=0 AND turn_id IN (SELECT id FROM turns WHERE role!='user')
    AND NOT EXISTS (SELECT 1 FROM items x WHERE x.superseded_by=items.id)
    AND NOT EXISTS (SELECT 1 FROM conflicts c WHERE items.id IN (c.older_id, c.newer_id))`)
  // Waiting Codex calls were once kept in the cursor with any secrets in them.
  db.exec("UPDATE cursors SET cursor=json_set(cursor, '$.calls', json('{}')) WHERE agent='codex' AND json_valid(cursor)")
}

const GUESSED = "checked=0 AND user_locked=0 AND pinned=0 AND kind!='dead_end'"

function dropGuesses(db: DB): void {
  db.exec(`UPDATE items SET status='active', superseded_by=NULL, repeat=0
      WHERE superseded_by IN (SELECT id FROM items WHERE ${GUESSED}) AND NOT (${GUESSED});
    DELETE FROM conflicts WHERE older_id IN (SELECT id FROM items WHERE ${GUESSED}) OR newer_id IN (SELECT id FROM items WHERE ${GUESSED});
    UPDATE items SET superseded_by=NULL WHERE ${GUESSED};
    DELETE FROM items WHERE ${GUESSED};
    UPDATE turns SET compiled=0 WHERE compiled=2`)
}

/** Once the checker is on: everything judged by patterns alone is judged again. What the person edited, pinned or deleted stays. */
export function recheckGuesses(db: DB): void {
  if (db.prepare('SELECT 1 FROM turns WHERE compiled=2 LIMIT 1').get()) tx(db, () => dropGuesses(db))
}

/** Runs fn in one write transaction. Not re-entrant, and fn must be synchronous. */
export function tx<T>(db: DB, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try { const out = fn(); db.exec('COMMIT'); return out } catch (e) { db.exec('ROLLBACK'); throw e }
}

type Row = Record<string, any>
export function toItem(r: Row): Item {
  return {
    id: r.id, projectId: r.project_id, kind: r.kind as ItemKind, text: r.edited_text ?? r.text, quote: r.quote,
    scope: r.scope as ItemScope, status: r.status as ItemStatus, pinned: !!r.pinned, userLocked: !!r.user_locked,
    checked: !!r.checked, supersededBy: r.superseded_by, agent: r.agent as Agent | null, sessionId: r.session_id,
    createdAt: r.created_at, updatedAt: r.updated_at,
  }
}
export function toItemView(db: DB, r: Row): ItemView {
  const name = r.project_id == null ? null
    : (db.prepare('SELECT name FROM projects WHERE id=?').get(r.project_id) as Row | undefined)?.name ?? null
  // What a repeat of this item had replaced, this item replaces too.
  const old = db.prepare(`WITH RECURSIVE me(id) AS (SELECT ? UNION SELECT i.id FROM items i JOIN me ON i.superseded_by=me.id WHERE i.repeat=1)
    SELECT COALESCE(edited_text, text) t FROM items WHERE superseded_by IN (SELECT id FROM me) AND status='superseded' AND repeat=0
    ORDER BY created_at DESC`).all(r.id) as Row[]
  return { ...toItem(r), projectName: name, replaces: old.map(o => o.t) }
}

export function getSetting(db: DB, key: string): string | null {
  return (db.prepare('SELECT value FROM settings WHERE key=?').get(key) as Row | undefined)?.value ?? null
}
export function setSetting(db: DB, key: string, value: string): void {
  db.prepare('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value)
}

/** Projects whose items apply when working in projectId: itself plus its workspace. */
export function projectGroup(db: DB, projectId: number | null): number[] {
  if (projectId == null) return []
  const rows = db.prepare('SELECT id FROM projects WHERE id=?1 OR (workspace_id IS NOT NULL AND workspace_id=(SELECT workspace_id FROM projects WHERE id=?1))').all(projectId) as Row[]
  return rows.map(r => r.id)
}
