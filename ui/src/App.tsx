import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { getProjects, getStatus, isLockedOut, onLockedOut } from './api.ts'
import Log from './Log.tsx'
import { nameProjects, projectIn } from './logic.ts'
import { Logo, usePoll } from './shared.tsx'

/** One page: the log. */
export function App() {
  const locked = useSyncExternalStore(onLockedOut, isLockedOut)
  const [projectId, setProjectId] = useState(() => projectIn(location.hash))
  const projectsPoll = usePoll(getProjects, 8000)
  const statusPoll = usePoll(getStatus, 5000)
  const projects = useMemo(() => nameProjects(projectsPoll.data?.projects ?? []), [projectsPoll.data])

  useEffect(() => {
    const change = () => setProjectId(projectIn(location.hash))
    addEventListener('hashchange', change)
    return () => removeEventListener('hashchange', change)
  }, [])

  if (locked) {
    return (
      <main className="locked">
        <Logo size={72} />
        <h1>This page is locked</h1>
        <p>Run <code>yours-memory ui</code> in your terminal. It opens a new page that works.</p>
      </main>
    )
  }
  return (
    <Log
      projectId={projectId}
      projects={projects}
      status={statusPoll.data}
      error={statusPoll.error ?? projectsPoll.error}
      onRetry={() => { void statusPoll.refresh(); void projectsPoll.refresh() }}
    />
  )
}
