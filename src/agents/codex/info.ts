import type { AgentInfo } from '../types.ts'

export const info: AgentInfo = {
  label: 'Codex',
  called: /\bcodex\b/i,
  // The desktop app starts chats without a project in Documents/Codex/<date>/<first words>.
  throwaway: /\/documents\/codex\/\d{4}-\d\d-\d\d\/[^/]+$/i,
}
