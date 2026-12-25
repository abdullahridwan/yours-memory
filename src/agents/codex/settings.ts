import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { userHome } from '../../config.ts'
import { double, posix } from '../shared/command.ts'
import type { AgentSettings } from '../types.ts'

const home = () => process.env.CODEX_HOME || join(userHome(), '.codex')
const file = () => join(home(), 'hooks.json')

/** Codex writes a hash for each hook once the person approves it. */
function approved(): boolean {
  let text: string
  try { text = readFileSync(join(home(), 'config.toml'), 'utf8').replaceAll('\\\\', '\\') } catch { return false }
  return ['session_start', 'user_prompt_submit'].every((event) => {
    const at = text.indexOf(`${file()}:${event}:`)
    return at >= 0 && /^[^\n]*\n\s*trusted_hash\s*=/.test(text.slice(at))
  })
}

export const settings: AgentSettings = {
  home,
  folders: () => [home()],
  file,
  events: [['SessionStart', 'session'], ['UserPromptSubmit', 'prompt']],
  // On Windows Codex wraps the whole line in one more pair of quotes for cmd /C, which cmd strips again.
  program: (node, hook, platform) => platform === 'win32' ? [double(node), double(hook)] : posix(node, hook),
  entry: ({ line }) => ({ type: 'command', command: line, ...(process.platform === 'win32' ? { commandWindows: line } : {}), timeout: 5 }),
  approval: {
    note: 'Codex asks before it lets Yours Memory in. Type /hooks in the Codex CLI and approve it, or look under Settings > Hooks in the desktop app.',
    given: approved,
  },
}
