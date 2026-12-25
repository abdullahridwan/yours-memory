import { join } from 'node:path'
import { userHome } from '../../config.ts'
import { posix } from '../shared/command.ts'
import type { AgentSettings } from '../types.ts'

const home = () => process.env.HERMES_HOME || (process.platform === 'win32' && process.env.LOCALAPPDATA
  ? join(process.env.LOCALAPPDATA, 'hermes') : join(userHome(), '.hermes'))

export const settings: AgentSettings = {
  home,
  folders: () => [home()],
  file: () => join(home(), 'config.yaml'),
  events: [['pre_llm_call', 'prompt']],
  // Hermes splits the line with Python shlex and no shell, so POSIX quoting is right on every system.
  program: posix,
  entry: ({ line }) => ({ command: line, timeout: 5 }),
  approval: { note: 'Hermes asks once before it lets Yours Memory in. Start "hermes chat", send a message and approve it.' },
}
