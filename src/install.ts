// Adds and removes our hooks in other tools' settings. A broken file breaks their tool, so: parse first,
// back up, write beside and rename, and change nothing when anything looks unexpected.
import { accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FORMATS } from './agents/formats.ts'
import { SETTINGS } from './agents/settings.ts'
import { ourHook, Unexpected } from './agents/shared/edit.ts'
import { APP, backupDir, dataDir } from './config.ts'
import type { DB } from './db.ts'
import { setupPath } from './lifecycle.ts'
import { AGENTS, AGENT_LABEL } from './types.ts'
import type { Agent, AgentStatus, BriefMoment } from './types.ts'

export type InstallResult = { agent: Agent; ok: boolean; changed: boolean; file: string; note: string | null }
export type InstallOptions = { nodePath?: string; hookPath?: string }

export function detectAgents(): Agent[] {
  return AGENTS.filter(a => SETTINGS[a].folders().some(d => { try { return statSync(d).isDirectory() } catch { return false } }))
}

function defaultHookPath(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  return basename(here) === 'src' ? join(here, '..', 'dist', 'hook.js') : join(here, 'hook.js')
}

/** Our hook as one line. Claude Code does not use it: it gets the exec form with args. */
export function commandFor(agent: Agent, moment: BriefMoment, node: string, hook: string, platform: NodeJS.Platform = process.platform): string {
  return [...SETTINGS[agent].program(node, hook, platform), agent, moment].join(' ')
}

// ---- what we remember: hook paths we have written, and containers we had to create ----

type Memory = { paths: string[]; node?: string; created: Record<string, string[]> }
function loadMemory(): Memory {
  try {
    const m = JSON.parse(readFileSync(setupPath(), 'utf8'))
    return { paths: Array.isArray(m.paths) ? m.paths : [], created: m.created ?? {}, node: typeof m.node === 'string' ? m.node : undefined }
  } catch { return { paths: [], created: {} } }
}
function saveMemory(m: Memory): void {
  mkdirSync(dataDir(), { recursive: true, mode: 0o700 })
  writeFileSync(setupPath(), JSON.stringify(m), { mode: 0o600 })
}

// ---- safe file access ----

/** The file a write should land on: symlinks are followed, never replaced. */
function target(file: string): string {
  try { return realpathSync(file) } catch {
    try { if (lstatSync(file).isSymbolicLink()) return resolve(dirname(file), readlinkSync(file)) } catch {}
    return file
  }
}
function read(file: string): string | null {
  try { return readFileSync(file, 'utf8') } catch (e: any) { if (e.code === 'ENOENT') return null; throw e }
}

function write(agent: Agent, file: string, before: string | null, after: string | null): void {
  const real = target(file)
  let mode = 0o600
  if (before !== null) {
    mode = statSync(real).mode & 0o7777
    if (!(mode & 0o200)) throw Object.assign(new Error('read-only'), { code: 'EACCES' })
    accessSync(real, constants.W_OK)
    mkdirSync(backupDir(), { recursive: true, mode: 0o700 })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    for (let i = 0; ; i++) {
      try { writeFileSync(join(backupDir(), `${stamp}-${i}-${agent}-${basename(file)}`), before, { flag: 'wx', mode: 0o600 }); break }
      catch (e: any) { if (e.code !== 'EEXIST') throw e }
    }
  }
  if (read(real) !== before) throw new Error('changed while editing')
  if (after === null) return rmSync(real)
  mkdirSync(dirname(real), { recursive: true })
  const temp = `${real}.${APP}-${process.pid}-${Date.now()}.tmp`
  try {
    writeFileSync(temp, after, { flag: 'wx', mode })
    chmodSync(temp, mode)
    renameSync(temp, real)
  } finally { rmSync(temp, { force: true }) }
}

// ---- installing ----

function apply(agent: Agent, install: { node: string; hook: string } | null): InstallResult {
  const file = SETTINGS[agent].file()
  const result = (ok: boolean, changed: boolean, note: string | null): InstallResult => ({ agent, ok, changed, file, note })
  try {
    const memory = loadMemory()
    const before = read(file)
    if (before === null && !install) return result(true, false, null)
    const recorded = memory.created[file]
    const made: string[] = before === null ? ['$file'] : []
    const after = FORMATS[agent].rewrite(before, {
      agent,
      events: SETTINGS[agent].events,
      known: install ? [...memory.paths, install.hook] : memory.paths,
      want: install ? (event, moment) => SETTINGS[agent].entry({ event, moment, ...install, line: commandFor(agent, moment, install.node, install.hook) }) : null,
      drop: key => !recorded || recorded.includes(key),
      made: key => made.push(key),
    })
    const changed = after !== before
    if (install) {
      // Remember first: if the write then fails, an extra record is harmless.
      memory.paths = [...new Set([...memory.paths, install.hook])]
      memory.created[file] = [...new Set([...(recorded ?? []), ...made])]
      memory.node = install.node
      saveMemory(memory)
      if (changed) write(agent, file, before, after)
    } else {
      if (changed) {
        const left = after!.replace(/^\uFEFF/, '').trim()
        write(agent, file, before, recorded?.includes('$file') && (left === '{}' || !left) ? null : after)
      }
      if (recorded) { delete memory.created[file]; saveMemory(memory) }
    }
    const { approval } = SETTINGS[agent]
    // A changed hook has to be approved again.
    return result(true, changed, install && approval && (changed || !approval.given?.()) ? approval.note : null)
  } catch (e: any) {
    // Parser messages can quote the file, so only our own wording and error codes are reported.
    const why = e instanceof Unexpected ? e.message : e.code === 'EACCES' || e.code === 'EPERM' || e.code === 'EROFS'
      ? 'it is read-only or open in another program' : `of an error (${e.code ?? e.name})`
    return result(false, false, `${AGENT_LABEL[agent]} settings left unchanged because ${why}: ${file}`)
  }
}

/** Homebrew puts the version in the real path, so an upgrade would break the hooks. Its `opt` link stays put.
 *  fnm on Windows runs Node through a link that lasts as long as the terminal, so that one is resolved. */
export function stableNode(path = process.execPath): string {
  if (path.includes('fnm_multishells')) try { return realpathSync(path) } catch { return path }
  const m = /^(.*)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/.exec(path)
  const link = m && `${m[1]}/opt/${m[2]}/bin/node`
  return link && existsSync(link) ? link : path
}

export function installHooks(agents: Agent[], opts: InstallOptions = {}): InstallResult[] {
  const node = opts.nodePath ?? stableNode()
  const hook = opts.hookPath ?? defaultHookPath()
  const found = detectAgents()
  return agents.map(agent => {
    const skip = (note: string): InstallResult => ({ agent, ok: false, changed: false, file: SETTINGS[agent].file(), note })
    if (!found.includes(agent)) return skip(`${AGENT_LABEL[agent]} was not found on this computer.`)
    if (!existsSync(hook)) return skip(`The hook program is missing, so nothing was changed: ${hook}`)
    return apply(agent, { node, hook })
  })
}

export function uninstallHooks(): InstallResult[] {
  const results = AGENTS.map(a => apply(a, null))
  if (results.every(r => r.ok)) rmSync(setupPath(), { force: true })
  return results
}

/** True when every event we need has our handler and its hook.js exists. */
function installed(agent: Agent, known: string[]): boolean {
  const text = read(SETTINGS[agent].file())?.replace(/^\uFEFF/, '')
  if (!text) return false
  return SETTINGS[agent].events.every(([event]) => FORMATS[agent].handlers(text, event)
    .some(h => { const hook = ourHook(h, agent, known); return hook !== null && existsSync(hook) }))
}

export function agentStatuses(db: DB): AgentStatus[] {
  const found = detectAgents()
  const { paths: known, node } = loadMemory()
  return AGENTS.map(agent => {
    const seen = db.prepare('SELECT MAX(last_seen_at) t FROM sessions WHERE agent=?').get(agent) as { t: number | null }
    const status = (hook: AgentStatus['hook'], note: string | null = null): AgentStatus =>
      ({ agent, label: AGENT_LABEL[agent], hook, lastSeenAt: seen.t, note })
    if (!found.includes(agent)) return status('agent-not-found')
    try {
      if (!installed(agent, known)) return status('not-installed')
      if (node && !existsSync(node)) return status('not-installed', 'Node.js has moved since setup. Run init again to reconnect.')
    } catch { return status('not-installed', `Could not read ${SETTINGS[agent].file()}`) }
    const { approval } = SETTINGS[agent]
    if (approval && !approval.given?.() && !db.prepare('SELECT 1 FROM briefed WHERE agent=? LIMIT 1').get(agent)) return status('needs-approval', approval.note)
    return status('installed')
  })
}
