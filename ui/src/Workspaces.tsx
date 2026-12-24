import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { Pencil, Plus, Trash2, X } from 'lucide-react'
import type { Project, Workspace } from '../../src/types.ts'
import { createWorkspace, deleteWorkspace, updateWorkspace } from './api.ts'
import { Button, Empty, IconButton, useToast } from './shared.tsx'
import type { ViewProps } from './shared.tsx'

export default function Workspaces({ projects, workspaces, onProjectsChanged }: ViewProps) {
  const toast = useToast()
  const [list, setList] = useState(workspaces)
  const [name, setName] = useState('')
  const [adding, setAdding] = useState<number | null>(null)
  const [unsaved, setUnsaved] = useState(0)
  const queue = useRef<Promise<unknown>>(Promise.resolve())
  const input = useRef<HTMLInputElement>(null)

  // A refresh must not undo a change that is still being saved.
  useEffect(() => { if (!unsaved) setList(workspaces) }, [workspaces, unsaved])

  // One change at a time, in click order.
  const save = (change: () => Promise<unknown>) => {
    setUnsaved((n) => n + 1)
    queue.current = queue.current.then(change).catch((error: unknown) => {
      toast(`Not saved. ${error instanceof Error ? error.message : ''}`)
    }).then(onProjectsChanged).finally(() => setUnsaved((n) => n - 1))
  }

  const setMembers = (target: Workspace, projectIds: number[]) => {
    setList((old) => old.map((w) => w.id === target.id
      ? { ...w, projectIds }
      : { ...w, projectIds: w.projectIds.filter((id) => !projectIds.includes(id)) }))
    save(() => updateWorkspace(target.id, { projectIds }))
  }

  const create = (e: FormEvent) => {
    e.preventDefault()
    const wanted = name.trim()
    if (!wanted) return
    setName('')
    input.current?.focus()
    save(async () => {
      const made = await createWorkspace(wanted, [])
      setList((old) => [...old, made])
      setAdding(made.id)
    })
  }

  const remove = (target: Workspace) => {
    setList((old) => old.filter((w) => w.id !== target.id))
    save(async () => {
      await deleteWorkspace(target.id)
      toast(`Deleted ${target.name}`, () => save(() => createWorkspace(target.name, target.projectIds)))
    })
  }

  return (
    <>
      <header className="view-head">
        <div>
          <h1>Workspaces</h1>
          <p className="quiet">Projects grouped in a workspace, such as an app and its website, share their rules and decisions.</p>
        </div>
      </header>

      <form className="row-form" onSubmit={create}>
        <input ref={input} dir="auto" className="field" aria-label="New workspace name" placeholder="New workspace name" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
        <Button type="submit" variant="primary" disabled={!name.trim()}>Create</Button>
      </form>

      {list.length === 0 && <Empty title="No workspaces yet">Name one above, then add the projects that belong together.</Empty>}

      {list.map((w) => (
        <section key={w.id} className="card ws-card" aria-label={w.name} data-row={`w${w.id}`} tabIndex={-1}>
          <div className="ws-head">
            <Name name={w.name} onSave={(next) => {
              setList((old) => old.map((x) => x.id === w.id ? { ...x, name: next } : x))
              save(() => updateWorkspace(w.id, { name: next }))
            }} />
            <IconButton aria-label={`Delete ${w.name}`} onClick={() => remove(w)}><Trash2 size={16} /></IconButton>
          </div>

          <ul className="ws-chips">
            {w.projectIds.map((id) => {
              const project = projects.find((p) => p.id === id)
              if (!project) return null
              return (
                <li key={id} className="chip" title={project.root} data-row={`w${w.id}p${id}`} tabIndex={-1}>
                  <bdi>{project.name}</bdi>
                  <button type="button" className="chip-x" aria-label={`Remove ${project.name} from ${w.name}`} onClick={() => setMembers(w, w.projectIds.filter((x) => x !== id))}>
                    <X size={13} aria-hidden="true" />
                  </button>
                </li>
              )
            })}
            <li>
              <button type="button" className="chip chip--button" aria-expanded={adding === w.id} onClick={() => setAdding(adding === w.id ? null : w.id)}>
                {adding === w.id ? 'Done' : <><Plus size={13} aria-hidden="true" /> Add projects</>}
              </button>
            </li>
          </ul>

          {adding === w.id && (
            <Picker projects={projects} workspaces={list} target={w} onAdd={(id) => setMembers(w, [...w.projectIds, id])} />
          )}
        </section>
      ))}
    </>
  )
}

function Name({ name, onSave }: { name: string; onSave(next: string): void }) {
  const [draft, setDraft] = useState<string | null>(null)
  const cancelled = useRef(false)

  if (draft === null) {
    return (
      <div className="ws-name">
        <h2><bdi>{name}</bdi></h2>
        <IconButton data-act="rename" aria-label={`Rename ${name}`} onClick={() => { cancelled.current = false; setDraft(name) }}><Pencil size={14} /></IconButton>
      </div>
    )
  }
  const done = () => {
    const next = draft.trim()
    if (!cancelled.current && next && next !== name) onSave(next)
    // Removing the field can fire blur, which would save twice.
    cancelled.current = true
    setDraft(null)
  }
  return (
    <form className="ws-name" onSubmit={(e) => { e.preventDefault(); done() }}>
      <input
        className="field"
        dir="auto"
        data-act="rename"
        aria-label="Workspace name"
        autoFocus
        maxLength={80}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={done}
        onKeyDown={(e) => { if (e.key === 'Escape' && !e.nativeEvent.isComposing) { cancelled.current = true; setDraft(null) } }}
      />
    </form>
  )
}

function Picker({ projects, workspaces, target, onAdd }: {
  projects: Project[]; workspaces: Workspace[]; target: Workspace; onAdd(id: number): void
}) {
  const [filter, setFilter] = useState('')
  const free = projects.filter((p) => !target.projectIds.includes(p.id))
  const shown = free.filter((p) => p.name.toLowerCase().includes(filter.trim().toLowerCase()))
  return (
    <div className="ws-picker">
      <p className="quiet small">A project can be in one workspace at a time, so adding it moves it here.</p>
      {free.length > 8 && (
        <input className="field" type="search" aria-label="Find a project" placeholder="Find a project" value={filter} onChange={(e) => setFilter(e.target.value)} />
      )}
      {shown.length === 0 && <p className="quiet small">No other projects to add.</p>}
      <ul className="ws-options">
        {shown.map((p) => {
          const from = workspaces.find((w) => w.projectIds.includes(p.id))
          return (
            <li key={p.id} data-row={`w${target.id}o${p.id}`} tabIndex={-1}>
              <button type="button" className="ws-option" title={p.root} onClick={() => onAdd(p.id)}>
                <Plus size={14} aria-hidden="true" />
                <bdi>{p.name}</bdi>
                {from && <span className="quiet small">moves from <bdi>{from.name}</bdi></span>}
              </button>
            </li>
          )
        })}
      </ul>
    </div>
  )
}
