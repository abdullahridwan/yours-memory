import type { AgentInfo } from '../types.ts'

export const info: AgentInfo = { label: 'Claude Code', called: /\b(?:claude|opus|sonnet|fable)\b/i }
