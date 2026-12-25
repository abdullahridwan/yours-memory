import type { LogLine, Project, Status, Workspace } from '../../src/types.ts'
import { codeIn } from './logic.ts'

export class ApiError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
}

const REASON: Record<number, string> = {
  400: 'Yours Memory could not accept that.',
  401: 'This page is locked.',
  404: 'It is no longer there.',
  413: 'That is too long.',
}

let lockedOut = false
const lockListeners = new Set<() => void>()
export const isLockedOut = () => lockedOut
function setLockedOut(value: boolean) {
  if (lockedOut === value) return
  lockedOut = value
  lockListeners.forEach((l) => l())
}
export function onLockedOut(listener: () => void) {
  lockListeners.add(listener)
  return () => { lockListeners.delete(listener) }
}

// The key lives in this tab only. A tab that forbids storage still works until it is reloaded.
const KEY = 'yours_key'
let key: string | null = null
let signingIn: Promise<void> = Promise.resolve()

function setKey(value: string | null) {
  key = value
  try {
    if (value) sessionStorage.setItem(KEY, value)
    else sessionStorage.removeItem(KEY)
  } catch { /* storage is off */ }
}

/** Trades the one-time code in the address for a key. Requests wait for it. */
export function signIn() {
  if (!key) try { key = sessionStorage.getItem(KEY) } catch { /* storage is off */ }
  const code = codeIn(location.hash)
  if (!code) return
  history.replaceState(null, '', '#/')
  signingIn = (async () => {
    try {
      const res = await fetch('/api/session', {
        method: 'POST', credentials: 'omit', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }), signal: AbortSignal.timeout(20_000),
      })
      const data = (res.ok ? await res.json() : null) as { key?: unknown } | null
      if (typeof data?.key === 'string') { setKey(data.key); setLockedOut(false) }
    } catch { /* no key: the locked screen says what to do */ }
  })()
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  await signingIn
  const used = key
  if (!used) {
    setLockedOut(true)
    throw new ApiError(401, REASON[401]!)
  }
  let res: Response
  try {
    res = await fetch(path, {
      method,
      credentials: 'omit',
      headers: { Authorization: `Bearer ${used}`, ...(method === 'GET' ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    })
  } catch {
    throw new ApiError(0, 'Could not reach Yours Memory. Run "yours-memory ui" to start it again.')
  }
  if (res.status === 401 && used === key) {
    setKey(null)
    setLockedOut(true)
  }
  const data: unknown = await res.json().catch(() => null)
  if (!res.ok || data === null) throw new ApiError(res.status, REASON[res.status] ?? 'Something went wrong. Please try again.')
  return data as T
}

export const getStatus = () => request<Status>('GET', '/api/status')
export const getLog = async () => (await request<{ lines: LogLine[] }>('GET', '/api/log')).lines
export const getProjects = () => request<{ projects: Project[]; workspaces: Workspace[] }>('GET', '/api/projects')
