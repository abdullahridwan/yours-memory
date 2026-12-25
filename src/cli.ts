#!/usr/bin/env node
import { existsSync, readdirSync, realpathSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import { APP, COMMAND, VERSION, checksOffPath, dataDir, dbPath, logPath, modelDir } from './config.ts'
import { AGENTS, AGENT_LABEL } from './types.ts'
import type { Agent, HookState, Status } from './types.ts'

const NAME = APP[0].toUpperCase() + APP.slice(1)
const bold = (s: string) => process.stdout.isTTY && !process.env.NO_COLOR ? `\x1b[1m${s}\x1b[22m` : s
const say = (s = '') => console.log(s)

/** How to type a command again, whether installed or run from source. */
function command(args: string): string {
  const script = process.argv[1] ?? COMMAND
  return /\.[jt]s$/.test(script) ? `node "${script}" ${args}` : `${COMMAND} ${args}`
}

export function nodeSupported(version: string): boolean {
  const [major, minor] = version.split('.').map(Number)
  if (major === 22) return minor >= 13
  if (major === 23) return minor >= 4
  return major >= 24
}

function hideSqliteWarning(): void {
  const printers = process.listeners('warning')
  process.removeAllListeners('warning')
  process.on('warning', w => {
    if (w.name === 'ExperimentalWarning' && w.message.includes('SQLite')) return
    for (const print of printers) print(w)
  })
}

export function openCommand(url: string, platform: NodeJS.Platform = process.platform): [string, string[]] {
  if (platform === 'darwin') return ['open', [url]]
  // No cmd.exe: it would treat & in an address as the start of a second command.
  if (platform === 'win32') return ['rundll32', ['url.dll,FileProtocolHandler', url]]
  return ['xdg-open', [url]]
}

async function openBrowser(url: string): Promise<void> {
  const { spawn } = await import('node:child_process')
  const [file, args] = openCommand(url)
  const child = spawn(file, args, { detached: true, stdio: 'ignore' })
  child.on('error', () => say('Your browser did not open. Copy the address above into it.'))
  child.unref()
}

async function startDaemon(): Promise<Status | null> {
  const { ensureDaemon, isOlder, pingDaemon } = await import('./lifecycle.ts')
  ensureDaemon(true)
  for (let i = 0; i < 40; i++) {
    const status = await pingDaemon(500)
    // An older one answers until the new one has taken its place.
    if (status && !isOlder(status.version, VERSION)) return status
    await new Promise(r => setTimeout(r, 200))
  }
  return null
}

function ask(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  return new Promise(done => {
    rl.on('close', () => done(false))
    rl.question(question, answer => {
      done(/^\s*y(es)?\s*$/i.test(answer))
      rl.close()
    })
  })
}

async function fetchModel(): Promise<void> {
  const { modelReady, downloadModel } = await import('./embed.ts')
  if (modelReady()) return
  say('Downloading a small language model from huggingface.co. It runs on this computer.')
  let shown = -1
  try {
    await downloadModel((done, total) => {
      const percent = total ? Math.floor(done / total * 100) : 0
      if (!process.stdout.isTTY || percent === shown) return
      shown = percent
      process.stdout.write(`\r  ${percent}% `)
    })
    if (shown >= 0) process.stdout.write('\n')
    say('Model ready.')
  } catch (e) {
    if (shown >= 0) process.stdout.write('\n')
    say(`The download did not work (${(e as Error).message}).`)
    say(`${NAME} will carry on with simpler word matching. Run init again later to retry.`)
  }
}

async function init(yes: boolean, localOnly: boolean, checks: boolean): Promise<number> {
  const { detectAgents, installHooks } = await import('./install.ts')
  const agents = detectAgents()
  if (!agents.length) {
    say(`No supported AI tool was found. ${NAME} works with ${AGENTS.map(a => AGENT_LABEL[a]).join(', ')}.`)
    say('Nothing was changed.')
    return 1
  }
  say(bold(`${NAME} reads the chat history your AI tools already keep on this computer.`))
  say('It picks out your rules and decisions and tells them to each new session.')
  say()
  say(`Found: ${agents.map(a => AGENT_LABEL[a]).join(', ')}`)
  say()
  say('What happens if you continue:')
  say('  Reads: the last 14 days of chats from these tools.')
  say(`  Stores: everything in ${dataDir()} on this computer.`)
  say('  Sends to Anthropic: short statements you typed that look like rules or decisions,')
  say('    plus similar rules and decisions saved earlier, and at most a short tail of the')
  say('    reply you approved. This goes through your own Claude account, to check whether')
  say('    a new statement replaces an old one.')
  say(`    To keep everything on this computer, run: ${command('init --local-only')}`)
  say('  Downloads: a small language model from huggingface.co.')
  say('  Changes: adds a hook to the settings of each tool above (the old file is backed up).')
  const { detectMode } = await import('./checker.ts')
  const mode = localOnly ? 'off' : checks && process.env.YOURS_CHECKER !== 'off' ? detectMode(true) : detectMode()
  if (mode === 'api-key') say('  Note: ANTHROPIC_API_KEY is set, so these checks are billed to that key.')
  if (mode === 'api-key' && process.env.ANTHROPIC_BASE_URL) say('  Note: ANTHROPIC_BASE_URL is set, so these checks go to that address instead of Anthropic.')
  if (mode === 'off') say('  Right now this check is off, so nothing is sent to Anthropic.')
  say()
  if (!yes) {
    if (!process.stdin.isTTY) {
      say('There is no one here to answer, so nothing was changed.')
      say(`If you agree, run: ${command('init --yes')}`)
      return 1
    }
    if (!await ask('Continue? (y/n) ')) {
      say('Nothing was changed.')
      return 0
    }
  }
  const { ensureDataDir, stopDaemon } = await import('./lifecycle.ts')
  ensureDataDir()
  // Saved in a file: the background helper is started by your AI tools, which do not see this terminal's settings.
  if (localOnly || process.env.YOURS_CHECKER === 'off') writeFileSync(checksOffPath(), '', { mode: 0o600 })
  else if (checks) rmSync(checksOffPath(), { force: true })
  // Always restart it: a running one may come from an older build, or a folder that has moved.
  await stopDaemon()
  await fetchModel()
  say()
  const results = installHooks(agents)
  for (const r of results) {
    say(`  ${AGENT_LABEL[r.agent]}: ${!r.ok ? 'not connected' : r.changed ? 'connected' : 'already connected'}`)
    if (!r.ok && r.note) say(`    ${r.note}`)
  }
  if (!results.some(r => r.ok)) return 1
  say()
  say(await startDaemon()
    ? `${NAME} is running and reading your recent chats.`
    : `${NAME} did not start yet. It will try again when you use your AI tools. Log: ${logPath()}`)
  const steps = results.flatMap(r => r.ok && r.note ? [r.note] : [])
  if (steps.length) {
    say()
    say(bold(steps.length > 1 ? 'Two more steps for you' : 'One more step for you'))
    for (const step of steps) say(`  ${step}`)
  }
  say()
  say(`See what it learned: ${command('ui')}`)
  return results.every(r => r.ok) ? 0 : 1
}

async function ui(): Promise<number> {
  if (!await startDaemon()) {
    say(`${NAME} could not start. The log may say why: ${logPath()}`)
    return 1
  }
  const { api, daemonInfo } = await import('./lifecycle.ts')
  const info = daemonInfo()
  if (!info) {
    say(`${NAME} stopped while starting. Please try again.`)
    return 1
  }
  const { code } = await api<{ code: string }>('POST', '/api/link', {})
  const url = `http://127.0.0.1:${info.port}/#code=${code}`
  say(`Opening ${NAME}. If nothing appears, paste this into your browser (it works once, for 5 minutes):`)
  say(url)
  await openBrowser(url)
  return 0
}

const HOOK_WORDS: Record<HookState, string> = {
  installed: 'connected',
  'needs-approval': 'waiting for your approval',
  'not-installed': 'not connected',
  'agent-not-found': 'not found on this computer',
}

async function status(): Promise<number> {
  const { pingDaemon } = await import('./lifecycle.ts')
  const live = await pingDaemon(1000)
  if (!live && !existsSync(dbPath())) {
    say(`${NAME} is not set up yet. Run: ${command('init')}`)
    return 0
  }
  let agents = live?.agents
  if (!agents) {
    const { openDb } = await import('./db.ts')
    const { agentStatuses } = await import('./install.ts')
    const db = openDb()
    try { agents = agentStatuses(db) } finally { db.close() }
  }
  say(bold(`${NAME} ${live ? 'is running' : 'is not running right now. It starts by itself when you use your AI tools.'}`))
  for (const a of agents) {
    const seen = a.lastSeenAt ? `, last chat ${new Date(a.lastSeenAt).toLocaleDateString()}` : ''
    say(`  ${a.label}: ${HOOK_WORDS[a.hook]}${seen}`)
    if (a.note) say(`    ${a.note}`)
  }
  if (live) {
    say(`Saved: ${live.counts.items} rules and decisions from ${live.counts.projects} projects.`)
    say(`Checking with Claude: ${live.checker === 'off' ? 'off' : live.checkerError ? `not working, ${live.checkerError}` : 'on'}`)
    if (live.pendingChecks) say(`Waiting to be checked: ${live.pendingChecks}`)
    if (live.embeddings === 'missing') say('Using simple word matching (the language model is not downloaded).')
  }
  say(`Your data: ${dataDir()}`)
  return 0
}

async function stop(): Promise<number> {
  const { stopDaemon } = await import('./lifecycle.ts')
  say(await stopDaemon()
    ? `${NAME} stopped. It starts again when you next use a connected AI tool.`
    : `${NAME} was not running.`)
  return 0
}

async function uninstall(purge: boolean): Promise<number> {
  const { uninstallHooks } = await import('./install.ts')
  const results = uninstallHooks()
  let failed = false
  for (const r of results) {
    if (!r.ok) failed = true
    if (r.ok && !r.changed) continue
    say(`  ${AGENT_LABEL[r.agent]}: ${r.ok ? 'disconnected' : 'could not be changed'}`)
    if (r.note) say(`    ${r.note}`)
  }
  const { stopDaemon, pingDaemon } = await import('./lifecycle.ts')
  await stopDaemon()
  const running = await pingDaemon(500)
  if (failed || running) {
    say(failed ? 'Some tools still have the hook. Fix the files above and run uninstall again.' : `${NAME} is still running.`)
    say(`Your data was kept in ${dataDir()}`)
    return 1
  }
  if (!purge) {
    say(`${NAME} is disconnected. Your data is still in ${dataDir()}`)
    say(`To delete it too: ${command('uninstall --purge')}`)
    return 0
  }
  // YOURS_HOME is set by hand and may hold other things, so only our own files go.
  const dir = resolve(dataDir())
  if (!existsSync(dir) || (process.env.YOURS_HOME && !existsSync(dbPath()))) {
    say(`No ${NAME} data was found in ${dir}`)
    return 0
  }
  const remove = (path: string) => rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  const removeEmpty = (path: string) => { try { rmdirSync(path) } catch {} }
  remove(modelDir())
  removeEmpty(join(dir, 'models'))
  for (const name of readdirSync(dir)) {
    if (/^(yours\.db|daemon\.(json|log|lock|start)|token$|token\.|checks-off$|hooks-installed\.json$|backups$)/.test(name)) remove(join(dir, name))
  }
  removeEmpty(dir)
  say(`${NAME} is disconnected and its data was deleted, including the settings backups.`)
  if (existsSync(dir)) say(`${dir} still holds files that are not from ${NAME}, so the folder was kept.`)
  return 0
}

async function hook(agent: string, moment: string): Promise<number> {
  try {
    if (!AGENTS.includes(agent as Agent) || (moment !== 'session' && moment !== 'prompt')) return 0
    let input = ''
    if (!process.stdin.isTTY) {
      process.stdin.setEncoding('utf8')
      const timer = setTimeout(() => process.stdin.destroy(), 1000)
      try { for await (const chunk of process.stdin) input += chunk } catch {}
      clearTimeout(timer)
    }
    const { runHook } = await import('./hook.ts')
    const out = await runHook(agent as Agent, moment, input)
    if (out) await new Promise(done => process.stdout.write(out, done))
  } catch {}
  // A hook must never fail or keep the AI tool waiting.
  process.exit(0)
}

function help(): void {
  say(bold(`${NAME} ${VERSION}`))
  say(`${NAME} reads the chat history your AI tools already keep on this computer,`)
  say('and tells each new session your current rules and decisions.')
  say()
  say(`Usage: ${command('<command>')}`)
  say('  init                Set up (asks before changing anything; --yes skips the question)')
  say('                      --local-only: never send anything to Anthropic (--checks turns it back on)')
  say('  ui                  Open the page where you see and edit what was learned')
  say('  status              Check that everything is connected')
  say('  stop                Stop the background helper')
  say('  uninstall           Disconnect from your AI tools (--purge also deletes your data)')
  say('  mcp                 Run as an MCP server, for tools that support it')
  say('  help                Show this text')
}

export async function main(argv: string[]): Promise<number> {
  if (!nodeSupported(process.versions.node)) {
    console.error(`${NAME} needs Node.js 22.13 or newer. You have ${process.versions.node}. Get a newer one from https://nodejs.org`)
    return argv[0] === 'hook' ? 0 : 1
  }
  hideSqliteWarning()
  if (argv[0] === 'hook') return hook(argv[1], argv[2])
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { yes: { type: 'boolean', short: 'y' }, purge: { type: 'boolean' }, 'local-only': { type: 'boolean' }, checks: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
    })
    const name = values.help ? 'help' : positionals[0] ?? 'help'
    if (name === 'init') return await init(!!values.yes, !!values['local-only'], !!values.checks)
    if (name === 'ui') return await ui()
    if (name === 'status') return await status()
    if (name === 'stop') return await stop()
    if (name === 'uninstall') return await uninstall(!!values.purge)
    if (name === 'mcp') {
      await (await import('./mcp.ts')).runMcp()
      return 0
    }
    help()
    if (name === 'help') return 0
    console.error(`\nThere is no command called "${name}".`)
    return 1
  } catch (e) {
    console.error(`Something went wrong: ${(e as Error).message}`)
    return 1
  }
}

function isEntry(): boolean {
  try { return /^cli(\.[jt]s)?$/.test(basename(realpathSync(process.argv[1]))) } catch { return false }
}

if (isEntry()) process.exitCode = await main(process.argv.slice(2))
