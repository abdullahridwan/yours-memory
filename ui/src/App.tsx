import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { ArrowLeft, History, Layers, ListChecks, Plug } from 'lucide-react'
import type { Workspace } from '../../src/types.ts'
import { getProjects, getStatus, isLockedOut, onLockedOut } from './api.ts'
import { hashFor, nameProjects, parseHash, statusLine } from './logic.ts'
import { ErrorNote, Logo, Toaster, useKeepFocus, usePoll } from './shared.tsx'
import Log from './Log.tsx'
import Rules from './Rules.tsx'
import Timeline from './Timeline.tsx'
import Workspaces from './Workspaces.tsx'
import Tools from './Tools.tsx'

const NONE: Workspace[] = []
const SECTIONS = [
  { id: 'rules', label: 'Memory', icon: ListChecks, View: Rules },
  { id: 'timeline', label: 'Timeline', icon: History, View: Timeline },
  { id: 'workspaces', label: 'Workspaces', icon: Layers, View: Workspaces },
  { id: 'tools', label: 'Tools', icon: Plug, View: Tools },
]

function readHash() {
  const { section, projectId } = parseHash(location.hash)
  return { section: SECTIONS.find((s) => s.id === section) ?? null, projectId }
}

export function App() {
  const locked = useSyncExternalStore(onLockedOut, isLockedOut)
  const [route, setRoute] = useState(readHash)
  const [filter, setFilter] = useState('')
  const [, setMinute] = useState(0)
  const projectsPoll = usePoll(getProjects, 8000)
  const statusPoll = usePoll(getStatus, 5000)

  useEffect(() => {
    const change = () => setRoute(readHash())
    addEventListener('hashchange', change)
    return () => removeEventListener('hashchange', change)
  }, [])

  // Redraws "5 min ago" and the like.
  useEffect(() => {
    const timer = setInterval(() => setMinute((n) => n + 1), 60_000)
    return () => clearInterval(timer)
  }, [])

  useKeepFocus()

  const { section, projectId } = route
  useEffect(() => { document.title = section ? `${section.label} · Yours` : 'Yours' }, [section])
  useEffect(() => { document.getElementById('content')?.scrollTo(0, 0) }, [section, projectId])

  const known = projectsPoll.data?.projects
  useEffect(() => {
    // An old bookmark to a project that is gone.
    if (known && projectId !== null && !known.some((p) => p.id === projectId)) location.replace(section ? hashFor(section.id, null) : '#/')
  }, [known, projectId, section])
  const projects = useMemo(() => nameProjects([...(known ?? [])].sort((a, b) => b.lastSeenAt - a.lastSeenAt)), [known])

  if (locked) {
    return (
      <main className="locked">
        <Logo size={72} />
        <h1>This page is locked</h1>
        <p>Run <code>saidonce ui</code> in your terminal. It opens a new page that works.</p>
      </main>
    )
  }

  if (!section) {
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

  const workspaces = projectsPoll.data?.workspaces ?? NONE
  const searchable = projects.length > 8
  const shown = searchable && filter ? projects.filter((p) => p.name.toLowerCase().includes(filter.trim().toLowerCase())) : projects
  const status = statusLine(statusPoll.data, !!statusPoll.error)
  const View = section.View

  return (
    <div className="app">
      <a className="skip" href="#content" onClick={(e) => { e.preventDefault(); document.getElementById('content')?.focus() }}>Skip to content</a>
      <aside className="sidebar">
        <a className="nav-row back" href="#/"><ArrowLeft size={17} aria-hidden="true" /><span>Back</span></a>
        <nav className="sections" aria-label="Sections">
          {SECTIONS.map((s) => (
            <a key={s.id} className="nav-row" href={hashFor(s.id, projectId)} aria-current={s === section ? 'page' : undefined}>
              <s.icon size={17} aria-hidden="true" />
              <span>{s.label}</span>
            </a>
          ))}
        </nav>
        <select
          className="project-select"
          aria-label="Project"
          value={projectId ?? ''}
          onChange={(e) => { location.hash = hashFor(section.id, e.target.value ? Number(e.target.value) : null) }}
        >
          <option value="">All projects</option>
          {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <nav className="projects" aria-label="Projects">
          <h2>Projects</h2>
          {searchable && (
            <input type="search" className="field project-search" placeholder="Find a project" aria-label="Find a project" value={filter} onChange={(e) => setFilter(e.target.value)} />
          )}
          <div className="project-list">
            <a className="nav-row" href={hashFor(section.id, null)} aria-current={projectId === null ? 'true' : undefined}>
              <span>All projects</span>
            </a>
            {shown.map((p) => (
              <a key={p.id} className="nav-row" title={p.root} href={hashFor(section.id, p.id)} aria-current={p.id === projectId ? 'true' : undefined}>
                <span>{p.name}</span>
              </a>
            ))}
            {filter && !shown.length && <p className="quiet project-none">No project by that name.</p>}
          </div>
        </nav>
        <a className="nav-row status-line" href={hashFor('tools', projectId)}>
          <i className={`dot dot--${status.tone}`} aria-hidden="true" /><span>{status.text}</span>
        </a>
      </aside>
      <main className="main" id="content" tabIndex={-1}>
        <div className="page">
          <ErrorNote
            error={statusPoll.error ?? projectsPoll.error}
            showOffline={!!statusPoll.error}
            onRetry={() => { void statusPoll.refresh(); void projectsPoll.refresh() }}
          />
          <View
            key={`${section.id}:${projectId}`}
            projectId={projectId}
            projects={projects}
            workspaces={workspaces}
            status={statusPoll.data}
            onProjectsChanged={projectsPoll.refresh}
          />
        </div>
      </main>
      <Toaster />
    </div>
  )
}
