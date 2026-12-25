import { join } from 'node:path'
import { userHome } from '../../config.ts'
import { cmd, posix } from '../shared/command.ts'
import type { AgentSettings } from '../types.ts'

/** The app, its CLI and its IDE keep separate data. */
export const VARIANTS = ['antigravity', 'antigravity-cli', 'antigravity-ide']
export const home = () => join(userHome(), '.gemini')
/** Projects it creates go in here, so each folder inside is a real project. */
export const madeProjects = () => VARIANTS.map(v => join(home(), v, 'scratch'))

export const settings: AgentSettings = {
  home,
  folders: () => VARIANTS.map(v => join(home(), v)),
  file: () => join(home(), 'config', 'hooks.json'),
  events: [['SessionStart', 'session'], ['PreInvocation', 'prompt']],
  program: (node, hook, platform) => (platform === 'win32' ? cmd : posix)(node, hook),
  entry: ({ line }) => ({ type: 'command', command: line, timeout: 5 }),
}
