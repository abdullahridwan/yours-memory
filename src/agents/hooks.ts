import { hook as antigravity } from './antigravity/hook.ts'
import { hook as claude } from './claude/hook.ts'
import { hook as codex } from './codex/hook.ts'
import { hook as hermes } from './hermes/hook.ts'
import type { Agent } from './index.ts'
import type { AgentHook } from './types.ts'
import { hook as vibe } from './vibe/hook.ts'

export const HOOKS: Record<Agent, AgentHook> = { claude, antigravity, codex, hermes, vibe }
