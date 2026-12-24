import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { openDb } from '../src/db.ts'
import type { DB } from '../src/db.ts'
import { createItem, deleteItem, getItem, listConflicts, listItems, resolveConflict, restoreItem, updateItem } from '../src/items.ts'

const opened: DB[] = []
afterEach(() => { for (const db of opened.splice(0)) db.close() })
function fresh(): DB {
  const db = openDb(':memory:')
  opened.push(db)
  db.exec("INSERT INTO workspaces VALUES(1,'w')")
  db.exec("INSERT INTO projects(id,root,name,workspace_id) VALUES(1,'/a','a',1),(2,'/b','b',1)")
  return db
}

test('create, update, list order and lock', () => {
  const db = fresh()
  const d = createItem(db, { projectId: 1, text: ' decided ', kind: 'decision' })
  const r = createItem(db, { projectId: 2, text: 'a rule' })
  const g = createItem(db, { projectId: null, text: 'global' })
  assert.deepEqual([d.text, d.pinned, d.userLocked, d.scope, g.scope, r.projectName], ['decided', true, true, 'project', 'everywhere', 'b'])
  updateItem(db, r.id, { pinned: false })
  assert.deepEqual(listItems(db, { projectId: 1, includeWorkspace: true }).map(i => i.id), [d.id, r.id])
  assert.deepEqual(listItems(db, { projectId: 1 }).map(i => i.id), [d.id])
  assert.deepEqual(listItems(db, { projectId: null }).map(i => i.id), [g.id])
  assert.equal(updateItem(db, d.id, { text: 'edited', scope: 'everywhere' })!.text, 'edited')
  assert.equal(getItem(db, d.id)!.quote, 'decided')
  assert.equal(updateItem(db, 99, { text: 'x' }), null)
})

test('deleting the newest of a chain leaves the older replaced and restorable', () => {
  const db = fresh()
  const a = createItem(db, { projectId: 1, text: 'A' })
  const b = createItem(db, { projectId: 1, text: 'B' })
  db.prepare("UPDATE items SET status='superseded', superseded_by=? WHERE id=?").run(b.id, a.id)
  assert.ok(deleteItem(db, b.id))
  assert.ok(!deleteItem(db, b.id))
  assert.equal(getItem(db, a.id)!.status, 'superseded')
  assert.equal(listItems(db, { status: 'deleted' }).length, 1)
  assert.equal(updateItem(db, b.id, { pinned: true }), null)
  const back = restoreItem(db, a.id)!
  assert.deepEqual([back.status, back.supersededBy, back.userLocked], ['active', null, true])
  assert.equal(restoreItem(db, b.id)!.status, 'active')
  assert.equal(restoreItem(db, 99), null)
})

for (const keep of ['older', 'newer', 'both'] as const) {
  test(`resolveConflict keep ${keep}`, () => {
    const db = fresh()
    const a = createItem(db, { projectId: 1, text: 'A' })
    const b = createItem(db, { projectId: 1, text: 'B' })
    db.prepare('INSERT INTO conflicts(older_id,newer_id,created_at) VALUES(?,?,1)').run(a.id, b.id)
    assert.equal(listConflicts(db, 2).length, 1)
    const id = listConflicts(db)[0]!.id
    assert.ok(resolveConflict(db, id, keep))
    assert.ok(!resolveConflict(db, id, keep))
    assert.equal(listConflicts(db).length, 0)
    const [x, y] = [getItem(db, a.id)!, getItem(db, b.id)!]
    assert.deepEqual([x.status, x.supersededBy, y.status, y.supersededBy], {
      older: ['active', null, 'superseded', a.id],
      newer: ['superseded', b.id, 'active', null],
      both: ['active', null, 'active', null],
    }[keep])
  })
}

test('restoring an item whose replacement is current asks which one holds', () => {
  const db = fresh()
  const a = createItem(db, { projectId: 1, text: 'A' })
  const b = createItem(db, { projectId: 1, text: 'B' })
  db.prepare('INSERT INTO conflicts(older_id,newer_id,created_at) VALUES(?,?,1)').run(a.id, b.id)
  assert.ok(resolveConflict(db, listConflicts(db)[0]!.id, 'newer'))
  restoreItem(db, a.id)
  const open = listConflicts(db)
  assert.deepEqual(open.map(c => [c.olderItem.id, c.newerItem.id]), [[a.id, b.id]])
  assert.ok(resolveConflict(db, open[0]!.id, 'older'))
  assert.deepEqual(listItems(db, { status: 'active' }).map(i => i.id), [a.id])
})
