import { join } from 'node:path'
import { userHome } from '../../config.ts'
import { double, posix } from '../shared/command.ts'
import type { AgentSettings } from '../types.ts'

export const home = () => process.env.VIBE_HOME || join(userHome(), '.vibe')

/** Vibe runs hooks in Git Bash or PowerShell, whichever it finds. A line that starts with a quote fails in PowerShell,
 *  so a Node path with spaces is replaced by plain "node". */
function windows(node: string, hook: string): string[] {
  const slashes = (p: string) => p.replaceAll('\\', '/')
  return [/^[\w\\/:.~-]+$/.test(node) ? slashes(node) : 'node', double(slashes(hook))]
}

export const settings: AgentSettings = {
  home,
  folders: () => [home()],
  // A file of its own next to config.toml, for the desktop app and the CLI alike.
  file: () => join(home(), 'hooks.toml'),
  events: [['session_start', 'session'], ['pre_agent', 'prompt']],
  program: (node, hook, platform) => (platform === 'win32' ? windows : posix)(node, hook),
  entry: ({ event, moment, line }) => ({
    name: `yours-${moment}`,
    type: event,
    // Not for the helpers Vibe starts by itself.
    ...(event === 'pre_agent' ? { match: 'main' } : {}),
    command: line,
    timeout: 5,
    description: 'Tells Vibe what you decided in your other AI tools',
  }),
}
