import { homedir } from 'node:os'
import { join } from 'node:path'

/** Names the installed hooks and matches the install folder, so changing it orphans existing installs. */
export const APP = 'yours'
/** What people type in a terminal: the package and bin name in package.json. */
export const COMMAND = 'saidonce'
export const VERSION = '0.1.0'
export const DEFAULT_PORT = 4242
export const IMPORT_DAYS = 14
/** Set on every process Yours starts, so its own agent calls are never hooked or logged. */
export const INTERNAL_ENV = 'YOURS_INTERNAL'

const env = process.env
/** Functions, not constants, so tests can point them at a temporary folder. */
export const userHome = () => env.YOURS_USER_HOME || homedir()
export const dataDir = () => env.YOURS_HOME || join(userHome(), '.yours')
export const dbPath = () => join(dataDir(), 'yours.db')
export const tokenPath = () => join(dataDir(), 'token')
export const daemonInfoPath = () => join(dataDir(), 'daemon.json')
export const logPath = () => join(dataDir(), 'daemon.log')
export const modelDir = () => join(dataDir(), 'models', 'all-MiniLM-L6-v2')
export const checksOffPath = () => join(dataDir(), 'checks-off')
export const backupDir = () => join(dataDir(), 'backups')

export const claudeDir = () => env.CLAUDE_CONFIG_DIR || join(userHome(), '.claude')
export const codexDir = () => env.CODEX_HOME || join(userHome(), '.codex')
export const geminiDir = () => join(userHome(), '.gemini')
export const hermesDir = () =>
  env.HERMES_HOME || (process.platform === 'win32' && env.LOCALAPPDATA
    ? join(env.LOCALAPPDATA, 'hermes') : join(userHome(), '.hermes'))
