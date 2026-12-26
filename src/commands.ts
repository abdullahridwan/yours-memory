// Finding and running the AI tools that are already on this computer, without ever going through a shell.
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { delimiter, dirname, join, resolve } from 'node:path'
import { INTERNAL_ENV, userHome } from './config.ts'

export interface Command { cmd: string; args: string[] }

/** What to spawn for a command found on disk, without ever going through a shell. */
export function resolveCommand(file: string): Command | null {
  const script = (path: string): Command =>
    /\.[cm]?js$/i.test(path) ? { cmd: process.execPath, args: [path] } : { cmd: path, args: [] }
  if (!/\.(cmd|bat)$/i.test(file)) {
    try { return script(realpathSync(file)) } catch { return null }
  }
  // An npm shim: Node cannot spawn it without a shell, so run what it points at.
  let shim: string
  try { shim = readFileSync(file, 'utf8') } catch { return null }
  for (const m of shim.matchAll(/%(?:~dp0|dp0%)\\?([^"%\r\n]+?\.(?:exe|[cm]?js))"/gi)) {
    const target = resolve(dirname(file), ...m[1].split(/[\\/]/))
    if (!/^node\.exe$/i.test(m[1]) && existsSync(target)) return script(target)
  }
  return null
}

function find(name: string, more: string[] = []): Command | null {
  const win = process.platform === 'win32'
  const names = win ? [`${name}.exe`, `${name}.cmd`, `${name}.bat`] : [name]
  const home = userHome()
  const usual = [
    join(home, '.local', 'bin'), join(home, '.npm-global', 'bin'), join(home, '.bun', 'bin'), join(home, '.volta', 'bin'),
    ...(win ? [join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), 'npm')]
      : ['/opt/homebrew/bin', '/usr/local/bin']),
  ]
  const path = (process.env.PATH ?? '').split(delimiter).map((d) => d.replaceAll('"', '')).filter(Boolean)
  for (const dir of [...path, ...usual, ...more]) {
    for (const file of names.map((n) => join(dir, n))) {
      try { if (!statSync(file).isFile()) continue } catch { continue }
      const command = resolveCommand(file)
      if (command) return command
    }
  }
  return null
}

export const findClaude = () => find('claude', [join(userHome(), '.claude', 'local')])
/** The desktop app brings its own copy, which is not on the PATH. */
export const findCodex = () => find('codex', process.platform !== 'darwin' ? [] : ['/Applications', join(userHome(), 'Applications')].flatMap((dir) => [
  join(dir, 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli', 'bin'), join(dir, 'ChatGPT.app', 'Contents', 'Resources'),
  join(dir, 'Codex.app', 'Contents', 'Resources'),
]))

function killTree(pid: number): void {
  if (process.platform === 'win32') {
    const taskkill = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
    spawn(taskkill, ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {})
    return
  }
  try { process.kill(-pid, 'SIGKILL') } catch { /* already gone */ }
}

export interface Ran { code: number | null; out: string; err: string }

/** Rejects with 'timed out' or 'could not be started'. What it printed can quote judged text, so callers never repeat it. */
export function run(command: Command, args: string[], { input = '', env = {}, cwd, timeoutMs }: { input?: string; env?: NodeJS.ProcessEnv; cwd?: string; timeoutMs: number }): Promise<Ran> {
  // Our own calls must not be picked up as chats, and Claude Code refuses to start inside itself.
  const all: NodeJS.ProcessEnv = { ...process.env, ...env, [INTERNAL_ENV]: '1' }
  delete all.CLAUDECODE
  return new Promise((done, fail) => {
    const child = spawn(command.cmd, [...command.args, ...args], {
      cwd, env: all, windowsHide: true, detached: process.platform !== 'win32', stdio: 'pipe',
    })
    let out = ''
    let err = ''
    const timer = setTimeout(() => {
      if (child.pid) killTree(child.pid)
      child.stdout.destroy()
      child.stderr.destroy()
      fail(new Error('timed out'))
    }, timeoutMs)
    child.stdout.setEncoding('utf8').on('data', (d: string) => { if (out.length < 4_000_000) out += d })
    child.stderr.setEncoding('utf8').on('data', (d: string) => { err = (err + d).slice(-4000) })
    child.stdin.on('error', () => {})
    child.on('error', () => { clearTimeout(timer); fail(new Error('could not be started')) })
    child.on('close', (code) => { clearTimeout(timer); done({ code, out, err }) })
    child.stdin.end(input)
  })
}
