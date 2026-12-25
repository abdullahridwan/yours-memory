// Runs before an agent's prompt: loads fast, never fails loudly, never blocks.
import { existsSync, realpathSync } from 'node:fs'
import { basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HOOKS } from './agents/hooks.ts'
import { dbPath, INTERNAL_ENV } from './config.ts'
import { api, ensureDaemon, setupPath } from './lifecycle.ts'
import type { Agent, BriefMoment, BriefRequest, BriefResult } from './types.ts'

const LIMIT_MS = 2200
const DAEMON_MS = 1800
const MAX_INPUT = 5_000_000
const MAX_PROMPT = 8000

const isAgent = (a: string): a is Agent => Object.hasOwn(HOOKS, a)
const neutral = (agent: string) => isAgent(agent) ? HOOKS[agent].empty : ''
const str = (v: unknown) => typeof v === 'string' ? v : ''

function parse(agent: string, moment: string, stdin: string): BriefRequest | null {
  if (!isAgent(agent) || (moment !== 'session' && moment !== 'prompt')) return null
  const said = HOOKS[agent].read(JSON.parse(stdin), moment)
  const sessionId = str(said?.sessionId)
  if (!said || !sessionId) return null
  return { agent, sessionId, cwd: str(said.cwd), moment, prompt: str(said.prompt).slice(0, MAX_PROMPT), reset: said.reset ?? false }
}

const format = (agent: Agent, moment: BriefMoment, text: string): string =>
  text ? JSON.stringify(HOOKS[agent].write(text, moment)) : neutral(agent)

/** Without the daemon: straight from the database, word overlap only. Never creates the database. */
async function local(req: BriefRequest): Promise<BriefResult | null> {
  if (!existsSync(dbPath())) return null
  const [{ openDb }, { buildBriefing }] = await Promise.all([import('./db.ts'), import('./briefing.ts')])
  const db = openDb()
  try {
    db.exec('PRAGMA busy_timeout=200')
    return await buildBriefing(db, req)
  } finally {
    db.close()
  }
}

async function brief(req: BriefRequest, deadline: number): Promise<string> {
  let result: BriefResult | null = null
  const wait = Math.max(100, Math.min(DAEMON_MS, deadline - Date.now() - 300))
  let timer: NodeJS.Timeout | undefined
  try {
    const answer = await Promise.race([
      api<BriefResult>('POST', '/api/brief', req, wait),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), wait) }),
    ])
    if (typeof answer?.text === 'string') result = answer
  } catch {
    // answered below from the database
  } finally {
    clearTimeout(timer)
  }
  if (!result) {
    // Sessions opened before an uninstall keep calling this hook. They must not bring anything back.
    if (!existsSync(setupPath())) return neutral(req.agent)
    try { ensureDaemon() } catch { /* the briefing does not depend on it */ }
    result = await local(req)
  }
  return format(req.agent, req.moment, result?.text ?? '')
}

export async function runHook(agent: Agent, moment: BriefMoment, stdin: string, deadline = Date.now() + LIMIT_MS): Promise<string> {
  let timer: NodeJS.Timeout | undefined
  try {
    if (process.env[INTERNAL_ENV] || stdin.length > MAX_INPUT) return neutral(agent)
    const req = parse(agent, moment, stdin.replace(/^\uFEFF/, ''))
    if (!req) return neutral(agent)
    return await Promise.race([
      brief(req, deadline),
      new Promise<string>(resolve => { timer = setTimeout(resolve, Math.max(0, deadline - Date.now()), neutral(agent)) }),
    ])
  } catch {
    return neutral(agent)
  } finally {
    clearTimeout(timer)
  }
}

function readStdin(ms: number): Promise<string> {
  const input = process.stdin
  if (input.isTTY) return Promise.resolve('')
  return new Promise(resolve => {
    const chunks: Buffer[] = []
    let size = 0
    const done = () => {
      clearTimeout(timer)
      input.destroy()
      resolve(size > MAX_INPUT ? '' : Buffer.concat(chunks).toString('utf8'))
    }
    const timer = setTimeout(done, ms)
    input.on('data', (c: Buffer) => {
      size += c.length
      if (size > MAX_INPUT) done()
      else chunks.push(c)
    })
    input.on('end', done)
    input.on('error', done)
  })
}

/** Drops only the node:sqlite experimental notice; every other warning still prints. */
function hideSqliteWarning(): void {
  const listeners = process.listeners('warning')
  process.removeAllListeners('warning')
  process.on('warning', w => {
    if (w.name === 'ExperimentalWarning' && w.message.includes('SQLite')) return
    for (const listener of listeners) listener(w)
  })
}

async function main(): Promise<void> {
  // The limit counts from process start, so a slow start leaves less time for the rest.
  const deadline = Date.now() + LIMIT_MS - process.uptime() * 1000
  const [agent, moment] = process.argv.slice(2) as [Agent, BriefMoment]
  hideSqliteWarning()
  process.stdout.on('error', () => process.exit(0))
  const exit = () => process.exit(0)
  const hard = setTimeout(() => process.stdout.write(neutral(agent), exit), Math.max(0, deadline - Date.now() + 50))
  const out = await runHook(agent, moment, await readStdin(700), deadline)
  clearTimeout(hard)
  process.exitCode = 0
  process.stdout.write(out, () => { setTimeout(exit, 100).unref() })
}

function isEntry(): boolean {
  try {
    const self = realpathSync(fileURLToPath(import.meta.url))
    // The name check keeps a bundle that merely includes this module (the CLI) from running it.
    return basename(self).startsWith('hook.') && realpathSync(process.argv[1]) === self
  } catch {
    return false
  }
}

if (isEntry()) main().catch(() => process.exit(0))
