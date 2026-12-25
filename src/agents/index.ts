import { info as antigravity } from './antigravity/info.ts'
import { info as claude } from './claude/info.ts'
import { info as codex } from './codex/info.ts'
import { info as hermes } from './hermes/info.ts'
import type { AgentInfo } from './types.ts'
import { info as vibe } from './vibe/info.ts'

const INFO = { claude, antigravity, codex, hermes, vibe }
export type Agent = keyof typeof INFO
export const AGENT_INFO: Record<Agent, AgentInfo> = INFO
export const AGENTS = Object.keys(INFO) as Agent[]
export const AGENT_LABEL = Object.fromEntries(AGENTS.map(a => [a, INFO[a].label])) as Record<Agent, string>
