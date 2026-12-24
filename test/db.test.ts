import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { openDb } from '../src/db.ts'
import { listItems } from '../src/items.ts'

test('an older database is upgraded in place, once, and loses dead ends made from tool output', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yours db '))
  try {
    const path = join(dir, 'old.db')
    openDb(path).close()
    const raw = new DatabaseSync(path)
    raw.exec('ALTER TABLE items DROP COLUMN repeat; PRAGMA user_version=0')
    raw.exec("INSERT INTO turns(id, agent, session_id, key, role, text, created_at) VALUES(1,'claude','s','a','tool','x',1),(2,'claude','s','b','user','x',1)")
    raw.exec(`INSERT INTO items(turn_id, origin_key, kind, text, quote, checked, created_at, updated_at) VALUES
      (2,'o','rule','keep me','keep me',1,2,1),(1,'p','dead_end','tool text','x',1,1,1),(2,'q','dead_end','user text','x',1,1,1)`)
    raw.exec(`INSERT INTO cursors VALUES('codex','u','{"o":5,"cwd":null,"calls":{"c":{"text":"secret"}}}',1,1)`)
    raw.close()
    for (let i = 0; i < 2; i++) {
      const db = openDb(path)
      assert.deepEqual(listItems(db).map(r => r.text), ['keep me', 'user text'])
      assert.deepEqual(JSON.parse(String(db.prepare('SELECT cursor FROM cursors').get()!.cursor)), { o: 5, cwd: null, calls: {} })
      db.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('finding what an item replaced uses an index', () => {
  const db = openDb(':memory:')
  const plan = db.prepare('EXPLAIN QUERY PLAN SELECT id FROM items WHERE superseded_by=1').all().map(r => String(r.detail)).join()
  assert.match(plan, /USING (COVERING )?INDEX/)
  db.close()
})

test('entries saved without the checker are dropped on upgrade and their messages judged again', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yours db '))
  try {
    const path = join(dir, 'old.db')
    const db = openDb(path)
    db.exec(`PRAGMA user_version=1;
      INSERT INTO turns(id, agent, session_id, key, role, text, created_at, compiled) VALUES(1,'claude','s','a','user','x',1,1),(2,'claude','s','b','agent','x',1,1);
      INSERT INTO items(id, turn_id, origin_key, kind, text, quote, checked, user_locked, status, superseded_by, repeat, created_at, updated_at) VALUES
        (1,1,'a','decision','guess','x',0,0,'active',NULL,0,1,1),(2,1,'b','decision','older guess','x',0,0,'superseded',1,1,1,1),
        (3,1,'c','rule','edited','x',0,1,'active',NULL,0,1,1),(4,1,'d','rule','checked','x',1,0,'superseded',1,1,1,1),(5,1,'e','rule','deleted','x',0,1,'deleted',NULL,0,1,1);
      INSERT INTO conflicts(older_id, newer_id, created_at) VALUES(1,3,1)`)
    db.close()
    const next = openDb(path)
    assert.deepEqual(listItems(next).map(i => i.text).sort(), ['checked', 'edited'])
    assert.equal(listItems(next, { status: 'deleted' }).length, 1)
    assert.deepEqual(next.prepare('SELECT compiled FROM turns ORDER BY id').all().map(r => r.compiled), [0, 1])
    next.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
