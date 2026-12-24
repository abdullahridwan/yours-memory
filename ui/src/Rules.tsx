import { useEffect, useRef, useState } from 'react'
import type { FormEvent, KeyboardEvent } from 'react'
import { Eye, Folder, Globe, Pencil, Pin, PinOff, RotateCcw, Trash2, X } from 'lucide-react'
import type { Conflict, ItemView, Project } from '../../src/types.ts'
import * as api from './api.ts'
import { countLines, holdEdited, isReading, withChanges } from './logic.ts'
import type { Change } from './logic.ts'
import { Button, CheckerNote, dismissToast, Empty, ErrorNote, IconButton, Meta, usePoll, useToast } from './shared.tsx'
import type { ViewProps } from './shared.tsx'

const GROUPS: { title: string; has: (i: ItemView) => boolean }[] = [
  { title: 'Pinned', has: (i) => i.pinned },
  { title: 'Rules', has: (i) => !i.pinned && i.kind === 'rule' },
  { title: 'Decisions', has: (i) => !i.pinned && i.kind === 'decision' },
  { title: 'Things that did not work', has: (i) => !i.pinned && i.kind === 'dead_end' },
]
const TEXT_MAX = 2000
/** The briefing cuts each line here. */
const PASSED_ON = 400
const SHOWN = 3

let changeKey = 0
const why = (error: unknown) => (error instanceof Error ? error.message : '')

/** Ids hidden while a choice about them is being saved. */
function useHidden() {
  const [ids, setIds] = useState<number[]>([])
  return {
    has: (id: number) => ids.includes(id),
    during: async (id: number, work: () => Promise<unknown>) => {
      setIds((all) => [...all, id])
      try { await work() } finally { setIds((all) => all.filter((x) => x !== id)) }
    },
  }
}

export default function Rules({ projectId, projects, workspaces, status }: ViewProps) {
  const toast = useToast()
  const items = usePoll(() => api.getItems({ projectId, status: 'active' }), 4000)
  // Edits not yet confirmed, drawn over the server's list. Dropping one rolls it back.
  const [changes, setChanges] = useState<Change[]>([])
  const [editing, setEditing] = useState<Record<number, { item: ItemView; text: string }>>({})
  const [showOld, setShowOld] = useState(false)
  const [previewing, setPreviewing] = useState(false)
  const queues = useRef(new Map<number, Promise<unknown>>())

  const project = projects.find((p) => p.id === projectId)
  const workspace = workspaces.find((w) => project && w.projectIds.length > 1 && w.projectIds.includes(project.id))
  const active = items.data && withChanges(items.data, changes)
  const list = active && holdEdited(active, Object.values(editing).map((e) => e.item))

  async function change(id: number, patch: Partial<ItemView>, send: () => Promise<unknown>, failed: string) {
    const key = ++changeKey
    setChanges((all) => [...all, { key, id, patch }])
    // Changes to one item go out in click order.
    const sent = (queues.current.get(id) ?? Promise.resolve()).then(send)
    queues.current.set(id, sent.catch(() => {}))
    try {
      await sent
      items.setData((all) => all.map((i) => (i.id === id ? { ...i, ...patch, userLocked: true } : i)))
      return true
    } catch (error) {
      toast(`${failed} ${why(error)}`)
      return false
    } finally {
      setChanges((all) => all.filter((c) => c.key !== key))
      void items.refresh()
    }
  }

  function remove(item: ItemView) {
    const sent = change(item.id, { status: 'deleted' }, () => api.deleteItem(item.id), 'Not deleted.')
    const note = toast('Deleted', async () => {
      if (!(await sent)) return
      try {
        await api.restoreItem(item.id)
        await items.refresh()
      } catch {
        toast('Could not bring it back. Try "Show replaced and deleted" at the bottom.')
      }
    })
    void sent.then((ok) => { if (!ok) dismissToast(note) })
  }

  const edit = (item: ItemView, text: string) => setEditing((all) => ({ ...all, [item.id]: { item, text } }))
  const stopEdit = (id: number) => setEditing(({ [id]: _, ...rest }) => rest)

  async function save(item: ItemView, typed: string) {
    const text = typed.trim()
    stopEdit(item.id)
    if (!text || text === item.text) return
    let status = 'active'
    const ok = await change(item.id, { text }, async () => { status = (await api.updateItem(item.id, { text })).status }, 'Edit not saved.')
    if (!ok) edit(item, text)
    else if (status !== 'active') toast('Saved, but something newer has replaced it. You can restore it at the bottom.')
  }

  const actions: Actions = {
    pin: (i) => void change(i.id, { pinned: !i.pinned }, () => api.updateItem(i.id, { pinned: !i.pinned }), 'Pin not changed.'),
    scope: (i) => {
      const scope = i.scope === 'everywhere' ? 'project' : 'everywhere'
      void change(i.id, { scope }, () => api.updateItem(i.id, { scope }), 'Not changed.')
    },
    edit: (i) => edit(i, i.text),
    remove,
  }

  return (
    <>
      <header className="view-head">
        <div>
          <h1>What your AI tools know right now</h1>
          <p className="quiet">
            {!project ? 'Across all your projects' : workspace
              ? <>In <bdi>{project.name}</bdi>, with what it shares in the <bdi>{workspace.name}</bdi> workspace</>
              : <>In <bdi>{project.name}</bdi></>}
          </p>
        </div>
        <Button onClick={() => setPreviewing(true)}><Eye size={15} aria-hidden="true" />See exactly what your AI gets</Button>
      </header>

      <AddRule projectId={projectId} projects={projects} onAdded={items.refresh} />
      <CheckerNote status={status} />
      <ErrorNote error={items.error} onRetry={items.refresh} />
      <Proposed projectId={projectId} onApproved={items.refresh} />
      <Calls projectId={projectId} onResolved={items.refresh} />

      {items.loading && <p className="quiet" role="status">Loading your rules</p>}
      {list?.length === 0 && (isReading(status)
        ? (
          <Empty title="Reading your recent conversations">
            Your rules and decisions show up here as they are found. This can take a few minutes.
          </Empty>
        )
        : (
          <Empty title="Nothing here yet">
            Add a rule above, or keep working in your AI tools. Rules and decisions you state there show up here.
          </Empty>
        ))}
      {GROUPS.map((group) => {
        const rows = list?.filter(group.has) ?? []
        if (!rows.length) return null
        return (
          <section key={group.title}>
            <h2 className="section-title">{group.title}</h2>
            <ul>
              {rows.map((item) => {
                const open = editing[item.id]
                return open
                  ? <Editor key={item.id} item={item} start={open.text} onSave={(text) => void save(item, text)} onCancel={() => stopEdit(item.id)} />
                  : <Row key={item.id} item={item} projectId={projectId} actions={actions} />
              })}
            </ul>
          </section>
        )
      })}

      <div className="old">
        <Button variant="quiet" aria-expanded={showOld} onClick={() => setShowOld(!showOld)}>
          {showOld ? 'Hide' : 'Show'} replaced and deleted
        </Button>
        {showOld && <Old projectId={projectId} active={active} onRestored={items.refresh} />}
      </div>

      {previewing && (
        <Preview
          projectId={projectId}
          name={project?.name}
          total={active?.filter((i) => project || i.scope === 'everywhere').length ?? 0}
          onClose={() => setPreviewing(false)}
        />
      )}
    </>
  )
}

/** Rules an AI tool suggested. Nothing uses them before the person approves. */
function Proposed({ projectId, onApproved }: { projectId: number | null; onApproved(): Promise<void> }) {
  const toast = useToast()
  const hidden = useHidden()
  const deleted = usePoll(() => api.getItems({ projectId, status: 'deleted' }), 4000)
  const list = deleted.data?.filter((i) => !i.userLocked && !hidden.has(i.id)) ?? []

  const decide = (item: ItemView, approve: boolean) => hidden.during(item.id, async () => {
    try {
      await (approve ? api.restoreItem(item.id) : api.deleteItem(item.id))
      deleted.setData((all) => all.filter((i) => i.id !== item.id))
      toast(approve ? 'Approved. Your AI tools will follow it.' : 'Dismissed')
      if (approve) void onApproved()
    } catch (error) {
      toast(`Your choice was not saved. ${why(error)}`)
    }
    void deleted.refresh()
  })

  if (!list.length) return <ErrorNote error={deleted.error} onRetry={deleted.refresh} />
  return (
    <section className="calls" aria-labelledby="proposed-title">
      <h2 id="proposed-title">Waiting for your OK</h2>
      <p>An AI tool suggested this wording. Nothing uses it until you approve it.</p>
      {list.slice(0, SHOWN).map((item) => (
        <div key={item.id} className="call" data-row={`p${item.id}`} tabIndex={-1}>
          <p className="said" id={`proposed-${item.id}`}>{item.text}</p>
          <Meta item={item} projectId={projectId} />
          <div className="call-actions">
            <Button variant="primary" aria-describedby={`proposed-${item.id}`} onClick={() => decide(item, true)}>Approve</Button>
            <Button aria-describedby={`proposed-${item.id}`} onClick={() => decide(item, false)}>Dismiss</Button>
          </div>
        </div>
      ))}
      {list.length > SHOWN && <p className="calls-more">{list.length - SHOWN} more after these</p>}
    </section>
  )
}

/** Pairs that may disagree and that Yours could not settle. */
function Calls({ projectId, onResolved }: { projectId: number | null; onResolved(): Promise<void> }) {
  const toast = useToast()
  const hidden = useHidden()
  const conflicts = usePoll(() => api.getConflicts(projectId), 4000)
  const list = conflicts.data?.filter((c) => !hidden.has(c.id)) ?? []

  const resolve = (conflict: Conflict, keep: 'older' | 'newer' | 'both') => hidden.during(conflict.id, async () => {
    try {
      await api.resolveConflict(conflict.id, keep)
      conflicts.setData((all) => all.filter((c) => c.id !== conflict.id))
      void onResolved()
    } catch (error) {
      toast(`Your choice was not saved. ${why(error)}`)
    }
    void conflicts.refresh()
  })

  if (!list.length) return <ErrorNote error={conflicts.error} onRetry={conflicts.refresh} />
  return (
    <section className="calls" aria-labelledby="calls-title">
      <h2 id="calls-title">Needs your call</h2>
      <p>These may disagree. Which should your AI tools follow?</p>
      {list.slice(0, SHOWN).map((c) => (
        <div key={c.id} className="call" data-row={`c${c.id}`} tabIndex={-1}>
          <dl>
            <dt>Older</dt>
            <dd><p className="said">{c.olderItem.text}</p><Meta item={c.olderItem} projectId={projectId} /></dd>
            <dt>Newer</dt>
            <dd><p className="said">{c.newerItem.text}</p><Meta item={c.newerItem} projectId={projectId} /></dd>
          </dl>
          <div className="call-actions">
            <Button variant="primary" onClick={() => resolve(c, 'newer')}>Keep the newer one</Button>
            <Button onClick={() => resolve(c, 'older')}>Keep the older one</Button>
            <Button variant="quiet" onClick={() => resolve(c, 'both')}>Keep both</Button>
          </div>
        </div>
      ))}
      {list.length > SHOWN && <p className="calls-more">{list.length - SHOWN} more after these</p>}
    </section>
  )
}

interface Actions {
  pin(i: ItemView): void
  scope(i: ItemView): void
  edit(i: ItemView): void
  remove(i: ItemView): void
}

function Row({ item, projectId, actions }: { item: ItemView; projectId: number | null; actions: Actions }) {
  const everywhere = item.scope === 'everywhere'
  const about = `text-${item.id}`
  return (
    <li className="item" data-row={`i${item.id}`} tabIndex={-1}>
      <div className="item-body">
        <p className="said" id={about}>{item.text}</p>
        <Meta item={item} projectId={projectId} />
      </div>
      <div className="item-actions">
        <IconButton data-act="pin" aria-label={item.pinned ? 'Unpin' : 'Pin'} aria-describedby={about} onClick={() => actions.pin(item)}>
          {item.pinned ? <PinOff size={15} /> : <Pin size={15} />}
        </IconButton>
        {item.projectId !== null && (
          <IconButton
            data-act="scope"
            aria-label={everywhere ? `Use only in ${item.projectName ?? 'its project'}` : 'Use everywhere'}
            aria-describedby={about}
            onClick={() => actions.scope(item)}
          >
            {everywhere ? <Folder size={15} /> : <Globe size={15} />}
          </IconButton>
        )}
        <IconButton data-act="edit" aria-label="Edit" aria-describedby={about} onClick={() => actions.edit(item)}><Pencil size={15} /></IconButton>
        <IconButton data-act="delete" className="icon-btn--danger" aria-label="Delete" aria-describedby={about} onClick={() => actions.remove(item)}>
          <Trash2 size={15} />
        </IconButton>
      </div>
    </li>
  )
}

function Editor({ item, start, onSave, onCancel }: { item: ItemView; start: string; onSave(text: string): void; onCancel(): void }) {
  const [draft, setDraft] = useState(start)

  function keys(e: KeyboardEvent) {
    if (e.nativeEvent.isComposing) return
    if (e.key === 'Escape') onCancel()
    else if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      if (draft.trim()) onSave(draft)
    }
  }

  // Every control carries data-act="edit", so focus returns to the Edit button afterwards.
  return (
    <li className="item item--editing" data-row={`i${item.id}`} tabIndex={-1}>
      <textarea
        className="field said"
        data-act="edit"
        aria-label="Edit text"
        autoFocus
        maxLength={TEXT_MAX}
        rows={Math.min(8, Math.max(draft.split('\n').length, Math.ceil(draft.length / 70)))}
        value={draft}
        onFocus={(e) => e.currentTarget.setSelectionRange(draft.length, draft.length)}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={keys}
      />
      <div className="edit-actions">
        <span className="quiet">{draft.trim().length > PASSED_ON ? <TooLong /> : 'Enter saves, Escape cancels'}</span>
        <Button variant="quiet" data-act="edit" onClick={onCancel}>Cancel</Button>
        <Button variant="primary" data-act="edit" disabled={!draft.trim()} onClick={() => onSave(draft)}>Save</Button>
      </div>
    </li>
  )
}

const TooLong = () => <>Your AI tools only get the first {PASSED_ON} characters.</>

function AddRule({ projectId, projects, onAdded }: { projectId: number | null; projects: Project[]; onAdded(): Promise<void> }) {
  const toast = useToast()
  const [text, setText] = useState('')
  const [where, setWhere] = useState(projectId === null ? '' : String(projectId))
  const input = useRef<HTMLInputElement>(null)

  async function add(e: FormEvent) {
    e.preventDefault()
    const value = text.trim()
    if (!value) return
    setText('')
    input.current?.focus()
    try {
      await api.createItem(where
        ? { projectId: Number(where), text: value, kind: 'rule', scope: 'project' }
        : { projectId: null, text: value, kind: 'rule', scope: 'everywhere' })
      const place = where ? `in ${projects.find((p) => p.id === Number(where))?.name ?? 'that project'}` : 'everywhere'
      toast(`Rule added ${place}, and pinned`)
      void onAdded()
    } catch (error) {
      setText((now) => now || value)
      toast(`Not added. ${why(error)}`)
    }
  }

  return (
    <div className="add-wrap">
      <form className="add" onSubmit={add}>
        <input
          ref={input}
          dir="auto"
          aria-label="New rule"
          placeholder="Add a rule, such as: Always write tests first"
          maxLength={TEXT_MAX}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <select aria-label="Where the rule applies" value={where} onChange={(e) => setWhere(e.target.value)}>
          <option value="">Everywhere</option>
          {projects.map((p) => <option key={p.id} value={p.id}>Only in {p.name}</option>)}
        </select>
        <Button variant="primary" type="submit" disabled={!text.trim()}>Add</Button>
      </form>
      {text.trim().length > PASSED_ON && <p className="quiet small add-note"><TooLong /></p>}
    </div>
  )
}

function Old({ projectId, active, onRestored }: { projectId: number | null; active: ItemView[] | undefined; onRestored(): Promise<void> }) {
  const toast = useToast()
  const hidden = useHidden()
  const old = usePoll(async () => {
    const [replaced, deleted] = await Promise.all([
      api.getItems({ projectId, status: 'superseded' }),
      api.getItems({ projectId, status: 'deleted' }),
    ])
    // Deleted but never touched by the person means suggested by a tool: that has its own block.
    return [...replaced, ...deleted.filter((i) => i.userLocked)].sort((a, b) => b.updatedAt - a.updatedAt)
  }, 6000)
  const current = new Set(active?.map((i) => i.id))
  const shown = old.data?.filter((i) => !hidden.has(i.id) && !current.has(i.id))

  const restore = (item: ItemView) => hidden.during(item.id, async () => {
    try {
      await api.restoreItem(item.id)
      old.setData((all) => all.filter((i) => i.id !== item.id))
      toast(item.status === 'superseded' ? 'Restored. The newer one still applies too, unless you delete it.' : 'Restored')
      void onRestored()
    } catch (error) {
      toast(`Not restored. ${why(error)}`)
    }
  })

  return (
    <>
      <ErrorNote error={old.error} onRetry={old.refresh} />
      {old.loading && <p className="quiet old-note" role="status">Loading</p>}
      {shown?.length === 0 && <p className="quiet old-note">Nothing has been replaced or deleted.</p>}
      <ul>
        {shown?.map((item) => (
          <li key={item.id} className="item item--old" data-row={`o${item.id}`} tabIndex={-1}>
            <div className="item-body">
              <p className="said" id={`old-${item.id}`}>{item.text}</p>
              <Meta item={item} projectId={projectId} />
            </div>
            <Button variant="quiet" aria-describedby={`old-${item.id}`} onClick={() => restore(item)}>
              <RotateCcw size={14} aria-hidden="true" />Restore
            </Button>
          </li>
        ))}
      </ul>
    </>
  )
}

function Preview({ projectId, name, total, onClose }: { projectId: number | null; name?: string; total: number; onClose(): void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const preview = usePoll(() => api.getPreview(projectId), 5000)
  const sent = countLines(preview.data ?? '')
  // Closing the dialog itself hands focus back to the button that opened it.
  const close = () => dialog.current?.close()

  useEffect(() => {
    const el = dialog.current
    if (el && !el.open) el.showModal()
  }, [])

  return (
    <dialog ref={dialog} className="preview" aria-labelledby="preview-title" onClose={onClose} onClick={(e) => { if (e.target === e.currentTarget) close() }}>
      <div className="preview-inner">
        <header>
          <h2 id="preview-title">What your AI gets</h2>
          <IconButton aria-label="Close" onClick={close}><X size={17} /></IconButton>
        </header>
        <p className="quiet">
          {name
            ? <>Every new conversation in <bdi>{name}</bdi> starts with this exact text.</>
            : 'New conversations outside your projects start with this exact text. Pick a project to see its own.'}
          {preview.data && sent < total && ` ${sent} of ${total} fit, pinned ones first. The rest can be added when they relate to what you ask.`}
        </p>
        <ErrorNote error={preview.error} onRetry={preview.refresh} showOffline />
        {preview.loading && <p className="quiet" role="status">Loading</p>}
        {preview.data === '' && <p>Nothing yet. There are no rules or decisions to pass on.</p>}
        {preview.data && <pre className="said" tabIndex={0}>{preview.data}</pre>}
      </div>
    </dialog>
  )
}
