import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { parse as parseToml } from 'smol-toml'
import { parse } from 'yaml'
import { openDb } from '../src/db.ts'
import { agentStatuses, commandFor, detectAgents, installHooks, stableNode, uninstallHooks } from '../src/install.ts'
import { AGENTS } from '../src/types.ts'
import type { Agent } from '../src/types.ts'

const KEYS = ['YOURS_HOME', 'YOURS_USER_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'HERMES_HOME', 'VIBE_HOME']
const saved = Object.fromEntries(KEYS.map(k => [k, process.env[k]]))
let tmp: string, hookPath: string, files: Record<Agent, string>

function makeHook(folder: string): string {
  const p = join(tmp, folder, 'dist', 'hook.js')
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, 'console.log(JSON.stringify(process.argv.slice(2)))')
  return p
}
const put = (a: Agent, text: string) => { mkdirSync(dirname(files[a]), { recursive: true }); writeFileSync(files[a], text) }
const text = (a: Agent) => readFileSync(files[a], 'utf8')
const json = (a: Agent) => JSON.parse(text(a).replace(/^\uFEFF/, ''))
const install = (agents: Agent[] = AGENTS, hook = hookPath) => installHooks(agents, { hookPath: hook })

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'yours install '))
  Object.assign(process.env, {
    YOURS_HOME: join(tmp, 'data'), YOURS_USER_HOME: join(tmp, 'home'), CODEX_HOME: join(tmp, 'codex'),
    CLAUDE_CONFIG_DIR: join(tmp, 'claude'), HERMES_HOME: join(tmp, 'hermes'), VIBE_HOME: join(tmp, 'vibe'),
  })
  for (const d of ['claude', 'codex', 'hermes', 'vibe', 'home/.gemini/antigravity']) mkdirSync(join(tmp, d), { recursive: true })
  files = {
    claude: join(tmp, 'claude', 'settings.json'), codex: join(tmp, 'codex', 'hooks.json'),
    antigravity: join(tmp, 'home', '.gemini', 'config', 'hooks.json'), hermes: join(tmp, 'hermes', 'config.yaml'), vibe: join(tmp, 'vibe', 'hooks.toml'),
  }
  hookPath = makeHook('yours 1')
})
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true })
  for (const k of KEYS) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k])
})

const other = { type: 'command', command: 'node "/opt/other tool/dist/hook.js" claude session', timeout: 9 }
const JSON_FIXTURES: Record<'claude' | 'codex' | 'antigravity', object> = {
  claude: { model: 'x', env: { A: '1' }, hooks: { SessionStart: [{ matcher: 'startup', hooks: [other] }], Stop: [], PreToolUse: [{ matcher: 'Bash', hooks: [other] }] } },
  codex: { description: 'mine', hooks: {} },
  antigravity: { 'lint': { PreInvocation: [other] }, extra: true },
}

test('detects agents by data folder', () => {
  assert.deepEqual(detectAgents(), AGENTS)
  rmSync(join(tmp, 'home', '.gemini', 'antigravity'), { recursive: true })
  rmSync(join(tmp, 'codex'), { recursive: true })
  assert.deepEqual(detectAgents(), ['claude', 'hermes', 'vibe'])
  const [r] = install(['codex'])
  assert.equal(r.ok, false)
  assert.ok(!existsSync(join(tmp, 'codex')))
})

test('JSON agents: others survive, install is idempotent, uninstall restores', () => {
  for (const [a, fixture] of Object.entries(JSON_FIXTURES)) put(a as Agent, JSON.stringify(fixture, null, 4) + '\n')
  assert.ok(install().every(r => r.ok && r.changed))
  assert.deepEqual(json('claude').hooks.SessionStart[0], { matcher: 'startup', hooks: [other] })
  assert.deepEqual(json('claude').hooks.SessionStart[1].hooks[0], { type: 'command', command: stableNode(), args: [hookPath, 'claude', 'session'], timeout: 5 })
  assert.equal(json('codex').hooks.UserPromptSubmit[0].hooks.length, 1)
  assert.deepEqual(json('antigravity').lint, { PreInvocation: [other] })
  assert.deepEqual(Object.keys(json('antigravity').yours), ['SessionStart', 'PreInvocation'])
  assert.match(text('claude'), /^ {4}"model"/m)
  const once = AGENTS.map(text)
  assert.ok(install().every(r => r.ok && !r.changed))
  assert.deepEqual(AGENTS.map(text), once)
  assert.ok(uninstallHooks().every(r => r.ok))
  for (const [a, fixture] of Object.entries(JSON_FIXTURES)) assert.deepEqual(json(a as Agent), fixture)
  assert.ok(readdirSync(join(tmp, 'data', 'backups')).length >= 6)
})

test('missing files are created, then removed again', () => {
  assert.ok(install().every(r => r.ok && r.changed))
  assert.ok(uninstallHooks().every(r => r.ok))
  for (const a of AGENTS) assert.ok(!existsSync(files[a]), a)
  assert.ok(uninstallHooks().every(r => r.ok && !r.changed))
  assert.ok(!existsSync(join(tmp, 'data', 'hooks-installed.json')))
})

test('numbers keep their exact text', () => {
  const start = '{\n  "id": 12345678901234567890,\n  "ratio": 1.0\n}\n'
  put('claude', start)
  assert.ok(install(['claude'])[0].changed)
  assert.match(text('claude'), /"id": 12345678901234567890,\n  "ratio": 1\.0,/)
  assert.equal(install(['claude'])[0].changed, false)
  uninstallHooks()
  assert.equal(text('claude'), start)
})

test('a Homebrew Node is named by the link that survives upgrades', { skip: process.platform === 'win32' }, () => {
  const real = join(tmp, 'Cellar', 'node@22', '22.1.0', 'bin', 'node')
  assert.equal(stableNode(real), real)
  const link = join(tmp, 'opt', 'node@22', 'bin', 'node')
  mkdirSync(dirname(link), { recursive: true })
  writeFileSync(link, '')
  assert.equal(stableNode(real), link)
  assert.equal(stableNode('/usr/bin/node'), '/usr/bin/node')
})

test('empty file and BOM', () => {
  put('claude', '')
  put('codex', '\uFEFF{\r\n\t"a": 1\r\n}\r\n')
  assert.ok(install(['claude', 'codex']).every(r => r.ok && r.changed))
  assert.ok(json('claude').hooks.SessionStart)
  assert.ok(text('codex').startsWith('\uFEFF{\r\n\t"a": 1,'))
  uninstallHooks()
  assert.equal(text('codex'), '\uFEFF{\r\n\t"a": 1\r\n}\r\n')
})

test('invalid or unexpected content is left untouched', () => {
  const bad: Record<Agent, string> = { claude: '{ "a": 1, // note\n}', codex: '{"hooks": []}', antigravity: '[1]', hermes: 'a: [1\nb: 2\n', vibe: 'hooks = [{ name = "x", type = "pre_agent", command = "y" }]\na = \n' }
  for (const a of AGENTS) put(a, bad[a])
  for (const r of [...install(), ...uninstallHooks().filter(r => r.agent !== 'codex')]) assert.equal(r.ok, false, r.agent)
  for (const a of AGENTS) assert.equal(text(a), bad[a])
  put('hermes', 'hooks:\n  pre_llm_call: nope\n')
  assert.equal(install(['hermes'])[0].ok, false)
  assert.equal(text('hermes'), 'hooks:\n  pre_llm_call: nope\n')
})

const YAML = `# my config
model: big  # keep
ids: 12345678901234567890
hooks:
  # theirs
  pre_llm_call:
    - command: "other --x"   # why
      timeout: 9
  post_tool_call:
    - command: fmt
skills: []
`

test('hermes YAML keeps comments and other hooks', () => {
  put('hermes', YAML)
  assert.ok(install(['hermes'])[0].changed)
  for (const c of ['# my config', '# keep', '# theirs', '# why', '12345678901234567890']) assert.ok(text('hermes').includes(c), c)
  const list = parse(text('hermes')).hooks.pre_llm_call
  assert.equal(list.length, 2)
  assert.equal(list[1].command, commandFor('hermes', 'prompt', stableNode(), hookPath))
  const once = text('hermes')
  assert.equal(install(['hermes'])[0].changed, false)
  assert.equal(text('hermes'), once)
  uninstallHooks()
  assert.deepEqual(parse(text('hermes')), parse(YAML))
  assert.ok(text('hermes').includes('# why'))
})

test('hermes empty containers that were already there stay', () => {
  for (const start of ['hooks: {}\n', 'a: 1\nhooks:\n  pre_llm_call: []\n']) {
    put('hermes', start)
    assert.ok(install(['hermes'])[0].ok)
    uninstallHooks()
    assert.deepEqual(parse(text('hermes')), parse(start))
  }
})

test('an upgrade replaces the old entry', () => {
  install()
  const next = makeHook('elsewhere 2')
  assert.ok(install(AGENTS, next).every(r => r.changed))
  for (const a of AGENTS) {
    assert.ok(!text(a).includes('yours 1'), a)
    assert.ok(text(a).includes('elsewhere 2'), a)
  }
  assert.equal(json('claude').hooks.SessionStart.length, 1)
  assert.equal(parse(text('hermes')).hooks.pre_llm_call.length, 1)
})

test('symlinks are followed and file mode kept', { skip: process.platform === 'win32' }, () => {
  const real = join(tmp, 'dotfiles.json')
  writeFileSync(real, '{}')
  chmodSync(real, 0o640)
  symlinkSync(real, files.claude)
  assert.ok(install(['claude'])[0].ok)
  assert.ok(lstatSync(files.claude).isSymbolicLink())
  assert.equal(statSync(real).mode & 0o777, 0o640)
  assert.ok(JSON.parse(readFileSync(real, 'utf8')).hooks)
})

test('a read-only file is reported, not thrown', () => {
  put('claude', '{}')
  chmodSync(files.claude, 0o400)
  const [r] = install(['claude'])
  assert.equal(r.ok, false)
  assert.match(r.note!, /read-only/)
  assert.equal(text('claude'), '{}')
  chmodSync(files.claude, 0o600)
})

const NASTY = process.platform === 'win32' ? "o'brien & co" : `a b'c"d\\e $HOME`

test('command strings survive awkward paths in sh and shlex', { skip: process.platform === 'win32' }, () => {
  const hook = makeHook(join(NASTY, 'yours'))
  const line = commandFor('antigravity', 'session', process.execPath, hook)
  assert.deepEqual(JSON.parse(execFileSync('sh', ['-c', line], { encoding: 'utf8' })), ['antigravity', 'session'])
  let python = true
  try { execFileSync('python3', ['-I', '-c', '']) } catch { python = false }
  if (python) {
    const out = execFileSync('python3', ['-I', '-c', 'import json,shlex,sys;print(json.dumps(shlex.split(sys.argv[1])))', commandFor('hermes', 'prompt', process.execPath, hook, 'win32')])
    assert.deepEqual(JSON.parse(String(out)), [process.execPath, hook, 'hermes', 'prompt'])
  }
  install(AGENTS, hook)
  assert.ok(install(AGENTS, hook).every(r => r.ok && !r.changed))
  uninstallHooks()
  for (const a of AGENTS) assert.ok(!existsSync(files[a]), a)
})

const TOML = `# my hooks
[[hooks]]
name = "lint"   # keep
type = "post_agent"
command = '''
eslint .
'''

# about the next one
[[hooks]]
name = "note"
type = "session_start"
command = "date"
`

test('vibe: only our blocks are added and removed', () => {
  put('vibe', TOML)
  assert.ok(install(['vibe'])[0].changed)
  assert.ok(text('vibe').startsWith(TOML))
  const { hooks } = parseToml(text('vibe')) as { hooks: Record<string, unknown>[] }
  assert.deepEqual(hooks.map(h => [h.name, h.type, h.match]), [['lint', 'post_agent', undefined], ['note', 'session_start', undefined], ['yours-session', 'session_start', undefined], ['yours-prompt', 'pre_agent', 'main']])
  assert.equal(install(['vibe'])[0].changed, false)
  // Another hook added after ours, then a moved install.
  put('vibe', text('vibe') + '\n# mine\n[[hooks]]\nname = "last"\ntype = "pre_agent"\ncommand = "true"\n')
  assert.ok(install(['vibe'], makeHook('yours 2'))[0].changed)
  assert.equal(text('vibe').match(/yours-prompt/g)!.length, 1)
  assert.doesNotMatch(text('vibe'), /yours 1/)
  uninstallHooks()
  assert.equal(text('vibe'), TOML + '\n# mine\n[[hooks]]\nname = "last"\ntype = "pre_agent"\ncommand = "true"\n')
})

test('vibe: Windows line endings, inline lists and a file of our own', () => {
  put('vibe', TOML.replaceAll('\n', '\r\n'))
  install(['vibe'])
  assert.doesNotMatch(text('vibe'), /[^\r]\n/)
  uninstallHooks()
  assert.equal(text('vibe'), TOML.replaceAll('\n', '\r\n'))
  const inline = 'hooks = [{ name = "x", type = "pre_agent", command = "y" }]\n'
  put('vibe', inline)
  assert.equal(install(['vibe'])[0].ok, false)
  assert.equal(text('vibe'), inline)
  rmSync(files.vibe)
  install(['vibe'])
  uninstallHooks()
  assert.ok(!existsSync(files.vibe))
  // Git Bash and PowerShell both have to read the line.
  assert.equal(commandFor('vibe', 'prompt', 'C:\\Program Files\\nodejs\\node.exe', 'C:\\A B\\hook.js', 'win32'), 'node "C:/A B/hook.js" vibe prompt')
})

test('Windows command strings', () => {
  const node = 'C:\\Program Files\\nodejs\\node.exe'
  const hook = 'C:\\Users\\A B\\yours\\dist\\hook.js'
  assert.equal(commandFor('antigravity', 'prompt', node, hook, 'win32'), `call "${node}" "${hook}" antigravity prompt`)
  assert.equal(commandFor('antigravity', 'prompt', 'C:\\n\\node.exe', 'C:\\y\\hook.js', 'win32'), 'C:\\n\\node.exe C:\\y\\hook.js antigravity prompt')
  assert.equal(commandFor('codex', 'session', node, hook, 'win32'), `"${node}" "${hook}" codex session`)
  // A line written on Windows is still recognised as ours.
  put('antigravity', JSON.stringify({ yours: { SessionStart: [{ command: commandFor('antigravity', 'session', node, hook, 'win32') }] } }))
  assert.ok(uninstallHooks().find(r => r.agent === 'antigravity')!.changed)
  assert.deepEqual(json('antigravity'), {})
})

test('an approval saved by Codex counts before its first chat', () => {
  const db = openDb(':memory:')
  const codex = () => agentStatuses(db).find(s => s.agent === 'codex')!.hook
  const file = join(tmp, 'codex', 'hooks.json')
  const entry = (event: string, hash: string) => `[hooks.state.${JSON.stringify(`${file}:${event}:0:0`)}]\n${hash}\n\n`
  install()
  const config = join(tmp, 'codex', 'config.toml')
  const before = existsSync(config) ? readFileSync(config, 'utf8') : ''
  assert.equal(codex(), 'needs-approval')
  writeFileSync(config, before + entry('session_start', 'trusted_hash = "sha256:a"') + entry('user_prompt_submit', 'enabled = false'))
  assert.equal(codex(), 'needs-approval')
  writeFileSync(config, before + entry('session_start', 'trusted_hash = "sha256:a"') + entry('user_prompt_submit', 'trusted_hash = "sha256:b"'))
  assert.equal(codex(), 'installed')
  writeFileSync(config, before)
})

test('statuses', () => {
  const db = openDb(':memory:')
  rmSync(join(tmp, 'codex'), { recursive: true })
  const state = () => Object.fromEntries(agentStatuses(db).map(s => [s.agent, s.hook]))
  assert.deepEqual(state(), { claude: 'not-installed', antigravity: 'not-installed', codex: 'agent-not-found', hermes: 'not-installed', vibe: 'not-installed' })
  install()
  assert.deepEqual(state(), { claude: 'installed', antigravity: 'installed', codex: 'agent-not-found', hermes: 'needs-approval', vibe: 'installed' })
  db.prepare('INSERT INTO briefed VALUES(?,?,?,?)').run('hermes', 's', 1, 1)
  assert.equal(state().hermes, 'installed')
  rmSync(hookPath)
  assert.equal(state().claude, 'not-installed')
  db.close()
})
