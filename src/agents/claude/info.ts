import type { AgentInfo } from '../types.ts'

export const info: AgentInfo = { label: 'Claude Code', color: '#D97757', ink: '#FFFFFF', called: /\b(?:claude|opus|sonnet|fable)\b/i }
