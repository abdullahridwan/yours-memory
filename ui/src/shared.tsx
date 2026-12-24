import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ButtonHTMLAttributes, ReactNode } from 'react'
import { X } from 'lucide-react'
import { AGENT_LABEL } from '../../src/types.ts'
import type { Agent, ItemView, Project, Status, Workspace } from '../../src/types.ts'
import { ApiError } from './api.ts'
import { focusOrder } from './logic.ts'

export interface ViewProps {
  projectId: number | null
  projects: Project[]
  workspaces: Workspace[]
  status: Status | undefined
  onProjectsChanged(): Promise<void>
}

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' | 'quiet' | 'danger' }

export function Button({ variant = 'secondary', className = '', type = 'button', ...rest }: ButtonProps) {
  return <button type={type} className={`btn btn--${variant} ${className}`} {...rest} />
}

type IconButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & { 'aria-label': string }

export function IconButton({ className = '', type = 'button', ...rest }: IconButtonProps) {
  return <button type={type} title={rest['aria-label']} className={`icon-btn ${className}`} {...rest} />
}

/** The pixel sunflower. Pixel style is for the logo only. */
export function Logo({ size = 27 }: { size?: number }) {
  return (
    <svg className="logo-mark" width={size} height={size} viewBox="0 0 90 90" shapeRendering="crispEdges" aria-hidden="true">
      <path fill="#5A2D14" d="M30 30h10v10h-10zM40 30h10v10h-10zM50 30h10v10h-10zM30 40h10v10h-10zM40 40h10v10h-10zM50 40h10v10h-10zM30 50h10v10h-10zM40 50h10v10h-10zM50 50h10v10h-10z" />
      <path fill="#EE7A10" d="M30 20h10v10h-10zM40 20h10v10h-10zM50 20h10v10h-10zM20 30h10v10h-10zM60 30h10v10h-10zM20 40h10v10h-10zM60 40h10v10h-10zM20 50h10v10h-10zM60 50h10v10h-10zM30 60h10v10h-10zM40 60h10v10h-10zM50 60h10v10h-10z" />
      <path fill="#FFAE1F" d="M30 10h10v10h-10zM40 10h10v10h-10zM50 10h10v10h-10zM20 20h10v10h-10zM60 20h10v10h-10zM10 30h10v10h-10zM70 30h10v10h-10zM10 40h10v10h-10zM70 40h10v10h-10zM10 50h10v10h-10zM70 50h10v10h-10zM20 60h10v10h-10zM60 60h10v10h-10zM30 70h10v10h-10zM40 70h10v10h-10zM50 70h10v10h-10z" />
      <path fill="#FFD552" d="M30 0h10v10h-10zM40 0h10v10h-10zM50 0h10v10h-10zM10 10h10v10h-10zM20 10h10v10h-10zM60 10h10v10h-10zM70 10h10v10h-10zM10 20h10v10h-10zM70 20h10v10h-10zM0 30h10v10h-10zM80 30h10v10h-10zM0 40h10v10h-10zM80 40h10v10h-10zM0 50h10v10h-10zM80 50h10v10h-10zM10 60h10v10h-10zM70 60h10v10h-10zM10 70h10v10h-10zM20 70h10v10h-10zM60 70h10v10h-10zM70 70h10v10h-10zM30 80h10v10h-10zM40 80h10v10h-10zM50 80h10v10h-10z" />
    </svg>
  )
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <p className="empty-title">{title}</p>
      {children && <div className="empty-body">{children}</div>}
    </div>
  )
}

/** App shows one note when Yours cannot be reached (showOffline), so the views do not repeat it. */
export function ErrorNote({ error, onRetry, showOffline }: { error: unknown; onRetry?: () => void; showOffline?: boolean }) {
  if (!error || (!showOffline && error instanceof ApiError && error.status === 0)) return null
  return (
    <div className="error-note" role="alert">
      <span>{error instanceof Error ? error.message : String(error)}</span>
      {onRetry && <Button variant="quiet" onClick={onRetry}>Try again</Button>}
    </div>
  )
}

export function CheckerNote({ status }: { status: Status | undefined }) {
  if (!status?.checkerError) return null
  return <p className="notice" role="status">Yours cannot check new decisions right now: {status.checkerError.replace(/[.\s]+$/, '')}.</p>
}

export function AgentBadge({ agent }: { agent: Agent }) {
  return <span className={`agent agent--${agent}`}>{AGENT_LABEL[agent]}</span>
}

/** Where an item came from. Names its project unless that is the one being viewed. */
export function Meta({ item, projectId }: { item: ItemView; projectId: number | null }) {
  // Suggested by a tool and not decided on yet.
  const proposed = item.status === 'deleted' && !item.userLocked
  const tool = item.agent && AGENT_LABEL[item.agent]
  const parts = [proposed ? `Suggested by ${tool ?? 'an AI tool'}` : tool ?? 'Added by you', timeAgo(item.createdAt)]
  if (item.scope === 'everywhere') parts.push('Everywhere')
  else if (item.projectName && item.projectId !== projectId) parts.push(item.projectName)
  if (item.status === 'superseded') parts.push('Replaced by something newer')
  if (item.status === 'deleted' && !proposed) parts.push('Deleted')
  return (
    <div className="meta">
      <span>{parts.join(' · ')}</span>
      {item.status === 'active' && !item.checked && !item.userLocked && (
        <span className="tag" title="Not yet compared with your other rules">unconfirmed</span>
      )}
      {item.replaces[0] && <span className="meta-replaces">Replaces: <bdi>"{item.replaces[0]}"</bdi></span>}
    </div>
  )
}

export function timeAgo(ms: number): string {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000))
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)} min ago`
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`
  if (s < 172800) return 'yesterday'
  if (s < 604800) return `${Math.floor(s / 86400)} days ago`
  const date = new Date(ms)
  const sameYear = date.getFullYear() === new Date().getFullYear()
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: sameYear ? undefined : 'numeric' })
}

/**
 * Runs fn now and every ms while the tab is visible. Old data stays on screen when a call fails.
 * Pass a key that changes whenever fn's inputs change (a filter, a search term): old data is then dropped.
 * data is undefined until the first success. setData is for optimistic updates.
 */
export function usePoll<T>(fn: () => Promise<T>, ms: number, key: string | number | null = '') {
  const [state, setState] = useState<{ key: unknown; data?: T; error?: unknown }>({ key })
  const fnRef = useRef(fn)
  fnRef.current = fn
  const keyRef = useRef(key)
  keyRef.current = key
  // Bumped on every local edit, so a slower poll cannot overwrite it with what was true before.
  const version = useRef(0)

  const refresh = useCallback(async () => {
    const asked = keyRef.current
    const started = ++version.current
    const current = () => started === version.current && asked === keyRef.current
    try {
      const data = await fnRef.current()
      // Nothing new: keep the same objects, so nothing on screen is drawn again.
      if (current()) {
        setState((s) => s.key === asked && !s.error && s.data !== undefined && JSON.stringify(s.data) === JSON.stringify(data)
          ? s : { key: asked, data })
      }
    } catch (error) {
      if (current()) setState((s) => ({ key: asked, data: s.key === asked ? s.data : undefined, error }))
    }
  }, [])

  const setData = useCallback((update: (old: T) => T) => {
    version.current++
    setState((s) => (s.data === undefined ? s : { ...s, data: update(s.data) }))
  }, [])

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let stopped = false
    let running = false
    const tick = async () => {
      clearTimeout(timer)
      if (running || stopped || document.hidden) return
      running = true
      await refresh()
      running = false
      if (!stopped) timer = setTimeout(tick, ms)
    }
    void tick()
    document.addEventListener('visibilitychange', tick)
    return () => {
      stopped = true
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', tick)
    }
  }, [refresh, ms, key])

  const fresh = state.key === key
  const data = fresh ? state.data : undefined
  const error = fresh ? state.error : undefined
  return { data, error, loading: data === undefined && !error, refresh, setData }
}

interface Toast { id: number; message: string; undo?: () => void }
let toasts: Toast[] = []
let nextId = 1
const toastListeners = new Set<() => void>()
const subscribe = (l: () => void) => {
  toastListeners.add(l)
  return () => { toastListeners.delete(l) }
}
function setToasts(next: Toast[]) {
  toasts = next
  toastListeners.forEach((l) => l())
}
export const dismissToast = (id: number) => setToasts(toasts.filter((t) => t.id !== id))

function showToast(message: string, undo?: () => void): number {
  const id = nextId++
  setToasts([...toasts.slice(-2), { id, message, undo }])
  setTimeout(() => dismissToast(id), undo ? 10000 : 5000)
  return id
}

/** const toast = useToast(); toast('Deleted', () => putItBack()) */
export function useToast() {
  return showToast
}

/** Mounted once, by App. */
export function Toaster() {
  const list = useSyncExternalStore(subscribe, () => toasts)
  const close = (id: number) => { dismissToast(id); focusContent() }
  return (
    <div className="toasts" role="status">
      {list.map((t) => (
        <div key={t.id} className="toast">
          <span dir="auto">{t.message}</span>
          {t.undo && <Button variant="quiet" onClick={() => { close(t.id); t.undo?.() }}>Undo</Button>}
          <IconButton aria-label="Dismiss" onClick={() => close(t.id)}><X size={15} /></IconButton>
        </div>
      ))}
    </div>
  )
}

export const focusContent = () => document.getElementById('content')?.focus({ preventScroll: true })

/**
 * Keeps the keyboard in place when a focused row moves or disappears. Mark rows with data-row and
 * their buttons with data-act. Mounted once, by App.
 */
export function useKeepFocus() {
  useEffect(() => {
    let last: { order: string[]; act: string | undefined; visible: boolean } | null = null
    const rowOf = (target: EventTarget | null) => (target instanceof Element ? target.closest<HTMLElement>('#content [data-row]') : null)
    const ids = (rows: Iterable<Element>) => [...rows].map((r) => (r as HTMLElement).dataset.row).filter((id) => id !== undefined)

    const onFocus = (e: FocusEvent) => {
      const row = rowOf(e.target)
      if (!row) { last = null; return }
      last = {
        order: focusOrder(row.dataset.row!, ids(row.parentElement!.children), rowOf(row.parentElement)?.dataset.row ?? null,
          ids(document.querySelectorAll('#content [data-row]'))),
        act: (e.target as HTMLElement).dataset.act,
        visible: (e.target as HTMLElement).matches(':focus-visible'),
      }
    }
    const onDown = (e: PointerEvent) => { if (!rowOf(e.target)) last = null }
    const observer = new MutationObserver(() => {
      if (!last || (document.activeElement && document.activeElement !== document.body)) return
      const { order, act, visible } = last
      last = null
      const rows = new Map([...document.querySelectorAll<HTMLElement>('#content [data-row]')].map((r) => [r.dataset.row!, r]))
      const id = order.find((x) => rows.has(x))
      const row = id === undefined ? undefined : rows.get(id)
      // A neighbour gets focus on the row itself, never on its Delete button.
      const same = act && id === order[0] ? row?.querySelector<HTMLElement>(`[data-act="${act}"]`) : null
      const target = same ?? row
      if (target) target.focus({ preventScroll: !visible })
      else focusContent()
    })
    document.addEventListener('focusin', onFocus)
    document.addEventListener('pointerdown', onDown)
    observer.observe(document.body, { childList: true, subtree: true })
    return () => {
      document.removeEventListener('focusin', onFocus)
      document.removeEventListener('pointerdown', onDown)
      observer.disconnect()
    }
  }, [])
}
