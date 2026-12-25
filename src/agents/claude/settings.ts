import { join } from 'node:path'
import { userHome } from '../../config.ts'
import { cmd, posix } from '../shared/command.ts'
import type { AgentSettings } from '../types.ts'

const home = () => process.env.CLAUDE_CONFIG_DIR || join(userHome(), '.claude')

export const settings: AgentSettings = {
  home,
  folders: () => [home()],
  file: () => join(home(), 'settings.json'),
  events: [['SessionStart', 'session'], ['UserPromptSubmit', 'prompt']],
  program: (node, hook, platform) => (platform === 'win32' ? cmd : posix)(node, hook),
  // The form with args runs without a shell.
  entry: ({ moment, node, hook }) => ({ type: 'command', command: node, args: [hook, 'claude', moment], timeout: 5 }),
}
