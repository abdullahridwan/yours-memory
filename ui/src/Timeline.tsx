import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowUp, Search } from 'lucide-react'
import { AGENTS, AGENT_LABEL } from '../../src/types.ts'
import type { Agent, Status, TimelineEntry } from '../../src/types.ts'
import { getTimeline, search } from './api.ts'
import { addLatest, addOlder, countNew, isReading } from './logic.ts'
import type { Feed as FeedState } from './logic.ts'
import { AgentBadge, Button, Empty, ErrorNote, focusContent, Meta, usePoll } from './shared.tsx'
import type { ViewProps } from './shared.tsx'

const PAGE = 100

export default function Timeline({ projectId, status }: ViewProps) {
  const [agent, setAgent] = useState<Agent | null>(null)
  const [text, setText] = useState('')
  const [query, setQuery] = useState('')

  useEffect(() => {
    const timer = setTimeout(() => setQuery(text.trim()), 250)
    return () => clearTimeout(timer)
  }, [text])

  return (
    <>
      <header className="view-head">
        <div>
          <h1>Timeline</h1>
          <p className="quiet">What you and your AI tools have said, newest first.</p>
        </div>
      </header>
      <label className="tl-search">
        <Search size={16} aria-hidden="true" />
        <input
          type="search"
          dir="auto"
          maxLength={200}
          aria-label="Search your history"
          placeholder="Search your history"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Escape') setText('') }}
        />
      </label>
      <div className="tl-filters" role="group" aria-label="Filter by tool">
        {[null, ...AGENTS].map((a) => (
          <button key={a ?? 'all'} type="button" className="chip chip--button" aria-pressed={agent === a} onClick={() => setAgent(a)}>
            {a ? AGENT_LABEL[a] : 'All tools'}
          </button>
        ))}
      </div>
      {query
        ? <Results query={query} agent={agent} projectId={projectId} />
        : <Feed key={`${projectId}|${agent}`} agent={agent} projectId={projectId} status={status} />}
    </>
  )
}

function Feed({ agent, projectId, status }: { agent: Agent | null; projectId: number | null; status: Status | undefined }) {
  const latest = usePoll(() => getTimeline({ projectId, agent, limit: PAGE }), 5000)
  const [feed, setFeed] = useState<FeedState | null>(null)
  const [atTop, setAtTop] = useState(true)
  const [busy, setBusy] = useState(false)
  const [olderError, setOlderError] = useState<unknown>(null)
  const top = useRef<HTMLDivElement>(null)
  const entries = feed?.entries

  useEffect(() => {
    const observer = new IntersectionObserver((hits) => setAtTop(hits[hits.length - 1]!.isIntersecting))
    if (top.current) observer.observe(top.current)
    return () => observer.disconnect()
  }, [])

  const waiting = latest.data ? countNew(feed, latest.data) : 0
  const take = () => {
    const page = latest.data
    if (page) setFeed((now) => addLatest(now, page, PAGE))
  }

  // New messages only slide in while the reader is at the top, so nothing they are reading moves.
  useEffect(() => {
    if (feed === null || (waiting && atTop)) take()
  }, [latest.data, atTop])

  const loadOlder = async () => {
    const last = feed?.entries.at(-1)
    if (!last || busy) return
    setBusy(true)
    setOlderError(null)
    try {
      const ask = (before: number) => getTimeline({ projectId, agent, limit: PAGE, before })
      // Include the last moment again: several messages can share it.
      let page = await ask(last.createdAt + 1)
      if (page.length === PAGE && !countNew(feed, page)) page = await ask(last.createdAt)
      setFeed((now) => (now ? addOlder(now, page, PAGE) : now))
    } catch (error) {
      setOlderError(error)
    }
    setBusy(false)
  }

  return (
    <div className="tl-feed">
      <div ref={top} className="tl-top" />
      {waiting > 0 && !atTop && (
        <div className="tl-new">
          <Button onClick={() => { take(); top.current?.scrollIntoView(); focusContent() }}>
            <ArrowUp size={14} aria-hidden="true" />{waiting} new {waiting === 1 ? 'message' : 'messages'}
          </Button>
        </div>
      )}
      <ErrorNote error={latest.error} onRetry={latest.refresh} />
      {!entries && latest.loading && <p className="quiet" role="status">Loading your history</p>}
      {entries?.length === 0 && (isReading(status)
        ? <Empty title="Reading your recent conversations">They show up here in a moment.</Empty>
        : <Empty title="Nothing here yet">Work in one of your AI tools and it will show up here.</Empty>)}
      {entries && <Days entries={entries} projectId={projectId} today={new Date().toDateString()} />}
      <ErrorNote error={olderError} onRetry={loadOlder} />
      {!!entries?.length && !feed?.end && (
        <div className="tl-more">
          <Button onClick={loadOlder} aria-disabled={busy}>{busy ? 'Loading' : 'Show older'}</Button>
        </div>
      )}
    </div>
  )
}

function Results({ query, agent, projectId }: { query: string; agent: Agent | null; projectId: number | null }) {
  const found = usePoll(() => search(query, projectId, agent), 15000, `${query}|${projectId}|${agent}`)
  if (!found.data) {
    return found.error
      ? <ErrorNote error={found.error} onRetry={found.refresh} />
      : <p className="quiet" role="status">Searching</p>
  }
  const items = found.data.items.filter((i) => !agent || i.agent === agent)
  const entries = found.data.entries.filter((e) => !agent || e.agent === agent)
  if (!items.length && !entries.length) return <Empty title="No matches">Try fewer or different words.</Empty>
  return (
    <div>
      {items.length > 0 && (
        <section>
          <h2 className="section-title">Rules and decisions</h2>
          <ul className="cards">
            {items.map((i) => (
              <li key={i.id} className="card">
                <p className="said">{i.text}</p>
                <Meta item={i} projectId={projectId} />
              </li>
            ))}
          </ul>
        </section>
      )}
      <Days entries={entries} projectId={projectId} today={new Date().toDateString()} />
    </div>
  )
}

function dayLabel(ms: number) {
  const date = new Date(ms)
  const now = new Date()
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
  if (date.toDateString() === now.toDateString()) return 'Today'
  if (date.toDateString() === yesterday.toDateString()) return 'Yesterday'
  return date.toLocaleDateString(undefined, {
    weekday: 'long', month: 'long', day: 'numeric', year: date.getFullYear() === now.getFullYear() ? undefined : 'numeric',
  })
}

/** today only makes the labels change at midnight. */
const Days = memo(function Days({ entries, projectId }: { entries: TimelineEntry[]; projectId: number | null; today: string }) {
  const [width, setWidth] = useState(innerWidth)
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    const resized = () => { clearTimeout(timer); timer = setTimeout(() => setWidth(innerWidth), 200) }
    addEventListener('resize', resized)
    return () => { clearTimeout(timer); removeEventListener('resize', resized) }
  }, [])
  const labels = new Map<string, string>()
  const days = new Map<string, Map<string, TimelineEntry[]>>()
  for (const entry of entries) {
    const date = new Date(entry.createdAt).toDateString()
    const day = labels.get(date) ?? dayLabel(entry.createdAt)
    labels.set(date, day)
    const sessions = days.get(day) ?? new Map<string, TimelineEntry[]>()
    days.set(day, sessions)
    const key = `${entry.agent}|${entry.sessionId}`
    const list = sessions.get(key)
    if (list) list.push(entry)
    else sessions.set(key, [entry])
  }
  return (
    <>
      {[...days].map(([day, sessions]) => (
        <section key={day}>
          <h2 className="section-title">{day}</h2>
          {[...sessions].map(([key, list]) => {
            const project = list.find((e) => e.projectName && e.projectId !== projectId)?.projectName
            return (
              <article key={key} className="tl-session">
                <h3>
                  <AgentBadge agent={list[0].agent} />
                  {project && <bdi className="quiet">{project}</bdi>}
                </h3>
                {list.map((e) => <Entry key={e.id} entry={e} width={width} />)}
              </article>
            )
          })}
        </section>
      ))}
    </>
  )
})

const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })

/** width only makes it measure again after the window changes size. */
const Entry = memo(function Entry({ entry, width }: { entry: TimelineEntry; width: number }) {
  const [open, setOpen] = useState(false)
  const [long, setLong] = useState(false)
  const body = useRef<HTMLParagraphElement>(null)
  const mine = entry.role === 'user'

  useLayoutEffect(() => {
    const el = body.current
    if (el && !open) setLong(el.scrollHeight > el.clientHeight + 1)
  }, [entry.text, open, width])

  return (
    <div className={mine ? 'tl-entry tl-entry--mine' : 'tl-entry'}>
      <span className="tl-who">
        {mine ? 'You' : AGENT_LABEL[entry.agent]}
        {' · '}
        <time dateTime={new Date(entry.createdAt).toISOString()}>
          {clock.format(entry.createdAt)}
        </time>
      </span>
      <div className="tl-bubble">
        <p ref={body} className={open ? 'said' : 'said tl-text--clamped'}>{entry.text}</p>
        {long && (
          <button type="button" className="link" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? 'Show less' : 'Show more'}
          </button>
        )}
      </div>
    </div>
  )
})
