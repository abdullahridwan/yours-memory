// Local HTTP API and the Control Room's static files. Binds to 127.0.0.1 only.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer as createHttp } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildBriefing } from './briefing.ts'
import { DEFAULT_PORT } from './config.ts'
import { projectGroup } from './db.ts'
import type { DB } from './db.ts'
import { recentTurns } from './ingest.ts'
import { buildLog } from './log.ts'
import { createItem, deleteItem, getItem, listConflicts, listItems, resolveConflict, restoreItem, updateItem } from './items.ts'
import { readToken } from './lifecycle.ts'
import { createWorkspace, deleteWorkspace, listProjects, listWorkspaces, updateWorkspace } from './projects.ts'
import { redact } from './redact.ts'
import { AGENTS } from './types.ts'
import type { BriefRequest, Checker, Embedder, ItemView, Status, TimelineEntry } from './types.ts'

export interface Ctx {
  db: DB
  embedder: Embedder
  checker: Checker
  status(): Status
  onActivity(): void
  ingest(): Promise<void>
  stop(): void
  uiDir?: string
}

const BODY_MAX = 256 * 1024
const TEXT_MAX = 2000
const LINK_MS = 5 * 60_000
const CSP = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'"
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json',
  '.woff2': 'font/woff2', '.woff': 'font/woff',
}
const KINDS = ['rule', 'decision', 'dead_end'] as const
const SCOPES = ['project', 'everywhere'] as const
const STATUSES = ['active', 'superseded', 'deleted'] as const
const KEEP = ['older', 'newer', 'both'] as const

class Fail extends Error {
  status: number
  constructor(status: number, message: string) { super(message); this.status = status }
}
const bad = (message: string): never => { throw new Fail(400, message) }
const found = <T>(v: T | null | undefined | false): T => {
  if (!v) throw new Fail(404, 'not found')
  return v
}

type Body = Record<string, unknown>
const str = (v: unknown, name: string, max = TEXT_MAX): string =>
  typeof v === 'string' && v.trim() && v.length <= max ? v : bad(`${name} must be text of 1 to ${max} characters`)
const oneOf = <T extends string>(v: unknown, list: readonly T[], name: string): T =>
  list.includes(v as T) ? v as T : bad(`${name} is not valid`)
const bool = (v: unknown, name: string): boolean => typeof v === 'boolean' ? v : bad(`${name} must be true or false`)
const posInt = (v: unknown, name: string): number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : bad(`${name} must be a positive whole number`)
const numeric = (s: string, name: string): number => posInt(/^\d{1,15}$/.test(s) ? Number(s) : null, name)

function project(db: DB, id: number): number {
  found(db.prepare('SELECT 1 FROM projects WHERE id=?').get(id))
  return id
}
function projectIds(db: DB, v: unknown): number[] {
  if (!Array.isArray(v) || v.length > 1000) return bad('projectIds must be a list')
  return v.map((id) => project(db, posInt(id, 'projectIds')))
}

const digest = (s: string) => createHash('sha256').update(s).digest()
const same = (a: string | undefined, b: string) => a !== undefined && timingSafeEqual(digest(a), digest(b))

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  if (res.headersSent) return
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json', 'content-security-policy': CSP, 'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer', 'cache-control': 'no-store', ...(status >= 400 ? { connection: 'close' } : {}), ...headers,
  })
  res.end(data)
}

function readBody(req: IncomingMessage): Promise<Body> {
  return new Promise((done, fail) => {
    const chunks: Buffer[] = []
    let size = 0
    const tooBig = () => new Fail(413, 'request is too large')
    if (Number(req.headers['content-length']) > BODY_MAX) { req.resume(); return fail(tooBig()) }
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size <= BODY_MAX) chunks.push(c)
      else if (size > 16 * BODY_MAX) req.destroy()
      else fail(tooBig())
    })
    req.on('error', fail)
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        const json = text ? JSON.parse(text) : {}
        if (json === null || typeof json !== 'object' || Array.isArray(json)) throw new Error()
        done(json as Body)
      } catch { fail(new Fail(400, 'body must be a JSON object')) }
    })
  })
}

function briefRequest(b: Body): BriefRequest {
  return {
    agent: oneOf(b.agent, AGENTS, 'agent'),
    sessionId: str(b.sessionId, 'sessionId', 500),
    cwd: typeof b.cwd === 'string' && b.cwd.length <= 4096 ? b.cwd : bad('cwd must be text'),
    moment: oneOf(b.moment, ['session', 'prompt'] as const, 'moment'),
    // Prompts are often long. Only the start is used to rank.
    prompt: b.prompt === undefined ? undefined : typeof b.prompt === 'string' ? b.prompt.slice(0, TEXT_MAX) : bad('prompt must be text'),
    reset: b.reset === undefined ? undefined : bool(b.reset, 'reset'),
  }
}

/** The same set a briefing in that project draws from. */
function itemsFor(db: DB, pid: number | undefined, status?: (typeof STATUSES)[number]): ItemView[] {
  const items = listItems(db, { status })
  const group = pid === undefined ? null : projectGroup(db, pid)
  return group ? items.filter((i) => i.scope === 'everywhere' || group.includes(i.projectId ?? -1)) : items
}

function searchTurns(db: DB, q: string, group: number[] | null, agent: string | null): TimelineEntry[] {
  const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`
  return db.prepare(`SELECT t.id, t.agent, t.session_id sessionId, t.role, t.text, t.created_at createdAt,
      t.project_id projectId, p.name projectName
    FROM turns t LEFT JOIN projects p ON p.id = t.project_id
    WHERE t.role IN ('user','agent') AND t.text LIKE ?1 ESCAPE '\\' AND (?2 IS NULL OR t.project_id IN (SELECT value FROM json_each(?2))) AND (?3 IS NULL OR t.agent = ?3)
    ORDER BY t.created_at DESC LIMIT 50`).all(like, group && JSON.stringify(group), agent) as unknown as TimelineEntry[]
}

async function preview(ctx: Ctx, projectId: number | null): Promise<{ text: string }> {
  const { db } = ctx
  const root = projectId == null ? '' : found(db.prepare('SELECT root FROM projects WHERE id=?').get(projectId) as { root: string } | undefined).root
  // An empty session id is never recorded.
  const out = await buildBriefing(db, { agent: 'claude', sessionId: '', cwd: root, moment: 'session' })
  return { text: out.text }
}

async function api(ctx: Ctx, method: string, path: string, query: URLSearchParams, body: Body): Promise<unknown> {
  const { db } = ctx
  const [, , name = '', idText, action, extra] = path.split('/')
  if (extra !== undefined) throw new Fail(404, 'not found')
  const id = () => numeric(idText!, 'id')
  const qProject = () => {
    const v = query.get('projectId')
    return v ? project(db, numeric(v, 'projectId')) : undefined
  }
  const route = `${method} ${name}${idText === undefined ? '' : '/:id'}${action === undefined ? '' : `/${action}`}`
  const ok = { ok: true }
  switch (route) {
    case 'GET status': return ctx.status()
    case 'GET log': return { lines: buildLog(db) }
    case 'GET projects': return { projects: listProjects(db), workspaces: listWorkspaces(db) }
    case 'POST workspaces': return createWorkspace(db, str(body.name, 'name'), projectIds(db, body.projectIds))
    case 'PATCH workspaces/:id': {
      const wid = id()
      if (body.name === undefined && body.projectIds === undefined) bad('nothing to change')
      return found(updateWorkspace(db, wid, {
        name: body.name === undefined ? undefined : str(body.name, 'name'),
        projectIds: body.projectIds === undefined ? undefined : projectIds(db, body.projectIds),
      }))
    }
    case 'DELETE workspaces/:id': found(deleteWorkspace(db, id())); return ok
    case 'GET items': {
      const status = query.get('status')
      const pid = qProject()
      return { items: itemsFor(db, pid, status ? oneOf(status, STATUSES, 'status') : undefined) }
    }
    case 'POST items': return createItem(db, {
      projectId: body.projectId === null ? null : project(db, posInt(body.projectId, 'projectId')),
      text: redact(str(body.text, 'text')),
      kind: body.kind === undefined ? undefined : oneOf(body.kind, KINDS, 'kind'),
      scope: body.scope === undefined ? undefined : oneOf(body.scope, SCOPES, 'scope'),
    })
    case 'PATCH items/:id': {
      const item = id()
      const changes = {
        ...(body.text === undefined ? {} : { text: redact(str(body.text, 'text')) }),
        ...(body.pinned === undefined ? {} : { pinned: bool(body.pinned, 'pinned') }),
        ...(body.scope === undefined ? {} : { scope: oneOf(body.scope, SCOPES, 'scope') }),
        ...(body.kind === undefined ? {} : { kind: oneOf(body.kind, KINDS, 'kind') }),
      }
      if (!Object.keys(changes).length) bad('nothing to change')
      found(getItem(db, item))
      return found(updateItem(db, item, changes))
    }
    case 'DELETE items/:id': {
      const item = id()
      // Dismissing a rule an AI tool proposed: it is already out of use, so only record that the person decided.
      const dismissed = db.prepare("UPDATE items SET user_locked=1, updated_at=? WHERE id=? AND status='deleted' AND user_locked=0").run(Date.now(), item).changes
      if (!dismissed) found(deleteItem(db, item))
      return ok
    }
    case 'POST items/:id/restore': return found(restoreItem(db, id()))
    case 'GET conflicts': return { conflicts: listConflicts(db, qProject()) }
    case 'POST conflicts/:id': found(resolveConflict(db, id(), oneOf(body.keep, KEEP, 'keep'))); return ok
    case 'GET timeline': {
      const pid = qProject()
      const agent = query.get('agent'), before = query.get('before'), limit = query.get('limit')
      return {
        entries: recentTurns(db, {
          projectIds: pid === undefined ? undefined : projectGroup(db, pid),
          agent: agent ? oneOf(agent, AGENTS, 'agent') : undefined,
          before: before ? numeric(before, 'before') : undefined,
          limit: limit ? Math.min(numeric(limit, 'limit'), 500) : undefined,
        }),
      }
    }
    case 'GET search': {
      const q = (query.get('q') ?? '').trim()
      if (q.length > TEXT_MAX) bad('q is too long')
      const pid = qProject()
      if (!q) return { items: [], entries: [] }
      const needle = q.toLowerCase()
      const agent = query.get('agent')
      return {
        items: itemsFor(db, pid).filter((i) => i.text.toLowerCase().includes(needle)).slice(0, 50),
        entries: searchTurns(db, q, pid === undefined ? null : projectGroup(db, pid), agent ? oneOf(agent, AGENTS, 'agent') : null),
      }
    }
    case 'GET preview': return preview(ctx, qProject() ?? null)
    case 'POST brief': {
      const req = briefRequest(body)
      let timer: NodeJS.Timeout | undefined
      await Promise.race([ctx.ingest().catch(() => {}), new Promise((r) => { timer = setTimeout(r, 700) })])
      clearTimeout(timer)
      return buildBriefing(db, req, { embedder: ctx.embedder.ready() ? ctx.embedder : undefined })
    }
    case 'POST stop': return ok
    default: throw new Fail(404, 'not found')
  }
}

const self = fileURLToPath(import.meta.url)
const defaultUi = self.endsWith('.ts') ? join(dirname(self), '..', 'dist', 'ui') : join(dirname(self), 'ui')

async function serveFile(res: ServerResponse, root: string, rawPath: string) {
  let path: string
  try { path = decodeURIComponent(rawPath) } catch { throw new Fail(404, 'not found') }
  if (!path.startsWith('/') || /[\\\0:]/.test(path) || path.split('/').includes('..')) throw new Fail(404, 'not found')
  const base = resolve(root)
  const file = resolve(base, `.${path === '/' ? '/index.html' : path}`)
  if (!file.startsWith(base + sep)) throw new Fail(404, 'not found')
  const data = await readFile(file).catch(() => { throw new Fail(404, 'not found') })
  send(res, 200, data, { 'content-type': TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream' })
}

export function createServer(ctx: Ctx, startPort = DEFAULT_PORT): Server {
  const token = readToken()
  // The page trades a one-time code for this and keeps it in its own tab. No cookies: those are shared with every other local web app.
  // Made from the token, so an open page keeps working after the background process restarts.
  const session = createHmac('sha256', token).update('control room').digest('hex')
  /** Codes for sign-in links, so the token stays out of addresses and process lists. Each works once. */
  const codes = new Map<string, number>()
  const useCode = (code: string) => {
    const until = codes.get(code)
    return codes.delete(code) && until! > Date.now()
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const { port } = server.address() as { port: number }
    const host = req.headers.host ?? ''
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) throw new Fail(403, 'wrong host')
    // Split by hand: URL parsing would quietly rewrite dot segments and backslashes.
    const url = req.url ?? '/'
    const q = url.indexOf('?')
    const path = q < 0 ? url : url.slice(0, q)
    const query = new URLSearchParams(q < 0 ? '' : url.slice(q + 1))
    const method = req.method ?? 'GET'

    if (path !== '/api' && !path.startsWith('/api/')) {
      if (method !== 'GET' && method !== 'HEAD') throw new Fail(404, 'not found')
      return serveFile(res, ctx.uiDir ?? defaultUi, path)
    }

    const origin = req.headers.origin
    if (origin !== undefined && origin !== `http://${host}`) throw new Fail(403, 'wrong origin')
    const bearer = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : undefined
    const signIn = method === 'POST' && path === '/api/session'
    if (!signIn && !same(bearer, token) && !same(bearer, session)) throw new Fail(401, 'not signed in')
    let body: Body = {}
    if (method === 'POST' || method === 'PATCH' || method === 'DELETE') {
      if (req.headers['content-type']?.split(';')[0]!.trim().toLowerCase() !== 'application/json') bad('Content-Type must be application/json')
      body = await readBody(req)
    }
    if (signIn) {
      if (typeof body.code !== 'string' || !useCode(body.code)) throw new Fail(401, 'this link has expired, run "yours-memory ui" again')
      return send(res, 200, { key: session })
    }
    ctx.onActivity()
    if (method === 'POST' && path === '/api/link') {
      const code = randomBytes(32).toString('hex')
      for (const [old, until] of codes) if (until <= Date.now()) codes.delete(old)
      codes.set(code, Date.now() + LINK_MS)
      return send(res, 200, { code })
    }
    const out = await api(ctx, method, path, query, body)
    if (method === 'POST' && path === '/api/stop') res.once('finish', () => ctx.stop())
    send(res, 200, out)
  }

  const server = createHttp((req, res) => {
    handle(req, res).catch((e) => {
      if (e instanceof Fail) return send(res, e.status, { error: e.message })
      console.error('request failed:', (e as Error).message)
      send(res, 500, { error: 'something went wrong' })
    })
  })

  // Something else may hold the port: try the next nine, then emit 'unavailable'.
  let tries = 0
  server.on('error', (e: NodeJS.ErrnoException) => {
    if (server.listening) return console.error('server error:', e.message)
    if ((e.code === 'EADDRINUSE' || e.code === 'EACCES') && startPort && ++tries < 10) server.listen(startPort + tries, '127.0.0.1')
    else server.emit('unavailable', e)
  })
  server.listen(startPort, '127.0.0.1')
  return server
}
