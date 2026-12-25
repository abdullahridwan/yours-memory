import { useState } from 'react'
import { ArrowRight } from 'lucide-react'
import { AGENT_LABEL } from '../../src/types.ts'
import type { Agent, LogLine, Project, Status, WorkState } from '../../src/types.ts'
import { AgentIcon, AgentName } from './AgentIcon.tsx'
import { getLog } from './api.ts'
import { byDay, hashFor, isReading, loggedProjects } from './logic.ts'
import { Button, Empty, ErrorNote, Logo, usePoll } from './shared.tsx'

const PAGE = 25
const STATE: Record<WorkState, string> = {
  working: 'Working now', waiting: 'Waiting for you', limit: 'Hit its limit', replied: 'Replied', stopped: 'Stopped midway',
}

const clock = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })

function Line({ line, showProject }: { line: LogLine; showProject: boolean }) {
  const time = <time className="log-time" dateTime={new Date(line.at).toISOString()}>{clock(line.at)}</time>
  if (line.type === 'pickup') {
    return (
      <li className="log-line log-line--pickup">
        <span className="log-swap"><AgentIcon agent={line.from} /><ArrowRight size={14} aria-hidden="true" /><AgentIcon agent={line.agent} /></span>
        <span className="log-what">
          <strong>{AGENT_LABEL[line.agent]} picked up from {AGENT_LABEL[line.from]}</strong>
          {showProject && line.projectName && <bdi className="log-title">{line.projectName}</bdi>}
        </span>
        {time}
      </li>
    )
  }
  return (
    <li className={line.state === 'working' ? 'log-line log-line--working' : 'log-line'}>
      <AgentIcon agent={line.agent} />
      <span className="log-agent">{AGENT_LABEL[line.agent]}</span>
      <span className="log-what" title={line.title}>
        {showProject && line.projectName && <strong><bdi>{line.projectName}</bdi></strong>}
        <bdi className="log-title">{line.title}</bdi>
      </span>
      <span className={`log-state log-state--${line.state}`}>{STATE[line.state]}</span>
      {time}
    </li>
  )
}

interface Props { projectId: number | null; projects: Project[]; status: Status | undefined; error: unknown; onRetry(): void }

export default function Log({ projectId, projects, status, error, onRetry }: Props) {
  const log = usePoll(getLog, 5000)
  const lines = log.data
  const listed = loggedProjects(lines ?? [], projects)
  return (
    <div className="app">
      <a className="skip" href="#content" onClick={(e) => { e.preventDefault(); document.getElementById('content')?.focus() }}>Skip to content</a>
      <aside className="sidebar">
        <div className="log-brand"><Logo size={27} />Yours Memory</div>
        <select
          className="project-select"
          aria-label="Project"
          value={projectId ?? ''}
          onChange={(e) => { location.hash = hashFor(e.target.value ? Number(e.target.value) : null) }}
        >
          <option value="">All projects</option>
          {listed.map(({ project }) => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select>
        <nav className="projects" aria-label="Projects">
          <a className="nav-row" href={hashFor(null)} aria-current={projectId === null ? 'page' : undefined}><span>All projects</span></a>
          <h2>Projects</h2>
          <div className="project-list">
            {listed.map(({ project, working, agents }) => (
              <a key={project.id} className="nav-row" title={project.root} href={hashFor(project.id)} aria-current={project.id === projectId ? 'page' : undefined}>
                <span>{project.name}</span>
                {working && <i className="dot dot--ok log-working" role="img" aria-label="Working now" title="Working now" />}
                <span className="log-stack" role="img" aria-label={agents.map((a) => AGENT_LABEL[a]).join(', ')} title={agents.map((a) => AGENT_LABEL[a]).join(', ')}>
                  {agents.map((a) => <AgentIcon key={a} agent={a} size="small" />)}
                </span>
              </a>
            ))}
          </div>
        </nav>
        {status?.agents.filter((a) => a.hook === 'needs-approval').map((a) => (
          <div key={a.agent} className="log-ok"><AgentName agent={a.agent} />needs your OK<p>{a.note}</p></div>
        ))}
      </aside>
      <main className="main" id="content" tabIndex={-1}>
        <div className="page log-page">
          <h1>{projects.find((p) => p.id === projectId)?.name ?? 'All projects'}</h1>
          <ErrorNote error={error ?? log.error} onRetry={() => { onRetry(); void log.refresh() }} />
          {lines && <Days key={projectId} lines={projectId === null ? lines : lines.filter((l) => l.projectId === projectId)} showProject={projectId === null} reading={isReading(status)} />}
        </div>
      </main>
    </div>
  )
}

function Days({ lines, showProject, reading }: { lines: LogLine[]; showProject: boolean; reading: boolean }) {
  const [count, setCount] = useState(PAGE)
  if (!lines.length) {
    return reading
      ? <Empty title="Reading your recent chats">They show up here in a moment.</Empty>
      : <Empty title="Nothing here yet">Use one of your AI tools and it shows up here.</Empty>
  }
  return (
    <>
      {byDay(lines.slice(0, count)).map((day) => (
        <section key={day.label} aria-label={day.label}>
          <h2 className="log-day">{day.label}</h2>
          <ul>{day.lines.map((l) => <Line key={l.id} line={l} showProject={showProject} />)}</ul>
        </section>
      ))}
      {lines.length > count && <div className="log-more"><Button onClick={() => setCount(count + PAGE)}>Show older</Button></div>}
    </>
  )
}
