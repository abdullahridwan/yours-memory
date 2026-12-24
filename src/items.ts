import { randomUUID } from 'node:crypto'
import { projectGroup, toItemView, tx } from './db.ts'
import type { DB } from './db.ts'
import type { Conflict, ItemKind, ItemScope, ItemStatus, ItemView } from './types.ts'

type Row = Record<string, any>
const row = (db: DB, id: number) => db.prepare('SELECT * FROM items WHERE id=?').get(id) as Row | undefined

export function getItem(db: DB, id: number): ItemView | null {
  const r = row(db, id)
  return r ? toItemView(db, r) : null
}

/** Without a status, everything except deleted items. */
export function listItems(db: DB, opts: { projectId?: number | null; status?: ItemStatus; includeWorkspace?: boolean } = {}): ItemView[] {
  const where = ['repeat=0', opts.status ? 'status=?' : "status!='deleted'"]
  const args: (string | number)[] = opts.status ? [opts.status] : []
  if (opts.projectId === null) where.push('project_id IS NULL')
  else if (opts.projectId !== undefined) {
    const ids = opts.includeWorkspace ? projectGroup(db, opts.projectId) : [opts.projectId]
    where.push(`project_id IN (${ids.map(() => '?').join(',')})`)
    args.push(...ids)
  }
  const rows = db.prepare(`SELECT * FROM items WHERE ${where.join(' AND ')}
    ORDER BY pinned DESC, CASE kind WHEN 'rule' THEN 0 WHEN 'decision' THEN 1 ELSE 2 END, created_at DESC, id DESC`).all(...args) as Row[]
  return rows.map(r => toItemView(db, r))
}

export function createItem(db: DB, input: { projectId: number | null; text: string; kind?: ItemKind; scope?: ItemScope }): ItemView {
  const text = input.text.trim()
  if (!text) throw new Error('text is required')
  const now = Date.now()
  const done = db.prepare(`INSERT INTO items(project_id, origin_key, kind, text, quote, scope, pinned, user_locked, checked, created_at, updated_at)
    VALUES(?,?,?,?,?,?,1,1,1,?,?)`).run(input.projectId, `user|${randomUUID()}`, input.kind ?? 'rule', text, text,
    input.scope ?? (input.projectId == null ? 'everywhere' : 'project'), now, now)
  return getItem(db, Number(done.lastInsertRowid))!
}

export function updateItem(db: DB, id: number, patch: { text?: string; pinned?: boolean; scope?: ItemScope; kind?: ItemKind }): ItemView | null {
  const r = row(db, id)
  if (!r || r.status === 'deleted') return null
  const text = patch.text?.trim() || null
  db.prepare(`UPDATE items SET edited_text=COALESCE(?, edited_text), embedding=CASE WHEN ? IS NULL THEN embedding END,
    pinned=COALESCE(?, pinned), scope=COALESCE(?, scope), kind=COALESCE(?, kind), user_locked=1, updated_at=? WHERE id=?`)
    .run(text, text, patch.pinned === undefined ? null : Number(patch.pinned), patch.scope ?? null, patch.kind ?? null, Date.now(), id)
  return getItem(db, id)
}

/** Whatever this item had replaced stays replaced; the person can restore it. */
export function deleteItem(db: DB, id: number): boolean {
  return db.prepare("UPDATE items SET status='deleted', user_locked=1, updated_at=? WHERE id=? AND status!='deleted'")
    .run(Date.now(), id).changes > 0
}

/** Brings back a deleted or replaced item as current. If what replaced it is current too, the person is asked which one holds. */
export function restoreItem(db: DB, id: number): ItemView | null {
  tx(db, () => {
    const old = row(db, id)
    if (!old) return
    const now = Date.now()
    db.prepare("UPDATE items SET status='active', superseded_by=NULL, repeat=0, user_locked=1, updated_at=? WHERE id=?").run(now, id)
    if (old.status !== 'superseded' || old.repeat || old.superseded_by == null) return
    let by = row(db, old.superseded_by)
    while (by?.status === 'superseded' && by.superseded_by != null) by = row(db, by.superseded_by)
    if (!by || by.status !== 'active' || by.id === id) return
    const [older, newer] = old.created_at <= by.created_at ? [id, by.id] : [by.id, id]
    db.prepare(`INSERT INTO conflicts(older_id, newer_id, created_at) VALUES(?,?,?)
      ON CONFLICT(older_id, newer_id) DO UPDATE SET resolved=0, created_at=excluded.created_at`).run(older, newer, now)
  })
  return getItem(db, id)
}

const OPEN = `SELECT c.* FROM conflicts c JOIN items o ON o.id=c.older_id JOIN items n ON n.id=c.newer_id
  WHERE c.resolved=0 AND o.status='active' AND n.status='active'`

export function listConflicts(db: DB, projectId?: number): Conflict[] {
  const group = projectId === undefined ? null : projectGroup(db, projectId)
  return (db.prepare(`${OPEN} ORDER BY c.created_at DESC, c.id DESC`).all() as Row[]).flatMap(c => {
    const olderItem = getItem(db, c.older_id)!, newerItem = getItem(db, c.newer_id)!
    if (group && ![olderItem, newerItem].some(i => i.scope === 'everywhere' || (i.projectId != null && group.includes(i.projectId)))) return []
    return [{ id: c.id, olderItem, newerItem, createdAt: c.created_at }]
  })
}

export function resolveConflict(db: DB, id: number, keep: 'older' | 'newer' | 'both'): boolean {
  return tx(db, () => {
    const c = db.prepare(`${OPEN} AND c.id=?`).get(id) as Row | undefined
    if (!c) return false
    const now = Date.now()
    db.prepare('UPDATE items SET user_locked=1, updated_at=? WHERE id IN (?,?)').run(now, c.older_id, c.newer_id)
    if (keep !== 'both') {
      const [winner, loser] = keep === 'older' ? [c.older_id, c.newer_id] : [c.newer_id, c.older_id]
      db.prepare("UPDATE items SET status='superseded', superseded_by=? WHERE id=?").run(winner, loser)
    }
    db.prepare('UPDATE conflicts SET resolved=1 WHERE id=?').run(id)
    return true
  })
}
