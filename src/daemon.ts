// The background process: one per data folder. Reads new log lines, compiles them and serves the API.
import { chmodSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { checkerName, createChecker } from './checker.ts'
import { compilePending, lastCheckError } from './compile.ts'
import { DEFAULT_PORT, VERSION, daemonInfoPath, dataDir } from './config.ts'
import { openDb, recheckGuesses } from './db.ts'
import type { DB } from './db.ts'
import { createWorkerEmbedder, modelReady } from './embed.ts'
import { ingestOnce } from './ingest.ts'
import { agentStatuses } from './install.ts'
import { api, capLog, daemonInfo, ensureDataDir, isOlder, pidAlive, pingDaemon, readToken, startStampPath } from './lifecycle.ts'
import { createServer } from './server.ts'
import type { Status } from './types.ts'

const MIN_DELAY = 2000
const MAX_DELAY = 10_000
const IDLE_MS = Number(process.env.YOURS_IDLE_MS) || 60 * 60_000
const START_PORT = Number(process.env.YOURS_PORT) || DEFAULT_PORT

const log = (message: string) => console.log(`${new Date().toISOString()} ${message}`)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const lockPath = () => join(dataDir(), 'daemon.lock')
const lockId = () => { try { return statSync(lockPath()).ino } catch { return null } }

/** The lock is an open SQLite write transaction. The system drops it when the process dies, so it cannot go stale. */
function takeLock(): DatabaseSync | null {
  const path = lockPath()
  for (let attempt = 0; ; attempt++) {
    let db: DatabaseSync | undefined
    try {
      db = new DatabaseSync(path)
      db.exec('PRAGMA busy_timeout=500; BEGIN EXCLUSIVE')
      return db
    } catch (e) {
      db?.close()
      const code = (e as { errcode?: number }).errcode
      if (code === 26 && attempt === 0) rmSync(path, { force: true }) // not a database: damaged by a crash
      else if (code === 5) return null
      else throw e
    }
  }
}

/** Asks an older daemon to stop, then takes its place. Returns null when there is nothing for us to do. */
async function replaceOlder(): Promise<DatabaseSync | null> {
  const running = daemonInfo()
  if (!running || !isOlder(running.version, VERSION)) return null
  const status = await pingDaemon(2000)
  try { await api('POST', '/api/stop', {}, 2000) } catch {}
  for (let i = 0; i < 40; i++) {
    const lock = takeLock()
    if (lock) return lock
    // Only kill a process that just proved it is our daemon.
    if (i === 5 && status?.pid === running.pid && pidAlive(running.pid)) try { process.kill(running.pid) } catch {}
    await sleep(100)
  }
  return null
}

async function main() {
  process.umask(0o077)
  ensureDataDir()
  const lock = takeLock() ?? await replaceOlder()
  if (!lock) return
  const held = lockId()
  // We hold the lock, so any daemon.json here is left over.
  rmSync(daemonInfoPath(), { force: true })
  if (process.platform !== 'win32') {
    for (const f of readdirSync(dataDir(), { withFileTypes: true })) if (f.isFile()) chmodSync(join(dataDir(), f.name), 0o600)
  }
  readToken()

  const db: DB = openDb()
  const embedder = createWorkerEmbedder()
  const checker = createChecker()
  const name = checkerName(checker.mode)
  if (checker.mode !== 'off') recheckGuesses(db)
  const startedAt = Date.now()
  let port = 0
  let lastActivity = startedAt
  let delay = MIN_DELAY
  let timer: NodeJS.Timeout | undefined
  let compiling = false
  let compileAfter = 0
  let compileWait = 0
  let closing = false

  const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n
  const pending = () => count("SELECT COUNT(*) n FROM turns WHERE compiled=0 AND role='user'")
  const status = (): Status => ({
    app: 'yours', version: VERSION, home: dataDir(), pid: process.pid, port, startedAt, checker: checker.mode, checkerName: name, checkerError: lastCheckError(),
    embeddings: embedder.ready() ? 'ready' : modelReady() ? 'loading' : 'missing',
    agents: agentStatuses(db), pendingChecks: pending(),
    counts: {
      turns: count('SELECT COUNT(*) n FROM turns'),
      items: count("SELECT COUNT(*) n FROM items WHERE status='active'"),
      projects: count('SELECT COUNT(*) n FROM projects'),
    },
  })

  const ingest = async () => {
    const { added } = await ingestOnce(db)
    if (added) {
      lastActivity = Date.now()
      delay = MIN_DELAY
    }
  }

  /** Runs beside the poll loop: a slow checker must not hold up reading or briefing. */
  async function compile(): Promise<void> {
    if (compiling || closing || Date.now() < compileAfter || !count('SELECT COUNT(*) n FROM turns WHERE compiled=0')) return
    compiling = true
    try {
      const result = await compilePending(db, { embedder, checker, limit: 200 })
      if (result.compiled) {
        lastActivity = Date.now()
        delay = MIN_DELAY
        compileWait = 0
        log(`compiled ${result.compiled}, pending ${result.pending}`)
      } else if (result.pending) wait()
    } catch (e) {
      log(`compile failed: ${(e as Error).message}`)
      wait()
    } finally { compiling = false }
    if (!compileAfter || Date.now() >= compileAfter) setTimeout(() => void compile(), 50)
  }
  function wait() {
    compileWait = Math.min(compileWait ? compileWait * 2 : 30_000, 10 * 60_000)
    compileAfter = Date.now() + compileWait
  }

  async function tick() {
    delay = Math.min(delay * 1.5, MAX_DELAY)
    try {
      capLog()
      await ingest()
      void compile()
      if (!compiling && Date.now() - lastActivity > IDLE_MS) return stop('idle')
    } catch (e) {
      log(`tick failed: ${(e as Error).message}`)
    }
    if (!closing) timer = setTimeout(tick, delay)
  }

  const writeInfo = () => {
    const tmp = `${daemonInfoPath()}.${process.pid}`
    writeFileSync(tmp, JSON.stringify({ pid: process.pid, port, version: VERSION }), { mode: 0o600 })
    renameSync(tmp, daemonInfoPath())
  }
  // Separate from the poll loop, so a long import still looks alive.
  const heartbeat = setInterval(() => {
    // The data folder was deleted or replaced: nothing here is ours any more.
    if (lockId() !== held) return stop('data folder is gone')
    try {
      const now = new Date()
      try { utimesSync(daemonInfoPath(), now, now) } catch { writeInfo() }
      if (Date.now() - startedAt > 30_000) rmSync(startStampPath(), { force: true })
    } catch (e) {
      log(`heartbeat failed: ${(e as Error).message}`)
    }
  }, 5000)

  function stop(why: string) {
    if (closing) return
    closing = true
    log(`stopping: ${why}`)
    clearTimeout(timer)
    clearInterval(heartbeat)
    try {
      if (JSON.parse(readFileSync(daemonInfoPath(), 'utf8')).pid === process.pid) rmSync(daemonInfoPath(), { force: true })
    } catch {}
    try { rmSync(startStampPath(), { force: true }) } catch {}
    server.close()
    // Let the reply to /api/stop leave before the process ends.
    setTimeout(() => {
      try { db.close() } catch {}
      try { lock!.close() } catch {}
      process.exit(0)
    }, 100)
  }

  const server = createServer({
    db, embedder, checker, status, ingest,
    onActivity: () => { lastActivity = Date.now() },
    stop: () => stop('requested'),
  }, START_PORT)
  server.on('unavailable', (e: Error) => {
    log(`cannot listen: ${e.message}`)
    process.exit(1)
  })
  server.once('listening', () => {
    port = (server.address() as { port: number }).port
    timer = setTimeout(tick, 0)
    // Can fail on a full disk or while a hook reads the old file on Windows. The heartbeat tries again.
    try { writeInfo() } catch (e) { log(`could not write daemon.json: ${(e as Error).message}`) }
    log(`started ${VERSION} on port ${port}`)
  })

  process.on('SIGTERM', () => stop('SIGTERM'))
  process.on('SIGINT', () => stop('SIGINT'))
  process.on('SIGHUP', () => {})
  // A stray error in a background task is logged, never fatal.
  process.on('uncaughtException', (e) => log(`error: ${e.message}`))
  process.on('unhandledRejection', (e) => log(`error: ${(e as Error)?.message ?? 'unknown'}`))
}

main().catch((e) => {
  log(`daemon failed: ${(e as Error).message}`)
  process.exit(1)
})
