import { useCallback, useEffect, useRef, useState } from 'react'
import type { ButtonHTMLAttributes, ReactNode } from 'react'

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'secondary' | 'quiet' }

export function Button({ variant = 'secondary', className = '', type = 'button', ...rest }: ButtonProps) {
  return <button type={type} className={`btn btn--${variant} ${className}`} {...rest} />
}

/** The Yours Memory bookmark. Pixel style is for the logo only. Sharpest when size is a multiple of 9. */
export function Logo({ size = 27 }: { size?: number }) {
  return (
    <svg className="logo-mark" width={size * 7 / 9} height={size} viewBox="10 0 70 90" shapeRendering="crispEdges" aria-hidden="true">
      <path fill="#5A2D14" d="M30 20h10v10h-10zM40 20h10v10h-10zM50 20h10v10h-10zM30 30h10v10h-10zM40 30h10v10h-10zM50 30h10v10h-10zM30 40h10v10h-10zM40 40h10v10h-10zM50 40h10v10h-10z" />
      <path fill="#EE7A10" d="M30 10h10v10h-10zM40 10h10v10h-10zM50 10h10v10h-10zM20 20h10v10h-10zM60 20h10v10h-10zM20 30h10v10h-10zM60 30h10v10h-10zM20 40h10v10h-10zM60 40h10v10h-10zM30 50h10v10h-10zM40 50h10v10h-10zM50 50h10v10h-10z" />
      <path fill="#FFAE1F" d="M10 0h10v10h-10zM20 0h10v10h-10zM30 0h10v10h-10zM40 0h10v10h-10zM50 0h10v10h-10zM60 0h10v10h-10zM70 0h10v10h-10zM10 10h10v10h-10zM20 10h10v10h-10zM60 10h10v10h-10zM70 10h10v10h-10zM10 20h10v10h-10zM70 20h10v10h-10zM10 30h10v10h-10zM70 30h10v10h-10zM10 40h10v10h-10zM70 40h10v10h-10zM10 50h10v10h-10zM20 50h10v10h-10zM60 50h10v10h-10zM70 50h10v10h-10zM10 60h10v10h-10zM20 60h10v10h-10zM30 60h10v10h-10zM40 60h10v10h-10zM50 60h10v10h-10zM60 60h10v10h-10zM70 60h10v10h-10zM10 70h10v10h-10zM20 70h10v10h-10zM30 70h10v10h-10zM50 70h10v10h-10zM60 70h10v10h-10zM70 70h10v10h-10zM10 80h10v10h-10zM20 80h10v10h-10zM60 80h10v10h-10zM70 80h10v10h-10z" />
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

export function ErrorNote({ error, onRetry }: { error: unknown; onRetry(): void }) {
  if (!error) return null
  return (
    <div className="error-note" role="alert">
      <span>{error instanceof Error ? error.message : String(error)}</span>
      <Button variant="quiet" onClick={onRetry}>Try again</Button>
    </div>
  )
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
