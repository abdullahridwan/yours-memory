import { settings as antigravity } from './antigravity/settings.ts'
import { settings as claude } from './claude/settings.ts'
import { settings as codex } from './codex/settings.ts'
import { settings as hermes } from './hermes/settings.ts'
import type { Agent } from './index.ts'
import type { AgentSettings } from './types.ts'
import { settings as vibe } from './vibe/settings.ts'

export const SETTINGS: Record<Agent, AgentSettings> = { claude, antigravity, codex, hermes, vibe }
