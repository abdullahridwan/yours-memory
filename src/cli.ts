#!/usr/bin/env node
import { existsSync, readdirSync, realpathSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { checksOffPath, COMMAND, dataDir, dbPath, logPath, modelDir, NAME, VERSION } from './config.ts'
import { alert, banner, bold, cross, progress, quiet, row, say, short, tick, wrap } from './print.ts'
import { AGENTS, AGENT_LABEL } from './types.ts'
import type { Chosen } from './choose.ts'
import type { Agent, CheckerMode, HookState, LogLine, Status } from './types.ts'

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

/** npx, pnpm dlx and bunx run from a cache that is cleared later, and the AI tools would be left calling a missing file. */
export const isTemporary = (path: string) => /[\\/](?:_npx|dlx|dlx-[^\\/]+|bunx-[^\\/]+)[\\/]/.test(path)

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

async function fetchModel(): Promise<void> {
  const { modelReady, downloadModel } = await import('./embed.ts')
  if (modelReady()) return
  const bar = progress('Downloading')
  try {
    await downloadModel(bar.at)
    bar.end()
    say(`  ${tick()} Language model downloaded`)
  } catch (e) {
    bar.end()
    say(`  ${alert()} ${wrap(`The language model did not download (${(e as Error).message}). ${NAME} works without it, but matches words more simply. Run init again to retry.`, 4)}`)
  }
}

/** Where excerpts go, in one line. It has to be true for this computer, so it is worked out and not fixed text. */
export function sends(mode: CheckerMode, turnedOff: boolean, baseUrl = process.env.ANTHROPIC_BASE_URL, model = 'the model you chose'): string {
  const what = 'short chat excerpts, with the passwords and keys it recognises removed,'
  const why = 'to work out what you decided'
  if (mode === 'local') return 'nothing. The checks run on this computer'
  if (mode === 'openrouter') return `${what} to ${model} through OpenRouter, ${why}. It asks for companies that do not keep them`
  if (mode === 'codex') return `${what} to ${model} (OpenAI) through your own Codex account, ${why}`
  if (mode === 'claude-cli') return `${what} to Claude (Anthropic) through your own account, ${why}`
  if (mode === 'api-key') return `${what} to ${baseUrl && !/^https:\/\/api\.anthropic\.com\/?$/.test(baseUrl) ? `${baseUrl} (set in ANTHROPIC_BASE_URL)` : 'Claude (Anthropic)'}, ${why}. Billed to your ANTHROPIC_API_KEY`
  if (turnedOff) return 'nothing'
  return `nothing yet. If you add Claude Code later: ${what} to Claude (Anthropic) through your own account`
}

interface InitFlags { yes: boolean; localOnly: boolean; checks: boolean; checker?: string; model?: string; effort?: string }

async function init(flags: InitFlags): Promise<number> {
  const { yes, localOnly, checks } = flags
  if (isTemporary(realpathSync(fileURLToPath(import.meta.url)))) {
    say(`  ${alert()} ${wrap(`Your AI tools need ${NAME} to stay in one place, and this copy is temporary. Install it first:`, 4)}`)
    say(`    ${bold(`npm install -g ${COMMAND}`)}`)
    say(`    ${bold(`${COMMAND} init`)}`)
    say('  Nothing was changed.')
    return 1
  }
  const { detectAgents, installHooks } = await import('./install.ts')
  const agents = detectAgents()
  if (!agents.length) {
    say(`  No supported AI tool was found. ${NAME} works with ${AGENTS.map(a => AGENT_LABEL[a]).join(', ')}.`)
    say('  Nothing was changed.')
    return 1
  }
  if (!flags.checker && (flags.model || flags.effort)) throw new Error('--model and --effort need --checker claude, codex, openrouter or local')
  if (flags.checker && localOnly) throw new Error('--local-only turns the checks off, so it cannot go with --checker')
  const { claudeMode, detectMode } = await import('./checker.ts')
  const { choose, chooseFromFlags, describe } = await import('./choose.ts')
  const { detect } = await import('./detect.ts')
  const { LOCAL_MODEL, LOCAL_MODEL_SIZE, pullLocal, readChoice, saveChoice, saveKey } = await import('./engines.ts')
  const disabled = localOnly || process.env.YOURS_CHECKER === 'off'
  banner([bold(NAME), 'Stop in one AI tool. Continue in another.', quiet(`Found: ${agents.map(a => AGENT_LABEL[a]).join(', ')}`)])
  say()
  let chosen: Chosen | null = null
  if (flags.checker) chosen = await chooseFromFlags({ ...flags, checker: flags.checker }, detect)
  else if (!disabled && !yes && process.stdin.isTTY && process.stdout.isTTY) {
    chosen = await choose(detect)
    if (!chosen) {
      say('  Nothing was changed.')
      return 0
    }
  }
  const turnedOff = disabled || (!checks && !chosen && existsSync(checksOffPath()))
  const mode = turnedOff ? 'off' : chosen ? (chosen.choice.who === 'claude' ? claudeMode() : chosen.choice.who) : detectMode(checks)
  const choice = chosen?.choice ?? readChoice()
  const model = choice && choice.who !== 'claude' ? choice.model : undefined
  if (chosen) row('Uses', describe(chosen.choice))
  row('Reads', 'your last 14 days of chats with these tools')
  row('Sends', sends(mode, turnedOff, undefined, model))
  row('Changes', 'the settings of each tool, to connect it (the old file is backed up)')
  row('Downloads', chosen?.pull ? `${model}${model === LOCAL_MODEL ? ` (${LOCAL_MODEL_SIZE})` : ''} and one small file it needs, once` : 'one small file it needs, once')
  row('Saves', `what it learns in ${short(dataDir())}, on this computer`)
  say()
  if (!yes) {
    if (!process.stdin.isTTY) {
      say('  There is no one here to answer, so nothing was changed.')
      say(`  If you agree, run: ${command('init --yes')}`)
      say(`  To pick the AI that remembers your decisions, add: --checker claude, codex, openrouter or local`)
      return 1
    }
    const { askYes } = await import('./ask.ts')
    if (!await askYes(`  ${bold('Set it up?')} (y/n) `)) {
      say('  Nothing was changed.')
      return 0
    }
  }
  const { ensureDataDir, stopDaemon } = await import('./lifecycle.ts')
  ensureDataDir()
  if (chosen?.pull && model) {
    say()
    const bar = progress(`Downloading ${model}`)
    try {
      await pullLocal(model, bar.at)
      bar.end()
      say(`  ${tick()} ${model} downloaded`)
    } catch (e) {
      bar.end()
      say(`  ${cross()} ${wrap(`${model} did not download (${(e as Error).message}). Nothing else was changed. Run init again to retry.`, 4)}`)
      return 1
    }
  }
  // Saved in a file: the background helper is started by your AI tools, which do not see this terminal's settings.
  if (localOnly || process.env.YOURS_CHECKER === 'off') writeFileSync(checksOffPath(), '', { mode: 0o600 })
  else if (checks || chosen) rmSync(checksOffPath(), { force: true })
  if (chosen?.key) saveKey(chosen.key)
  if (chosen) saveChoice(chosen.choice)
  // Always restart it: a running one may come from an older build, or a folder that has moved.
  await stopDaemon()
  say()
  await fetchModel()
  const results = installHooks(agents)
  for (const r of results) {
    say(`  ${!r.ok ? cross() : r.note ? alert() : tick()} ${AGENT_LABEL[r.agent]} ${!r.ok ? 'not connected' : r.note ? 'needs your approval' : r.changed ? 'connected' : 'already connected'}`)
    if (!r.ok && r.note) say(`    ${wrap(r.note, 4)}`)
  }
  if (!results.some(r => r.ok)) return 1
  if (await startDaemon()) say(`  ${tick()} Running, and reading your recent chats`)
  else say(`  ${alert()} ${wrap(`Not started yet. It tries again when you use your AI tools. Log: ${short(logPath())}`, 4)}`)
  const steps = results.flatMap(r => r.ok && r.note ? [r.note] : [])
  if (steps.length) {
    say()
    say(`  ${bold(steps.length > 1 ? `${steps.length} steps left for you` : 'One step left for you')}`)
    for (const step of steps) say(`  ${alert()} ${wrap(step, 4)}`)
  }
  say()
  say(`  ${bold(steps.length ? 'Then try it' : 'Try it')}`)
  say(`  Open another tool in the same project folder and type ${bold('continue')}`)
  say(`  To see who did what: ${bold(command('log'))}`)
  say()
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
  say(`  Opening ${NAME} in your browser.`)
  say('  Nothing there? Paste this in. It works once, for 5 minutes:')
  say(`  ${url}`)
  await openBrowser(url)
  return 0
}

async function log(all: boolean, live: boolean): Promise<number> {
  if (!existsSync(dbPath())) {
    say(`  ${NAME} is not set up yet. Run: ${bold(command('init'))}`)
    return 0
  }
  // The helper reads the chats, so without it the log would be out of date.
  await startDaemon()
  const [{ openDb }, { buildLog }, { drawLog }] = await Promise.all([import('./db.ts'), import('./log.ts'), import('./timeline.ts')])
  const db = openDb()
  try {
    const columns = () => process.stdout.columns || 80
    if (live && process.stdout.isTTY) return await watch(() => buildLog(db, { limit: 100 }), (lines, lit) => drawLog(lines, { columns: columns(), lit }))
    const lines = buildLog(db, { limit: all ? 500 : 10 })
    if (!lines.length) say('  Nothing here yet. Use one of your AI tools and it shows up here.')
    for (const line of drawLog(lines, { columns: columns() })) say(line)
    if (lines.length && process.stdout.isTTY) say(`\n  ${quiet(`Watch it live: ${command('log --live')}`)}\n`)
    return 0
  } finally {
    db.close()
  }
}

/** Redraws the newest part that fits until Ctrl-C, on a screen of its own so the scrollback stays as it was. */
function watch(read: () => LogLine[], show: (lines: LogLine[], lit: boolean) => string[]): Promise<number> {
  return new Promise((done, fail) => {
    let beat = 0
    let lines: LogLine[] = []
    const end = () => {
      clearInterval(timer)
      process.stdout.off('resize', draw)
      process.off('SIGINT', stop).off('SIGTERM', stop)
      process.stdout.write('\x1b[?25h\x1b[?1049l')
    }
    const stop = () => { end(); done(0) }
    const draw = () => {
      try {
        if (beat % 3 === 0) lines = read()
        const lit = beat++ % 2 === 0
        const room = Math.max(3, (process.stdout.rows || 24) - 2)
        const shown = show(lines, lit).slice(-room)
        const body = lines.length ? shown : ['', '  Nothing here yet. Use one of your AI tools and it shows up here.']
        process.stdout.write('\x1b[H' + body.map(l => l + '\x1b[K').join('\n') + `\n\x1b[K\n  ${quiet('Live. Press Ctrl-C to close.')}\x1b[J`)
      } catch (e) {
        end()
        fail(e)
      }
    }
    process.stdout.write('\x1b[?1049h\x1b[?25l')
    const timer = setInterval(draw, 1000)
    process.on('SIGINT', stop).on('SIGTERM', stop)
    process.stdout.on('resize', draw)
    draw()
  })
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
    say(`  ${NAME} is not set up yet. Run: ${bold(command('init'))}`)
    return 0
  }
  let agents = live?.agents
  if (!agents) {
    const { openDb } = await import('./db.ts')
    const { agentStatuses } = await import('./install.ts')
    const db = openDb()
    try { agents = agentStatuses(db) } finally { db.close() }
  }
  say()
  say(`  ${bold(`${NAME} is ${live ? 'running' : 'not running right now'}`)}`)
  if (!live) say('  It starts by itself when you use your AI tools.')
  say()
  const wide = Math.max(...agents.map(a => a.label.length)) + 2
  for (const a of agents) {
    const sign = a.hook === 'installed' ? tick() : a.hook === 'needs-approval' ? alert() : a.hook === 'not-installed' ? cross() : ' '
    const seen = a.lastSeenAt ? quiet(`, last chat ${new Date(a.lastSeenAt).toLocaleDateString()}`) : ''
    const line = `${a.label.padEnd(wide)}${HOOK_WORDS[a.hook]}`
    say(`  ${sign} ${a.hook === 'agent-not-found' ? quiet(line) : line}${seen}`)
    if (a.note) say(`${' '.repeat(wide + 4)}${wrap(a.note, wide + 4)}`)
  }
  say()
  if (live) {
    row('Saved', `${live.counts.items} rules and decisions from ${live.counts.projects} projects`)
    row('Checks', live.checker === 'off' ? 'off, nothing is sent' : live.checkerError ? `not working, ${live.checkerError}` : `on, with ${live.checkerName ?? 'Claude'}`)
    if (live.pendingChecks) row('Waiting', `${live.pendingChecks} to be checked`)
    if (live.embeddings === 'missing') row('Matching', 'by simple words (the language model is not downloaded)')
  }
  row('Data', short(dataDir()))
  say()
  return 0
}

async function stop(): Promise<number> {
  const { stopDaemon } = await import('./lifecycle.ts')
  say(await stopDaemon()
    ? `  ${tick()} Stopped. It starts again when you next use a connected AI tool.`
    : `  ${NAME} was not running.`)
  return 0
}

async function uninstall(purge: boolean): Promise<number> {
  const { uninstallHooks } = await import('./install.ts')
  const results = uninstallHooks()
  let failed = false
  for (const r of results) {
    if (!r.ok) failed = true
    if (r.ok && !r.changed) continue
    say(`  ${r.ok ? tick() : cross()} ${AGENT_LABEL[r.agent]} ${r.ok ? 'disconnected' : 'could not be changed'}`)
    if (r.note) say(`    ${wrap(r.note, 4)}`)
  }
  const { stopDaemon, pingDaemon } = await import('./lifecycle.ts')
  await stopDaemon()
  const running = await pingDaemon(500)
  if (failed || running) {
    say(`  ${alert()} ${failed ? wrap('Some tools still have the hook. Fix the files above and run uninstall again.', 4) : `${NAME} is still running.`}`)
    say(`  Your data was kept in ${short(dataDir())}`)
    return 1
  }
  if (!purge) {
    say(`  Your data is still in ${short(dataDir())}`)
    say(`  To delete it too: ${bold(command('uninstall --purge'))}`)
    return 0
  }
  // YOURS_HOME is set by hand and may hold other things, so only our own files go.
  const dir = resolve(dataDir())
  if (!existsSync(dir) || (process.env.YOURS_HOME && !existsSync(dbPath()))) {
    say(`  No ${NAME} data was found in ${short(dir)}`)
    return 0
  }
  const remove = (path: string) => rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  const removeEmpty = (path: string) => { try { rmdirSync(path) } catch {} }
  remove(modelDir())
  removeEmpty(join(dir, 'models'))
  for (const name of readdirSync(dir)) {
    if (/^(yours\.db|daemon\.(json|log|lock|start)|token$|token\.|checks-off$|checks\.json|openrouter-key|accuracy-|hooks-installed\.json$|backups$)/.test(name)) remove(join(dir, name))
  }
  removeEmpty(dir)
  say(`  ${tick()} Saved data deleted, including the settings backups`)
  if (existsSync(dir)) say(`  ${wrap(`${short(dir)} still holds files that are not from ${NAME}, so the folder was kept.`, 2)}`)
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
  banner([bold(NAME) + quiet(` ${VERSION}`), 'Stop in one AI tool. Continue in another.', quiet('It reads the chat history your tools already keep on this computer.')])
  say()
  const line = (name: string, text: string) => say(`  ${bold(name.padEnd(12))}${text}`)
  line('init', 'Set it up, or change which AI remembers your decisions')
  line('log', 'See which tool worked on what, right here')
  line('ui', 'The same log as a page in your browser')
  line('status', 'Check that everything is connected')
  line('stop', 'Stop the background helper')
  line('uninstall', 'Disconnect from your AI tools and keep your data')
  line('mcp', 'Run as an MCP server, for tools that support it')
  say()
  row('Options', 'log --live              Keep the log open and up to date')
  row('', 'log --all               Show more than the last 10')
  row('', 'init --local-only       No AI checks at all. Nothing is sent, but it catches less')
  row('', 'init --checks           Turn the checks back on')
  row('', 'init --yes              Set up without asking')
  row('', 'init --checker <who>    claude, codex, openrouter or local, with --model and --effort')
  row('', 'uninstall --purge       Also delete your data')
  say()
  say(`  Start here: ${bold(command('init'))}`)
  say()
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
      options: { yes: { type: 'boolean', short: 'y' }, purge: { type: 'boolean' }, 'local-only': { type: 'boolean' }, checks: { type: 'boolean' }, checker: { type: 'string' }, model: { type: 'string' }, effort: { type: 'string' }, all: { type: 'boolean' }, live: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
    })
    const name = values.help ? 'help' : positionals[0] ?? 'help'
    if (name === 'init') return await init({ yes: !!values.yes, localOnly: !!values['local-only'], checks: !!values.checks, checker: values.checker, model: values.model, effort: values.effort })
    if (name === 'log') return await log(!!values.all, !!values.live)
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
