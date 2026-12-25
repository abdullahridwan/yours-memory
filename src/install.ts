// Adds and removes our hooks in other tools' settings. A broken file breaks their tool, so: parse first,
// back up, write beside and rename, and change nothing when anything looks unexpected.
import { accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { isMap, isSeq, parseDocument } from 'yaml'
import type { Document } from 'yaml'
import { APP, backupDir, claudeDir, codexDir, dataDir, geminiDir, hermesDir } from './config.ts'
import type { DB } from './db.ts'
import { setupPath } from './lifecycle.ts'
import { AGENTS, AGENT_LABEL } from './types.ts'
import type { Agent, AgentStatus, BriefMoment } from './types.ts'

export type InstallResult = { agent: Agent; ok: boolean; changed: boolean; file: string; note: string | null }
export type InstallOptions = { nodePath?: string; hookPath?: string }
type Obj = Record<string, any>

const EVENTS: Record<Agent, [string, BriefMoment][]> = {
  claude: [['SessionStart', 'session'], ['UserPromptSubmit', 'prompt']],
  codex: [['SessionStart', 'session'], ['UserPromptSubmit', 'prompt']],
  antigravity: [['SessionStart', 'session'], ['PreInvocation', 'prompt']],
  hermes: [['pre_llm_call', 'prompt']],
}
const APPROVAL: Partial<Record<Agent, string>> = {
  codex: 'Codex skips new hooks until you approve them: type /hooks in the Codex CLI, or open Settings > Hooks in the desktop app.',
  hermes: 'Hermes asks once before running a new hook: start "hermes chat", send a message and approve it.',
}

const configFile = (a: Agent) => ({
  claude: () => join(claudeDir(), 'settings.json'),
  codex: () => join(codexDir(), 'hooks.json'),
  antigravity: () => join(geminiDir(), 'config', 'hooks.json'),
  hermes: () => join(hermesDir(), 'config.yaml'),
})[a]()

const dataFolders = (a: Agent): string[] => ({
  claude: () => [claudeDir()],
  codex: () => [codexDir()],
  antigravity: () => ['antigravity', 'antigravity-cli', 'antigravity-ide'].map(d => join(geminiDir(), d)),
  hermes: () => [hermesDir()],
})[a]()

export function detectAgents(): Agent[] {
  return AGENTS.filter(a => dataFolders(a).some(d => { try { return statSync(d).isDirectory() } catch { return false } }))
}

function defaultHookPath(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  return basename(here) === 'src' ? join(here, '..', 'dist', 'hook.js') : join(here, 'hook.js')
}

// ---- command strings ----

const shQuote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`
const cmdQuote = (s: string) => `"${s}"`

/** The one-line form. Claude Code does not use it: it gets the exec form with args. */
export function commandFor(agent: Agent, moment: BriefMoment, node: string, hook: string, platform: NodeJS.Platform = process.platform): string {
  let parts: string[]
  // Hermes splits with Python shlex and no shell, so POSIX quoting is right on every system.
  if (platform !== 'win32' || agent === 'hermes') parts = [shQuote(node), shQuote(hook)]
  // Codex wraps the whole line in one more pair of quotes for cmd /C, which cmd strips again.
  else if (agent === 'codex') parts = [cmdQuote(node), cmdQuote(hook)]
  // Plain cmd /c drops the first and last quote of a line that starts with one, so never start with a quote.
  else if ([node, hook].every(p => /^[\w\\/:.~-]+$/.test(p))) parts = [node, hook]
  else parts = ['call', cmdQuote(node), cmdQuote(hook)]
  return [...parts, agent, moment].join(' ')
}

function words(command: string): string[] {
  const out: string[] = []
  for (const m of command.matchAll(/(?:'[^']*'|"[^"]*"|\\'|[^\s'"\\]|\\)+/g)) {
    out.push(m[0].replace(/'([^']*)'|"([^"]*)"|\\'/g, (_, s, d) => s ?? d ?? "'"))
  }
  return out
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

/** The hook.js path if this handler is ours, else null. Someone else's hook.js is never claimed. */
function ourHook(handler: unknown, agent: Agent, known: string[]): string | null {
  const h = handler as Obj | null
  if (!h || typeof h.command !== 'string') return null
  let parts: string[]
  if (Array.isArray(h.args)) parts = h.args
  else {
    parts = words(h.command)
    if (parts[0] === 'call') parts.shift()
    parts.shift()
  }
  const [hook, who, moment] = parts
  if (parts.length !== 3 || typeof hook !== 'string' || who !== agent || (moment !== 'session' && moment !== 'prompt')) return null
  const seg = hook.split(/[\\/]/)
  if (seg.at(-1) !== 'hook.js') return null
  const looksOurs = seg.at(-2) === 'dist' && !!seg.at(-3)?.toLowerCase().includes(APP)
  return looksOurs || known.includes(hook) ? hook : null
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

// ---- editing ----

class Unexpected extends Error {}
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)
function check(ok: boolean, what: string): void { if (!ok) throw new Unexpected(what) }

type Ctx = {
  agent: Agent
  known: string[]
  /** null when uninstalling. */
  want: ((event: string, moment: BriefMoment) => Obj) | null
  /** May an emptied container be removed? Yes unless it was there before we were. */
  drop: (key: string) => boolean
  made: (key: string) => void
}

/** Edits a JSON settings object in place. */
function editJson(root: Obj, ctx: Ctx): void {
  const { agent, known, want } = ctx
  const rootKey = agent === 'antigravity' ? APP : 'hooks'
  const grouped = agent !== 'antigravity'
  if (root[rootKey] === undefined) {
    if (!want) return
    root[rootKey] = {}
    ctx.made(rootKey)
  }
  const events = root[rootKey]
  check(isObj(events), `"${rootKey}" is not an object`)

  const mine = (h: unknown) => ourHook(h, agent, known) !== null
  let removed = false
  const names = new Set([...Object.keys(events), ...(want ? EVENTS[agent].map(e => e[0]) : [])])
  for (const event of names) {
    const moment = want ? EVENTS[agent].find(e => e[0] === event)?.[1] : undefined
    let list = events[event]
    if (list === undefined) {
      list = events[event] = []
      ctx.made(`${rootKey}.${event}`)
    }
    if (!Array.isArray(list)) { check(!moment, `"${event}" is not a list`); continue }

    const found: { list: any[]; i: number }[] = []
    for (const entry of list) {
      const inner = grouped ? entry?.hooks : list
      if (!Array.isArray(inner)) continue
      inner.forEach((h, i) => { if (mine(h)) found.push({ list: inner, i }) })
      if (!grouped) break
    }
    const next = moment ? want!(event, moment) : null
    if (next && found.length === 1) { found[0].list[found[0].i] = next; continue }
    for (const f of found.reverse()) {
      f.list.splice(f.i, 1)
      removed = true
      if (grouped && !f.list.length) list.splice(list.findIndex((g: Obj) => g?.hooks === f.list), 1)
    }
    if (next) list.push(grouped ? { hooks: [next] } : next)
    else if (found.length && !list.length && ctx.drop(`${rootKey}.${event}`)) delete events[event]
  }
  if (!want && removed && !Object.keys(events).length && ctx.drop(rootKey)) delete root[rootKey]
}

function editYaml(doc: Document, ctx: Ctx): void {
  const { agent, known, want } = ctx
  const [event, moment] = EVENTS[agent][0]
  check(doc.contents == null || isMap(doc.contents), 'the top level is not a mapping')
  const empty = (n: any) => n == null || (n.value === null && !n.items)

  let hooks: any = doc.get('hooks', true)
  if (empty(hooks)) {
    if (!want) return
    hooks = doc.createNode({})
    doc.set('hooks', hooks)
    ctx.made('hooks')
  }
  check(isMap(hooks), '"hooks" is not a mapping')
  let list: any = hooks.get(event, true)
  if (empty(list)) {
    if (!want) return
    list = doc.createNode([])
    hooks.set(event, list)
    ctx.made(`hooks.${event}`)
  }
  check(isSeq(list), `"${event}" is not a list`)

  const found: number[] = []
  list.items.forEach((item: any, i: number) => { if (isMap(item) && ourHook(item.toJSON(), agent, known)) found.push(i) })
  if (want && found.length === 1) {
    const item = list.items[found[0]]
    for (const [k, v] of Object.entries(want(event, moment))) if (String(item.get(k)) !== String(v)) item.set(k, v)
    return
  }
  for (const i of [...found].reverse()) list.delete(i)
  if (want) {
    hooks.flow = false
    list.flow = false
    list.add(doc.createNode(want(event, moment)))
  } else if (found.length) {
    if (!list.items.length && ctx.drop(`hooks.${event}`)) hooks.delete(event)
    if (!hooks.items.length && ctx.drop('hooks')) doc.delete('hooks')
  }
}

/** For comparing documents: a number we added reads back as a bigint. */
const flat = (doc: Document) => JSON.stringify(doc.toJS(), (_, v) => typeof v === 'bigint' || typeof v === 'number' ? String(v) : v)

/** Numbers JavaScript would rewrite (long ids, 1.0) keep their exact text. */
const parseJson = (text: string) => JSON.parse(text, ((_key: string, value: unknown, at: { source: string }) =>
  typeof value === 'number' && String(value) !== at.source ? (JSON as any).rawJSON(at.source) : value) as (key: string, value: unknown) => unknown)

/** The new file content, or `before` itself when nothing needs to change. */
function rewrite(before: string | null, ctx: Ctx): string | null {
  const bom = before?.startsWith('\uFEFF') ? '\uFEFF' : ''
  const body = (before ?? '').slice(bom.length)
  const eol = body.includes('\r\n') ? '\r\n' : '\n'

  if (ctx.agent === 'hermes') {
    const doc = parseDocument(body, { intAsBigInt: true })
    check(!doc.errors.length, 'it is not valid YAML')
    const old = doc.toJS()
    editYaml(doc, ctx)
    if (isDeepStrictEqual(doc.toJS(), old)) return before
    const indent = body.match(/^( +)[^\s#-]/m)?.[1].length ?? 2
    const seq = body.match(/^( *)[^\s#-][^\n]*:[ \t]*(?:#[^\n]*)?\r?\n(?:[ \t]*(?:#[^\n]*)?\r?\n)*( *)- /m)
    const out = doc.toString({ lineWidth: 0, indent, indentSeq: !seq || seq[2].length > seq[1].length, flowCollectionPadding: false })
    const again = parseDocument(out, { intAsBigInt: true })
    check(!again.errors.length && flat(again) === flat(doc), 'it could not be rewritten safely')
    return bom + (eol === '\n' ? out : out.replace(/\r?\n/g, eol))
  }

  const parse = () => body.trim() ? parseJson(body) : {}
  let root: any
  try { root = parse() } catch { throw new Unexpected('it is not valid JSON') }
  check(isObj(root), 'the top level is not an object')
  editJson(root, ctx)
  if (isDeepStrictEqual(root, parse())) return before
  const indent = body.match(/^([ \t]+)\S/m)?.[1] ?? 2
  const out = JSON.stringify(root, null, indent) + (body.trim() && !body.endsWith('\n') ? '' : '\n')
  return bom + out.replaceAll('\n', eol)
}

function entry(agent: Agent, node: string, hook: string): NonNullable<Ctx['want']> {
  return (_event, moment) => {
    if (agent === 'claude') return { type: 'command', command: node, args: [hook, agent, moment], timeout: 5 }
    const command = commandFor(agent, moment, node, hook)
    if (agent === 'hermes') return { command, timeout: 5 }
    if (agent === 'codex' && process.platform === 'win32') return { type: 'command', command, commandWindows: command, timeout: 5 }
    return { type: 'command', command, timeout: 5 }
  }
}

function apply(agent: Agent, install: { node: string; hook: string } | null): InstallResult {
  const file = configFile(agent)
  const result = (ok: boolean, changed: boolean, note: string | null): InstallResult => ({ agent, ok, changed, file, note })
  try {
    const memory = loadMemory()
    const before = read(file)
    if (before === null && !install) return result(true, false, null)
    const recorded = memory.created[file]
    const made: string[] = before === null ? ['$file'] : []
    const after = rewrite(before, {
      agent,
      known: install ? [...memory.paths, install.hook] : memory.paths,
      want: install ? entry(agent, install.node, install.hook) : null,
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
    return result(true, changed, install ? APPROVAL[agent] ?? null : null)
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
    const skip = (note: string): InstallResult => ({ agent, ok: false, changed: false, file: configFile(agent), note })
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
  const text = read(configFile(agent))?.replace(/^\uFEFF/, '')
  if (!text) return false
  const root: any = agent === 'hermes' ? parseDocument(text).toJS() : JSON.parse(text)
  const events = root?.[agent === 'antigravity' ? APP : 'hooks']
  return EVENTS[agent].every(([event]) => {
    const list = events?.[event]
    if (!Array.isArray(list)) return false
    const handlers = agent === 'claude' || agent === 'codex' ? list.flatMap(g => g?.hooks ?? []) : list
    return handlers.some(h => { const hook = ourHook(h, agent, known); return hook !== null && existsSync(hook) })
  })
}

/** Codex writes a hash for each hook once the person approves it. */
function codexApproved(): boolean {
  const text = read(join(codexDir(), 'config.toml'))?.replaceAll('\\\\', '\\') ?? ''
  return ['session_start', 'user_prompt_submit'].every((event) => {
    const at = text.indexOf(`${configFile('codex')}:${event}:`)
    return at >= 0 && /^[^\n]*\n\s*trusted_hash\s*=/.test(text.slice(at))
  })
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
    } catch { return status('not-installed', `Could not read ${configFile(agent)}`) }
    if (APPROVAL[agent] && !(agent === 'codex' && codexApproved()) && !db.prepare('SELECT 1 FROM briefed WHERE agent=? LIMIT 1').get(agent)) return status('needs-approval', APPROVAL[agent])
    return status('installed')
  })
}
