// Start, find, call and stop the daemon. The hook bundles this file, so it imports only Node and config.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, closeSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { INTERNAL_ENV, VERSION, daemonInfoPath, dataDir, logPath, tokenPath } from './config.ts'
import type { Status } from './types.ts'

export interface DaemonInfo { pid: number; port: number; version: string }

export const LOG_MAX = 1024 * 1024
/** The daemon touches daemon.json every few seconds. Older than this means it is gone, whoever now has its pid. */
export const STALE_MS = 60_000
export const startStampPath = () => join(dataDir(), 'daemon.start')
/** What install.ts remembers. It exists only while our hooks are installed. */
export const setupPath = () => join(dataDir(), 'hooks-installed.json')

export function ensureDataDir(): void {
  mkdirSync(dataDir(), { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') chmodSync(dataDir(), 0o700)
}

export function capLog(): void {
  try { if (statSync(logPath()).size > LOG_MAX) truncateSync(logPath()) } catch {}
}

export function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch { return false }
}

export function isOlder(a: string, b: string): boolean {
  const x = a.split('.'), y = b.split('.')
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (parseInt(x[i] ?? '0', 10) || 0) - (parseInt(y[i] ?? '0', 10) || 0)
    if (d) return d < 0
  }
  return false
}

export function daemonInfo(): DaemonInfo | null {
  try {
    if (Date.now() - statSync(daemonInfoPath()).mtimeMs > STALE_MS) return null
    const i = JSON.parse(readFileSync(daemonInfoPath(), 'utf8'))
    if (!Number.isInteger(i.pid) || i.pid <= 0 || !Number.isInteger(i.port) || i.port <= 0 || i.port > 65535
      || typeof i.version !== 'string' || !pidAlive(i.pid)) return null
    return { pid: i.pid, port: i.port, version: i.version }
  } catch { return null }
}

/** At most one start per 10 s, doubling up to 10 min while starts keep failing. A healthy daemon removes the stamp. */
function claimStart(): boolean {
  let tries = 0
  try {
    const s = JSON.parse(readFileSync(startStampPath(), 'utf8'))
    tries = Number(s.tries) || 0
    const age = Date.now() - s.at
    if (age >= 0 && age < Math.min(10_000 * 2 ** Math.max(0, tries - 1), 600_000)) return false
  } catch {}
  writeFileSync(startStampPath(), JSON.stringify({ at: Date.now(), tries: tries + 1 }), { mode: 0o600 })
  return true
}

/** `now` skips the pause between attempts, for when the person asked. */
export function ensureDaemon(now = false): void {
  try {
    const info = daemonInfo()
    if (info && !isOlder(info.version, VERSION)) return
    ensureDataDir()
    if (!claimStart() && !now) return
    capLog()
    const self = fileURLToPath(import.meta.url)
    const source = self.endsWith('.ts')
    const script = join(dirname(self), source ? 'daemon.ts' : 'daemon.js')
    const log = openSync(logPath(), 'a', 0o600)
    try {
      const child = spawn(process.execPath, [...(source ? ['--experimental-strip-types'] : []), script], {
        cwd: dataDir(), detached: true, windowsHide: true, stdio: ['ignore', log, log],
        env: { ...process.env, [INTERNAL_ENV]: '1' },
      })
      child.on('error', () => {})
      child.unref()
    } finally { closeSync(log) }
  } catch {}
}

export function readToken(): string {
  const read = () => {
    try {
      const t = readFileSync(tokenPath(), 'utf8').trim()
      return /^[0-9a-f]{64}$/.test(t) ? t : null
    } catch { return null }
  }
  const found = read()
  if (found) {
    if (process.platform !== 'win32') try { chmodSync(tokenPath(), 0o600) } catch {}
    return found
  }
  ensureDataDir()
  const tmp = `${tokenPath()}.${process.pid}.${randomBytes(4).toString('hex')}`
  writeFileSync(tmp, randomBytes(32).toString('hex'), { mode: 0o600 })
  try {
    // link fails if another process got there first, so everyone ends up with the same token.
    try { linkSync(tmp, tokenPath()) } catch { if (!read()) renameSync(tmp, tokenPath()) }
  } finally { rmSync(tmp, { force: true }) }
  const token = read()
  if (!token) throw new Error('could not create the token file')
  return token
}

/** Plain HTTP/1.0 over a socket. Loading node:http costs a third of a second when NODE_USE_SYSTEM_CA is set, which the hook cannot afford. */
export function api<T>(method: string, path: string, body?: unknown, timeoutMs = 5000): Promise<T> {
  return new Promise((resolve, reject) => {
    const info = daemonInfo()
    if (!info) return reject(new Error('daemon is not running'))
    const data = body === undefined ? '' : JSON.stringify(body)
    const head = [`${method} ${path} HTTP/1.0`, `Host: 127.0.0.1:${info.port}`, `Authorization: Bearer ${readToken()}`,
      'Content-Type: application/json', `Content-Length: ${Buffer.byteLength(data)}`, 'Connection: close', '', '']
    if (/[\r\n\s]/.test(method + path)) return reject(new Error('bad request path'))
    const socket = connect({ host: '127.0.0.1', port: info.port })
    const chunks: Buffer[] = []
    const timer = setTimeout(() => socket.destroy(new Error('daemon did not answer in time')), timeoutMs)
    socket.on('connect', () => socket.write(head.join('\r\n') + data))
    socket.on('data', (c: Buffer) => chunks.push(c))
    socket.on('error', reject)
    socket.on('close', () => {
      clearTimeout(timer)
      try {
        const raw = Buffer.concat(chunks).toString('utf8')
        const split = raw.indexOf('\r\n\r\n')
        const code = Number(/^HTTP\/1\.[01] (\d{3})/.exec(raw)?.[1])
        const json = JSON.parse(raw.slice(split + 4))
        if (!code || code >= 400) reject(new Error(json.error || `HTTP ${code}`))
        else resolve(json as T)
      } catch { reject(new Error('bad reply from daemon')) }
    })
  })
}

export async function pingDaemon(timeoutMs = 1000): Promise<Status | null> {
  try {
    const s = await api<Status>('GET', '/api/status', undefined, timeoutMs)
    return s?.app === 'yours' ? s : null
  } catch { return null }
}

export async function stopDaemon(): Promise<boolean> {
  const info = daemonInfo()
  if (!info) return false
  const status = await pingDaemon(2000)
  if (!status) return false
  try { await api('POST', '/api/stop', {}, 2000) } catch {}
  for (let i = 0; i < 50 && pidAlive(info.pid); i++) await new Promise((r) => setTimeout(r, 100))
  // It answered with this pid a moment ago, so it is safe to kill.
  if (pidAlive(info.pid) && status.pid === info.pid) {
    try { process.kill(info.pid) } catch {}
    for (const f of [daemonInfoPath(), startStampPath()]) rmSync(f, { force: true })
  }
  return true
}
